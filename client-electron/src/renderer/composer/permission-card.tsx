// Pending permission requests above the composer (Views/PermissionCard.swift):
// a tool card (Allow / Always Allow / Deny with a reason for Claude; Allow
// once or for this turn for Codex and Antigravity), a question card
// (AskUserQuestion, ask_question) and a plan card (Claude's ExitPlanMode).
// ⌘↩ runs the default button of the first card only (several live ⌘↩
// buttons at once was a bug of the Swift client).

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { locale, tr } from '../../shared/i18n.ts';
import type { Decision, PermissionRequest } from '../../shared/wire.ts';
import type { SessionController } from '../state/session.ts';
import { servers } from '../state/servers.ts';
import { theme } from '../state/appearance.ts';
import { toolInputHtml } from '../transcript/prep.ts';
import { inlineHtml, renderMarkdown } from '../transcript/markdown.ts';
import { AgentIcon, Button, Chip, cx, FieldAndButtons, hasLayer, Icon, IconTile, isCommandEnter, TextField } from '../ui/kit.ts';
import { agentName, provider } from './format.ts';
import { allow, alwaysAllow, cardKind, complete, deny, describeSuggestions, keepPlanning, noAnswers, pick, planText, questions, skipQuestions, submitAnswers, toolCard, typeOther, type Answers } from './permissions.ts';

type Respond = (d: Decision) => Promise<void>;
/** Makes `f` the ⌘↩ action; returns the function that removes it (if still current). */
type SetDefault = (f: () => void) => () => void;

/** The cards, in a scroll area at most 420 × min(scale, 1.3) tall. */
export function PermissionCards({ ctl }: { ctl: SessionController }) {
  const list = ctl.permissions.value;
  /** The first card's default action (⌘↩). */
  const first = useRef<(() => void) | null>(null);
  const setFirst = useMemo(() => (f: () => void) => {
    first.current = f;
    return () => {
      if (first.current === f) first.current = null;
    };
  }, []);
  useEffect(() => {
    if (!list.length) return;
    const onKey = (e: KeyboardEvent) => {
      // A held ⌘↩ answers one card: its repeats would answer the next card as soon as the first one goes.
      if (!isCommandEnter(e) || hasLayer() || !first.current) return;
      if (e.repeat) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      first.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [list.length > 0]);
  if (!list.length) return null;
  return (
    <div class="permissions" style={{ maxHeight: 420 * Math.min(theme.value.scale, 1.3) + 'px' }}>
      <div class="permissions-col">
        {list.map((req, i) => (
          <PermissionCard key={req.id} req={req} ctl={ctl} setDefault={i === 0 ? setFirst : undefined} />
        ))}
      </div>
    </div>
  );
}

function PermissionCard({ req, ctl, setDefault }: { req: PermissionRequest; ctl: SessionController; setDefault?: SetDefault }) {
  const [busy, setBusy] = useState(false);
  const agent = provider(ctl.summary.value);
  const respond: Respond = async (d) => {
    setBusy(true);
    try {
      await ctl.respond(req, d);
    } finally {
      setBusy(false);
    }
  };
  const kind = cardKind(req, agent);
  return (
    <div class={cx('perm-card continuous', 'perm-' + kind)} data-request={req.id}>
      {kind === 'question' ? <QuestionCard req={req} ctl={ctl} busy={busy} respond={respond} setDefault={setDefault} />
        : kind === 'plan' ? <PlanCard req={req} busy={busy} respond={respond} setDefault={setDefault} />
          : <ToolCard req={req} ctl={ctl} busy={busy} respond={respond} setDefault={setDefault} />}
    </div>
  );
}

function CardHeader({ icon, title, date }: { icon: string; title: string; date: string }) {
  const d = new Date(date);
  const time = isNaN(d.getTime()) ? '' : d.toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });
  return (
    <div class="perm-head">
      <IconTile icon={icon} tint="warning" size={24} />
      <span class="perm-title">{title}</span>
      <span class="perm-time">{time}</span>
    </div>
  );
}

/** Registers the card's default action for ⌘↩ while it is the first card; it reads the card's state when the key comes. */
function useDefault(setDefault: SetDefault | undefined, run: () => void, enabled: boolean) {
  const r = useRef({ run, enabled });
  r.current = { run, enabled };
  useEffect(() => {
    if (!setDefault) return;
    return setDefault(() => void (r.current.enabled && r.current.run()));
  }, [setDefault]);
}

