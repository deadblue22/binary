// Agents (Views/Agents.swift): the agent cards of the new-session screen
// (AgentPicker), Agent settings (embedded as Settings → Agents, or as a sheet
// 540×550) with each agent's version, status, update badge, Update
// and the enable switch, "Check for updates", the hints and the update log,
// and the per-project defaults (AgentDefaults), also used by the project
// editor. Update progress arrives through the server's `agents` event.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { AgentId, AgentInfo, ServerInfo } from '../../shared/wire.ts';
import { net, servers, type ServerState } from '../state/servers.ts';
import { AgentIcon, Button, cx, FormRow, FormSection, Icon, IconButton, Picker, Sheet, Spinner, Switch } from '../ui/kit.ts';
import { agentName, agentOf, agentStatusLabel, canStart, effortLabel, levelsFor, modeLabel, modelLabel, scoped } from '../composer/format.ts';
import { AGENTS, providerOf, selectAgent, startConfigOf, withStartConfig, type Project, type StartConfig } from './model.ts';
import { agentHint, agentRow, anyChecking, logTail } from './agent-status.ts';
import { projects } from './store.ts';
import { displayName } from './names.ts';
import { duration } from '../ui/format.ts';

// ---- the cards ----------------------------------------------------------------------

/** Three agent cards: each says its model, or its status when it can't start; one that can't opens Agent settings. */
export function AgentPicker({ conn, config, disabled, onSelect, onSettings }: {
  conn: ServerState; config: StartConfig; disabled?: boolean; onSelect: (k: AgentId) => void; onSettings: () => void;
}) {
  const info = conn.info;
  const cur = providerOf(config);
  return (
    <div class="agc">
      <div class="agc-cards">
        {AGENTS.map((kind) => {
          const active = kind === cur;
          const ready = !!info && canStart(info, kind);
          const model = active ? config.model : config.agentDefaults?.[kind]?.model;
          const sub = ready ? modelLabel(model, scoped(info, kind)) : agentStatusLabel(agentOf(info, kind));
          return (
            <button type="button" class={cx('agc-card continuous', active && 'on', !ready && 'off')} aria-pressed={active} disabled={disabled}
              data-agent={kind} onClick={() => (ready ? onSelect(kind) : onSettings())}>
              {active && <Icon name="checkmark.circle.fill" class="agc-check" />}
              <AgentIcon kind={kind} size={27} />
              <span class="agc-name">{agentName(kind)}</span>
              <span class="agc-sub">{sub}</span>
            </button>
          );
        })}
      </div>
      <div class="agc-hint">{agentHint(cur)}</div>
    </div>
  );
}

// ---- per-project defaults -----------------------------------------------------------------

/** Default agent, model, effort and permissions for new sessions in a project (AgentDefaults). */
export function AgentDefaults({ info, project, onChange }: { info: ServerInfo | undefined; project: Project; onChange: (p: Project) => void }) {
  const config = startConfigOf(project);
  const kind = providerOf(config);
  const si = scoped(info, kind);
  const models = si.models.filter((m) => m.value !== 'default');
  const modelOptions = [{ value: '', label: tr('Default') }, ...models.map((m) => ({ value: m.value, label: m.displayName }))];
  if (config.model && !si.models.some((m) => m.value === config.model)) modelOptions.push({ value: config.model, label: config.model });
  const levels = levelsFor(si, config.model);
  const apply = (c: StartConfig) => onChange(withStartConfig(project, c));
  return (
    <div class="ad">
      <FormRow label={tr('Default agent')}>
        <Picker value={kind} label={tr('Default agent')} compact options={AGENTS.map((k) => ({ value: k, label: agentName(k), disabled: !info || !canStart(info, k) }))}
          onChange={(k) => apply(selectAgent(startConfigOf(project), k))} />
      </FormRow>
      <FormRow label={tr('Model')}>
        <Picker value={config.model} label={tr('Model')} compact options={modelOptions} onChange={(model) => {
          // As the Swift AgentDefaults: an effort the new model doesn't list goes back to Default (the Effort menu couldn't show it).
          const c = startConfigOf(project);
          apply({ ...c, model, effort: levelsFor(si, model).includes(c.effort) ? c.effort : '' });
        }} />
      </FormRow>
      <FormRow label={tr('Effort')}>
        <Picker value={config.effort} label={tr('Effort')} compact options={[{ value: '', label: tr('Default') }, ...levels.map((l) => ({ value: l, label: effortLabel(l) }))]}
          onChange={(effort) => apply({ ...startConfigOf(project), effort })} />
      </FormRow>
      <FormRow label={tr('Permissions')}>
        <Picker value={config.permissionMode} label={tr('Permissions')} compact options={[{ value: '', label: tr('Default') }, ...si.permissionModes.map((m) => ({ value: m, label: modeLabel(m, kind) }))]}
          onChange={(permissionMode) => apply({ ...startConfigOf(project), permissionMode })} />
      </FormRow>
    </div>
  );
}

