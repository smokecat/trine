import { SPEECH_MAX_CONTEXT_TERMS, SPEECH_MAX_TERM_LEN } from '@trine/core/protocol';
import type { SpeechReplacement } from '@trine/core/types';
import type { TimelineEntry } from '@/lib/reducer.ts';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'not', 'are', 'was',
  'were', 'been', 'will', 'would', 'could', 'should', 'into', 'about', 'after', 'before',
  'http', 'https', 'true', 'false', 'null', 'undefined', 'const', 'let', 'var', 'return',
  'function', 'async', 'await', 'import', 'export', 'default', 'class', 'type', 'interface',
  'string', 'number', 'boolean', 'object', 'array', 'error', 'info', 'warn', 'debug',
  'home', 'users', 'workspace', 'src', 'apps', 'packages', 'dist', 'test', 'tests',
]);

const SENSITIVE_TERM_RE = /(?:^|[_-])(?:key|token|secret|pass(?:word)?|auth|bearer|cookie|cred|pem|jwt|apikey)(?:$|[_-])|^(?:sk|pk|ghp|gho|ghu|ghs|xox[baprs]|akia|eyj)[-_a-z0-9]*/i;
const HOST_OR_TLD_RE = /\.(?:com|net|org|io|dev|app|cloud|cn|sg|local|internal|lan)$/i;
const CODE_FILE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|c|cc|cpp|h|hpp|css|html|json|yaml|yml|toml|sql|sh|md)$/i;
const TERM_RE = /\b[A-Za-z][A-Za-z0-9._-]{1,31}\b/g;

function looksLikeSecretOrNoise(clean: string): boolean {
  if (clean.length > Math.min(32, SPEECH_MAX_TERM_LEN)) return true;
  if (SENSITIVE_TERM_RE.test(clean)) return true;
  if (HOST_OR_TLD_RE.test(clean)) return true;
  // Pure hex strings (hashes / IDs) or high-digit random tokens.
  if (clean.length >= 8 && /^[a-f0-9]+$/i.test(clean)) return true;
  const digits = (clean.match(/[0-9]/g) ?? []).length;
  if (digits >= 4 && digits / clean.length >= 0.35) return true;
  return false;
}

function isSalientTerm(token: string): boolean {
  const clean = token.replace(/^[._-]+|[._-]+$/g, '');
  if (clean.length < 2 || looksLikeSecretOrNoise(clean)) return false;
  if (STOP_WORDS.has(clean.toLowerCase())) return false;
  // Allow code filenames, camelCase / PascalCase / acronym-prefix identifiers, and hyphen/underscore identifiers.
  if (CODE_FILE_EXT_RE.test(clean)) return true;
  if (clean.includes('.')) return false;
  if (/[a-z][A-Z]/.test(clean) || /[A-Z]{2,}[a-z]/.test(clean)) return true;
  if (/^[A-Z]{2,6}[0-9]*$/.test(clean)) return true;
  if (/[-_]/.test(clean) && /[A-Za-z]/.test(clean)) return true;
  if (/^[A-Z][a-z]{2,}/.test(clean)) return true;
  return false;
}

/**
 * Extract short, non-sensitive project/code identifiers from the repo leaf name
 * and recent messages so optional polish knows active terms without sending full
 * transcripts, hostnames, or high-entropy secret fragments.
 */
export function extractContextTerms(
  cwd: string | undefined,
  entries: readonly TimelineEntry[],
): string[] {
  const seen = new Map<string, string>();
  const add = (raw: string) => {
    const clean = raw.trim().replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length < 2 || looksLikeSecretOrNoise(clean)) return;
    const key = clean.toLowerCase();
    if (STOP_WORDS.has(key)) return;
    const prev = seen.get(key);
    // Prefer mixed/upper casing (e.g. "SeeSaw") over all-lowercase directory names ("seesaw").
    if (prev !== undefined) {
      if (prev === prev.toLowerCase() && clean !== clean.toLowerCase()) seen.set(key, clean);
      return;
    }
    seen.set(key, clean);
  };

  if (cwd) {
    // Only include the leaf project directory name, never ancestor user/host folders.
    const leaf = cwd.split(/[\\/]/).filter(Boolean).at(-1);
    if (leaf && /^[A-Za-z][A-Za-z0-9_-]{1,31}$/.test(leaf)) add(leaf);
  }

  let scanned = 0;
  for (let i = entries.length - 1; i >= 0 && scanned < 20 && seen.size < SPEECH_MAX_CONTEXT_TERMS; i--) {
    const entry = entries[i]!;
    if (entry.kind !== 'user' && entry.kind !== 'assistant') continue;
    scanned++;
    const text = entry.text.slice(0, 2000);
    for (const match of text.matchAll(TERM_RE)) {
      const token = match[0];
      if (isSalientTerm(token)) {
        add(token);
        if (seen.size >= SPEECH_MAX_CONTEXT_TERMS) break;
      }
    }
  }

  return [...seen.values()].slice(0, SPEECH_MAX_CONTEXT_TERMS);
}

/**
 * Compare the dictated text against what the user actually sent.
 * Only suggests learning when the user localized a change into a Latin/mixed
 * technical or proper-noun term (e.g. "西扫" → "SeeSaw", "trine" → "Trine"),
 * avoiding false positives when users change ordinary Chinese intent words
 * (e.g. "关掉" → "打开"). Pure CJK rules can still be added explicitly in Settings.
 */
export function detectCorrection(
  dictated: string,
  sent: string,
  existing: readonly SpeechReplacement[],
): SpeechReplacement | null {
  const a = dictated.trim();
  const b = sent.trim();
  if (!a || !b || a === b) return null;
  if (a.includes('\n') || b.includes('\n')) return null;

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  let from = a.slice(prefix, a.length - suffix).trim();
  let to = b.slice(prefix, b.length - suffix).trim();

  // If the edit cut mid-ASCII-word (e.g. "trine" -> "Trine"), expand to whole ASCII tokens.
  if (/[A-Za-z0-9]/.test(a[prefix - 1] ?? '') || /[A-Za-z0-9]/.test(a[a.length - suffix] ?? '')) {
    let start = prefix;
    while (start > 0 && /[A-Za-z0-9._-]/.test(a[start - 1]!)) start--;
    let endA = a.length - suffix;
    while (endA < a.length && /[A-Za-z0-9._-]/.test(a[endA]!)) endA++;
    let endB = b.length - suffix;
    while (endB < b.length && /[A-Za-z0-9._-]/.test(b[endB]!)) endB++;
    from = a.slice(start, endA).trim();
    to = b.slice(start, endB).trim();
  }

  if (!from || !to || from === to) return null;
  if (from.length > 12 || to.length > 32) return null;
  if (/[。！？!?；;\n]/.test(from) || /[。！？!?；;\n]/.test(to)) return null;

  // Require the replacement target to be a Latin/mixed proper noun or technical term.
  if (!/[A-Za-z]/.test(to)) return null;
  // Guard against learning complete rewrites of a short prompt.
  const contextKept = prefix + suffix;
  const fromHasCjk = /[\u4e00-\u9fff]/.test(from);
  if (contextKept < 2 && !(fromHasCjk && from.length <= 6)) return null;

  const fromKey = from.toLowerCase();
  if (existing.some((r) => r.from.toLowerCase() === fromKey)) return null;

  return { from, to };
}
