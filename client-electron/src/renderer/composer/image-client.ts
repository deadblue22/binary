// The page's side of the image worker (image-worker.ts), started on first use.

import type { ImageWorkerApi } from './attachments.ts';
import type { ImageReply, ImageRequest } from './image-worker.ts';

let worker: Worker | null = null;
let nextId = 1;
const waiting = new Map<number, (v: unknown) => void>();

type Request = { op: 'image'; bytes: Uint8Array; type: string } | { op: 'b64'; bytes: Uint8Array };

function call<T>(m: Request): Promise<T> {
  if (!worker) {
    worker = new Worker('./image-worker.js');
    worker.onmessage = (e: MessageEvent<ImageReply>) => {
      const done = waiting.get(e.data.id);
      waiting.delete(e.data.id);
      done?.(e.data.value);
    };
  }
  const id = nextId++;
  // A copy goes over: the caller may keep its bytes.
  const bytes = m.bytes.slice();
  return new Promise((resolve) => {
    waiting.set(id, resolve as (v: unknown) => void);
    worker!.postMessage({ ...m, id, bytes } as ImageRequest, [bytes.buffer]);
  });
}

export const imageWorker: ImageWorkerApi = {
  image: (bytes, type) => call({ op: 'image', bytes, type }),
  base64: (bytes) => call<string | null>({ op: 'b64', bytes }).then((v) => v ?? ''),
};
