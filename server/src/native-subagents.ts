// Subagents of Codex and Antigravity sessions. Neither CLI lists them over its
// protocol, so the parent links come from the indexes each keeps on disk. Both
// are private formats: every reader here returns nothing rather than failing
// when a file is missing or its shape changed.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RemoteAgent } from './agent-rpc.js';
import { preview, type Block, type Entry } from './normalize.js';
import type { BackgroundTask } from './session.js';

type Row = Record<string, unknown>;
interface Database { prepare(sql: string): { all(...params: unknown[]): Row[] }; close(): void }
type SQLite = { DatabaseSync: new (path: string, opts: { readOnly: boolean }) => Database };

let sqlite: SQLite | null | undefined;

/** Read-only query; [] when Node lacks node:sqlite or the file is absent. */
export function query(path: string | undefined, sql: string, ...params: unknown[]): Row[] {
  if (sqlite === undefined) {
    try { sqlite = createRequire(import.meta.url)('node:sqlite') as SQLite; } catch { sqlite = null; }
  }
  if (!sqlite || !path || !existsSync(path)) return [];
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

/** The subagent a parent session started. */
export interface NativeSubagent {
  id: string;
  title: string;
  type?: string;
  prompt?: string;
  model?: string;
  startedAt?: number;
  updatedAt?: number;
  steps?: number;
  /** Known from the index (Antigravity); undefined when it can't tell. */
  running?: boolean;
  swarmState?: 'running' | 'waiting' | 'idle' | 'stopped';
}

const safe = (id: string) => /^[a-z0-9_-]{1,180}$/i.test(id);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const home = (env: Record<string, string | undefined>) => env.HOME || homedir();

// ------------------------------------------------------------------ codex

export function codexHome(env: Record<string, string | undefined>) {
  return env.CODEX_HOME || join(home(env), '.codex');
}

/** The newest state database (state_5.sqlite at the time of writing). */
export function codexStateDb(env: Record<string, string | undefined>): string | undefined {
  const dir = codexHome(env);
  let best: { n: number; name: string } | undefined;
  try {
    for (const name of readdirSync(dir)) {
      const m = /^state_(\d+)\.sqlite$/.exec(name);
      if (m && (!best || Number(m[1]) > best.n)) best = { n: Number(m[1]), name };
    }
  } catch { return undefined; }
  return best && join(dir, best.name);
}

/** Last part of an agent path such as /root/rules. */
export function agentPathName(path: string) {
  return path.split('/').filter(Boolean).pop() || path;
}

export function codexSubagents(env: Record<string, string | undefined>, parent: string): NativeSubagent[] {
  const rows = query(codexStateDb(env), `
    select e.child_thread_id as id, t.agent_nickname as nickname, t.agent_path as path, t.model as model,
      coalesce(t.created_at_ms, t.created_at * 1000) as startedAt, coalesce(t.updated_at_ms, t.updated_at * 1000) as updatedAt
    from thread_spawn_edges e left join threads t on t.id = e.child_thread_id
    where e.parent_thread_id = ?`, parent);
  return rows.filter(r => safe(str(r.id))).map(r => {
    const name = agentPathName(str(r.path));
    const nick = str(r.nickname);
    return {
      id: str(r.id),
      title: name && nick ? `${name} · ${nick}` : name || nick || str(r.id),
      ...(str(r.model) && { model: str(r.model) }),
      startedAt: num(r.startedAt), updatedAt: num(r.updatedAt),
    };
  });
}

// ------------------------------------------------------------------ agy

export function agyHome(env: Record<string, string | undefined>) {
  return join(home(env), '.gemini', 'antigravity-cli');
}
const agyIndex = (env: Record<string, string | undefined>) => join(agyHome(env), 'conversation_summaries.db');
const agySystem = (env: Record<string, string | undefined>, id: string) => join(agyHome(env), 'brain', id, '.system_generated');

function readJSON(path: string): Row | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as Row; } catch { return undefined; }
}

