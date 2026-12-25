// The new-session screen (Views/NewSessionView.swift), shown in the detail
// column while `draft` is set: a header (the project's name and folder, the
// agent cards, the "Child of" chip, the offline line, the ⌥⌘0 hint) over the
// composer built from the shared pieces (MessageBox, AttachmentStrip,
// ControlsBar with the server, project, branch and group menus, the step
// HUD). The first message creates the session (POST /sessions) and selects
// it. Text and images are kept under the `new-session` drafts key.

import { useEffect, useMemo, useRef } from 'preact/hooks';
import { computed, signal, type Signal } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import type { AgentId, GitInfo } from '../../shared/wire.ts';
import { list, net, organizer, servers, isViewOnly, summaryOf, upsertSummary, type ServerState } from '../state/servers.ts';
import { draft as activeDraft, select, type NewSessionDraft, type SessionRef } from '../state/navigation.ts';
import { hiddenServers } from '../state/server-visibility.ts';
import { registerAction } from '../state/actions.ts';
import { Icon, IconButton, IconTile, Popover, showMenu } from '../ui/kit.ts';
import { hasLayer } from '../ui/layers.ts';
import { tildePath } from '../ui/format.ts';
import { ComposerBuffer, draftKey, drafts, NEW_SESSION } from '../composer/drafts.ts';
import { Attachments } from '../composer/attach-state.ts';
import type { Outgoing } from '../state/session.ts';
import { showPendingImage } from '../transcript/image-viewer.tsx';
import { hasThumbnail, toWire } from '../composer/attachments.ts';
import { AttachmentStrip, MessageBox } from '../composer/input.tsx';
import { ControlLabel, ControlsBar, type ControlsModel } from '../composer/controls.tsx';
import { StepHudView } from '../composer/effort.tsx';
import { SettingSteps, StepHud } from '../composer/steps.ts';
import { agentName, canStart, levelsFor, scoped, supportsFast, type ScopedInfo } from '../composer/format.ts';
import { projects } from './store.ts';
import { displayName } from './names.ts';
import { defaultName, emptyConfig, envDictionary, newProject, providerOf, selectAgent, withStartConfig, type Project, type StartConfig, type StartTarget } from './model.ts';
import {
  branchBase, branchHelp, canSend as canSendRule, choose as chooseRule, createRequest, effectiveMode, pickFolder as pickFolderRule, startingPlace, latestFolder,
  stepEffortLevel, switchesDirtyFolder, usedConfig, withModel,
} from './start.ts';
import { applyBranchItem, branchMenuItems, groupMenuItems, NO_GROUP, serverMenuItems } from './menus.ts';
import { ProjectPicker } from './project-picker.tsx';
import { ProjectEditor } from './project-editor.tsx';
import { DirectoryBrowser } from './directory-browser.tsx';
import { AgentPicker, AgentSettingsSheet } from './agents.tsx';

/** Focus goes to the message box this long after the screen appears. */
export const NEW_SESSION_FOCUS = 150;


/** The sessions the list model holds for a server. */
function sessionsOf(server: string) {
  const e = list.server(server);
  return e ? [...e.nodes.values()].map((n) => n.s) : [];
}

/** Group names (SessionOrganizer.orderedGroups): the sidebar's group order, then other groups the server's sessions use. */
export function groupsOn(server: string): string[] {
  return organizer.orderedGroups(list.server(server)?.groups.keys() ?? []);
}

// Only the selection resulting from this POST gets an optimistic first row.
// The controller then reconciles it like any other outgoing message.
type FirstMessage = Omit<Outgoing, 'id'>;
const firstMessages = new WeakMap<SessionRef, FirstMessage>();
export function takeFirstMessage(ref: SessionRef): FirstMessage | undefined {
  const first = firstMessages.get(ref);
  firstMessages.delete(ref);
  return first;
}

// A failed background request must not replace a different draft or steal focus.
// Offer it again on the next plain ⌘N, with its original target and attachments.
const failedStarts: NewSessionModel[] = [];

