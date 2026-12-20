// The attachments of one message box: the list, the "Up to 20 files per
// message." notice, and the three ways in (the "+" picker, a paste, a drop
// on the whole session view). Preparing runs in the image worker.

import { signal } from '@preact/signals';
import { addWithin, kindOf, pasteChoice, prepare, prepareImage, PICK_EXTENSIONS, type FileInput, type PendingAttachment } from './attachments.ts';
import { imageWorker } from './image-client.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

const decodeElsewhere = (bytes: Uint8Array) => (hasBridge() ? bridge().decodeImage(bytes) : Promise.resolve(null));

/** Where a paste looks for files copied in the Finder (tests replace it). */
export let clipboardFiles: () => Promise<string[]> = () => (hasBridge() ? bridge().clipboardFilePaths() : Promise.resolve([]));
export function setClipboardFiles(f: () => Promise<string[]>): void {
  clipboardFiles = f;
}

export class Attachments {
  readonly list = signal<PendingAttachment[]>([]);
  /** More were added than there was room for (paste and picker only). */
  readonly overLimit = signal(false);
  private readonly onChange?: (list: PendingAttachment[]) => void;

  constructor(initial: PendingAttachment[] = [], onChange?: (list: PendingAttachment[]) => void) {
    this.list.value = initial;
    this.onChange = onChange;
  }

  set(list: PendingAttachment[]): void {
    this.list.value = list;
    this.onChange?.(list);
  }

  remove(id: string): void {
    this.set(this.list.peek().filter((a) => a.id !== id));
  }

  clear(): void {
    this.set([]);
    this.overLimit.value = false;
  }

  /** Adds what fits; the notice shows when some didn't (not for drops). */
  add(items: PendingAttachment[], notice = true): void {
    const r = addWithin(this.list.peek(), items);
    this.set(r.list);
    this.overLimit.value = notice && r.over;
  }

  /** Prepares files (in order) and adds the ones that can go; failures are silent. */
  async addFiles(files: FileInput[], notice = true): Promise<void> {
    const ready = await Promise.all(files.map((f) => prepare(f, imageWorker, decodeElsewhere)));
    this.add(ready.filter((x): x is PendingAttachment => !!x), notice);
  }

  /** The "+" button: the system's file panel. */
  async pick(): Promise<void> {
    if (!hasBridge()) return;
    const files = await bridge().pickFiles(PICK_EXTENSIONS);
    await this.addFiles(files.filter((f) => f.bytes).map((f) => ({ name: f.name, bytes: f.bytes! })));
  }

  /** Files dropped on the session view (and image data dragged from elsewhere). */
  async drop(dt: DataTransfer): Promise<void> {
    const files = [...dt.files];
    if (!files.length) {
      for (const it of dt.items) {
        const f = it.kind === 'file' && it.type.startsWith('image/') ? it.getAsFile() : null;
        if (f) files.push(f);
      }
    }
    const inputs = await Promise.all(files.map(async (f) => ({ name: f.name, type: f.type, bytes: new Uint8Array(await f.arrayBuffer()) })));
    await this.addFiles(inputs, false);
  }

  /**
   * ⌘V in the box. Returns false when the paste is plain text (the field
   * takes it as usual). Otherwise the paste is taken and decided once the
   * clipboard's files are known: files first, then any text (inserted into
   * `field`), then one image.
   */
  paste(e: ClipboardEvent, field: HTMLTextAreaElement): boolean {
    const dt = e.clipboardData;
    if (!dt) return false;
    const images = [...dt.items].filter((i) => i.kind === 'file' && i.type.startsWith('image/'));
    const files = [...dt.files];
    if (!images.length && !files.length && !dt.types.includes('Files')) return false;
    e.preventDefault();
    const text = dt.getData('text/plain');
    const blobs = images.map((i) => ({ type: i.type, file: i.getAsFile() }));
    void (async () => {
      const paths = await clipboardFiles().catch(() => [] as string[]);
      const choice = pasteChoice({ files: paths, hasText: !!text, imageTypes: blobs.map((b) => b.type) });
      if (choice.kind === 'files') {
        const read = hasBridge() ? await bridge().readFiles(paths) : [];
        await this.addFiles(read.filter((f) => f.bytes).map((f) => ({ name: f.name, bytes: f.bytes! })));
      } else if (choice.kind === 'text') {
        field.focus();
        // As typed: one undo step, and an input event for the buffer.
        document.execCommand('insertText', false, text);
      } else if (choice.kind === 'image') {
        const f = blobs[choice.index].file;
        if (!f) return;
        const a = await prepareImage(new Uint8Array(await f.arrayBuffer()), blobs[choice.index].type, imageWorker);
        if (a) this.add([a]);
      } else if (files.some((f) => kindOf(f.name, f.type))) {
        // Files the page sees but the clipboard check didn't report.
        await this.addFiles(await Promise.all(files.map(async (f) => ({ name: f.name, type: f.type, bytes: new Uint8Array(await f.arrayBuffer()) }))));
      }
    })();
    return true;
  }
}
