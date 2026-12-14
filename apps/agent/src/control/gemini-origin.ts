import { createHash } from 'node:crypto';
import type { HistoryItem } from '@trine/core';

// ACP may merge successive user messages. The length is measured in JS UTF-16 units.
// Never trust this visible prefix alone. Match its exact payload against the local index.
export const GEMINI_CLI_PREFIX = '[trine-cli:';
export const geminiPrompt = (id: string, text: string) => `${GEMINI_CLI_PREFIX}${id}:${text.length}]\n${text}`;
export const geminiReceipt = (id: string, text: string) =>
  id + ':' + createHash('sha256').update(id).update('\0').update(text).digest('hex');

export function restoreGeminiOrigins(items: HistoryItem[], matches: (receipt: string) => boolean): HistoryItem[] {
  const marker = /\[trine-cli:([a-f0-9-]{36}):([1-9]\d{0,4})\]\n/g;
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'user') continue;
    for (const match of item.text.matchAll(marker)) {
      const id = match[1]!;
      if (seen.has(id)) repeated.add(id);
      seen.add(id);
    }
  }
  const result: HistoryItem[] = [];
  for (const item of items) {
    if (item.kind !== 'user') {
      result.push(item);
      continue;
    }
    let offset = 0;
    const plain = (end: number) => {
      if (end > offset) result.push({ ...item, id: offset ? item.id + '-' + offset : item.id, text: item.text.slice(offset, end) });
    };
    for (const match of item.text.matchAll(marker)) {
      const id = match[1]!;
      const start = match.index + match[0].length;
      const end = start + Number(match[2]);
      if (match.index < offset || repeated.has(id) || end > item.text.length || end - start > 32768) continue;
      const text = item.text.slice(start, end);
      if (!matches(geminiReceipt(id, text))) continue;
      plain(match.index);
      result.push({ ...item, id, text, origin: 'cli' });
      offset = end;
    }
    if (offset === 0) result.push(item);
    else plain(item.text.length);
  }
  return result;
}
