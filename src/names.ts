/** Schema and table travel together as one string; a dot or backslash inside a name is escaped. */
const esc = (s: string) => s.replace(/[\\.]/g, (c) => '\\' + c);

export const joinName = (...parts: string[]) => parts.map(esc).join('.');

export function splitName(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) cur += s[++i];
    else if (s[i] === '.') {
      out.push(cur);
      cur = '';
    } else cur += s[i];
  }
  out.push(cur);
  return out;
}

/** Readable form, for labels and messages only. */
export const displayName = (s: string) => splitName(s).join('.');