function ToolCard({ req, ctl, busy, respond, setDefault }: { req: PermissionRequest; ctl: SessionController; busy: boolean; respond: Respond; setDefault?: SetDefault }) {
  const [reason, setReason] = useState('');
  const s = ctl.summary.value;
  const agent = provider(s);
  const c = toolCard(req, agent);
  const conn = servers.value.find((x) => x.view.id === ctl.server);
  const input = useMemo(() => toolInputHtml(req.toolName, req.input), [req]);
  useDefault(setDefault, () => void respond(allow()), !busy);
  return (
    <div class="perm-body">
      {c.agentLine && s && (
        <>
          <div class="perm-agent"><AgentIcon kind={agent} /><b>{agentName(agent)}</b><span class="dim">{conn ? conn.view.name || conn.info?.name || conn.view.url : ''}</span></div>
          <div class="perm-cwd" title={s.cwd}>{s.cwd}</div>
        </>
      )}
      <CardHeader icon="hand.raised.fill" title={c.title} date={req.createdAt} />
      {c.line && <div class="perm-line">{c.line}</div>}
      <div class="perm-input tool-input" dangerouslySetInnerHTML={{ __html: input }} />
      {!!req.decisionReason && <div class="perm-note">{req.decisionReason}</div>}
      {!!req.blockedPath && <div class="perm-note"><Icon name="folder.badge.minus" /> {req.blockedPath}</div>}
      <FieldAndButtons field={c.reasonField
        ? <TextField value={reason} onValue={setReason} placeholder={tr('Reason (optional, told to Claude)')} class="perm-reason" disabled={busy} />
        : <span class="perm-scope">{c.scopeNote}</span>}>
        <Button disabled={busy} onClick={() => void respond(deny(reason))}>{tr('Deny')}</Button>
        <span class="perm-gap" />
        {c.alwaysAllow && <Button disabled={busy} help={describeSuggestions(req.suggestions)} onClick={() => void respond(alwaysAllow())}>{tr('Always Allow')}</Button>}
        <Button kind="primary" disabled={busy} help={tr('Allow (⌘↩)')} onClick={() => void respond(allow())}>{c.allowLabel}</Button>
      </FieldAndButtons>
    </div>
  );
}

function QuestionCard({ req, ctl, busy, respond, setDefault }: { req: PermissionRequest; ctl: SessionController; busy: boolean; respond: Respond; setDefault?: SetDefault }) {
  const qs = useMemo(() => questions(req.input), [req]);
  const [a, setA] = useState<Answers>(noAnswers);
  const done = complete(qs, a);
  const submit = () => void respond(submitAnswers(req.input, qs, a));
  useDefault(setDefault, submit, done && !busy);
  return (
    <div class="perm-body">
      <CardHeader icon="questionmark.bubble.fill" title={tr('Question from {0}', agentName(provider(ctl.summary.value)))} date={req.createdAt} />
      {qs.map((q, qi) => (
        <div class="question" key={qi}>
          <div class="question-head">
            {q.header && <Chip text={q.header} tint="warning" />}
            <div class="question-text md" dangerouslySetInnerHTML={{ __html: `<p>${inlineHtml(q.question)}</p>` }} />
          </div>
          {q.options.map((o) => {
            const on = (a.picks[qi] ?? []).includes(o.label);
            return (
              <button type="button" class={cx('option continuous', on && 'on')} role={q.multi ? 'checkbox' : 'radio'} aria-checked={on} disabled={busy}
                onClick={() => setA(pick(a, qi, o.label, q.multi))}>
                <Icon name={on ? (q.multi ? 'checkmark.square.fill' : 'largecircle.fill.circle') : q.multi ? 'square' : 'circle'} class="option-mark" />
                <span class="option-text">
                  <span class="option-label">{o.label}</span>
                  {o.description && <span class="option-desc">{o.description}</span>}
                </span>
              </button>
            );
          })}
          <TextField value={a.other[qi] ?? ''} placeholder={tr('Other (type your own)')} disabled={busy} onValue={(v) => setA(typeOther(a, qi, v, q.multi))} />
        </div>
      ))}
      <div class="perm-row">
        <Button disabled={busy} onClick={() => void respond(skipQuestions())}>{tr('Skip')}</Button>
        <span class="perm-gap" />
        <Button kind="primary" disabled={busy || !done} help={tr('Submit') + ' (⌘↩)'} onClick={submit}>{tr('Submit')}</Button>
      </div>
    </div>
  );
}

function PlanCard({ req, busy, respond, setDefault }: { req: PermissionRequest; busy: boolean; respond: Respond; setDefault?: SetDefault }) {
  const [feedback, setFeedback] = useState('');
  const html = useMemo(() => renderMarkdown(planText(req.input)), [req]);
  useDefault(setDefault, () => void respond(allow()), !busy);
  return (
    <div class="perm-body">
      <CardHeader icon="list.bullet.clipboard.fill" title={tr('Claude finished a plan and is waiting for approval')} date={req.createdAt} />
      <div class="plan-box continuous" style={{ maxHeight: 260 * Math.min(theme.value.scale, 1.3) + 'px' }}>
        <div class="md" dangerouslySetInnerHTML={{ __html: html }} />
      </div>
      <FieldAndButtons field={<TextField value={feedback} onValue={setFeedback} placeholder={tr('Feedback (sent to Claude to keep planning)')} disabled={busy} />}>
        <Button disabled={busy} onClick={() => void respond(keepPlanning(feedback))}>{tr('Keep Planning')}</Button>
        {!!req.suggestions?.length && <Button disabled={busy} help={describeSuggestions(req.suggestions)} onClick={() => void respond(alwaysAllow())}>{tr('Approve and Accept Edits')}</Button>}
        <Button kind="primary" disabled={busy} help={tr('Approve Plan') + ' (⌘↩)'} onClick={() => void respond(allow())}>{tr('Approve Plan')}</Button>
      </FieldAndButtons>
    </div>
  );
}
