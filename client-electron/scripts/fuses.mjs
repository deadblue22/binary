// Electron's fuses: options compiled into the Electron Framework binary that
// the app cannot change at run time. The fuse wire is a sentinel followed by
// a version byte, a length byte and one byte per fuse ('0' off, '1' on, 'r'
// removed). A universal binary has one wire per architecture; all are set.
// The order is @electron/fuses' FuseV1Options (wire version 1).

import { readFileSync, writeFileSync } from 'node:fs';

const SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');

export const FUSES = [
  'RunAsNode',
  'EnableCookieEncryption',
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
  'EnableEmbeddedAsarIntegrityValidation',
  'OnlyLoadAppFromAsar',
  'LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges',
  'WasmTrapHandlers',
];

/** Sets the named fuses in `file` (true on, false off); returns each wire's fuses as they are after. */
export function setFuses(file, wanted) {
  const buf = readFileSync(file);
  const wires = [];
  for (let at = buf.indexOf(SENTINEL); at >= 0; at = buf.indexOf(SENTINEL, at + 1)) {
    const v = at + SENTINEL.length;
    if (buf[v] !== 1) throw new Error(`fuse wire version ${buf[v]} in ${file}; only version 1 is known`);
    const len = buf[v + 1];
    for (const [name, on] of Object.entries(wanted)) {
      const i = FUSES.indexOf(name);
      if (i < 0) throw new Error(`unknown fuse ${name}`);
      if (i >= len) throw new Error(`fuse ${name} is not on this Electron's wire (${len} fuses)`);
      if (buf[v + 2 + i] === 0x72) throw new Error(`fuse ${name} was removed from this Electron`);
      buf[v + 2 + i] = on ? 0x31 : 0x30;
    }
    wires.push(Object.fromEntries(FUSES.slice(0, len).map((n, i) => [n, String.fromCharCode(buf[v + 2 + i])])));
  }
  if (!wires.length) throw new Error(`no fuse wire in ${file}`);
  writeFileSync(file, buf);
  return wires;
}
