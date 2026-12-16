import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PromptLibrarySchema, type PromptLibrary } from '@trine/core';
import { writeAtomic } from '../ext/json-file.ts';

export class PromptStore {
  private constructor(private path: string, public current: PromptLibrary) {}

  static async load(path: string): Promise<PromptStore | undefined> {
    try {
      return new PromptStore(path, PromptLibrarySchema.parse(JSON.parse(await readFile(path, 'utf8'))));
    } catch (err) {
      // Never overwrite an unreadable library with an empty list.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      return new PromptStore(path, { revision: randomUUID(), items: [] });
    }
  }

  // The router serializes writes on the machine queue.
  async replace(base: PromptLibrary): Promise<boolean> {
    if (base.revision !== this.current.revision) return false;
    const next = { revision: randomUUID(), items: base.items };
    await writeAtomic(this.path, JSON.stringify(next));
    this.current = next;
    return true;
  }
}
