// A command run is a view over consecutive slots. Preserve the individual
// items (including their ids, search hits and card expansion state).
import { KIND, ST, type RowMeta } from './prep.ts';

export interface CommandGroup {
  first: number;
  last: number;
  commands: number;
  open: boolean;
}

function commandKind(m: RowMeta): 'command' | 'rename' | undefined {
  if (m.k !== KIND.tool || m.status !== ST.ok) return;
  if (m.tool === 'Bash' || m.tool === 'run_command') return 'command';
  if (m.name === 'set_thread_title') return 'rename';
}

interface Member {
  meta: RowMeta;
  expanded: boolean;
  group?: CommandGroup;
}

/** Scan only the changed range and the runs touching its edges. A pending
 * or failed call always has its own visible row, even between two runs. */
export function groupCommands(
  from: number, to: number,
  at: (pos: number) => Member | undefined,
  assign: (pos: number, group?: CommandGroup) => void,
): void {
  const kind = (pos: number) => {
    const row = at(pos);
    return row && commandKind(row.meta);
  };
  if (from >= to) return;
  if (kind(from) || at(from)?.group) {
    while (kind(from - 1)) from--;
  }
  if (kind(to - 1) || at(to - 1)?.group) {
    while (kind(to)) to++;
  }
  for (let p = from; p < to;) {
    if (!kind(p)) {
      if (at(p)?.group) assign(p);
      p++;
      continue;
    }
    const first = p;
    let commands = 0;
    let open = false;
    while (p < to && kind(p)) {
      const row = at(p)!;
      if (kind(p) === 'command') commands++;
      open ||= row.group?.open ?? row.expanded;
      p++;
    }
    const group = commands >= 2 ? { first, last: p - 1, commands, open } : undefined;
    for (let i = first; i < p; i++) if (group || at(i)?.group) assign(i, group);
  }
}
