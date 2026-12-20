// UI strings are written in English at the call site, `tr('Show more')` or
// with values `tr('{0} older hidden', n)`, keyed by that English text exactly
// as the Swift client's translation table (client/Resources/zh-Hans.json) is.
// The language is a setting (English by default, no locale detection); the
// renderer switches it with setLanguage() (renderer/state/appearance.ts does
// that when the setting changes) and the main process does the same for its
// menus and dialogs. Each JS context (main, every renderer, every worker)
// has its own table.

export type Language = 'en' | 'zh';

let table: Record<string, string> | undefined;
let lang: Language = 'en';
const listeners = new Set<(l: Language) => void>();

/** Sets the table directly (tests, workers). A table means Chinese. */
export function setTranslations(t: Record<string, string> | undefined): void {
  table = t;
  lang = t ? 'zh' : 'en';
}

/** Switches the language: `zh` with its table (zh-Hans.json), `en` with none. Listeners run after the switch. */
export function setLanguage(l: Language, zhTable?: Record<string, string>): void {
  setTranslations(l === 'zh' ? (zhTable ?? table ?? {}) : undefined);
  for (const fn of listeners) fn(lang);
}

export function language(): Language {
  return lang;
}

/** The table in use (to hand to a worker), or undefined in English. */
export function translations(): Record<string, string> | undefined {
  return table;
}

export function onLanguage(fn: (l: Language) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** BCP 47 locale for dates and numbers (Format.locale). */
export function locale(l: Language = lang): string {
  return l === 'zh' ? 'zh-CN' : 'en-US';
}

/** The Accept-Language header every request sends, so the server words its text in the UI language. */
export function acceptLanguage(l: Language): string {
  return l === 'zh' ? 'zh-CN,zh;q=0.9,en;q=0.5' : 'en';
}

const wide = (c: string) => (c.codePointAt(0) ?? 0) >= 0x2e80;
const latin = (c: string) => /[A-Za-z0-9]/.test(c);

/** Fills {0}, {1}… In translated (CJK) text a Latin value gets a space where it meets a CJK character, as in Swift's Phrase.fill. */
function fill(template: string, values: unknown[], spaced: boolean): string {
  if (!values.length) return template;
  // As Phrase.fill: left to right, stopping at the first brace that isn't a
  // value's place; the character before a value is the output so far.
  let out = '';
  let rest = template;
  for (;;) {
    const open = rest.indexOf('{');
    const close = open < 0 ? -1 : rest.indexOf('}', open);
    if (close < 0) break;
    const n = rest.slice(open + 1, close);
    if (!/^\d+$/.test(n) || Number(n) >= values.length) break;
    out += rest.slice(0, open);
    let v = String(values[Number(n)]);
    if (spaced && v) {
      const before = out[out.length - 1];
      const after = rest[close + 1];
      if (before && wide(before) && latin(v[0])) v = ' ' + v;
      if (after && wide(after) && latin(v[v.length - 1])) v += ' ';
    }
    out += v;
    rest = rest.slice(close + 1);
  }
  return out + rest;
}

/** The UI text for an English key; per-string fallback to English. */
export function tr(key: string, ...values: unknown[]): string {
  const t = table?.[key];
  return t !== undefined ? fill(t, values, true) : fill(key, values, false);
}