/** The screen's state; one per draft (the view is keyed on its serial). */
export class NewSessionModel {
  readonly target = signal<StartTarget | null>(null);
  // Opt in per conversation. Never save a paid speed preference into a project.
  readonly fastMode = signal(false);
  readonly config = signal<StartConfig>(emptyConfig());
  readonly git = signal<GitInfo | null>(null);
  readonly parent = signal<SessionRef | undefined>(undefined);
  readonly group = signal('');
  readonly pending = signal<FirstMessage | null>(null);
  readonly creating = computed(() => !!this.pending.value);
  readonly error = signal<string | null>(null);
  readonly picking = signal(false);
  /** The directory browser: on which server, from where, and what a choice does. */
  readonly browsing = signal<{ server: string; initial: string; onPick: (path: string) => void } | null>(null);
  readonly editing = signal<{ project: Project; isNew: boolean } | null>(null);
  /** Agent settings as a sheet, for this server. */
  readonly agentSheet = signal<string | null>(null);
  readonly buffer = new ComposerBuffer();
  readonly attachments = new Attachments(drafts.images(NEW_SESSION), (l) => {
    if (!this.creating.peek()) drafts.setImages(NEW_SESSION, l);
  });
  readonly hud = new StepHud();
  readonly steps: SettingSteps;
  /** Groups on the target's server, read when the server changes (not on every session update). */
  readonly groups = signal<string[]>([]);
  private gitSerial = 0;

  readonly conn = computed<ServerState | undefined>(() => {
    const t = this.target.value;
    const all = servers.value;
    return (t && all.find((s) => s.view.id === t.server)) || all[0];
  });
  readonly agent = computed<AgentId>(() => providerOf(this.config.value));
  readonly scoped = computed<ScopedInfo>(() => scoped(this.conn.value?.info, this.agent.value));
  readonly levels = computed(() => levelsFor(this.scoped.value, this.config.value.model));
  readonly folder = computed(() => this.target.value?.folder ?? '');
  readonly project = computed(() => {
    void projects.version.value;
    return projects.project(this.target.value?.project);
  });
  readonly parentSummary = computed(() => {
    const p = this.parent.value;
    if (!p || p.server !== this.target.value?.server) return undefined;
    return summaryOf(p.server, p.session);
  });
  readonly online = computed(() => this.conn.value?.status.kind === 'online');
  readonly canSend: Signal<boolean>;

  constructor() {
    this.steps = new SettingSteps({
      effort: () => this.config.value.effort,
      appliedEffort: () => undefined,
      model: () => this.config.value.model,
      levels: () => this.levels.value,
      models: () => this.scoped.value.models,
      apply: (u) => {
        if (u.model !== undefined) this.setModel(u.model);
        if (u.effort !== undefined) this.config.value = { ...this.config.peek(), effort: u.effort };
      },
    });
    this.canSend = computed(() => canSendRule({
      hasText: this.buffer.hasVisibleText.value,
      images: this.attachments.list.value.length,
      creating: this.creating.value,
      folder: this.folder.value,
      online: this.online.value && this.conn.value?.view.id === this.target.value?.server,
      canStart: !!this.conn.value?.info && canStart(this.conn.value.info, this.agent.value),
    }));
  }

  /** NewSessionView.setUp: where the screen starts. */
  setUp(draft: NewSessionDraft): void {
    const scope = list.serverScope;
    const ids = scope ? [scope] : servers.peek().map((s) => s.view.id);
    const place = startingPlace(draft, {
      servers: ids,
      session: (server, id) => summaryOf(server, id),
      lastTarget: projects.lastTarget,
      project: (id) => projects.project(id),
      projectAt: (server, folder) => projects.projectAt(server, folder),
      projectsOn: (server) => projects.projectsOn(server),
      config: (t) => projects.config(t),
      latestFolder: (server) => latestFolder(sessionsOf(server), (s) => isViewOnly(server, s)),
    });
    this.parent.value = place.parent;
    this.group.value = place.group;
    if (place.target) this.setTarget(place.target, place.config);
    else if (scope) this.setTarget({ server: scope, folder: '' }, emptyConfig());
    else this.readGroups();
  }

