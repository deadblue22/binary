// A background task's output (Views/TaskOutputView.swift): the last 64 KiB
// of what it printed, read every 2 s while the session lists the task and
// once more after it ends, kept scrolled to the end. Opened from the
// inspector's Process card and from a transcript notification's "View output"
// (Transcript.hooks.viewOutput).

import { computed, signal, useComputed, useSignal, useSignalEffect } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { TaskOutput } from '../../shared/wire.ts';
import { listVersion, net, servers, summaryOf } from '../state/servers.ts';
import { Button, Icon, Sheet, Spinner } from '../ui/kit.ts';
import { writeText } from '../ui/clipboard.ts';
import { CopyButton } from '../ui/copy.tsx';
import { Poller, taskOutputDelay } from './poll.ts';

export interface TaskOutputRequest {
  server: string;
  session: string;
  task: string;
  title: string;
}

/** The sheet's request; null when closed. */
export const taskOutput = signal<TaskOutputRequest | null>(null);

export function openTaskOutput(r: TaskOutputRequest): void {
  taskOutput.value = { ...r };
}

/** Whether the session still lists the task (it runs). */
export function taskListed(server: string, session: string, task: string): boolean {
  return !!summaryOf(server, session)?.tasks?.some((t) => t.id === task);
}

/** Mounted once in the window; shows the sheet while there is a request. */
export function TaskOutputHost() {
  const r = taskOutput.value;
  if (!r) return null;
  return <TaskOutputSheet key={`${r.server}\n${r.session}\n${r.task}`} request={r} />;
}

function TaskOutputSheet({ request }: { request: TaskOutputRequest }) {
  const output = useSignal<TaskOutput | null>(null);
  const error = useSignal<string | null>(null);
  const listed = useMemo(() => computed(() => {
    void listVersion.value;
    return taskListed(request.server, request.session, request.task);
  }), [request]);
  const poller = useMemo(() => new Poller(async () => {
    if (!servers.peek().some((s) => s.view.id === request.server)) {
      error.value = tr('Server unavailable');
      return;
    }
    try {
      const o = await net.call.taskOutput(request.server, request.session, request.task);
      output.value = o;
      error.value = null;
    } catch (err) {
      error.value = (err as Error).message;
    }
  }, () => taskOutputDelay(listed.peek())), [request]);
  useEffect(() => {
    poller.start();
    return () => poller.stop();
  }, [poller]);
  // The task ended (or came back): read once more, then poll only while it is listed.
  const was = useRef<boolean | null>(null);
  useSignalEffect(() => {
    const on = listed.value;
    if (was.current !== null && was.current !== on) void poller.now();
    was.current = on;
  });
  const close = () => (taskOutput.value = null);
  const text = useComputed(() => output.value?.text ?? '');
  return (
    <Sheet open onCancel={close} width={640} class="task-output">
      <div class="to-head">
        <span class="to-title"><Icon name="terminal" />{tr('Command output')}</span>
        <CopyButton disabled={!text.value} write={() => writeText(text.value)} />
        <Button onClick={close}>{tr('Close')}</Button>
      </div>
      {request.title && <div class="to-sub">{request.title}</div>}
      {output.value?.truncated && <div class="to-note">{tr('Showing the last 64 KiB')}</div>}
      {error.value && <div class="to-error">{error.value}</div>}
      <OutputText output={output.value} error={error.value} />
    </Sheet>
  );
}

/** The text, kept at its end (tailing) unless the reader scrolled up. */
function OutputText({ output, error }: { output: TaskOutput | null; error: string | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [output]);
  return (
    <div class="to-body continuous" ref={ref} onScroll={(e) => {
      const el = e.currentTarget;
      atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    }}>
      {output ? <pre class="to-text">{output.text || tr('No output yet')}</pre> : !error && <div class="to-wait"><Spinner /></div>}
    </div>
  );
}
