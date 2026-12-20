// The image pipeline off the page's main thread (ImageProcessor.prepare):
// decode with the EXIF orientation applied, redraw with the long side at
// most 2000 px as PNG, re-encode as JPEG 0.85 when the PNG is over 3.5 MB,
// drop it when still over 5 MB; GIF and WebP up to 5 MB pass through
// untouched. Every image gets a 240 px thumbnail. Also base64 for documents.
// Built as dist/renderer/image-worker.js (a classic worker).

import { afterPng, fitSize, fitsLimit, JPEG_QUALITY, passesThrough, THUMB_SIDE } from './attachments.ts';

export type ImageRequest = { id: number; op: 'image'; bytes: Uint8Array; type: string } | { id: number; op: 'b64'; bytes: Uint8Array };
export type ImageReply = { id: number; value: unknown };

export function base64(bytes: Uint8Array): string {
  const native = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function draw(bmp: ImageBitmap, w: number, h: number, type: string, quality?: number): Promise<Blob> {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, w, h);
  return canvas.convertToBlob(quality === undefined ? { type } : { type, quality });
}

async function image(bytes: Uint8Array, type: string) {
  // Orientation from the EXIF data, as kCGImageSourceCreateThumbnailWithTransform.
  const bmp = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }), { imageOrientation: 'from-image' });
  try {
    const t = fitSize(bmp.width, bmp.height, THUMB_SIDE);
    const thumb = 'data:image/png;base64,' + base64(new Uint8Array(await (await draw(bmp, t.width, t.height, 'image/png')).arrayBuffer()));
    if (passesThrough(type, bytes.length)) return { mediaType: type, data: base64(bytes), size: bytes.length, thumb };
    const s = fitSize(bmp.width, bmp.height);
    let out = await draw(bmp, s.width, s.height, 'image/png');
    let mediaType = 'image/png';
    if (afterPng(out.size) === 'jpeg') {
      out = await draw(bmp, s.width, s.height, 'image/jpeg', JPEG_QUALITY);
      mediaType = 'image/jpeg';
    }
    if (!fitsLimit(out.size)) return null;
    return { mediaType, data: base64(new Uint8Array(await out.arrayBuffer())), size: out.size, thumb };
  } finally {
    bmp.close();
  }
}

if (typeof self !== 'undefined' && typeof (self as unknown as { importScripts?: unknown }).importScripts === 'function') {
  self.onmessage = async (e: MessageEvent<ImageRequest>) => {
    const m = e.data;
    let value: unknown = null;
    try {
      value = m.op === 'image' ? await image(m.bytes, m.type) : base64(m.bytes);
    } catch {
      value = null; // Failures are silent: the file is not attached.
    }
    (self as unknown as Worker).postMessage({ id: m.id, value } satisfies ImageReply);
  };
}