  setTarget(t: StartTarget, c: StartConfig): void {
    const old = this.target.peek();
    this.fastMode.value = false;
    this.target.value = t;
    this.config.value = c;
    if (old?.server !== t.server) this.readGroups();
    // A child starts in its parent's folder; that isn't a place picked.
    if (t.folder && !this.parent.peek()) projects.rememberPlace(t);
    if (old?.server !== t.server || old?.folder !== t.folder) void this.loadGit();
  }

  choose(p: Project): void {
    const r = chooseRule(p);
    this.setTarget(r.target, r.config);
  }

  pickFolder(server: string, path: string): void {
    const r = pickFolderRule(projects, server, path);
    this.setTarget(r.target, r.config);
  }

  /** Another server: nothing is carried over. */
  switchServer(id: string): void {
    if (id === this.conn.peek()?.view.id) return;
    this.parent.value = undefined;
    this.group.value = '';
    this.error.value = null;
    this.setTarget({ server: id, folder: '' }, emptyConfig());
    this.git.value = null;
  }

  private readGroups(): void {
    const s = this.conn.peek()?.view.id;
    this.groups.value = s ? groupsOn(s) : [];
  }

  private async loadGit(): Promise<void> {
    const serial = ++this.gitSerial;
    const server = this.conn.peek()?.view.id;
    const folder = this.folder.peek();
    this.git.value = null;
    if (!server || !folder) return;
    let info: GitInfo | null = null;
    try {
      info = await net.call.gitInfo(server, folder);
    } catch {}
    if (serial === this.gitSerial) this.git.value = info;
  }

  setModel(model: string): void {
    if (!supportsFast(this.scoped.peek(), model)) this.fastMode.value = false;
    this.config.value = withModel(this.config.peek(), model, this.scoped.peek());
  }

  selectAgent(kind: AgentId): void {
    if (this.agent.peek() !== kind) this.fastMode.value = false;
    this.config.value = selectAgent(this.config.peek(), kind);
  }

  stepEffort(d: number): void {
    const levels = this.levels.peek();
    const next = stepEffortLevel(levels, this.config.peek().effort, d);
    this.config.value = { ...this.config.peek(), effort: next };
    this.hud.show({ effort: next });
  }

  stepModel(d: number): void {
    const m = this.steps.stepModel(d, 0);
    if (m !== undefined) this.hud.show({ model: m });
  }

  /** A new project: from the composer's folder when it is on that server. */
  newProject(server?: string): void {
    const t = this.target.peek();
    const s = server ?? t?.server ?? servers.peek()[0]?.view.id;
    if (!s) return;
    const keep = server === undefined || server === t?.server;
    const folder = this.folder.peek();
    const p = newProject(keep && folder ? defaultName(folder) : '', s, keep ? folder : '');
    this.editing.value = { project: withStartConfig(p, this.config.peek()), isNew: true };
  }

  saveProject(p: Project, isNew: boolean): void {
    projects.save(p);
    // Editing the open project's defaults applies them here too.
    if (isNew || this.target.peek()?.project === p.id) this.choose(p);
  }

  deleteProject(id: string): void {
    projects.delete(id);
    const t = this.target.peek();
    if (t?.project === id) this.target.value = { server: t.server, folder: t.folder };
  }

  /** "Open Folder…": the server picked in the list, else the composer's; a folder on another server can't start from this one's path. */
  browse(server?: string): void {
    const t = this.target.peek();
    const conn = (server && servers.peek().find((s) => s.view.id === server)) || this.conn.peek();
    if (!conn) return;
    const same = server === undefined || server === t?.server;
    const folder = this.folder.peek();
    this.browsing.value = { server: conn.view.id, initial: same && folder ? folder : '~', onPick: (path) => this.pickFolder(conn.view.id, path) };
  }

