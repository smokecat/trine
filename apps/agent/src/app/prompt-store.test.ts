import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PromptLibrarySchema } from '@trine/core';
import { PromptStore } from './prompt-store.ts';

test('片段原子保存，重启保留版本，损坏时不覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trine-prompts-'));
  try {
    const path = join(dir, 'prompts.json');
    const store = (await PromptStore.load(path))!;
    const base = store.current;
    expect(PromptLibrarySchema.safeParse({ ...base, items: ['测'.repeat(12000)] }).success).toBe(false);
    expect(await store.replace({ ...base, items: ['alpha'] })).toBe(true);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const restored = (await PromptStore.load(path))!;
    expect(restored.current).toEqual(store.current);
    expect(await restored.replace(base)).toBe(false);
    await writeFile(path, 'broken');
    expect(await PromptStore.load(path)).toBeUndefined();
    expect(await readFile(path, 'utf8')).toBe('broken');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
