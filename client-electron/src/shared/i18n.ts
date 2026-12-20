// UI strings are written in English at the call site, `tr('Show more')` or
// with values `tr('{0} older hidden', n)`, keyed by that English text exactly
// as the Swift client's translation table (client/Resources/zh-Hans.json) is,
// so that table can be loaded with setTranslations() to switch language.

let table: Record<string, string> | undefined;

export function setTranslations(t: Record<string, string> | undefined): void {
  table = t;
}

const wide = (c: string) => (c.codePointAt(0) ?? 0) >= 0x2e80;
const latin = (c: string) => /[A-Za-z0-9]/.test(c);

/** Fills {0}, {1}… In translated (CJK) text a Latin value gets a space where it meets a CJK character, as in Swift's Phrase.fill. */
function fill(template: string, values: unknown[], spaced: boolean): string {
  if (!values.length) return template;
  return template.replace(/\{(\d+)\}/g, (m, n: string, offset: number, all: string) => {
    const i = Number(n);
    if (i >= values.length) return m;
    let v = String(values[i]);
    if (spaced && v) {
      const before = all[offset - 1];
      const after = all[offset + m.length];
      if (before && wide(before) && latin(v[0])) v = ' ' + v;
      if (after && wide(after) && latin(v[v.length - 1])) v += ' ';
    }
    return v;
  });
}

export function tr(key: string, ...values: unknown[]): string {
  const t = table?.[key];
  return t !== undefined ? fill(t, values, true) : fill(key, values, false);
}
