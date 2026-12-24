// The inspector column (Views/SessionInspector.swift): where a session runs,
// how it is organized, what it has used, and the sessions and subagents it
// started; for a subagent, its own metadata. A column to the right of the
// detail with a draggable divider, shown with the setting on, no new session
// being set up and a session open.
//
// Performance: every card reads the one `inspected` summary signal through
// per-row computeds, so a summary update re-renders only the rows whose
// value changed; nothing here reads the transcript, so scrolling and
// streaming never reach it. Cards that remount on a session switch read
// their saved fold state by section.

import { computed, signal, useComputed, useSignal, useSignalEffect, type ReadonlySignal } from '@preact/signals';
import { useRef } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { AgentId, SessionState, Summary } from '../../shared/wire.ts';
import { holdOf, modelSetting, nativeId, provider, scoped, settingText, statusText, effortSetting } from '../composer/format.ts';
import { appearance, theme } from '../state/appearance.ts';
import { draft, newSession, select, selection } from '../state/navigation.ts';
import { groupOf } from '../state/session-list.ts';
import { isViewOnly, list, listVersion, net, organizer, servers, summaryOf } from '../state/servers.ts';
import { loadSubagents, subagentsOf, supportsSubagents } from '../state/subagents.ts';
import { isLocal, setArchived, setGroup, setPinned } from '../sidebar/controller.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { cost, model as modelName, path, relative, mode as modeText } from '../ui/format.ts';
import { Button, Icon, IconButton, MenuButton, prompt, type MenuItemSpec } from '../ui/kit.ts';
import { hasBackgroundWork, statusPillHtml, status as rawStatus, shownState } from '../ui/status.ts';
import {
  activityText, agentDetail, agentMessages, agentRuns, agentTitle, branchText, canStopTask, createdText, errorText, hasOutput, heldByText, heldFooter, idleLine,
  inspectorShown, inspectorWidth, INSPECTOR_MAX, INSPECTOR_MIN, locationText, messagesText, orderChildren, orderHeldTasks, orderTasks, pidText, processMode,
  runningText, shortId, showsIdleLine, sourceText, stopProcessHelp, subtasks, swarmName, swarmText, swarmWarning, taskDetail, taskIcon, taskKind, worktreeText,
} from './model.ts';
import { ActionRow, BackgroundTaskRow, ContextRow, CopyButton, InfoRow, InspectorCard, TaskRow, ToggleRow } from './pieces.tsx';
import { githubReferences } from './slots.ts';
import { counted } from './renders.ts';
import { openTaskOutput, TaskOutputHost } from './task-output.tsx';
import { shownSubagent } from './subagent-view.tsx';
import { percentText } from './usage-model.ts';

// ---- state shared by the cards ----------------------------------------------------------------

/** The open session's summary (a subagent's parent while one is shown); undefined once it is gone. */
export const inspected = computed<Summary | undefined>(() => {
  void listVersion.value;
  const r = selection.value;
  return r ? summaryOf(r.server, r.session) : undefined;
});

const sessionKey = computed(() => {
  const r = selection.value;
  return r ? r.server + '\n' + r.session : '';
});

/** Workers can wake or park without changing the count or the parent's turn. */
const subagentKey = computed(() => {
  const s = inspected.value;
  if (!s?.subagentCount && !s?.swarm) return '';
  return JSON.stringify([sessionKey.value, s.subagentCount, s.swarm, s.agent === 'agy' && s.live, serverOf.value?.status.kind]);
});

const serverOf = computed(() => {
  const r = selection.value;
  return r ? servers.value.find((s) => s.view.id === r.server) : undefined;
});

/** Bumped when pinned, archived or the groups change (the organizer is not a signal). */
const orgVersion = signal(0);
let orgListening = false;

/** An error from a stop or a group change; cleared when another session shows. */
const notice = signal<string | null>(null);
/** The whole subagent list is open (else only the latest few). */
const showAllAgents = signal(false);
/** Tasks whose Stop was pressed: a spinner until their row goes. */
const stopping = signal<ReadonlySet<string>>(new Set());

/** The dragged width (Swift @AppStorage inspectorWidth; 0 until the divider is first moved). */
export const savedWidth = signal(typeof localStorage !== 'undefined' ? Number(localStorage.getItem('inspectorWidth')) || 0 : 0);

export const inspectorVisible = computed(() => inspectorShown(appearance.value.inspector, draft.value, selection.value));


const ref = () => selection.peek();