/** What the parent sent the subagent first: its task. */
function agyTask(env: Record<string, string | undefined>, id: string, parent: string) {
  const dir = join(agySystem(env, id), 'messages');
  let first: { at: number; text: string } | undefined;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || name === 'read.json') continue;
      const m = readJSON(join(dir, name));
      if (!m || str(m.sender) !== parent || !str(m.content)) continue;
      const at = Date.parse(str(m.timestamp)) || 0;
      if (!first || at < first.at) first = { at, text: str(m.content) };
    }
  } catch { /* no messages */ }
  return first;
}

// Swarm's RUNNING phase includes parked workers. Only the conversation
// index tells us whether a worker is actually executing a turn.
export function agySwarm(env: Record<string, string | undefined>, parent: string) {
  if (!safe(parent)) return;
  const dir = join(agySystem(env, parent), 'swarm');
  const members = readJSON(join(dir, 'members.json'))?.members;
  if (!members || typeof members !== 'object') return;
  const workers = new Map<string, Row>();
  let coordinator: Row | undefined;
  for (const m of Object.values(members) as Row[]) {
    const id = str(m?.conversation_id);
    if (id === parent && m.role === 'coordinator') coordinator = m;
    else if (m?.role === 'worker' && safe(id)) workers.set(id, m);
  }
  if (!coordinator) return;
  return { workers, coordinator, dir };
}

/** The board may be large. Read just the last complete sequence, never message text into the API. */
export function boardSequence(dir: string): number | undefined {
  try {
    const fd = openSync(join(dir, 'board.jsonl'), 'r');
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 65536));
      const n = readSync(fd, buf, 0, buf.length, size - buf.length);
      const last = buf.toString('utf8', 0, n).trimEnd().split('\n').at(-1);
      if (last) return num(JSON.parse(last).seq);
    } finally { closeSync(fd); }
  } catch { /* missing board or a partial write */ }
}

