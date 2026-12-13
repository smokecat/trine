import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { generateSignKeyPair, signDetached, sodiumReady } from '@trine/core/crypto';
import { approvalMessage, Effects, settlementMessage, type Authorization } from './effects.ts';

for (const mode of ['success','lost','overrun','wrong-key','changed','denied','expired','abort','uncertain']) {
  test('single-use approval and independent settlement: ' + mode, async () => {
    await sodiumReady();
    const owner = generateSignKeyPair(), meter = generateSignKeyPair();
    const db = new Database(':memory:');
    let head: string | null = null, now = 10, calls = 0;
    let approval: Authorization | undefined, charged: number | undefined;
    const witness = { current: () => head, compareAndSwap: (prior: string | null, next: string) => {
      if (head !== prior) return false;
      head = next;
      return true;
    }};
    const open = (fresh = false) => Effects.open(db,witness,owner.publicKey,meter.publicKey,fresh,()=>now);
    const controller = new AbortController();
    const attemptId = randomUUID();
    const budget = { maxMicros: 10, reportMicros: (actual: number) => { charged = actual; } };
    try {
      const ledger = open(true);
      const proof = (micros: number) => {
        const output = createHash('sha256').update(JSON.stringify('answer')).digest('hex');
        return { output, micros, signature: signDetached(settlementMessage(approval!.intent, output, micros),
          mode === 'wrong-key' ? owner.secretKey : meter.secretKey) };
      };
      const run = (book: Effects) => book.run({ attemptId, budget, goal: 'input', signal: controller.signal },
        'a'.repeat(64),'integration', async intent => {
          if (mode === 'expired') now += 60000;
          if (mode === 'uncertain') witness.compareAndSwap = () => false;
          return signDetached(approvalMessage(intent),mode === 'denied' ? meter.secretKey : owner.secretKey);
        }, async grant => {
          approval = grant;
          calls++;
          if (mode === 'abort') controller.abort();
          return mode === 'changed' ? 'other' : 'answer';
        }, async () => mode === 'lost' ? undefined : proof(mode === 'overrun' ? 11 : 5));
      if (mode === 'success') expect(await run(ledger)).toBe('answer');
      else await expect(run(ledger)).rejects.toThrow();
      expect(charged).toBe(mode === 'success' ? 5 : undefined);
      if (['denied','expired','uncertain'].includes(mode)) {
        expect(calls).toBe(0);
        expect(ledger.list()).toEqual([]);
        return;
      }
      const reopened = open();
      await expect(run(reopened)).rejects.toThrow();
      expect(calls).toBe(1);
      const current = reopened.inspect(attemptId);
      expect(current.status).toBe(['success','abort'].includes(mode) ? 'settled' : 'unknown');
      if (mode === 'lost') {
        const signature = signDetached(JSON.stringify(['trine-effect-review-v1',attemptId,current.revision,'reviewed']),owner.secretKey);
        const review = () => reopened.review(attemptId,current.revision,'reviewed',signature);
        review();
        expect(reopened.inspect(attemptId)).toMatchObject({ status: 'unknown', review: 'reviewed' });
        expect(review).toThrow();
        reopened.settle(attemptId,proof(5));
        expect(reopened.inspect(attemptId)).toMatchObject({ status: 'settled', review: 'open' });
      }
      db.run('DELETE FROM effects');
      expect(open).toThrow();
    } finally { db.close(); }
  });
}