/** A value of the inspected summary, as a signal. */
function useField<T>(pick: (s: Summary) => T | undefined): ReadonlySignal<T | undefined> {
  return useComputed(() => {
    const s = inspected.value;
    return s ? pick(s) : undefined;
  });
}

/** A computed that keeps its last value while a new one is equal as JSON (arrays and objects of the summary). */
function useStable<T>(f: () => T): ReadonlySignal<T> {
  const prev = useRef<{ v: T; k: string } | null>(null);
  return useComputed(() => {
    const v = f();
    const k = JSON.stringify(v) ?? '';
    if (prev.current && prev.current.k === k) return prev.current.v;
    prev.current = { v, k };
    return v;
  });
}

// ---- the column -------------------------------------------------------------------------------

/** The column and its divider, plus the task output sheet (which also opens from the transcript). Mounted once in the window. */
export function InspectorColumn() {
  if (!orgListening) {
    orgListening = true;
    organizer.listen(() => orgVersion.value++);
  }
  // A new session in the panel: its notice and the open subagent list don't carry over.
  useSignalEffect(() => {
    void sessionKey.value;
    notice.value = null;
    showAllAgents.value = false;
  });
  return (
    <>
      {inspectorVisible.value && <Column />}
      <TaskOutputHost />
    </>
  );
}

