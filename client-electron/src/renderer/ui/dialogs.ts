// Confirmations and alerts as native message boxes attached to the window
// (dialog.showMessageBox through IPC), as the Swift client's
// `.confirmationDialog` and `.alert` without text fields are. For an alert
// with a text field, use prompt() (ui/sheet.tsx).
//
//   if (await confirm({ message: tr('Clear the local cache?'), detail: tr('Sessions load …'), confirm: tr('Clear Cache'), destructive: true })) …
//   await alert({ message: tr('Could not save'), detail: err.message });

import { tr } from '../../shared/i18n.ts';
import type { MessageBoxSpec } from '../../shared/menu.ts';
import { bridge, hasBridge } from './bridge.ts';

export interface ConfirmOptions {
  message: string;
  detail?: string;
  /** The confirming button's title (default "OK"). */
  confirm?: string;
  /** The cancel button's title (default "Cancel"). */
  cancel?: string;
  /** A destructive action: a warning box. */
  destructive?: boolean;
}

/** Resolves true when the confirming button was chosen. */
export async function confirm(o: ConfirmOptions): Promise<boolean> {
  const spec: MessageBoxSpec = {
    type: o.destructive ? 'warning' : 'none',
    message: o.message,
    detail: o.detail,
    buttons: [o.confirm ?? tr('OK'), o.cancel ?? tr('Cancel')],
    defaultId: 0,
    cancelId: 1,
  };
  if (!hasBridge()) return globalThis.confirm?.(o.message) ?? false;
  return (await bridge().messageBox(spec)).response === 0;
}

/** A message with one button. */
export async function alert(o: { message: string; detail?: string; type?: 'info' | 'warning' | 'error'; button?: string }): Promise<void> {
  if (!hasBridge()) return void globalThis.alert?.(o.message);
  await bridge().messageBox({ type: o.type ?? 'none', message: o.message, detail: o.detail, buttons: [o.button ?? tr('OK')], defaultId: 0, cancelId: 0 });
}

/** The general form: any buttons; resolves to the chosen index (and the checkbox state when there is one). */
export function messageBox(spec: MessageBoxSpec) {
  if (!hasBridge()) return Promise.resolve({ response: spec.cancelId ?? spec.buttons.length - 1, checkboxChecked: false });
  return bridge().messageBox(spec);
}
