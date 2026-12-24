// Images and documents waiting to be sent with a message
// (Views/ImageAttachments.swift): what can be attached, the limits, and the
// image pipeline's decisions. The pixel work (decode with EXIF orientation,
// resize, encode, base64) runs in a worker (image-worker.ts); this module
// decides and keeps the page's main thread free.

import type { WireImage } from '../../shared/wire.ts';

export const MAX_PER_MESSAGE = 20;
export const MAX_DOCUMENT_BYTES = 24_000_000;
export const MAX_SIDE = 2000;
export const MAX_BYTES = 5_000_000;
export const JPEG_ABOVE = 3_500_000;
export const JPEG_QUALITY = 0.85;
export const THUMB_SIDE = 240;
export const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** An attachment ready to send. */
export interface PendingAttachment {
  id: string;
  mediaType: string;
  /** Base64 of the bytes sent. */
  data: string;
  /** Bytes sent (before base64). */
  size: number;
  /** A document's file name; images have none. */
  name?: string;
  /** An image's 240 px thumbnail (a data: URL); documents have none. */
  thumb?: string;
}

export type PendingImage = PendingAttachment & { thumb: string };
export const hasThumbnail = (a: PendingAttachment): a is PendingImage => !!a.thumb;

export const toWire = (a: PendingAttachment): WireImage => (a.name !== undefined ? { mediaType: a.mediaType, data: a.data, name: a.name } : { mediaType: a.mediaType, data: a.data });

// ---- kinds -------------------------------------------------------------------

const IMAGE_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', avif: 'image/avif', ico: 'image/x-icon',
};

/**
 * Text-like files the picker offers and that go as UTF-8 text/plain: plain
 * text, source code, JSON, XML, CSV, YAML and Markdown (the UTTypes of
 * ImageProcessor.documentTypes, as extensions).
 */
export const TEXT_EXTENSIONS = [
  'txt', 'text', 'log', 'md', 'markdown', 'json', 'jsonl', 'xml', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm', 'swift', 'java', 'kt', 'kts', 'scala', 'go', 'rs', 'py', 'rb', 'pl', 'pm', 'php',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'css', 'scss', 'less', 'html', 'htm', 'sh', 'bash', 'zsh', 'fish', 'sql', 'r', 'lua', 'dart',
  'cs', 'fs', 'ex', 'exs', 'erl', 'hs', 'clj', 'vue', 'svelte', 'gradle', 'make', 'mk', 'cmake', 'patch', 'diff', 'tex', 'rst', 'org', 'proto', 'graphql', 'tf',
];
const TEXT_SET = new Set(TEXT_EXTENSIONS);

/** Every extension the "+" picker accepts (images, PDF, Word and the text-like ones). */
export const PICK_EXTENSIONS = [...Object.keys(IMAGE_EXT), 'pdf', 'docx', ...TEXT_EXTENSIONS];

export type FileKind = 'image' | 'pdf' | 'docx' | 'text';

