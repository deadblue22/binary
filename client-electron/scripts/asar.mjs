// Writes an asar archive (Electron's read-only app archive) from a folder, with
// the per-file integrity blocks Electron checks when the
// EnableEmbeddedAsarIntegrityValidation fuse is on, and returns the header
// hash that goes in Info.plist (ElectronAsarIntegrity). The format is
// @electron/asar's: a Chromium pickle holding the header's size, a pickle
// holding the header (JSON: the tree, each file's size, offset as a string
// and integrity), then the files' bytes in header order.
//
//   import { writeAsar } from './asar.mjs';
//   const { headerHash } = writeAsar('build/app', 'Resources/app.asar');

import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const BLOCK = 4 * 1024 * 1024;
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function integrity(data) {
  const blocks = [];
  for (let i = 0; i < data.length; i += BLOCK) blocks.push(sha256(data.subarray(i, i + BLOCK)));
  if (!blocks.length) blocks.push(sha256(Buffer.alloc(0)));
  return { algorithm: 'SHA256', hash: sha256(data), blockSize: BLOCK, blocks };
}

/** A pickle with one uint32 or one string payload (Chromium base::Pickle, 4-byte aligned). */
function pickleUInt32(n) {
  const b = Buffer.alloc(8);
  b.writeUInt32LE(4, 0);
  b.writeUInt32LE(n, 4);
  return b;
}

function pickleString(s) {
  const str = Buffer.from(s, 'utf8');
  const padded = (str.length + 3) & ~3;
  const b = Buffer.alloc(8 + padded);
  b.writeUInt32LE(4 + padded, 0);
  b.writeUInt32LE(str.length, 4);
  str.copy(b, 8);
  return b;
}

export function writeAsar(src, dest) {
  const files = [];
  let offset = 0;
  const walk = (dir) => {
    const node = { files: {} };
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isDirectory()) node.files[name] = walk(p);
      else if (st.isFile()) {
        const data = readFileSync(p);
        node.files[name] = { size: data.length, offset: String(offset), integrity: integrity(data) };
        offset += data.length;
        files.push(data);
      } else throw new Error(`asar: not a file or folder: ${p}`);
    }
    return node;
  };
  const header = JSON.stringify(walk(src));
  const headerPickle = pickleString(header);
  const fd = openSync(dest, 'w');
  try {
    writeSync(fd, pickleUInt32(headerPickle.length));
    writeSync(fd, headerPickle);
    for (const f of files) writeSync(fd, f);
  } finally {
    closeSync(fd);
  }
  return { headerHash: sha256(header), files: files.length, bytes: offset };
}

/** Reads an asar archive written by writeAsar (or @electron/asar): path -> bytes, for every file in it. */
export function readAsar(file) {
  const buf = readFileSync(file);
  const headerSize = buf.readUInt32LE(4);
  const strLen = buf.readUInt32LE(12);
  const header = JSON.parse(buf.subarray(16, 16 + strLen).toString('utf8'));
  const base = 8 + headerSize;
  const out = new Map();
  const walk = (node, prefix) => {
    for (const [name, v] of Object.entries(node.files)) {
      const p = prefix ? `${prefix}/${name}` : name;
      if (v.files) walk(v, p);
      else out.set(p, buf.subarray(base + Number(v.offset), base + Number(v.offset) + v.size));
    }
  };
  walk(header, '');
  return out;
}