export function agySubagents(env: Record<string, string | undefined>, parent: string, swarm = agySwarm(env, parent), tasksOnly = false): NativeSubagent[] {
  if (!safe(parent)) return [];
  let rows: Row[] = [];
  try {
    rows = query(agyIndex(env), `
      select conversation_id as id, agent_name as type, step_count as steps, last_modified_time as updatedAt,
        not_fully_idle as busy, killed as killed
      from conversation_summaries where parent_conversation_id = ?`, parent);
  } catch { /* fall back to the parent's own list */ }
  const known = new Map(rows.map(r => [str(r.id), r]));
  const listDir = join(agySystem(env, parent), 'subagents');
  const descriptors = new Map<string, Row>();
  try {
    for (const name of readdirSync(listDir)) {
      const d = name.endsWith('.json') ? readJSON(join(listDir, name)) : undefined;
      if (d && safe(str(d.conversationId))) descriptors.set(str(d.conversationId), d);
    }
  } catch { /* none */ }
  const out: NativeSubagent[] = [];
  for (const id of new Set([...known.keys(), ...descriptors.keys()])) {
    if (!safe(id)) continue;
    const r = known.get(id);
    const desc = (descriptors.get(id)?.subagentDescriptor ?? {}) as Row;
    // Membership is metadata, never authority to open an unrelated conversation.
    const member = swarm?.workers.get(id);
    const stopped = !!r?.killed || !!member?.killed || member?.phase === 'KILLED' || member?.desired_state === 'KILLED';
    const running = !!r?.busy && !stopped;
    const task = !tasksOnly || running ? agyTask(env, id, parent) : undefined;
    const updated = r ? Date.parse(str(r.updatedAt).replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1')) : NaN;
    const type = str(desc.typeName) || str(r?.type);
    out.push({
      id,
      title: str(desc.role) || (task ? preview(task.text, 80) : '') || type || id,
      ...(type && { type }),
      ...(task && { prompt: task.text, startedAt: task.at || undefined }),
      ...(Number.isFinite(updated) && { updatedAt: updated }),
      ...(num(r?.steps) !== undefined && { steps: num(r?.steps) }),
      // not_fully_idle stays set while the subagent waits on its own background work.
      ...(r && { running }),
      ...(member && { swarmState: stopped ? 'stopped' : running ? 'running' : num(member.wait_since) ? 'waiting' : 'idle' }),
    });
  }
  return out;
}

/** Whether a subagent belongs to this parent, so its files may be read. */
export function agyChild(env: Record<string, string | undefined>, parent: string, id: string) {
  return safe(parent) && safe(id) && agySubagents(env, parent).some(s => s.id === id);
}

type Step = {
  step_index?: number; source?: string; type?: string; status?: string; created_at?: string;
  content?: unknown; thinking?: unknown; tool_calls?: { name?: string; args?: unknown }[];
};

/** Arguments in transcript.jsonl are JSON-encoded strings; transcript_full has values. */
function toolArgs(args: unknown) {
  if (!args || typeof args !== 'object') return {};
  return Object.fromEntries(Object.entries(args as Row).map(([k, v]) => {
    if (typeof v !== 'string') return [k, v];
    try { return [k, JSON.parse(v)]; } catch { return [k, v]; }
  }));
}

const MESSAGE = /\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=([\s\S]*?)\n?<\/SYSTEM_MESSAGE>/;

/** Reads a subagent's steps; the transcript is rewritten as it runs. */
export function agyTranscript(env: Record<string, string | undefined>, id: string): Entry[] {
  if (!safe(id)) return [];
  const logs = join(agySystem(env, id), 'logs');
  const file = [join(logs, 'transcript_full.jsonl'), join(logs, 'transcript.jsonl')].find(f => existsSync(f));
  if (!file) return [];
  const entries: Entry[] = [];
  const open: string[] = [];
  const add = (uuid: string, kind: Entry['kind'], blocks: Block[], time?: string) =>
    entries.push({ seq: entries.length + 1, uuid, kind, blocks, ...(time && { time }) });
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    let s: Step;
    try { s = JSON.parse(line) as Step; } catch { continue; }
    const uuid = `${id}-${s.step_index ?? entries.length}`;
    const time = s.created_at;
    const content = str(s.content);
    if (s.type === 'USER_INPUT') {
      add(uuid, 'user', [{ type: 'text', text: content.replace(/^<USER_REQUEST>\n?|\n?<\/USER_REQUEST>\s*$/g, '') }], time);
    } else if (s.type === 'SYSTEM_MESSAGE') {
      const m = MESSAGE.exec(content);
      if (m) add(uuid, 'user', [{ type: 'text', text: m[2] }], time);
    } else if (s.type === 'PLANNER_RESPONSE') {
      const blocks: Block[] = [];
      if (str(s.thinking)) blocks.push({ type: 'thinking', text: str(s.thinking) });
      if (content) blocks.push({ type: 'text', text: content });
      (s.tool_calls ?? []).forEach((c, i) => {
        const tid = `${uuid}-${i}`;
        open.push(tid);
        blocks.push({ type: 'tool_use', id: tid, name: c.name || 'Tool', input: toolArgs(c.args) });
      });
      if (blocks.length) add(uuid, 'assistant', blocks, time);
    } else if (open.length) {
      // A tool's output follows its call as a step of its own.
      add(uuid, 'user', [{ type: 'tool_result', toolUseId: open.shift()!, text: content.slice(0, 32000),
        isError: s.status === 'ERROR' || s.status === 'FAILED' }], time);
    }
  }
  return entries;
}

/** Parent session id → subagent count, for every session with any. */
export function subagentCounts(a: RemoteAgent, env: Record<string, string | undefined>): Map<string, number> {
  const rows = a === 'codex'
    ? query(codexStateDb(env), 'select parent_thread_id as p, count(*) as n from thread_spawn_edges group by parent_thread_id')
    : query(agyIndex(env), `select parent_conversation_id as p, count(*) as n from conversation_summaries
        where parent_conversation_id <> '' group by parent_conversation_id`);
  return new Map(rows.filter(r => safe(str(r.p))).map(r => [`${a}-${str(r.p)}`, Number(r.n) || 0]));
}

