// Images of user messages (ImageAttachments.swift RemoteImageThumb,
// ImageViewer). A message's image is addressed by its server key; the
// transcript turns a key into a URL with `Transcript.imageUrl` (the session
// sets it from shared/protocol.ts imageUrl: app://app/image/…, served by the
// main process from the network process and its cache). Decoded images are
// cached per URL and dropped oldest first.

import { tr } from '../../shared/i18n.ts';
import { esc } from '../ui/html.ts';

export interface LoadedImage {
  /** Shown as is: the page's CSP takes app:// and data: images, not blob: URLs. */
  url: string;
  width: number;
  height: number;
  /** The encoded bytes (Copy, Open in Preview). */
  blob(): Promise<Blob>;
}

const MAX_CACHED = 120;
const cache = new Map<string, Promise<LoadedImage | null>>();

/** The image at `url`, fetched and decoded once; null when it is unavailable. */
export function loadImage(url: string): Promise<LoadedImage | null> {
  let p = cache.get(url);
  if (p) {
    cache.delete(url);
    cache.set(url, p);
    return p;
  }
  p = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const img = await fetchImage(url);
      if (img || attempt) return img;
      // A first request can come before the network process has the session open: once more.
      await new Promise((r) => setTimeout(r, 1500));
    }
    return null;
  })();
  cache.set(url, p);
  // Failures are not remembered: the next mount asks again.
  void p.then((x) => {
    if (!x && cache.get(url) === p) cache.delete(url);
  });
  if (cache.size > MAX_CACHED) {
    const oldest = cache.keys().next().value as string;
    cache.delete(oldest);
  }
  return p;
}

async function fetchImage(url: string): Promise<LoadedImage | null> {
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    return null;
  }
  return { url, width: img.naturalWidth, height: img.naturalHeight, blob: () => fetch(url).then((r) => r.blob()) };
}

/** Fills a placeholder thumbnail (`.thumb`) with its image, or the unavailable mark. */
export function fillThumb(el: HTMLElement, img: LoadedImage | null): void {
  if (!el.isConnected && !el.parentElement) return;
  el.classList.remove('ph');
  if (!img) {
    el.classList.add('failed');
    el.innerHTML = `<span class="sym i-photo-badge-exclamationmark"></span><span class="fail">${esc(tr('Image unavailable'))}</span>`;
    return;
  }
  // Fit within (1.6 h) x h at the image's aspect, scaled up or down (resizable, aspect fit).
  const h = parseFloat(el.style.getPropertyValue('--h')) || 150;
  const scale = Math.min((h * 1.6) / img.width, h / img.height);
  el.innerHTML = '';
  const i = document.createElement('img');
  i.src = img.url;
  i.width = Math.max(1, Math.round(img.width * scale));
  i.height = Math.max(1, Math.round(img.height * scale));
  i.draggable = false;
  el.appendChild(i);
  el.title = tr('Click to enlarge');
  el.classList.add('loaded');
}
