import type { SpeechReplacement } from '@trine/core';

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAsciiWord(s: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/.test(s);
}

/**
 * Deterministic single-pass local post-processing applied with zero network calls.
 *
 * All rules are compiled into one longest-first alternation so:
 * - Output of one rule is never re-expanded by another rule (prevents cascading blow-up).
 * - Replacement values are returned via a callback so `$` sequences are always literal.
 * - ASCII word rules match case-insensitively on word boundaries; CJK/mixed rules match literally.
 */
export function applyLocalReplacements(
  text: string,
  replacements: readonly SpeechReplacement[],
): string {
  if (!text || replacements.length === 0) return text;

  const valid = replacements
    .map((r) => ({ from: r.from.trim(), to: r.to.trim() }))
    .filter((r) => r.from.length > 0 && r.to.length > 0 && r.from !== r.to)
    .sort((a, b) => b.from.length - a.from.length);

  if (valid.length === 0) return text;

  const exactMap = new Map<string, string>();
  const ciMap = new Map<string, string>();
  const parts: string[] = [];

  for (const rule of valid) {
    if (isAsciiWord(rule.from)) {
      const key = rule.from.toLowerCase();
      if (ciMap.has(key)) continue;
      ciMap.set(key, rule.to);
      parts.push(`(?<![A-Za-z0-9_])${escapeRegex(rule.from)}(?![A-Za-z0-9_])`);
    } else {
      if (exactMap.has(rule.from)) continue;
      exactMap.set(rule.from, rule.to);
      parts.push(escapeRegex(rule.from));
    }
  }

  if (parts.length === 0) return text;
  // Use case-insensitive matching only where needed: exactMap takes precedence over ciMap.
  const re = new RegExp(parts.join('|'), 'gi');
  return text.replace(re, (match) => {
    const exact = exactMap.get(match);
    if (exact !== undefined) return exact;
    const ci = ciMap.get(match.toLowerCase());
    if (ci !== undefined) return ci;
    return match;
  });
}
