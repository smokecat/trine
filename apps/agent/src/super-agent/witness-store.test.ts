import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openWitness, provisionWitness } from './witness-store.ts';

test('durable witness rejects stale writers, missing slots and caller-owned transactions', () => {
  const dir = mkdtempSync(join(tmpdir(),'witness-'));
  const file = join(dir,'independent.sqlite');
  const first = new Database(file);
  let second = new Database(file);
  try {
    const id = provisionWitness(first);
    const a = openWitness(first,id), b = openWitness(second,id);
    expect(b.current()).toBeNull();
    expect(a.compareAndSwap(null,'a'.repeat(64))).toBe(true);
    expect(b.compareAndSwap(null,'b'.repeat(64))).toBe(false);
    second.close();
    second = new Database(file,{readwrite:true,create:false});
    expect(openWitness(second,id).current()).toBe('a'.repeat(64));
    expect(() => first.transaction(()=>a.compareAndSwap('a'.repeat(64),'b'.repeat(64)))()).toThrow();
    second.run('DELETE FROM witnesses WHERE id=?',[id]);
    expect(a.current).toThrow();
    expect(() => openWitness(first,id)).toThrow();
    expect(a.compareAndSwap(null,'b'.repeat(64))).toBe(false);
  } finally { first.close(); second.close(); rmSync(dir,{recursive:true,force:true}); }
});
