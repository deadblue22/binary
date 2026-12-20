// Native menus and message boxes that a renderer asks the main process to
// show (renderer/ui/menu.ts, renderer/ui/dialogs.ts). Plain data crosses
// IPC; the main process turns it into an Electron Menu with toTemplate().

/** One entry of a native menu. */
export type MenuItemSpec =
  | {
      type?: 'item';
      /** Returned by showMenu() when this item is chosen. */
      id: string;
      label: string;
      enabled?: boolean;
      /** Shows a checkmark when true; leave undefined for an item that can't be checked. */
      checked?: boolean;
      /** Shown on the right, e.g. "CmdOrCtrl+Shift+K" (informational: the menu is gone once closed). */
      accelerator?: string;
      /** Hover text (macOS). */
      toolTip?: string;
    }
  | { type: 'separator' }
  /** A section title (macOS 14+ draws a header; elsewhere a disabled item). */
  | { type: 'header'; label: string }
  | { type: 'submenu'; label: string; enabled?: boolean; items: MenuItemSpec[] };

/** The subset of Electron's MenuItemConstructorOptions this produces. */
export interface TemplateItem {
  type?: 'normal' | 'separator' | 'submenu' | 'checkbox' | 'header';
  label?: string;
  enabled?: boolean;
  checked?: boolean;
  accelerator?: string;
  registerAccelerator?: boolean;
  toolTip?: string;
  click?: () => void;
  submenu?: TemplateItem[];
}

/** An Electron menu template for `items`; choosing an item calls `pick` with its id. */
export function toTemplate(items: MenuItemSpec[], pick: (id: string) => void, platform: string): TemplateItem[] {
  const out: TemplateItem[] = [];
  for (const it of items) {
    if (it.type === 'separator') {
      // No leading, trailing or doubled separators.
      if (out.length && out[out.length - 1].type !== 'separator') out.push({ type: 'separator' });
    } else if (it.type === 'header') {
      out.push(platform === 'darwin' ? { type: 'header', label: it.label } : { label: it.label, enabled: false });
    } else if (it.type === 'submenu') {
      out.push({ type: 'submenu', label: it.label, enabled: it.enabled ?? true, submenu: toTemplate(it.items, pick, platform) });
    } else {
      const item: TemplateItem = { label: it.label, enabled: it.enabled ?? true, click: () => pick(it.id) };
      if (it.checked !== undefined) {
        item.type = 'checkbox';
        item.checked = it.checked;
      }
      if (it.accelerator) {
        item.accelerator = it.accelerator;
        item.registerAccelerator = false;
      }
      if (it.toolTip) item.toolTip = it.toolTip;
      out.push(item);
    }
  }
  while (out.length && out[out.length - 1].type === 'separator') out.pop();
  return out;
}

/** A native message box attached to the asking window (dialog.showMessageBox). */
export interface MessageBoxSpec {
  type?: 'none' | 'info' | 'warning' | 'error' | 'question';
  message: string;
  detail?: string;
  /** Button titles, left to right in reading order; macOS shows the first as the default. */
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
  checkboxLabel?: string;
  checkboxChecked?: boolean;
}

export interface MessageBoxResult {
  response: number;
  checkboxChecked: boolean;
}
