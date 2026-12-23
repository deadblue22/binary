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
    // Compaction can append another copy of a preserved message with
    // its parent rewritten to the summary. Keep its original ancestry.
    if (!m.uuid || byUuid.has(m.uuid)) continue;
    byUuid.set(m.uuid, m);
    at.set(m.uuid, order.push(m) - 1);
  }
  const isBoundary = (m: Line) => m.subtype === 'compact_boundary' || m.logicalParentUuid !== undefined;
  const resolve = (b: Line): Line | undefined => {
    const index = at.get(b.uuid!)!;
    // A preserved tail can be written *after* the boundary with the summary
    // as its parent. Following that link would loop back into this segment.
    if (b.logicalParentUuid && (at.get(b.logicalParentUuid) ?? Infinity) < index) {
      return byUuid.get(b.logicalParentUuid);
    }
    for (let i = index - 1; i >= 0; i--) {
      const m = order[i];
      if (!m.isSidechain && (m.type === 'user' || m.type === 'assistant' || m.type === 'system')) return m;
    }
    return undefined;
  };

  // Claude can insert several attachments between a boundary and its
  // summary. Follow their parent links, never a neighbouring branch.
  const seen = new Set<string>();
  let m = byUuid.get(first.uuid ?? '');
  while (m?.uuid && !isBoundary(m)) {
    if (seen.has(m.uuid) || m.isSidechain) return [];
    seen.add(m.uuid);
    m = m.parentUuid ? byUuid.get(m.parentUuid) : undefined;
    if (m?.type === 'user' || m?.type === 'assistant') return [];
  }

  const earlier: RawMessage[] = [];
  while (m?.uuid && !seen.has(m.uuid)) {
    seen.add(m.uuid);
    if ((m.type === 'user' || m.type === 'assistant') && !m.isSidechain) earlier.push(m);
    m = isBoundary(m) ? resolve(m) : m.parentUuid ? byUuid.get(m.parentUuid) : undefined;
  }
  return earlier.reverse();
}
