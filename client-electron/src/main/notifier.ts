// Notifications and the pending badge (the Swift Notifier,
// App/BinaryApp.swift). The rules are in session-watch.ts; this posts what it
// decides and shows its total.
//
// - Notifications: Electron's Notification with the Swift identifier
//   ("<session>-<kind>"), so a repeat replaces the earlier one (macOS and
//   Windows; elsewhere the earlier one is closed first). The subtitle is
//   macOS only, so elsewhere it leads the body. A click brings the app
//   forward and selects the session.
// - Badge: macOS the Dock label ("3", none at zero); Linux the launcher
//   count (app.setBadgeCount, Unity-compatible launchers); Windows a taskbar
//   overlay, a warning-colored dot described as "N pending" (overlays are
//   16 px icons, too small for a number), on every window.
// - Tests (BINARY_ELECTRON_E2E) post nothing and badge nothing: a sink
//   records what would have been shown.

import { app, BrowserWindow, nativeImage, Notification, type NativeImage } from 'electron';
import { tr } from '../shared/i18n.ts';
import { SessionWatch, type Note } from './session-watch.ts';

export interface NotifierDeps {
  /** Brings the app forward and selects the session (creating the main window when none is open). */
  open(server: string, session: string): void;
  /** Tests: record instead of posting. */
  sink?: NotifierSink;
  viewing(server: string, session: string): boolean;
  previews(): boolean;
}

export interface NotifierSink {
  notes: Note[];
  badge: number;
  /** Overrides "is the app active" (undefined: ask the system). */
  active?: boolean;
}

export class Notifier {
  readonly watch: SessionWatch;
  private readonly live = new Map<string, Notification>();
  private overlay: NativeImage | undefined;
  private total = 0;
  private readonly deps: NotifierDeps;

  constructor(deps: NotifierDeps) {
    this.deps = deps;
    this.watch = new SessionWatch({
      active: () => this.active(),
      viewing: deps.viewing, previews: deps.previews,
      notify: (n) => this.post(n),
      badge: (n) => this.badge(n),
    });
  }

  /** NSApp.isActive: frontmost on macOS; a focused window of the app elsewhere. */
  active(): boolean {
    const forced = this.deps.sink?.active;
    if (forced !== undefined) return forced;
    if (process.platform === 'darwin') return app.isActive();
    return !!BrowserWindow.getFocusedWindow();
  }

  /** A new window gets the current badge (the Windows overlay is per window). */
  windowCreated(w: BrowserWindow): void {
    if (process.platform === 'win32' && this.total > 0 && !this.deps.sink) w.setOverlayIcon(this.overlayIcon(), this.badgeText());
  }

  /** Clicking a notification (tests call it with the note's id). */
  click(id: string): boolean {
    const n = this.deps.sink?.notes.find((x) => x.id === id);
    if (!n) return false;
    this.deps.open(n.server, n.session);
    return true;
  }

  private post(n: Note): void {
    const sink = this.deps.sink;
    if (sink) {
      // A repeat replaces the earlier one.
      const i = sink.notes.findIndex((x) => x.id === n.id);
      if (i >= 0) sink.notes.splice(i, 1);
      sink.notes.push(n);
      return;
    }
    if (!Notification.isSupported()) return;
    const mac = process.platform === 'darwin';
    const replaces = mac || process.platform === 'win32';
    if (!replaces) this.live.get(n.id)?.close();
    const note = new Notification({
      id: n.id,
      title: n.title,
      ...(mac ? { subtitle: n.subtitle, body: n.body } : { body: `${n.subtitle}\n${n.body}` }),
      silent: false,
    });
    note.on('click', () => {
      this.live.delete(n.id);
      this.deps.open(n.server, n.session);
    });
    note.on('close', () => {
      if (this.live.get(n.id) === note) this.live.delete(n.id);
    });
    // Kept so its click handler outlives garbage collection.
    this.live.set(n.id, note);
    note.show();
  }

  private badgeText(): string {
    return tr('{0} pending', this.total);
  }

  private badge(total: number): void {
    this.total = total;
    const sink = this.deps.sink;
    if (sink) {
      sink.badge = total;
      return;
    }
    if (process.platform === 'darwin') app.dock?.setBadge(total > 0 ? String(total) : '');
    else if (process.platform === 'linux') app.setBadgeCount(total);
    else if (process.platform === 'win32') {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.setOverlayIcon(total > 0 ? this.overlayIcon() : null, total > 0 ? this.badgeText() : '');
      }
    }
  }

  /** A 16 px dot in the warning color (Windows taskbar overlay). */
  private overlayIcon(): NativeImage {
    if (this.overlay) return this.overlay;
    const size = 16;
    const buf = Buffer.alloc(size * size * 4);
    const r = size / 2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x + 0.5 - r, y + 0.5 - r);
        const a = Math.max(0, Math.min(1, r - d));
        const i = (y * size + x) * 4;
        // BGRA: #E8A33D (warning).
        buf[i] = 0x3d;
        buf[i + 1] = 0xa3;
        buf[i + 2] = 0xe8;
        buf[i + 3] = Math.round(a * 255);
      }
    }
    this.overlay = nativeImage.createFromBitmap(buf, { width: size, height: size });
    return this.overlay;
  }
}