export function extension(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** What a file is, from its name (as the Swift client goes by the extension's UTType), else its media type; null for anything else. */
export function kindOf(name: string, type = ''): FileKind | null {
  const ext = extension(name);
  if (ext) {
    if (ext in IMAGE_EXT) return 'image';
    if (ext === 'pdf') return 'pdf';
    if (ext === 'docx') return 'docx';
    if (TEXT_SET.has(ext)) return 'text';
    return null;
  }
  if (type.startsWith('image/')) return 'image';
  if (type === 'application/pdf') return 'pdf';
  if (type === DOCX_TYPE) return 'docx';
  if (type.startsWith('text/')) return 'text';
  return null;
}

export function imageTypeOf(name: string, type = ''): string {
  return IMAGE_EXT[extension(name)] ?? type ?? '';
}

/** The media type a document goes as. */
export const documentMediaType = (k: Exclude<FileKind, 'image'>) => (k === 'pdf' ? 'application/pdf' : k === 'docx' ? DOCX_TYPE : 'text/plain');

/** Text must be UTF-8: other encodings would reach the agent garbled. */
export function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

// ---- the image pipeline's decisions -------------------------------------------

/** GIF and WebP (animated formats) up to 5 MB go as they are; everything else is redrawn. */
export function passesThrough(mediaType: string, bytes: number): boolean {
  return (mediaType === 'image/gif' || mediaType === 'image/webp') && bytes <= MAX_BYTES;
}

/** The redrawn size: the long side at most 2000 px, never enlarged. */
export function fitSize(w: number, h: number, max = MAX_SIDE): { width: number; height: number } {
  const long = Math.max(w, h);
  if (long <= max) return { width: w, height: h };
  const k = max / long;
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/** After the PNG is made: keep it, re-encode as JPEG (over 3.5 MB), or (the JPEG still over 5 MB) drop the image. */
export function afterPng(pngBytes: number): 'png' | 'jpeg' {
  return pngBytes > JPEG_ABOVE ? 'jpeg' : 'png';
}

export const fitsLimit = (bytes: number) => bytes <= MAX_BYTES;

// ---- the list ----------------------------------------------------------------

/**
 * Adds what fits under 20 per message. `notice`: there was more than room
 * (the box says "Up to 20 files per message." for paste and the picker; a
 * drop says nothing).
 */
export function addWithin<T>(list: T[], add: T[], max = MAX_PER_MESSAGE): { list: T[]; over: boolean } {
  const room = max - list.length;
  return { list: list.concat(add.slice(0, Math.max(room, 0))), over: add.length > room };
}

/**
 * What a paste carries, first match wins: files (that can be attached),
 * then any text (pasting rich text pastes text), then one image.
 */
export type PasteChoice = { kind: 'files' } | { kind: 'text' } | { kind: 'image'; index: number } | { kind: 'none' };

export const PASTE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/tiff'];

export function pasteChoice(o: { files: string[]; hasText: boolean; imageTypes: string[] }): PasteChoice {
  if (o.files.some((f) => kindOf(f) !== null)) return { kind: 'files' };
  if (o.hasText) return { kind: 'text' };
  for (const t of PASTE_IMAGE_TYPES) {
    const i = o.imageTypes.indexOf(t);
    if (i >= 0) return { kind: 'image', index: i };
  }
  return { kind: 'none' };
}

// ---- preparing files ---------------------------------------------------------

/** A file's bytes and name, from a drop, a paste or the picker. */
export interface FileInput {
  name: string;
  type?: string;
  bytes: Uint8Array;
}

export interface ImageWorkerApi {
  /** An image redrawn (or passed through) with its thumbnail; null when it can't be read or stays over 5 MB. */
  image(bytes: Uint8Array, mediaType: string): Promise<{ mediaType: string; data: string; size: number; thumb: string } | null>;
  base64(bytes: Uint8Array): Promise<string>;
}

let nextId = 1;

/** Prepares a file to send; null for one that can't go (failures are silent). `decodeElsewhere` reads formats the worker can't (HEIC). */
export async function prepare(f: FileInput, worker: ImageWorkerApi, decodeElsewhere?: (bytes: Uint8Array) => Promise<Uint8Array | null>): Promise<PendingAttachment | null> {
  const kind = kindOf(f.name, f.type);
  if (!kind) return null;
  const id = `a${nextId++}`;
  if (kind === 'image') {
    const type = imageTypeOf(f.name, f.type);
    let r = await worker.image(f.bytes, type).catch(() => null);
    if (!r && decodeElsewhere) {
      const png = await decodeElsewhere(f.bytes).catch(() => null);
      if (png) r = await worker.image(png, 'image/png').catch(() => null);
    }
    return r ? { id, ...r } : null;
  }
  if (f.bytes.length > MAX_DOCUMENT_BYTES) return null;
  if (kind === 'text' && !isUtf8(f.bytes)) return null;
  const data = await worker.base64(f.bytes);
  return { id, mediaType: documentMediaType(kind), data, size: f.bytes.length, name: f.name.slice(f.name.lastIndexOf('/') + 1) };
}

/** The pasted image as an attachment (it has no name: an image). */
export async function prepareImage(bytes: Uint8Array, mediaType: string, worker: ImageWorkerApi): Promise<PendingAttachment | null> {
  const r = await worker.image(bytes, mediaType).catch(() => null);
  return r ? { id: `a${nextId++}`, ...r } : null;
}