// ---- Agent settings ---------------------------------------------------------------------

/** Agent settings: embedded in Settings → Agents, or in a sheet (AgentSettingsSheet). */
export function AgentSettings({ initial }: { initial?: string }) {
  const [selection, setSelection] = useState<string | null>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [checking, setChecking] = useState(false);
  const [logs, setLogs] = useState<ReadonlySet<AgentId>>(new Set());
  const all = servers.value;
  void projects.version.value;
  const conn = all.find((s) => s.view.id === (selection ?? initial)) ?? all[0];
  // Check once per server on opening settings. Manual checks bypass the cache.
  const checkServer = conn?.info?.agents?.length ? conn.view.id : undefined;
  useEffect(() => {
    if (!checkServer) return;
    let active = true;
    void net.call.checkAgentUpdates(checkServer).catch((err: Error) => {
      if (active) setNotice(err.message);
    });
    return () => { active = false; };
  }, [checkServer]);
  if (!conn) return <div class="as-empty">{tr('Select or add a server')}</div>;
  const server = conn.view.id;
  const agents = conn.info?.agents;
  const pending = anyChecking(agents, checking);

  const run = async (f: () => Promise<unknown>) => {
    setNotice(null);
    try {
      await f();
    } catch (err) {
      setNotice((err as Error).message);
    }
  };
  const configure = (kind: AgentId, enabled: boolean | null) => {
    setWorking(true);
    void run(() => net.call.configureAgent(server, kind, enabled)).finally(() => setWorking(false));
  };
  const check = () => {
    setChecking(true);
    void run(() => net.call.checkAgentUpdates(server, true)).finally(() => setChecking(false));
  };
  const upgrade = (kind: AgentId) => {
    setLogs(new Set([...logs, kind]));
    void run(() => net.call.upgradeAgent(server, kind));
  };
  const toggleLog = (kind: AgentId) => {
    const next = new Set(logs);
    if (!next.delete(kind)) next.add(kind);
    setLogs(next);
  };

  const list = projects.projectsOn(server);
  const project = list.find((p) => p.id === projectId) ?? list[0];

  return (
    <div class="as">
      <FormSection>
        <FormRow label={tr('Server')}>
          <Picker value={server} label={tr('Server')} compact options={all.map((s) => ({ value: s.view.id, label: displayName(s) }))}
            onChange={(id) => {
              setSelection(id);
              setProjectId(null);
              setNotice(null);
            }} />
        </FormRow>
      </FormSection>
      <div class="as-section">
        <div class="as-head">
          <span>{tr('Agents')}</span>
          <button type="button" class="as-check" disabled={working || pending || !checkServer} onClick={check}>
            {pending ? tr('Checking…') : tr('Check for updates')}
          </button>
        </div>
        <FormSection footer={tr('These settings apply to everyone connected to this server.') + ' ' + agentHint('agy')}>
          {AGENTS.map((kind) => {
            const a = agentOf(conn.info, kind);
            return a ? <AgentRowView key={kind} kind={kind} a={a} working={working} logOpen={logs.has(kind)} onToggleLog={() => toggleLog(kind)}
              onSdk={(action) => {
                setWorking(true);
                void run(() => net.call.configureClaudeSdk(server, action)).finally(() => setWorking(false));
              }}
              onCancel={() => void run(() => net.call.cancelAgentUpgrade(server, kind))}
              onUpdate={() => upgrade(kind)} onEnable={(on) => configure(kind, on)} /> : null;
          })}
        </FormSection>
      </div>
      {notice && <div class="as-notice">{notice}</div>}
      {project && (
        <div class="as-section">
          <div class="as-head"><span>{tr('Project defaults')}</span></div>
          <FormSection>
            <FormRow label={tr('Project')}>
              <Picker value={project.id} label={tr('Project')} compact options={list.map((p) => ({ value: p.id, label: p.name }))} onChange={setProjectId} />
            </FormRow>
            <AgentDefaults info={conn.info} project={projects.project(project.id) ?? project} onChange={(p) => projects.save(p)} />
          </FormSection>
        </div>
      )}
    </div>
  );
}

