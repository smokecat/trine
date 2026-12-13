import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cutPage } from '@trine/core/protocol';
import { Store } from './index.ts';
import { ParkedQueue } from './parked.ts';
import { provision, Recovery } from './recovery.ts';
import { migrate } from './schema.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

for (const mode of ['accepted', 'expired', 'recalled']) {
  test('persistent takeover, pruning and late acknowledgments: ' + mode, () => {
    const root = mkdtempSync(join(tmpdir(), 'relay-cut-'));
    const path = join(root, 'relay');
    let store = new Store(path);
    const reopen = () => { store.close(); store = new Store(path); };
    const append = (seq: number) => store.appendRelayFrame({ machineId: 'm', recipientDeviceId: undefined, senderDeviceId: 'c',
      sessionId: 's', seq, dir: 'c2a', nonce: 'n', ciphertext: 'body', createdAt: 1, pushHint: null });
    try {
      store.registerDevice('m', 'agent', 'public');
      provision(store.db, 'm', 'pair');
      expect(() => migrate(store.db as never)).toThrow();
      expect(store.restricted('m')).toBe(true);
      expect(store.restricted('other')).toBe(false);
      expect(append(1).ok).toBe(true);
      new ParkedQueue(store, 10, 8).park('m','s',1,1,'c');
      const first = new Recovery(store.db);
      const old = first.take('m','pair');
      const batch = first.next(old);
      const { cut, seal } = batch;
      reopen();
      expect(store.restricted('m')).toBe(true);
      const api = new Recovery(store.db, () => mode === 'expired' ? 11 : 10);
      const lease = api.take('m','pair');
      expect(() => api.next(old)).toThrow();
      expect(() => api.decide(old,cut,seal)).toThrow();
      expect(() => api.page({...lease,ticket:old.ticket},cut,seal,0)).toThrow();
      expect(() => api.take('m','new')).toThrow();
      expect(append(2).ok).toBe(true);
      const queue = new ParkedQueue(store, 10, 8);
      queue.park('m','s',2,2,'c');
      if (mode === 'recalled') expect(queue.recall('m','s',1,5,'c')).toBe(true);
      expect(store.sweepRelayFrames(100)).toBe(0);
      expect(store.sweepStreamHwm(100)).toBe(0);
      expect(api.next(lease)).toEqual(batch);
      expect(() => api.decide(lease,cut,'bad')).toThrow();
      const verdict = api.decide(lease,cut,seal);
      expect(JSON.parse(verdict)).toEqual([mode]);
      expect(queue.recall('m','s',1,12,'c')).toBe(false);
      expect(store.sweepRelayFrames(100)).toBe(0);
      reopen();
      const last = new Recovery(store.db, () => 100);
      const latest = last.take('m','pair');
      expect(last.decide(latest,cut,seal)).toBe(verdict);
      expect(() => last.confirm(latest,cut,seal,digest('other'))).toThrow();
      const receipt = last.confirm(latest,cut,seal,digest(verdict));
      expect(store.sweepRelayFrames(100)).toBe(1);
      const next = last.next(latest);
      expect(next.pages.flatMap(cutPage).filter(r=>r[0]==='frame').map(r=>r[3])).toEqual([2]);
      expect(last.confirm(latest,cut,seal,digest(verdict))).toBe(receipt);
      expect(last.next(latest)).toEqual(next);
      expect(() => last.confirm(lease,cut,seal,digest(verdict))).toThrow();
    } finally { store.close(); rmSync(root,{recursive:true,force:true}); }
  });
}

test('lost protection metadata and downgraded schema block reopening', () => {
  for (const sql of ['DROP TRIGGER recovery_pin_frame','PRAGMA user_version=6']) {
    const db = new Database(':memory:');
    const store = new Store(db);
    try {
      store.registerDevice('m','agent','public');
      provision(db,'m','pair');
      db.exec(sql);
      expect(() => new Store(db)).toThrow();
    } finally { store.close(); }
  }
});
