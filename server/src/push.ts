// Optional provider for development-signed iOS builds. Only the runtime
// owning a session observes its transitions, even during a rolling update.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { connect, type ClientHttp2Session } from 'node:http2';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic, type Config } from './config.js';
import type { Notice } from './notify.js';
import type { Lang } from './i18n.js';

const config = z.object({
  topic: z.string().regex(/^[a-zA-Z0-9.-]+$/),
  teamId: z.string().regex(/^[A-Z0-9]{10}$/),
  keyId: z.string().regex(/^[A-Z0-9]{10}$/),
  environment: z.literal('development'),
});
export const registration = z.object({
  server: z.uuid(),
  agentPreviews: z.boolean().optional(),
  token: z.string().regex(/^(?:[0-9a-f]{2}){16,256}$/),
});
const device = registration.extend({ lang: z.enum(['en', 'zh']), at: z.number() });
type Device = z.infer<typeof device>;
type State = { state: string; pendingCount: number };
type Session = State & { id: string; live: boolean; errMsg?: unknown };
const labels = {
  en: { agent: 'Agent update', urgent: 'Agent needs attention', approval: 'Approval needed', finished: 'Turn finished', error: 'Turn failed' },
  zh: { agent: 'Agent 发来提醒', urgent: 'Agent 需要关注', approval: '需要审批', finished: '任务已完成', error: '任务出错' },
};
type Notify = (token: string, payload: string) => Promise<string>;

function provider(c: z.infer<typeof config>, pem: Buffer): Notify {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw Error('Invalid APNs key');
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  let issued = 0, jwt = '';
  let client: ClientHttp2Session | undefined;
  return async (token, payload) => {
    const now = Math.floor(Date.now() / 1000);
    if (now - issued >= 3000 || !jwt) {
      const data = encode({ alg: 'ES256', kid: c.keyId }) + '.' + encode({ iss: c.teamId, iat: now });
      jwt = data + '.' + sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
      issued = now;
    }
    if (!client || client.destroyed || client.closed) {
      const conn = connect('https://api.sandbox.push.apple.com');
      conn.on('error', () => conn.destroy());
      conn.on('goaway', () => conn.close());
      conn.setTimeout(60_000, () => conn.close());
      conn.unref();
      client = conn;
    }
    const req = client.request({
      ':method': 'POST', ':path': '/3/device/' + token, authorization: 'bearer ' + jwt,
      'apns-topic': c.topic, 'apns-push-type': 'alert', 'apns-priority': '10',
      'apns-expiration': String(now + 300),
    });
    req.setTimeout(15_000, () => req.destroy(Error('APNs timeout')));
    let status = 0, response = '';
    req.on('response', headers => { status = Number(headers[':status']); });
    req.end(payload);
    for await (const chunk of req) response += chunk;
    if (status === 200) return 'Success';
    return response ? JSON.parse(response).reason : 'HTTP ' + status;
  };
}

export function loadPush(cfg: Config, log: (message: string) => void): Push | undefined {
  const dir = join(cfg.dir, 'apns');
  const file = join(dir, 'config.json');
  if (!existsSync(file)) return;
  try {
    const c = config.parse(JSON.parse(readFileSync(file, 'utf8')));
    // Changing the server access token invalidates prior subscriptions.
    const scope = createHash('sha256').update(JSON.stringify([cfg.data.token, c.topic])).digest('hex');
    return new Push(c.topic, join(dir, 'devices-' + scope + '.json'), provider(c, readFileSync(join(dir, 'key.p8'))), log);
  } catch {
    log('APNs disabled: check apns/config.json and apns/key.p8');
  }
}

export class Push {
  private previous = new WeakMap<Session, State>();
  constructor(
    readonly topic: string, private file: string, private notify: Notify,
    private log: (message: string) => void,
  ) {}

  private devices(): Device[] {
    if (!existsSync(this.file)) return [];
    return device.array().parse(JSON.parse(readFileSync(this.file, 'utf8')))
      .filter(d => Date.now() - d.at < 30 * 86400_000);
  }

  register(value: z.infer<typeof registration>, lang: Lang, remove: boolean) {
    const list = this.devices().filter(d => remove ? d.token !== value.token || d.server !== value.server
      : d.token !== value.token && d.server !== value.server);
    if (!remove) list.push({ ...value, lang, at: Date.now() });
    writeFileAtomic(this.file, JSON.stringify(list), 0o600);
  }

  observe(s: Session) {
    const old = this.previous.get(s);
    this.previous.set(s, { state: s.state, pendingCount: s.pendingCount });
    // Starting Claude briefly enters idle before the first message is sent.
    const completed = s.live && s.state === 'idle' && (old?.state === 'running' || old?.state === 'waiting');
    const kind = s.pendingCount > (old?.pendingCount ?? 0) ? 'approval'
      : s.state === 'error' && old?.state !== 'error' ? 'error'
      : completed ? (s.errMsg ? 'error' : 'finished')
      : undefined;
    if (kind) void this.send(s.id, kind).catch(() => this.log('APNs: cannot read device registrations'));
  }

  agent(n: Notice) {
    void this.send(n.session, n.priority === 'high' ? 'urgent' : 'agent', n)
      .catch(() => this.log('APNs: cannot read device registrations'));
  }

  private async send(session: string, kind: keyof typeof labels.en, notice?: Notice) {
    for (const d of this.devices()) {
      // Device opt-in only. Never send raw session data to APNs.
      const label = labels[d.lang][kind];
      const alert = notice && d.agentPreviews
        ? { title: label, subtitle: notice.title, body: notice.message }
        : label;
      const payload = JSON.stringify({
        aps: { alert, sound: 'default' }, server: d.server, session,
        ...(notice && { agentNotification: notice.id }),
      });
      void this.notify(d.token, payload).then(reason => {
        if (reason === 'Success') return;
        if (['Unregistered', 'BadDeviceToken', 'DeviceTokenNotForTopic'].includes(reason)) {
          if (this.devices().some(x => x.token === d.token && x.at === d.at)) this.register(d, d.lang, true);
        }
        this.log('APNs rejected notification: ' + reason);
      }).catch(() => this.log('APNs delivery failed'));
    }
  }
}
