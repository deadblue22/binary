// Conversation history across /compact: the Agent SDK follows each message's
// parentUuid, which is null at a compaction boundary, so it only returns what
// came after the newest one. The boundary's logicalParentUuid names the last
// message before it, which lets the earlier segments be walked from the file.

import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RawMessage } from './normalize.js';

/** Where Claude Code stores a session's transcript (documented layout). */
export function transcriptPath(id: string, cwd: string): string {
  const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(base, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
}

/** A session's transcript, also when its folder is named after another directory. */
export function findTranscript(id: string, cwd: string): string {
  const path = cwd ? transcriptPath(id, cwd) : '';
  if (path && existsSync(path)) return path;
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  try {
    for (const p of readdirSync(projects)) {
      const f = join(projects, p, `${id}.jsonl`);
      if (existsSync(f)) return f;
    }
  } catch {
    // no projects folder
  }
  return '';
}

interface Line extends RawMessage {
  parentUuid?: string | null;
  logicalParentUuid?: string | null;
}

/**
 * The messages before the compaction that precedes `first` (the oldest message
 * the SDK returned), oldest first. Empty when `first` is not the start of a
 * compacted segment or the file cannot be read.
 */
export async function earlierMessages(file: string, first: RawMessage): Promise<RawMessage[]> {
  if (!file || !first.isCompactSummary) return [];
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return [];
  }
  const byUuid = new Map<string, Line>();
  // Where each line sits in the file, for boundaries whose logical parent was never written.
  const order: Line[] = [];
  const at = new Map<string, number>();
  for (const raw of text.split('\n')) {
    if (!raw.includes('"uuid"')) continue;
    let m: Line;
    try {
      m = JSON.parse(raw) as Line;
    } catch {
      continue;
    }
    if (!m.uuid) continue;
    byUuid.set(m.uuid, m);
    at.set(m.uuid, order.push(m) - 1);
  }
  const resolve = (b: Line): Line | undefined => {
    const direct = b.logicalParentUuid ? byUuid.get(b.logicalParentUuid) : undefined;
    if (direct) return direct;
    for (let i = (at.get(b.uuid ?? '') ?? 0) - 1; i >= 0; i--) {
      if (order[i].type === 'user' || order[i].type === 'assistant' || order[i].type === 'system') return order[i];
    }
    return undefined;
  };
  const segments: RawMessage[][] = [];
  const seen = new Set<string>();
  // The summary hangs below the boundary; the boundary points at the previous segment's last message.
  let boundary = byUuid.get((byUuid.get(first.uuid ?? '') as Line | undefined)?.parentUuid ?? '');
  let m = boundary?.logicalParentUuid !== undefined && boundary ? resolve(boundary) : undefined;
  while (m && m.uuid && !seen.has(m.uuid)) {
    const seg: RawMessage[] = [];
    boundary = undefined;
    while (m && m.uuid && !seen.has(m.uuid)) {
      seen.add(m.uuid);
      if ((m.type === 'user' || m.type === 'assistant') && !m.isSidechain) seg.push(m);
      if (m.logicalParentUuid !== undefined) {
        boundary = m; // this segment's own boundary
        break;
      }
      m = m.parentUuid ? byUuid.get(m.parentUuid) : undefined;
    }
    segments.push(seg.reverse());
    m = boundary ? resolve(boundary) : undefined;
  }
  return segments.reverse().flat();
}