  async create(): Promise<void> {
    const conn = this.conn.peek();
    const target = this.target.peek();
    if (!this.canSend.peek() || !conn || !target) return;
    const owner = activeDraft.peek();
    this.error.value = null;
    const config = this.config.peek();
    const git = this.git.peek();
    const used = usedConfig(config, git);
    const project = this.project.peek();
    const sentText = this.buffer.text;
    const sentImages = this.attachments.list.peek();
    const group = this.group.peek();
    const req = createRequest({
      config, target, git, text: sentText, mode: effectiveMode(config, this.scoped.peek()), parentId: this.parentSummary.peek()?.id, group,
      env: project ? envDictionary(project.env) : {}, images: sentImages.map(toWire),
    });
    if (this.fastMode.peek() && supportsFast(this.scoped.peek(), req.model)) req.fastMode = true;
    const first = {
      text: [...sentImages.filter((a) => a.name).map((a) => `📎 ${a.name}`), sentText.trim()].filter(Boolean).join('\n\n'),
      images: sentImages.filter(hasThumbnail),
      sent: false,
    };
    this.pending.value = first;
    // Release the shared ⌘N draft. Further edits belong to this request until
    // a real session id exists, even if another draft is opened in the meantime.
    drafts.setText(NEW_SESSION, '');
    drafts.setImages(NEW_SESSION, []);
    this.buffer.replace('');
    this.attachments.clear();
    let s;
    try {
      s = await net.call.createSession(conn.view.id, req);
    } catch (err) {
      this.error.value = (err as Error).message;
      this.buffer.replace([sentText, this.buffer.text].filter(Boolean).join('\n'));
      this.attachments.set([...sentImages, ...this.attachments.list.peek()]);
      if (activeDraft.peek() === owner) {
        drafts.setImages(NEW_SESSION, this.attachments.list.peek());
      } else {
        this.buffer.untrack();
        failedStarts.push(this);
      }
      this.pending.value = null;
      return;
    }
    if (group) organizer.addGroup(group);
    projects.remember(target, used);
    const key = draftKey(conn.view.id, s.id);
    if (this.buffer.text) drafts.setText(key, this.buffer.text);
    if (this.attachments.list.peek().length) drafts.setImages(key, this.attachments.list.peek());
    upsertSummary(conn.view.id, s);
    if (activeDraft.peek() === owner) {
      const ref = { server: conn.view.id, session: s.id };
      firstMessages.set(ref, { ...first, sent: true });
      select(ref);
    }
  }
}

/** The screen open now (tests read it). */
export let currentNewSession: NewSessionModel | null = null;

