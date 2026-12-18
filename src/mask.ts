/**
 * Hide passwords before text goes to the Action Output, a result page or a form message.
 * Two layers: commands that create or change accounts and passwords are hidden after their first words,
 * and everything else is cleaned by pattern (key = value pairs, URLs, known passwords).
 */

/** [pattern, replacement] where the whole match from the keyword to the end of the text is replaced. */
const ACCOUNT_COMMANDS: [RegExp, string][] = [
  [/\b((?:CREATE|ALTER)\s+(?:OR\s+REPLACE\s+)?(?:USER|ROLE|LOGIN|CREDENTIAL|SERVER|USER\s+MAPPING|DATABASE\s+LINK|SUBSCRIPTION|EXTERNAL\s+DATA\s+SOURCE))\b[\s\S]*/gi, '$1 *** (details hidden)'],
  [/\b(SET\s+PASSWORD)\b[\s\S]*/gi, '$1 *** (details hidden)'],
  [/\b(IDENTIFIED)\s+(?:WITH|BY|VIA|EXTERNALLY|GLOBALLY)\b[\s\S]*/gi, '$1 *** (details hidden)'],
  [/\b(sp_(?:addlogin|password|addremotelogin|addlinkedsrvlogin|addserver))\b[\s\S]*/gi, '$1 *** (details hidden)'],
  [/\b(CHANGE\s+(?:REPLICATION\s+)?(?:MASTER|SOURCE)|START\s+(?:REPLICA|SLAVE|GROUP_REPLICATION))\b[\s\S]*/gi, '$1 *** (details hidden)'],
  [/\b(ACL\s+SETUSER\s+\S+)[\s\S]*/gi, '$1 *** (details hidden)'],
  [/\b(createUser|updateUser|changeUserPassword|changeOwnPassword|createRole|updateRole)\b[\s\S]*/g, '$1 *** (details hidden)'],
  [/\b(CONFIG\s+SET)\b(?=[\s\S]*(?:pass|masterauth))[\s\S]*/gi, '$1 *** (details hidden)'],
  [/^(\s*(?:HSET|HMSET|HSETNX|SET|SETEX|GETSET)\s+(?=[\s\S]*(?:pass|pwd|secret|token))\S+)[\s\S]*/i, '$1 *** (values hidden)'],
  [/^(\s*["']?(?:AUTH|HELLO|MIGRATE))\b[\s\S]*/i, '$1 *** (details hidden)'],
  [/\b(CONFIG\s+SET\s+["']?(?:requirepass|masterauth|masteruser|tls-key-file-pass|[\w-]*pass[\w-]*)["']?)\s[\s\S]*/gi, '$1 *** (details hidden)'],
  [/\b(with args beginning with)[\s\S]*/gi, '$1 *** (hidden)'],
];

const KEY = String.raw`(?:[\w.-]{0,64}(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[\w-]{0,64}|pass(?:_?word)?)`;
const VALUE = String.raw`("(?:[^"\\]|\\.)*(?:"|\\?$)|'(?:[^'\\]|\\.)*(?:'|\\?$)|[^\s,;)}\]'"]+)`;

const MAX = 8000;

export function maskSecrets(text: string, secrets: (string | undefined)[] = []): string {
  let t = String(text);
  for (const s of secrets) if (s && s.length >= 3) t = t.split(s).join('***');
  // the patterns below are slow on very long text, and the pages show far less than this
  if (t.length > MAX) t = t.slice(0, MAX).replace(/:\/\/\S*$/, '://***');
  // the server's own "(using password: YES)" is not a secret, so keep it as it is
  const keep: string[] = [];
  t = t.replace(/\(using password: (?:YES|NO)\)/gi, (m) => `\u0000${keep.push(m) - 1}\u0000`);
  for (const [re, to] of ACCOUNT_COMMANDS) t = t.replace(re, to);
  t = t
    // user:password@host, also when the password holds / or @
    .replace(/(:\/\/[^\s:/@]*:)\S*@/g, '$1***@')
    // password('x'), password = 'x', PASSWORD 'x'
    .replace(/(\bPASSWORD\s*\(\s*)('(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$))/gi, '$1***')
    .replace(/(\bPASSWORD\s+)(N?'(?:[^']|'')*(?:'|$)|"(?:[^"]|"")*(?:"|$))/gi, '$1***')
    .replace(/\b(Bearer|Authorization["']?\s*[:=]\s*["']?\w+)\s+[\w.~+/=-]{8,}/gi, '$1 ***')
    // key = value and "key": value for anything that looks like a secret
    .replace(new RegExp(`(["']?\\b${KEY}["'\`\\]]?\\s*[:=]\\s*)${VALUE}`, 'gi'), '$1***')
    // column list and values of an INSERT into a table that holds secrets
    .replace(/(\b(?:INSERT|REPLACE)(?:\s+INTO)?\s+\S+\s*\([^)]*\b(?:password|passwd|pwd|secret|token|api[_-]?key)[^)]*\))[\s\S]*/gi, '$1 *** (values hidden)');
  return t.replace(/\u0000(\d+)\u0000/g, (_m, i) => keep[Number(i)]);
}

/** Column names whose values must not be written into the log. */
export const SENSITIVE_COLUMN = /pass|pwd|secret|token|key|hash|credential|salt|otp|pin$/i;
