// The image viewer (ImageAttachments.swift ImageViewer) on the UI kit's
// Sheet: the image at most 1100 x 780, its size "W × H", Copy (the image to
// the clipboard), Open in Preview (a temporary file in the default image
// app; [mac] the label stays on other platforms), Done (Esc).

import { render } from 'preact';
import { tr } from '../../shared/i18n.ts';
import type { Bridge } from '../../shared/bridge.ts';
import { CopyButton } from '../ui/copy.tsx';
import { Button, Sheet, SheetButtons } from '../ui/kit.ts';
import type { PendingAttachment } from '../composer/attachments.ts';
import type { LoadedImage } from './images.ts';

const bridge = (): Bridge | undefined => (window as unknown as { binary?: Bridge }).binary;

async function toPng(img: LoadedImage): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = img.width;
  c.height = img.height;
  const i = new Image();
  i.src = img.url;
  await i.decode();
  c.getContext('2d')!.drawImage(i, 0, 0);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode'))), 'image/png'));
}

async function copyImage(img: LoadedImage): Promise<void> {
  const b = bridge();
  if (b) return b.copyImage(new Uint8Array(await (await img.blob()).arrayBuffer()));
  // Without the main process: the async clipboard takes PNG only.
  const blob = await img.blob();
  const png = blob.type === 'image/png' ? blob : await toPng(img);
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}

async function openExternally(img: LoadedImage): Promise<void> {
  const blob = await img.blob();
  const ext = (blob.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'png';
  await bridge()?.openImage(new Uint8Array(await blob.arrayBuffer()), ext);
}

function Viewer({ img, onClose }: { img: LoadedImage; onClose: () => void }) {
  const s = Math.min(1, 1100 / img.width, 780 / img.height);
  const w = Math.round(img.width * s);
  return (
    <Sheet open onCancel={onClose} onDefault={onClose} width={Math.max(460, w + 40)} class="image-viewer" dismissOnBackdrop>
      <div class="iv-img"><img src={img.url} alt="" style={{ width: `${w}px`, aspectRatio: `${img.width} / ${img.height}` }} /></div>
      <SheetButtons leading={<span class="iv-size">{img.width} × {img.height}</span>}>
        <CopyButton write={() => copyImage(img)} />
        <Button onClick={() => void openExternally(img).catch(() => {})}>{tr('Open in Preview')}</Button>
        <Button kind="primary" onClick={onClose}>{tr('Done')}</Button>
      </SheetButtons>
    </Sheet>
  );
}

let host: HTMLElement | null = null;
let request = 0;

// Use the actual upload bytes. The strip thumbnail is only 240 px, and
// the page's connect-src policy does not allow fetch(data:...) for Copy.
export async function showPendingImage({ mediaType, data }: PendingAttachment): Promise<void> {
  const ticket = ++request;
  const image = new Image();
  const url = 'data:' + mediaType + ';base64,' + data;
  image.src = url;
  try { await image.decode(); } catch { return; }
  if (ticket !== request) return;
  showImageViewer({
    url, width: image.naturalWidth, height: image.naturalHeight,
    blob: async () => new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: mediaType }),
  });
}

export function showImageViewer(img: LoadedImage): void {
  closeImageViewer();
  host = document.createElement('div');
  document.body.appendChild(host);
  render(<Viewer img={img} onClose={closeImageViewer} />, host);
}

export function closeImageViewer(): void {
  request++;
  if (!host) return;
  render(null, host);
  host.remove();
  host = null;
}

export function imageViewerOpen(): boolean {
  return !!host;
}