export function NewSessionView({ draft }: { draft: NewSessionDraft }) {
  const m = useMemo(() => {
    const blank = !draft.parent && !draft.template && !draft.folder && !draft.group;
    if (blank && failedStarts.length) currentNewSession?.buffer.flush();
    if (blank && failedStarts.length && !drafts.text(NEW_SESSION) && !drafts.images(NEW_SESSION).length) {
      const retry = failedStarts.shift()!;
      drafts.setText(NEW_SESSION, retry.buffer.text);
      drafts.setImages(NEW_SESSION, retry.attachments.list.peek());
      return retry;
    }
    return new NewSessionModel();
  }, []);
  const projectBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    currentNewSession = m;
    if (!m.target.peek()) void projects.load().then(() => m.setUp(draft));
    return () => {
      if (currentNewSession === m) currentNewSession = null;
    };
  }, []);

  // Unsent text survives leaving this screen and restarts.
  useEffect(() => {
    let live = true;
    const b = m.buffer;
    void drafts.load().then(() => {
      if (!live) return;
      const saved = drafts.text(NEW_SESSION);
      if (saved && b.isEmpty.peek()) b.replace(saved);
      b.track(drafts, (t) => {
        if (!m.creating.peek()) drafts.setText(NEW_SESSION, t);
      });
    });
    return () => {
      live = false;
      b.untrack();
    };
  }, []);

  // The window's title.
  const child = !!m.parent.value;
  useEffect(() => {
    document.title = child ? tr('New Child Session') : tr('New Session');
  }, [child]);
  useEffect(() => () => void (document.title = 'Binary'), []);

  // The step actions this screen owns while it shows.
  useEffect(() => {
    if (m.creating.value) return;
    const offs = [
      registerAction('lowerEffort', { run: () => m.stepEffort(-1), enabled: () => m.levels.value.length > 0 }),
      registerAction('raiseEffort', { run: () => m.stepEffort(1), enabled: () => m.levels.value.length > 0 }),
      registerAction('previousModel', { run: () => m.stepModel(-1) }),
      registerAction('nextModel', { run: () => m.stepModel(1) }),
    ];
    return () => offs.forEach((f) => f());
  }, [m.creating.value]);

  // ⌥⌘1…9 pick starred projects (across servers), ⌥⌘0 adds one; the open list answers its own.
  useEffect(() => {
    const mac = document.documentElement.dataset.platform === 'darwin';
    const onKey = (e: KeyboardEvent) => {
      if (m.creating.peek() || e.defaultPrevented || e.isComposing || hasLayer() || !e.altKey || e.shiftKey || !(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return;
      const d = /^Digit(\d)$/.exec(e.code)?.[1];
      if (d === undefined) return;
      e.preventDefault();
      if (d === '0') return m.newProject();
      const p = projects.favorites[Number(d) - 1];
      if (p) m.choose(p);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const first = m.pending.value;
  const drop = useDrop(m);
  const conn = m.conn.value;

  return (
    <div class="new-session" {...drop.handlers}>
      <header class="toolbar drag">
        <div class="heading">
          <div class="title">{child ? tr('New Child Session') : tr('New Session')}</div>
          {conn && <div class="sub">{displayName(conn)}</div>}
        </div>
      </header>
      {first ? (
        <div class="transcript ns-pending">
          <div class="column">
            <div class="row user">
              {!!first.images?.length && <div class="strip">{first.images.map((image) => (
                <button type="button" key={image.id} class="pending-image" aria-label={tr('Click to enlarge')} onClick={() => void showPendingImage(image)}>
                  <img src={image.thumb} alt="" />
                </button>
              ))}</div>}
              {first.text && <div class="bubble"><div class="utext">{first.text}</div></div>}
            </div>
            <span class="activity" role="status"><span class="atext shimmer">{tr('Preparing {0}', agentName(m.agent.value))}…</span></span>
          </div>
        </div>
      ) : <div class="ns-scroll"><Header m={m} /></div>}
      <Composer m={m} focusKey={draft.serial} projectBtn={projectBtn} />
      <Popover anchor={projectBtn.current} open={m.picking.value && !!conn} onClose={() => (m.picking.value = false)} width={400} tallest={560} align="start" class="pk-pop">
        {conn && (
          <ProjectPicker
            server={conn.view.id}
            current={m.target.value}
            onPick={(t) => {
              m.picking.value = false;
              const p = projects.project(t.project);
              if (p) m.choose(p);
              else m.pickFolder(t.server, t.folder);
            }}
            onNew={(server) => {
              m.picking.value = false;
              m.newProject(server);
            }}
            onEdit={(p) => {
              m.picking.value = false;
              m.editing.value = { project: p, isNew: false };
            }}
            onEditFolder={(server, path) => {
              m.picking.value = false;
              m.editing.value = { project: projects.draft(server, path), isNew: true };
            }}
            onBrowse={(server) => {
              m.picking.value = false;
              m.browse(server);
            }}
          />
        )}
      </Popover>
      {m.browsing.value && (
        <DirectoryBrowser server={m.browsing.value.server} initial={m.browsing.value.initial} onPick={m.browsing.value.onPick} onClose={() => (m.browsing.value = null)} />
      )}
      {m.editing.value && (
        <ProjectEditor
          key={m.editing.value.project.id}
          draft={m.editing.value.project}
          isNew={m.editing.value.isNew}
          onSave={(p) => m.saveProject(p, m.editing.peek()!.isNew)}
          onDelete={m.editing.value.isNew ? undefined : () => m.deleteProject(m.editing.peek()!.project.id)}
          onClose={() => (m.editing.value = null)}
        />
      )}
      {m.agentSheet.value && <AgentSettingsSheet initial={m.agentSheet.value} onClose={() => (m.agentSheet.value = null)} />}
      {drop.over && (
        <div class="drop-overlay continuous">
          <span><Icon name="doc.on.doc" />{tr('Drop files to attach')}</span>
        </div>
      )}
    </div>
  );
}

function Header({ m }: { m: NewSessionModel }) {
  const conn = m.conn.value;
  const folder = m.folder.value;
  const project = m.project.value;
  const parent = m.parentSummary.value;
  const hasParent = !!m.parent.value;
  const home = conn?.info?.home;
  const mac = document.documentElement.dataset.platform === 'darwin';
  return (
    <div class="ns-header">
      <IconTile icon={hasParent ? 'plus.bubble' : 'square.and.pencil'} tint="focus" size={46} />
      <div class="ns-title">{project?.name ?? (folder ? defaultName(folder) : tr('New Session'))}</div>
      {folder && <div class="ns-path" title={folder}>{'\u200e' + tildePath(folder, home) + '\u200e'}</div>}
      {conn && (conn.info?.agents !== undefined || m.agent.value !== 'claude') && !hasParent && (
        <AgentPicker conn={conn} config={m.config.value} disabled={m.creating.value} onSelect={(k) => m.selectAgent(k)} onSettings={() => (m.agentSheet.value = conn.view.id)} />
      )}
      {parent && (
        <span class="ns-chip" title={tr('Start an independent session instead')}>
          <Icon name="arrow.turn.down.right" />
          <span class="ns-chip-text">{tr('Child of {0}', parent.title)}</span>
          <IconButton icon="xmark" size={18} iconSize={10} help={tr('Start an independent session instead')} onClick={() => (m.parent.value = undefined)} />
        </span>
      )}
      {conn?.status.kind === 'offline' && (
        <div class="ns-offline"><Icon name="wifi.slash" />{tr('Server offline: {0}', conn.status.message)}</div>
      )}
      {!hasParent && (
        <div class="ns-hint" aria-hidden="true">
          <span class="ns-hint-key">{mac ? '⌥⌘0' : 'Ctrl+Alt+0'}</span>
          <span>{tr('New Project')}</span>
        </div>
      )}
    </div>
  );
}

function Composer({ m, focusKey, projectBtn }: { m: NewSessionModel; focusKey: number; projectBtn: { current: HTMLButtonElement | null } }) {
  const conn = m.conn.value;
  const config = m.config.value;
  const agent = m.agent.value;
  const folder = m.folder.value;
  const info = m.scoped.value;
  const server = conn?.view.id;
  const slash = useMemo(() => (agent === 'claude' && server
    ? { key: `${server} ${folder}`, load: () => net.call.commands(server, folder ? { cwd: folder } : {}), inSession: false }
    : undefined), [agent, server, folder]);
  const placeholder = folder ? tr('Message {0}…', agentName(agent)) : tr('Choose a project below first…');
  const model: ControlsModel = {
    agent, info, mode: effectiveMode(config, info),
    setMode: (permissionMode) => (m.config.value = { ...m.config.peek(), permissionMode }),
    setModel: (v) => m.setModel(v),
    fastMode: m.fastMode.value,
    setFastMode: enabled => (m.fastMode.value = enabled),
    steps: m.steps,
    levels: m.levels.value,
    live: false,
  };
  const error = m.error.value;
  return (
    <div class="composer ns-composer">
      {error && (
        <div class="composer-banner error ns-error">
          <Icon name="xmark.octagon" />
          <span>{error}</span>
        </div>
      )}
      <AttachmentStrip attachments={m.attachments} />
      <MessageBox
        buffer={m.buffer}
        attachments={m.attachments}
        placeholder={placeholder}
        sendHelp={tr('Start the session (↩)')}
        canSend={m.canSend}
        onSubmit={() => void m.create()}
        slash={slash}
        focusKey={focusKey}
        focusDelay={150}
      />
      <div inert={m.creating.value}>
        <ControlsBar m={model} leading={<Leading m={m} projectBtn={projectBtn} />} />
      </div>
      <StepHudView hud={m.hud} levels={m.levels.value} info={info} />
    </div>
  );
}

function Leading({ m, projectBtn }: { m: NewSessionModel; projectBtn: { current: HTMLButtonElement | null } }) {
  const conn = m.conn.value;
  const config = m.config.value;
  const git = m.git.value;
  const project = m.project.value;
  const folder = m.folder.value;
  const group = m.group.value;
  const groups = m.groups.value;
  const all = servers.value;
  const hidden = hiddenServers.value;
  const dirty = switchesDirtyFolder(config, git);
  const base = branchBase(config, git);
  return (
    <>
      <ControlLabel icon="server.rack" text={conn ? displayName(conn) : tr('Server')} help={tr('Server')} class="ns-server"
        onClick={async (e) => {
          const id = await showMenu(serverMenuItems(all.map((s) => ({ id: s.view.id, name: displayName(s) })), hidden, conn?.view.id), e.currentTarget as HTMLElement);
          if (id) m.switchServer(id);
        }} />
      <button ref={projectBtn} type="button" class="ctl-label continuous ns-project" disabled={!conn} title={tr('Project (⌥⌘1…9 for starred ones)')}
        onClick={() => (m.picking.value = !m.picking.peek())}>
        <Icon name={config.worktree ? 'square.stack.3d.up' : project ? 'folder.fill' : 'folder'} class="ctl-icon" />
        <span class="ctl-text"><span class="ctl-value">{project?.name ?? (folder ? defaultName(folder) : tr('Choose a project…'))}</span></span>
      </button>
      {git?.isRepo && (
        <ControlLabel icon={config.worktree ? 'square.stack.3d.up' : 'arrow.triangle.branch'} text={config.worktree ? `worktree · ${base}` : base}
          tint={dirty ? 'var(--warning)' : undefined} help={branchHelp(config, git)} class="ns-branch"
          onClick={async (e) => {
            const id = await showMenu(branchMenuItems(config, git), e.currentTarget as HTMLElement);
            if (id) m.config.value = applyBranchItem(m.config.peek(), id);
          }} />
      )}
      {(group || groups.length > 0) && (
        <ControlLabel icon="tag" text={group || tr('No Group')} help={tr('Group')} class="ns-group"
          onClick={async (e) => {
            const id = await showMenu(groupMenuItems(groups, group), e.currentTarget as HTMLElement);
            if (id !== null) m.group.value = id === NO_GROUP ? '' : id;
          }} />
      )}
    </>
  );
}

/** Files dropped anywhere on the screen attach to the message. */
function useDrop(m: NewSessionModel) {
  const over = useMemo(() => signal(false), []);
  const depth = useRef(0);
  const accepts = (e: DragEvent) => {
    const dt = e.dataTransfer;
    return !!dt && ([...dt.types].includes('Files') || [...dt.items].some((i) => i.kind === 'file'));
  };
  return {
    over: over.value,
    handlers: {
      onDragEnter: (e: DragEvent) => {
        if (!accepts(e)) return;
        e.preventDefault();
        depth.current++;
        over.value = true;
      },
      onDragOver: (e: DragEvent) => {
        if (!accepts(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      },
      onDragLeave: () => {
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) over.value = false;
      },
      onDrop: (e: DragEvent) => {
        depth.current = 0;
        over.value = false;
        if (!accepts(e)) return;
        e.preventDefault();
        void m.attachments.drop(e.dataTransfer!);
      },
    },
  };
}
