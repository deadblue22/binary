// The inspector's GitHub references (SessionInspector.swift
// GitHubReferenceCard and GitHubReferenceList, GitHubReferenceRow.swift):
// issues and pull requests the conversation mentions, with their state,
// title and a hover card. The inspector package mounts one component:
//
//   <GitHubReferences session={controller} card={({ title, count, children }) =>
//     <InspectorCard section="github" title={title} inlineCount={count}>{children}</InspectorCard>} />
//
// It renders nothing while there is nothing to list and no earlier history to
// check. The references come from the network process (the loaded rows, the
// rows it trimmed and the history scanned before them, which the cache
// keeps); the earlier history is scanned once per transcript generation and
// connection (and on Retry), a page of 300 at a time.

import { createPortal, type ComponentChildren, type VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { GitHubIssueDetails } from '../../shared/github-issue.ts';
import type { GitHubReference } from '../../shared/github-refs.ts';
import type { SessionController } from '../state/session.ts';
import { net, servers } from '../state/servers.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { relative } from '../ui/format.ts';
import { Button } from '../ui/kit.ts';
import { GitHubIssueCache, issueLoader, keepReferenceOrder, PREVIEW_COUNT, referenceId, referencesHeading, referenceUrl, visibleReferences, type IssueSource, type Lookup } from './issues.ts';
import { stateIconHtml } from './state-icon.ts';

/** How long rows wait after a change before the list asks for its references again. */
const REFRESH_MS = 500;
/** The hover card shows after the pointer rests this long. */
const HOVER_MS = 220;

const caches = new Map<string, GitHubIssueCache>();

const direct: IssueSource['direct'] = (repository, number, pull) =>
  hasBridge() ? bridge().githubIssue(repository, number, pull) : Promise.resolve(null);

/**
 * The cache for a server's sessions: its own when the server reads issues
 * (`githubIssueDetails`), else one shared by every such server, reading
 * api.github.com only (ServerConnection.githubIssueCache).
 */
export function issueCache(server: string): GitHubIssueCache {
  const viaServer = !!servers.peek().find((s) => s.view.id === server)?.info?.githubIssueDetails;
  const key = viaServer ? 'server:' + server : 'direct';
  let c = caches.get(key);
  if (!c) {
    const src: IssueSource = viaServer
      ? { server: (repository, number, kind) => net.call.githubIssue(server, repository, number, kind), direct }
      : { direct };
    caches.set(key, (c = new GitHubIssueCache(issueLoader(src))));
  }
  return c;
}

export interface GitHubReferencesProps {
  session: SessionController;
  /** The inspector's card around the list. */
  card: (p: { title: string; count: number; children: ComponentChildren }) => VNode;
}

interface Known {
  references: GitHubReference[];
  needsHistory: boolean;
}

export function GitHubReferences({ session, card }: GitHubReferencesProps) {
  const [known, setKnown] = useState<Known>({ references: [], needsHistory: false });
  const [readFailed, setReadFailed] = useState(false);
  const [scanFailed, setScanFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const connected = session.connected.value;
  const cache = issueCache(session.server);

  // Another session: start empty.
  useEffect(() => {
    setKnown({ references: [], needsHistory: false });
    setReadFailed(false);
  }, [session]);

  // Read the first available tail right away. While a turn is streaming,
  // coalesce changes without continually postponing the next read.
  useEffect(() => {
    let live = true;
    let dirty = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      timer = undefined;
      if (!live || !session.stream) return;
      busy = true;
      dirty = false;
      try {
        const k = await net.call.githubReferences(session.stream);
        if (live) {
          setReadFailed(false);
          setKnown(k);
        }
      } catch {
        if (live) setReadFailed(true);
      } finally {
        busy = false;
        if (live && dirty) timer = setTimeout(read, REFRESH_MS);
      }
    };
    let first = true;
    const unsubscribe = session.rowsVersion.subscribe(() => {
      if (!session.stream) return;
      dirty = true;
      if (busy || timer !== undefined) return;
      if (first) {
        first = false;
        void read();
      } else timer = setTimeout(read, REFRESH_MS);
    });
    return () => {
      live = false;
      unsubscribe();
      clearTimeout(timer);
    };
  }, [session, attempt]);

  // The earlier history: once per generation and connection, and on Retry.
  const scanKey = `${session.generation}|${connected}|${attempt}`;
  useEffect(() => {
    setScanFailed(false);
    const sub = session.stream;
    if (!sub || !connected || !session.generation || !known.needsHistory) return;
    let live = true;
    net.call.scanReferenceHistory(sub).then(
      () => {},
      () => live && setScanFailed(true),
    );
    return () => {
      live = false;
    };
    // Only the key starts a scan; needsHistory turning true (the first answer) does too.
  }, [session, scanKey, known.needsHistory]);

  // Details: refreshed as they expire, while shown.
  const rows = known.references;
  const ids = rows.map(referenceId).join(',');
  useEffect(() => {
    if (!rows.length) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      while (!stop) {
        await cache.refresh(rows);
        if (stop) return;
        await new Promise<void>((r) => (timer = setTimeout(r, cache.refreshDelay(rows))));
      }
    };
    void loop();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [cache, ids]);

  const failed = readFailed || scanFailed;
  const hasEarlier = known.needsHistory;
  if (!rows.length && !hasEarlier && !failed) return null;
  const details = (r: GitHubReference) => cache.details(r);
  const body = (
    <div class="gh-refs">
      {rows.length > 0 && <ReferenceList key={session.server + '|' + session.id} rows={rows} cache={cache} scanning={hasEarlier && connected && !failed} />}
      {failed ? (
        <Button compact class="gh-retry" onClick={() => setAttempt((n) => n + 1)}>{tr('Retry loading earlier references')}</Button>
      ) : hasEarlier ? (
        <div class="gh-status">{connected ? tr('Checking earlier messages…') : tr('Loaded messages only')}</div>
      ) : null}
    </div>
  );
  return card({ title: referencesHeading(rows, details), count: rows.length, children: body });
}

function ReferenceList({ rows, cache, scanning }: { rows: GitHubReference[]; cache: GitHubIssueCache; scanning: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const previous = useRef<GitHubReference[]>([]);
  const hold = scanning || hovered || focused || cache.pending(rows);
  const ordered = hold ? keepReferenceOrder(rows, previous.current) : visibleReferences(rows, true, r => cache.details(r));
  useLayoutEffect(() => { previous.current = ordered; }, [ordered]);
  const visible = expanded ? ordered : ordered.slice(0, PREVIEW_COUNT);
  return (
    <div class="gh-list"
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      onFocusIn={e => setFocused((e.target as Element).matches('.gh-row'))}
      onFocusOut={() => setFocused(false)}
    >
      {visible.map((r) => (
        <ReferenceRow key={referenceId(r)} row={r} lookup={cache.lookup(r)} />
      ))}
      {rows.length > PREVIEW_COUNT && (
        <Button kind="ghost" compact class="gh-more" onClick={() => setExpanded(!expanded)}>
          {expanded ? tr('Show fewer') : tr('See all')}
        </Button>
      )}
    </div>
  );
}

interface Status {
  label: string;
  /** A palette variable. */
  color: string;
}

function statusOf(d: GitHubIssueDetails | null | undefined, kind: string | undefined): Status | null {
  switch (d?.status) {
    case 'open': return { label: tr('Still open'), color: 'var(--success)' };
    case 'draft': return { label: tr('Draft'), color: 'var(--text-muted)' };
    case 'merged': return { label: tr('Merged'), color: 'var(--external)' };
    case 'closed': return { label: tr('Closed'), color: kind === 'PR' ? 'var(--danger)' : 'var(--external)' };
    default: return null;
  }
}

/** A row: a link to the reference on github.com, and its hover card. */
export function ReferenceRow({ row, lookup }: { row: GitHubReference; lookup: Lookup | undefined }) {
  const details = lookup?.details;
  const kind = details?.kind ?? row.kind;
  const title = details?.title ?? (lookup === undefined ? tr('Loading…') : tr('Details unavailable'));
  const status = statusOf(details, kind);
  const iconHtml = useMemo(() => stateIconHtml(kind, details?.status), [kind, details?.status]);
  const ref = useRef<HTMLAnchorElement>(null);
  const [hovered, setHovered] = useState(false);
  const [preview, setPreview] = useState(false);

  useEffect(() => {
    setPreview(false);
    if (!hovered) return;
    const t = setTimeout(() => setPreview(true), HOVER_MS);
    return () => clearTimeout(t);
  }, [hovered]);

  const icon = <span class="gh-icon" style={`color:${status?.color ?? 'var(--text-muted)'}`} dangerouslySetInnerHTML={{ __html: iconHtml }} />;
  const label = [kind, row.repository.toLowerCase() + '#' + row.number, title, status?.label].filter(Boolean).join(', ');
  return (
    <a
      ref={ref}
      class="gh-row"
      href={referenceUrl(row)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {icon}
      <span class="gh-num">#{row.number}</span>
      <span class="gh-title">{title}</span>
      {hovered && preview && ref.current && (
        <HoverCard anchor={ref.current}>
          <div class="gh-card-head">
            {icon}
            <span class="gh-card-ref">{row.repository + '#' + row.number}</span>
            {status && <span class="gh-pill" style={`--pill:${status.color}`}>{status.label}</span>}
          </div>
          <div class="gh-card-title">{title}</div>
          {details && (
            <div class="gh-card-grid">
              {details.head !== undefined && details.base !== undefined && <Field label={tr('Branch')} value={details.head + ' → ' + details.base} />}
              {details.author !== undefined && <Field label={tr('Author')} value={'@' + details.author} />}
              <Field label={tr('Updated')} value={relative(details.updatedAt, Date.now(), true)} />
            </div>
          )}
          {details?.body?.trim() && (
            <>
              <div class="gh-card-divider" />
              <div class="gh-card-body">{details.body.trim().slice(0, 512)}</div>
            </>
          )}
        </HoverCard>
      )}
    </a>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <>
      <span class="gh-field-label">{label}</span>
      <span class="gh-field-value">{value}</span>
    </>
  );
}

/**
 * A read-only card beside the row (HoverCardAnchor): 310 wide, left of the
 * row, or right of it when there is no room, kept inside the window; it
 * takes no clicks.
 */
function HoverCard({ anchor, children }: { anchor: HTMLElement; children: ComponentChildren }) {
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const card = el.current!;
    const row = anchor.getBoundingClientRect();
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = row.left - w - 8;
    const x = left >= 5 ? left : Math.min(row.right + 8, vw - 5 - w);
    const y = Math.min(Math.max(row.top + row.height / 2 - h / 2, 5), vh - 5 - h);
    card.style.left = Math.max(5, x) + 'px';
    card.style.top = Math.max(5, y) + 'px';
  });
  return createPortal(<div ref={el} class="gh-card continuous" role="tooltip">{children}</div>, document.body);
}
