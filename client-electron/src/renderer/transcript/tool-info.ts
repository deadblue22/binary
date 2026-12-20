// Tool call presentation, after the Swift client's ToolInfo
// (client/Sources/Binary/Views/ToolCallView.swift): icon, tint, title and
// the one-line summary of the input.

import { tr } from '../../shared/i18n.ts';
import { path as formatPath } from '../ui/format.ts';

type Input = Record<string, unknown> | undefined;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The tool's icon, as an SF Symbol name (ToolInfo.icon); ui icons are keyed by these. */
export function toolIcon(name: string): string {
  switch (name) {
    case 'Bash': case 'BashOutput': case 'KillShell': return 'terminal';
    case 'Read': return 'doc.text';
    case 'Write': return 'square.and.pencil';
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return 'pencil.line';
    case 'Grep': return 'magnifyingglass';
    case 'Glob': return 'folder.badge.questionmark';
    case 'WebFetch': return 'globe';
    case 'WebSearch': return 'network';
    case 'Task': case 'Agent': return 'person.2';
    case 'TodoWrite': return 'checklist';
    case 'Skill': return 'wand.and.stars';
    case 'AskUserQuestion': case 'ask_question': return 'questionmark.bubble';
    case 'ExitPlanMode': case 'EnterPlanMode': return 'list.bullet.clipboard';
    default: return name.startsWith('mcp__') ? 'puzzlepiece.extension' : 'wrench.and.screwdriver';
  }
}

/** A palette role (CSS variable suffix) for the icon. */
export function toolTint(name: string): string {
  switch (name) {
    case 'Bash': case 'BashOutput': case 'KillShell': return 'focus';
    case 'Read': case 'Grep': case 'Glob': return 'running';
    case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit': return 'success';
    case 'WebFetch': case 'WebSearch': case 'Task': case 'Agent': return 'external';
    case 'TodoWrite': case 'ExitPlanMode': case 'EnterPlanMode': case 'AskUserQuestion': case 'ask_question': return 'warning';
    default: return 'muted';
  }
}

/** Summaries that are paths, commands or patterns read better in mono. */
export function monoSummary(name: string): boolean {
  return ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Grep', 'Glob'].includes(name);
}

export function toolTitle(name: string): string {
  if (name.startsWith('mcp__')) {
    const last = name.split('__').pop();
    return last || name;
  }
  return name;
}

/** Shortens a path under the session folder or the (server's) home folder. */
export function shortPath(p: string, cwd?: string, home?: string): string {
  return formatPath(p, cwd, home);
}

/**
 * The summary as a collapsed line shows it: on one line, and a long one cut
 * to its first and last 200 characters (it is cut in the middle anyway).
 */
export function lineSummary(summary: string): string {
  const s = summary.replace(/\n/g, ' ');
  return s.length > 400 ? s.slice(0, 200) + '…' + s.slice(-200) : s;
}

export function toolSummary(name: string, input: unknown, cwd?: string, home?: string): string {
  const o = (input && typeof input === 'object' ? input : undefined) as Input;
  const s = (k: string) => str(o?.[k]);
  switch (name) {
    case 'Bash': return s('description') ?? s('command') ?? '';
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': {
      const p = s('file_path');
      return p ? shortPath(p, cwd, home) : '';
    }
    case 'NotebookEdit': {
      const p = s('notebook_path');
      return p ? shortPath(p, cwd, home) : '';
    }
    case 'Grep': case 'Glob': return s('pattern') ?? '';
    case 'WebFetch': return s('url') ?? '';
    case 'WebSearch': return s('query') ?? '';
    case 'Task': case 'Agent': return s('description') ?? '';
    case 'Skill': return s('skill') ?? '';
    case 'TodoWrite': {
      const todos = o?.todos;
      return tr('{0} items', Array.isArray(todos) ? todos.length : 0);
    }
    case 'AskUserQuestion': case 'ask_question': {
      const qs = Array.isArray(o?.questions) ? (o!.questions as { question?: string }[]) : [];
      const first = qs[0]?.question ?? '';
      return qs.length > 1 ? `${first} (+${qs.length - 1})` : first;
    }
    default:
      if (o) {
        for (const k of Object.keys(o).sort()) {
          const v = str(o[k]);
          if (v) return v;
        }
      }
      return '';
  }
}
