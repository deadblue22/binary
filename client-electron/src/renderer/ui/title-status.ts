// The `[status]subject` convention of session titles (Models/TitleStatus.swift):
// a leading `[…]` or `【…】` of at most 80 characters is a status; it is done
// when it (or its first word) is one of a fixed set, unless it ends in "?".

const PAIRS: Record<string, string> = { '[': ']', '【': '】' };
const DONE = new Set(['done', 'stopped', '已完成', '已停止']);

export interface TitleStatus {
  status: string;
  subject: string;
}

export function titleStatus(title: string): TitleStatus | undefined {
  const t = title.trim();
  const close = PAIRS[t[0]];
  if (!close) return undefined;
  const end = t.indexOf(close, 1);
  if (end < 0) return undefined;
  const status = t.slice(1, end).trim();
  if (!status || [...status].length > 80) return undefined;
  return { status, subject: t.slice(end + 1).trim() };
}

export function isDone(st: TitleStatus): boolean {
  const s = st.status.toLowerCase();
  if (DONE.has(s)) return true;
  if (s.endsWith('?') || s.endsWith('？')) return false;
  const first = s.split(/[\s·,:;，：；、|/✅✔︎]+/).filter(Boolean)[0] ?? s;
  return DONE.has(first);
}

/** The title carries a status that isn't done: it stays in Recent. */
export function isOpenTitle(title: string): boolean {
  const st = titleStatus(title);
  return !!st && !isDone(st);
}
