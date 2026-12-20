// A polling loop for views without an event stream (a subagent's
// conversation, a task's output): run, wait, run again. It holds no work
// while the page is hidden (the window minimized or covered): the next run
// waits until the page shows again, then runs at once.

export interface PollEnv {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
  hidden(): boolean;
  /** Calls `fn` when the page shows again; returns the function that stops listening. */
  onVisible(fn: () => void): () => void;
}

export function pageEnv(): PollEnv {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
    onVisible: (fn) => {
      const h = () => {
        if (document.visibilityState === 'visible') fn();
      };
      document.addEventListener('visibilitychange', h);
      return () => document.removeEventListener('visibilitychange', h);
    },
  };
}

/** Subagent conversations: every 3 s while the parent session is busy, otherwise every 15 s. */
export const subagentDelay = (parentBusy: boolean) => (parentBusy ? 3000 : 15000);

/** A task's output: every 2 s while the task is listed; none after it ends (one last read happens then). */
export const taskOutputDelay = (listed: boolean): number | null => (listed ? 2000 : null);

export class Poller {
  private timer: unknown = null;
  private stopVisible: (() => void) | null = null;
  private running = false;
  private again = false;
  private stopped = true;
  private readonly tick: () => Promise<void>;
  private readonly delay: () => number | null;
  private readonly env: PollEnv;

  /** `delay` is read after each run: the wait before the next, or null to stop until `now()` is called. */
  constructor(tick: () => Promise<void>, delay: () => number | null, env: PollEnv = pageEnv()) {
    this.tick = tick;
    this.delay = delay;
    this.env = env;
  }

  /** Runs now, then keeps polling. */
  start(): void {
    this.stopped = false;
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  /** Runs now (Refresh, a change that calls for a read); the wait starts over after it. */
  now(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.clear();
    return this.run();
  }

  private clear(): void {
    if (this.timer !== null) this.env.clearTimeout(this.timer);
    this.timer = null;
    this.stopVisible?.();
    this.stopVisible = null;
  }

  private async run(): Promise<void> {
    if (this.running) {
      // A run is on its way: one more follows it.
      this.again = true;
      return;
    }
    this.running = true;
    try {
      await this.tick();
    } catch {
      // The tick shows its own errors.
    } finally {
      this.running = false;
    }
    if (this.stopped) return;
    if (this.again) {
      this.again = false;
      return this.run();
    }
    this.schedule();
  }

  private schedule(): void {
    this.clear();
    const ms = this.delay();
    if (ms === null) return;
    this.timer = this.env.setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;
      if (this.env.hidden()) {
        // Hidden: nothing until the page shows again, then a run at once.
        this.stopVisible = this.env.onVisible(() => {
          this.stopVisible?.();
          this.stopVisible = null;
          if (!this.stopped) void this.run();
        });
        return;
      }
      void this.run();
    }, ms);
  }
}