const AGY_BG_START = /Tool is running as a background task with task id:\s*([a-z0-9_-]+)\/(task-\d+)/i;
const AGY_SYS_BLOCK = /<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/g;
const AGY_BG_SENDER = /sender=([a-z0-9_-]+)\/(task-\d+)\b/i;

function agyTaskMeta(call?: { name: string; args: Row }): { type: string; description: string; agentType?: string } {
  const name = call?.name ?? '';
  const args = call?.args ?? {};
  if (name === 'schedule') {
    return { type: 'monitor', description: str(args.Prompt) || str(args.CronExpression) || 'Monitor' };
  }
  if (name === 'run_workflow') {
    return { type: 'workflow', description: str(args.Description) || str(args.ScriptPath) || 'Workflow' };
  }
  if (name === 'invoke_subagent') {
    const agentType = str(args.TypeName);
    return {
      type: 'subagent',
      description: str(args.Role) || agentType || str(args.Prompt) || 'Subagent',
      ...(agentType && { agentType }),
    };
  }
  return { type: 'shell', description: str(args.toolSummary) || str(args.CommandLine) || str(args.command) || name || 'Shell' };
}

/**
 * Background tasks and running subagents of an Antigravity session, read from
 * its transcript and subagent index.
 */
export function agyRunningTasks(env: Record<string, string | undefined>, nativeId: string, since = 0, children?: NativeSubagent[], workersOnly = false): BackgroundTask[] {
  if (!safe(nativeId)) return [];
  const running = new Map<string, BackgroundTask>();
  const file = join(agySystem(env, nativeId), 'logs', 'transcript.jsonl');
  if (!workersOnly && existsSync(file)) {
    let raw = '';
    try { raw = readFileSync(file, 'utf8'); } catch { /* unreadable */ }
    const open: { name: string; args: Row }[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let s: Step;
      try { s = JSON.parse(line) as Step; } catch { continue; }
      const content = str(s.content);
      if (s.type === 'USER_INPUT') continue;
      if (s.type === 'SYSTEM_MESSAGE') {
        const blocks = [...content.matchAll(AGY_SYS_BLOCK)].map(m => m[1]!);
        for (const body of blocks.length ? blocks : [content]) {
          if (body.includes('All your subagents and background tasks have been stopped')) {
            running.clear();
            continue;
          }
          const sender = AGY_BG_SENDER.exec(body);
          if (sender && sender[1] === nativeId && (body.includes('finished with result:') || body.includes('was canceled with result:'))) {
            running.delete(sender[2]!);
          }
        }
        continue;
      }
      if (s.type === 'PLANNER_RESPONSE') {
        for (const c of s.tool_calls ?? []) open.push({ name: c.name || '', args: toolArgs(c.args) });
        continue;
      }
      const call = open.length ? open.shift() : undefined;
      if (s.status !== 'RUNNING') continue;
      const m = AGY_BG_START.exec(content);
      if (!m || m[1] !== nativeId) continue;
      const at = Date.parse(str(s.created_at));
      if (since > 0 && Number.isFinite(at) && at < since) continue;
      const taskId = m[2]!;
      const meta = agyTaskMeta(call);
      running.set(taskId, {
        id: taskId,
        type: meta.type,
        description: preview(meta.description, 140),
        ...(meta.agentType && { agentType: meta.agentType }),
        startedAt: Number.isFinite(at) ? new Date(at).toISOString() : new Date().toISOString(),
      });
    }
  }
  for (const sub of children ?? agySubagents(env, nativeId)) {
    if (!sub.running || running.has(sub.id)) continue;
    running.set(sub.id, {
      id: sub.id,
      type: 'subagent',
      description: sub.title,
      ...(sub.type && { agentType: sub.type }),
      startedAt: new Date(sub.startedAt ?? sub.updatedAt ?? Date.now()).toISOString(),
    });
  }
  return [...running.values()];
}
