import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { SpeechProfileSchema, type SpeechProfile } from '@trine/core';
import { writeAtomic } from '../ext/json-file.ts';

function normalizeProfile(profile: SpeechProfile): Omit<SpeechProfile, 'revision'> {
  const vocab: string[] = [];
  const seenVocab = new Set<string>();
  for (const raw of profile.vocab) {
    const v = raw.trim();
    if (!v) continue;
    const key = v.toLowerCase();
    if (seenVocab.has(key)) continue;
    seenVocab.add(key);
    vocab.push(v);
  }

  const replacements: SpeechProfile['replacements'] = [];
  const seenFrom = new Set<string>();
  for (const item of profile.replacements) {
    const from = item.from.trim();
    const to = item.to.trim();
    if (!from || !to || from === to) continue;
    const key = from.toLowerCase();
    if (seenFrom.has(key)) continue;
    seenFrom.add(key);
    replacements.push({ from, to });
  }

  return { vocab, replacements, polishDefault: profile.polishDefault };
}

/**
 * Shared per-machine speech dictionary, local replacement rules, and polish default.
 * Stored as 0600 JSON under the agent home and synchronized via `machine.info`.
 */
export class SpeechProfileStore {
  private constructor(
    private readonly path: string,
    public current: SpeechProfile,
  ) {}

  static async load(path: string): Promise<SpeechProfileStore | undefined> {
    try {
      const parsed = SpeechProfileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      return new SpeechProfileStore(path, parsed);
    } catch (err) {
      // Never overwrite a corrupted or unreadable file with an empty default.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      return new SpeechProfileStore(path, {
        revision: randomUUID(),
        vocab: [],
        replacements: [],
        polishDefault: false,
      });
    }
  }

  // Writes are serialized on the machine queue by Router.
  async replace(base: SpeechProfile): Promise<boolean> {
    if (base.revision !== this.current.revision) return false;
    const next: SpeechProfile = {
      revision: randomUUID(),
      ...normalizeProfile(base),
    };
    await writeAtomic(this.path, JSON.stringify(next));
    this.current = next;
    return true;
  }
}