function Column() {
  const width = inspectorWidth(savedWidth.value, theme.value.scale);
  const agent = useComputed(() => !!selection.value?.agent);
  const drag = (e: PointerEvent) => {
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const at = (x: number) => Math.round(Math.max(INSPECTOR_MIN, Math.min(INSPECTOR_MAX, window.innerWidth - x)));
    const move = (ev: PointerEvent) => (savedWidth.value = at(ev.clientX));
    const up = (ev: PointerEvent) => {
      el.releasePointerCapture(ev.pointerId);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      savedWidth.value = at(ev.clientX);
      localStorage.setItem('inspectorWidth', String(savedWidth.value));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  };
  return (
    <>
      <div class="divider inspector-divider" onPointerDown={drag} />
      <aside class="inspector" style={{ width: width + 'px' }} aria-label={tr('Session Info')}>
        <div class="inspector-bar drag">{!agent.value && <PillRow />}</div>
        <div class="inspector-scroll">{agent.value ? <SubagentInspector /> : <SessionInspector />}</div>
      </aside>
    </>
  );
}

// ---- the session inspector --------------------------------------------------------------------

function SessionInspector() {
  const exists = useComputed(() => !!inspected.value);
  if (!exists.value) return <div class="inspector-gone">{tr('This session is no longer on the server.')}</div>;
  return (
    <>
      <ErrorLine />
      <NoticeLine />
      <ProcessCard />
      <SubtasksCard />
      <GitHubSlot />
      <SessionCard />
      <UsageCard />
      <OrganizeCard />
    </>
  );
}

/** The GitHub references card of the other package, when it is provided. */
function GitHubSlot({ agent }: { agent?: string }) {
  const Card = githubReferences.value;
  const r = selection.value;
  if (!Card || !r) return null;
  return <Card server={r.server} session={r.session} agent={agent} />;
}

function SessionCard() {
  counted('session');
  const home = useComputed(() => serverOf.value?.info?.home);
  const location = useStable(() => {
    const s = inspected.value;
    const r = selection.value;
    return s && r ? locationText(s, isViewOnly(r.server, s)) : undefined;
  });
  const held = useStable(() => (inspected.value ? heldByText(inspected.value) : undefined));
  const worktree = useStable(() => {
    const s = inspected.value;
    return s && s.worktree !== s.cwd ? worktreeText(s, home.value) : undefined;
  });
  const branch = useField(branchText);
  return (
    <InspectorCard section="session" title={tr('Session')} trailing={branch}>
      <InfoRow icon={useComputed(() => held.value?.icon ?? 'app.dashed')} label={tr('Held by')} value={useComputed(() => held.value?.text)} />
      <InfoRow icon={useComputed(() => location.value?.icon ?? 'network')} label={tr('Location')} value={useComputed(() => location.value?.text)} />
      <InfoRow icon="square.stack.3d.up" label="Worktree" value={useComputed(() => worktree.value?.value)} mono scrollable help={useComputed(() => worktree.value?.help)} />
      <InfoRow icon="folder" label={tr('Directory')} value={useField((s) => path(s.cwd, null, home.value))} mono scrollable help={useField((s) => s.cwd)}
        trailing={<DirectoryButtons />} />
      <InfoRow icon="arrow.triangle.branch" label={tr('Branch')} value={branch} mono />
      <InfoRow icon="number" label="ID" value={useField(shortId)} mono help={useField(nativeId)}
        trailing={<CopyButton help={tr('Copy session ID')} text={() => (inspected.peek() ? nativeId(inspected.peek()!) : '')} />} />
      <InfoRow icon="app.connected.to.app.below.fill" label={tr('Source')} value={useField(s => holdOf(s) ? undefined : sourceText(s))} />
    </InspectorCard>
  );
}

/** A single status and activity line, independent of the folded sections. */
function PillRow() {
  counted('pill');
  const pill = useField((s) => statusPillHtml({ state: shownState(s), live: s.live, holder: holdOf(s)?.holder, background: hasBackgroundWork(s), text: statusText(s) }));
  // The server's summary has no pid today; the row shows if it ever sends one.
  const pid = useField((s) => pidText(s));
  const activity = useField(s => s.activity !== statusText(s) ? activityText(s) : undefined);
  const idle = useField(s => s.live && showsIdleLine(s) ? idleLine(s) : undefined);
  if (!pill.value) return null;
  return (
    <div class="ipill no-drag" title={activity.value || idle.value}>
      <span class="ipill-status" dangerouslySetInnerHTML={{ __html: pill.value }} />
      {activity.value && <span class="iactivity">{activity.value}</span>}
      {pid.value && <span class="ipid">{pid.value}</span>}
    </div>
  );
}

function ErrorLine() {
  const e = useField(errorText);
  return e.value ? <div class="ierror">{e.value}</div> : null;
}

function DirectoryButtons() {
  const local = useComputed(() => {
    const r = selection.value;
    void servers.value;
    return !!r && isLocal(r.server);
  });
  const cwd = () => inspected.peek()?.cwd ?? '';
  return (
    <>
      <CopyButton help={tr('Copy path')} text={cwd} />
      {local.value && hasBridge() && <IconButton icon="arrow.up.forward.app" size={20} help={tr('Show in Finder')} onClick={() => void bridge().showInFolder(cwd())} />}
    </>
  );
}

// ---- Process ------------------------------------------------------------------------------------

function ProcessCard() {
  const mode = useField(processMode);
  if (!mode.value) return null;
  return mode.value === 'process' ? <LiveProcessCard /> : <HeldTasksCard />;
}

function LiveProcessCard() {
  counted('process');
  const trailing = useField(runningText);
  const tasks = useStable(() => orderTasks(inspected.value?.tasks ?? []));
  const help = useField(stopProcessHelp);
  const swarm = useField(s => {
    const r = selection.value;
    return swarmText(s, r && s.agent === 'agy' && !s.swarm ? subagentsOf(r.server, r.session) : undefined);
  });
  const warning = useField(swarmWarning);
  // The title menu can stop a process even when it has no background work.
  if (!tasks.value.length && !swarm.value && !warning.value) return null;
  return (
    <InspectorCard section="process" title={tr('Process')} trailing={trailing}>
      {swarm.value && <div class="inote iswarm" style={{ overflowWrap: 'anywhere' }}><strong>Swarm</strong> · {swarm.value}</div>}
      {warning.value && <div class="ierror">{warning.value}</div>}
      <TaskList tasks={tasks} held={false} />
      <Button kind="secondary" compact icon="stop.circle" class="istop" help={help.value} onClick={() => {
        const r = ref();
        if (r) void net.call.stop(r.server, r.session).catch(() => {});
      }}>{tr('Stop Process')}</Button>
    </InspectorCard>
  );
}

function HeldTasksCard() {
  counted('process');
  const tasks = useStable(() => orderHeldTasks(inspected.value?.tasks ?? []));
  const trailing = useComputed(() => tr('{0} running', tasks.value.length));
  const footer = useField(heldFooter);
  return (
    <InspectorCard section="process" title={tr('Process')} trailing={trailing}>
      <TaskList tasks={tasks} held />
      {footer.value && <div class="inote">{footer.value}</div>}
    </InspectorCard>
  );
}

function TaskList({ tasks, held }: { tasks: ReadonlySignal<NonNullable<Summary['tasks']>>; held: boolean }) {
  const agent = useField((s) => provider(s));
  const kind: AgentId = agent.value ?? 'claude';
  const ids = new Set(tasks.value.map((t) => t.id));
  // A stopped task's row went: forget its spinner.
  if ([...stopping.peek()].some((id) => !ids.has(id))) queueMicrotask(() => (stopping.value = new Set([...stopping.peek()].filter((id) => ids.has(id)))));
  return (
    <>
      {tasks.value.map((t) => (
        <BackgroundTaskRow key={t.id} icon={taskIcon(t.type)} ambient={!!t.ambient} title={t.description || taskKind(t)} help={t.description} detail={taskDetail(t)}
          stopping={stopping.value.has(t.id)}
          onOutput={hasOutput(t, kind) ? () => {
            const r = ref();
            if (r) openTaskOutput({ server: r.server, session: r.session, task: t.id, title: t.description });
          } : undefined}
          onStop={!held && canStopTask(kind) ? () => {
            const r = ref();
            if (!r) return;
            stopping.value = new Set([...stopping.peek(), t.id]);
            net.call.stopTask(r.server, r.session, t.id).catch((err: Error) => {
              notice.value = err.message;
              const s = new Set(stopping.peek());
              s.delete(t.id);
              stopping.value = s;
            });
          } : undefined} />
      ))}
    </>
  );
}

function NoticeLine() {
  return notice.value ? <div class="ierror">{notice.value}</div> : null;
}

// ---- Organize -----------------------------------------------------------------------------------

async function changeGroup(g: string): Promise<void> {
  const r = ref();
  if (!r) return;
  notice.value = null;
  if (g) organizer.addGroup(g);
  try {
    await setGroup(r.server, [r.session], g);
  } catch (err) {
    notice.value = (err as Error).message;
  }
}

function OrganizeCard() {
  counted('organize');
  const group = useField(groupOf);
  const pinned = useComputed(() => {
    void orgVersion.value;
    const r = selection.value;
    return !!r && organizer.isPinned(r.server, r.session);
  });
  const archived = useComputed(() => {
    void orgVersion.value;
    const r = selection.value;
    return !!r && organizer.isArchived(r.server, r.session);
  });
  const items = (): MenuItemSpec[] => {
    const cur = group.peek();
    const groups = organizer.orderedGroups(list.groupsInUse());
    return [
      ...groups.map((g) => ({ id: 'g:' + g, label: g, checked: cur === g })),
      ...(groups.length ? [{ type: 'separator' as const }] : []),
      { id: 'new', label: tr('New Group…') },
      ...(cur ? [{ id: 'remove', label: tr('Remove from Group') }] : []),
    ];
  };
  const pick = async (id: string) => {
    if (id.startsWith('g:')) return void changeGroup(id.slice(2));
    if (id === 'remove') return void changeGroup('');
    if (id === 'new') {
      const g = (await prompt({ title: tr('New Group'), placeholder: tr('Group name'), confirm: tr('Create') }))?.trim();
      if (g) void changeGroup(g);
    }
  };
  const refs = () => {
    const r = ref();
    return r ? [{ server: r.server, session: r.session }] : [];
  };
  return (
    <InspectorCard section="organize" title={tr('Organize')} trailing={group}>
      <div class="igroup">
        <span class="itoggle-label"><Icon name="folder" />{tr('Group')}</span>
        <span class="irow-spacer" />
        <MenuButton items={items} onPick={(id) => void pick(id)} class={group.value ? 'igroup-btn tagged' : 'igroup-btn'}>{group.value ?? tr('None')}</MenuButton>
      </div>
      <ToggleRow icon="pin" label={tr('Pinned')} on={pinned.value} onChange={(v) => setPinned(refs(), v)} />
      <ToggleRow icon="archivebox" label={tr('Archived')} on={archived.value} onChange={(v) => setArchived(refs(), v)} />
      <ActionRow icon="plus.bubble" label={tr('New Child Session…')} onClick={() => {
        const r = ref();
        if (r) newSession({ parent: { server: r.server, session: r.session } });
      }} />
    </InspectorCard>
  );
}

// ---- Usage --------------------------------------------------------------------------------------

function UsageCard() {
  counted('usage');
  const info = useComputed(() => serverOf.value?.info);
  const summary = useField(s => [s.context && tr('Context') + ' ' + percentText(s.context.percent), cost(s.costUsd)].filter(Boolean).join(' · '));
  return (
    <InspectorCard section="usage" title={tr('Usage')} trailing={summary}>
      <InfoRow icon="dollarsign.circle" label={tr('Cost')} value={useField((s) => cost(s.costUsd))} help={tr('Estimated at list price')} />
      <InfoRow icon="text.bubble" label={tr('Messages')} value={useField((s) => messagesText(s.messages))}
        help={useField((s) => (s.messages > 0 ? messagesText(s.messages) : tr('Not counted until the session is opened')))} />
      <ContextRow context={useStable(() => {
        const c = inspected.value?.context;
        return c ? { percent: c.percent, tokens: c.tokens, max: c.max } : undefined;
      })} />
      <InfoRow icon="cpu" label={tr('Model')} value={useField((s) => settingText(modelSetting(s.model, s.lastModel, scoped(info.value, provider(s), s.agentOptions))))} />
      <InfoRow icon="gauge.with.dots.needle.50percent" label={tr('Effort')} value={useField((s) => settingText(effortSetting(s.effort, s.appliedEffort)))} />
      <InfoRow icon="lock.shield" label={tr('Permissions')} value={useField((s) => modeText(s.permissionMode, provider(s)))} />
      <InfoRow icon="calendar" label={tr('Created')} value={useField((s) => createdText(s.createdAt))} />
      <InfoRow icon="clock" label={tr('Updated')} value={useField((s) => relative(s.updatedAt, Date.now(), true))} />
    </InspectorCard>
  );
}

// ---- Subtasks -----------------------------------------------------------------------------------

function SubtasksCard() {
  counted('subtasks');
  const previewScroll = useRef(0);
  const retry = useSignal(0);
  const unavailable = useSignal(false);
  useSignalEffect(() => {
    unavailable.value = false;
    // A quick A → B → A can coalesce before the effect runs. The selection
    // object changes even if the final summary key is identical to A's.
    const r = selection.value;
    if (!subagentKey.value) return;
    void retry.value;
    const s = inspected.peek();
    if (!r || !s) return;
    const poll = s.agent === 'agy' && s.live && !s.swarm;
    // The summary can arrive before the roster, even on a successful GET.
    // Retry only while this selection still needs it, then offer a manual retry.
    const delays = [500, 1500, 3000];
    let failures = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      await loadSubagents(r.server, r.session);
      if (stopped || !list.server(r.server)?.supportsSubagents) return;
      const missing = !!s.subagentCount && !list.subagents(r.server, r.session)?.length;
      if (!missing) failures = 0;
      unavailable.value = missing && failures >= delays.length;
      if (missing && failures < delays.length) timer = setTimeout(refresh, delays[failures++]);
      else if (poll) timer = setTimeout(refresh, 5000);
    };
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });
  const children = useStable(() => {
    void listVersion.value;
    const r = selection.value;
    const e = r ? list.server(r.server) : undefined;
    const set = r ? e?.children.get(r.session) : undefined;
    if (!r || !set) return [] as { id: string; title: string; state: SessionState; live: boolean; updatedAt: string }[];
    return orderChildren([...set].filter((n) => n.s.id !== r.session).map((n) => ({ s: n.s, jns: n.jns })))
      .map((s) => ({ id: s.id, title: s.title, state: rawStatus(s), live: s.live, updatedAt: s.updatedAt }));
  });
  const view = useStable(() => {
    const r = selection.value;
    const s = inspected.value;
    if (!r || !s) return null;
    return subtasks({
      children: children.value.length, agents: subagentsOf(r.server, r.session) ?? [], subagentCount: s.subagentCount,
      showAll: showAllAgents.value, current: r.agent, supported: supportsSubagents(r.server),
    });
  });
  const v = view.value;
  const r = selection.value;
  if (!v || !r || v.count === 0) return null;
  const expanded = v.shown.length > v.previewCount;
  const renderAgents = (agents: typeof v.shown) => agentRuns(agents).map(run => {
    const shared = run.length > 1 ? agentDetail(run[0]) : undefined;
    const rows = run.map(a => (
      <TaskRow key={a.id} icon={a.running ? undefined : 'person.2.fill'} state="running" live title={swarmName(a) ?? agentTitle(a)}
        detail={shared ? undefined : agentDetail(a)} selected={r.agent === a.id}
        onClick={() => select({ server: r.server, session: r.session, agent: a.id })} />
    ));
    return shared ? (
      <div key={run[0].id} class="itask-group" role="group" aria-label={shared}>
        <div class="inote">{shared} · {run.length}</div>
        {rows}
      </div>
    ) : rows[0];
  });
  return (
    <InspectorCard section="subtasks" title={tr('Subtasks')} inlineCount={v.count}>
      {children.value.map((c) => (
        <TaskRow key={c.id} state={c.state} live={c.live} title={c.title} detail={relative(c.updatedAt, Date.now(), true)} selected={false}
          onClick={() => select({ server: r.server, session: c.id })} />
      ))}
      {renderAgents(v.shown.slice(0, v.previewCount))}
      {v.toggle && (
        <button type="button" class="ishow-all" aria-expanded={expanded} onClick={e => {
          const panel = e.currentTarget.closest<HTMLElement>('.inspector-scroll');
          if (panel) {
            if (!expanded) previewScroll.current = panel.scrollTop;
            else panel.scrollTop = previewScroll.current;
          }
          showAllAgents.value = !expanded;
        }}>
          {v.toggle}<Icon name={expanded ? 'chevron.up' : 'chevron.down'} />
        </button>
      )}
      {expanded && renderAgents(v.shown.slice(v.previewCount))}
      {v.placeholder && (unavailable.value && supportsSubagents(r.server)
        ? <><div class="ifaint">{tr('Details unavailable')}</div>
            <Button compact onClick={() => retry.value++}>{tr('Refresh')}</Button></>
        : <div class="ifaint">{v.placeholder}</div>)}
      {r.agent && <Button kind="secondary" compact icon="arrow.turn.left.up" onClick={() => select({ server: r.server, session: r.session })}>{tr('Back to Parent Session')}</Button>}
    </InspectorCard>
  );
}