function UpdateProgress({ startedAt, onCancel }: { startedAt?: string; onCancel: () => void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span class="as-updating">
      <Spinner mini />{tr('Updating…')} {startedAt && duration(now - Date.parse(startedAt))}
      <IconButton icon="stop.circle" help={tr('Cancel')} onClick={onCancel} />
    </span>
  );
}

function UpdateLog({ output }: { output?: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const tail = logTail(output);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tail]);
  return <pre ref={ref} class="as-log-text">{tail}</pre>;
}

function AgentRowView({ kind, a, working, logOpen, onToggleLog, onUpdate, onCancel, onEnable, onSdk }: {
  kind: AgentId; a: AgentInfo; working: boolean; logOpen: boolean; onToggleLog: () => void; onUpdate: () => void; onCancel: () => void; onEnable: (on: boolean) => void;
  onSdk: (action: boolean | 'rollback') => void;
}) {
  const r = agentRow(kind, a);
  const sdk = kind === 'claude' ? a.upgrade : undefined;
  const sdkBusy = working || r.upgrading || sdk?.status === 'checking';
  return (
    <div class={cx('as-row', working && 'busy')} data-agent={kind}>
      <div class="as-line">
        <AgentIcon kind={kind} size={23} />
        <div class="as-text">
          <div class="as-name">{agentName(kind)}</div>
          <div class="as-detail" title={r.reason}>
            <span>{r.detail}</span>
            {r.badge && <span class="as-badge">{r.badge}</span>}
          </div>
        </div>
        <span class="as-gap" />
        {r.upgrading && <UpdateProgress startedAt={a.upgrade?.startedAt} onCancel={onCancel} />}
        {r.badge && <Button compact kind="primary" disabled={working} onClick={onUpdate}>{tr('Update')}</Button>}
        <Switch checked={r.enabled} help={agentName(kind)} disabled={working || r.toggleLocked} onChange={onEnable} />
      </div>
      {sdk?.autoUpdate !== undefined && (
        <div class="as-line as-sdk">
          <span>{tr('Auto-update Claude SDK')}</span>
          <span class="as-gap" />
          {sdk.sdkBase && sdk.sdkBase !== sdk.sdkVersion && (
            <button class="as-log-btn" type="button" disabled={sdkBusy || !r.enabled}
              title={tr('Restoring the bundled SDK turns off automatic updates.')}
              onClick={() => onSdk('rollback')}>{tr('Restore {0}', sdk.sdkBase)}</button>
          )}
          <Switch checked={sdk.autoUpdate} help={tr('Auto-update Claude SDK')} disabled={sdkBusy} onChange={onSdk} />
        </div>
      )}
      {r.command && <div class="as-hint selectable">{r.command.text}</div>}
      {r.error && <div class="as-hint bad">{r.error}</div>}
      {r.log && (
        <div class="as-log">
          <button type="button" class="as-log-btn" onClick={onToggleLog}>{logOpen ? tr('Hide log') : tr('Show log')}</button>
          {logOpen && <UpdateLog output={a.upgrade?.output} />}
        </div>
      )}
    </div>
  );
}

/** Agent settings over the window (the new-session screen's agent cards), with Done. */
export function AgentSettingsSheet({ initial, onClose }: { initial?: string; onClose: () => void }) {
  return (
    <Sheet open onCancel={onClose} onDefault={onClose} width={540} class="as-sheet" title={tr('Agent settings')}>
      <div class="as-sheet-body">
        <AgentSettings initial={initial} />
      </div>
      <div class="k-sheet-buttons">
        <Button kind="primary" onClick={onClose}>{tr('Done')}</Button>
      </div>
    </Sheet>
  );
}