// ---- the subagent inspector ---------------------------------------------------------------------

function SubagentInspector() {
  const r = selection.value!;
  const agent = r.agent!;
  const key = useComputed(() => {
    const x = selection.value;
    return x?.agent ? `${x.server}\n${x.session}\n${x.agent}` : '';
  });
  useSignalEffect(() => {
    if (!key.value) return;
    const x = ref();
    if (x) void loadSubagents(x.server, x.session);
  });
  const info = useComputed(() => {
    const x = selection.value;
    return x?.agent ? subagentsOf(x.server, x.session)?.find((a) => a.id === x.agent) : undefined;
  });
  const ctl = useComputed(() => {
    const c = shownSubagent.value;
    const x = selection.value;
    return c && x && c.server === x.server && c.session === x.session && c.agent === x.agent ? c : null;
  });
  const facts = useComputed(() => ctl.value?.facts.value ?? null);
  const loaded = useComputed(() => !!ctl.value?.loaded.value);
  const parentTitle = useComputed(() => inspected.value?.title);
  const models = useComputed(() => serverOf.value?.info?.models ?? []);
  const started = useComputed(() => facts.value?.firstTime ?? info.value?.startedAt);
  const updated = useComputed(() => facts.value?.lastTime ?? info.value?.updatedAt);
  const prompt0 = info.value?.prompt;
  return (
    <>
      <InspectorCard section="subagent" title={tr('Subagent')}>
        <InfoRow icon="number" label="ID" value={agent} mono scrollable trailing={<CopyButton help={tr('Copy')} text={() => selection.peek()?.agent ?? ''} />} />
        {parentTitle.value !== undefined && (
          <Button kind="ghost" compact icon="arrow.turn.left.up" class="iback"
            help={tr('Back to Parent Session') + '\n' + parentTitle.value}
            onClick={() => select({ server: r.server, session: r.session })}>
            <span class="iback-title">{parentTitle.value || tr('Back to Parent Session')}</span>
          </Button>
        )}
      </InspectorCard>
      <GitHubSlot agent={agent} />
      <InspectorCard section="usage" title={tr('Usage')}>
        <InfoRow icon="text.bubble" label={tr('Messages')} value={useComputed(() => agentMessages(loaded.value ? (facts.value?.count ?? 0) : undefined, info.value))} />
        <InfoRow icon="cpu" label={tr('Model')} value={useComputed(() => (facts.value?.model ? modelName(facts.value.model, models.value) : '—'))} />
        <InfoRow icon="calendar" label={tr('Created')} value={useComputed(() => (started.value ? createdText(started.value) : undefined))} />
        <InfoRow icon="clock" label={tr('Updated')} value={useComputed(() => (updated.value ? relative(updated.value, Date.now(), true) : undefined))} />
      </InspectorCard>
      {prompt0 && (
        <InspectorCard section="prompt" title={tr('Prompt')}>
          <div class="iprompt">{prompt0}</div>
        </InspectorCard>
      )}
    </>
  );
}
