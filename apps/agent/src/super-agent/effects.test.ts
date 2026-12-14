import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWitness, provisionWitness } from './witness-store.ts';
import { createHash, randomUUID } from 'node:crypto';
import { generateSignKeyPair, signDetached, sodiumReady } from '@trine/core/crypto';
import { approvalMessage, Effects, settlementMessage, type Authorization } from './effects.ts';

test('reject invalid authorization and meter keys before claiming a witness', async () => {
  await sodiumReady();
  using db = new Database(':memory:');
  using slots = new Database(':memory:');
  const witness = openWitness(slots, provisionWitness(slots));
  const owner = generateSignKeyPair().publicKey, meter = generateSignKeyPair().publicKey;
  for (const [a, b] of [[owner, owner], ['invalid', meter], [owner, 'invalid'], [owner, meter + '=']] as const) {
    expect(() => Effects.open(db, witness, a, b, true)).toThrow();
    expect(witness.current()).toBeNull();
    expect(db.query('SELECT 1 FROM sqlite_schema').get()).toBeNull();
  }
  expect(Effects.open(db, witness, owner, meter, true).list()).toEqual([]);
});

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

test('meter signature binds token counts and price revision even when the amount rounds to the same value', async () => {
  await sodiumReady();
  using db = new Database(':memory:');
  const owner = generateSignKeyPair(), meter = generateSignKeyPair();
  let head: string | null = null;
  const witness = { current: () => head, compareAndSwap: (old: string | null, next: string) => {
    if (head !== old) return false;
    head = next;
    return true;
  }};
  const open = (create = false) => Effects.open(db, witness, owner.publicKey, meter.publicKey, create);
  const ledger = open(true);
  const attemptId = randomUUID(), output = createHash('sha256').update(JSON.stringify('ok')).digest('hex');
  const usage = { version: 'rate-2', inputTokens: 13, outputTokens: 1 };
  let signature = '';
  await expect(ledger.run({ attemptId, goal: 'input', signal: new AbortController().signal,
    budget: { maxMicros: 5, reportMicros() {} } }, 'd'.repeat(64), 'implementation',
    async intent => signDetached(approvalMessage(intent), owner.secretKey), async ({ intent }) => {
      signature = signDetached(settlementMessage(intent, output, 3, usage), meter.secretKey);
      return 'ok';
    }, async () => ({ output, micros: 3, signature, usage: { ...usage, inputTokens: 12 } }))).rejects.toThrow();
  expect(ledger.inspect(attemptId).status).toBe('unknown');
  expect(() => ledger.settle(attemptId, { output, micros: 3, signature })).toThrow();
  ledger.settle(attemptId, { output, micros: 3, signature, usage });
  expect(open().inspect(attemptId)).toMatchObject({ usage, charge: 3, status: 'settled' });
});

test('reopened ledger checks the original signed tariff and observed output before accepting a late charge', async () => {
  await sodiumReady();
  const root = mkdtempSync(join(tmpdir(), 'late-receipt-'));
  using cleanup = { [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
  const ledgerFile = join(root, 'effects.sqlite'), witnessFile = join(root, 'witness.sqlite');
  const owner = generateSignKeyPair(), meter = generateSignKeyPair();
  using initial = new Database(ledgerFile);
  using slots = new Database(witnessFile);
  const slot = provisionWitness(slots);
  const rate = { version: 'price1', maxInputTokens: 100, maxOutputTokens: 10,
    inputMicrosPerMillion: 1000000, outputMicrosPerMillion: 2000000 };
  const usage = { version: rate.version, inputTokens: 5, outputTokens: 1 };
  const attemptId = randomUUID();
  let signed: Authorization | undefined;
  let invoked = 0;
  const run = (ledger: Effects, maxMicros: number) => ledger.run({
    attemptId, rate, goal: 'input', signal: new AbortController().signal,
    budget: { maxMicros, reportMicros() { throw Error('No synchronous settlement'); } },
  }, 'a'.repeat(64), 'samples', async intent => signDetached(approvalMessage(intent), owner.secretKey),
  async grant => {
    signed = grant;
    invoked++;
    return 'ok';
  }, async () => undefined);
  const ledger = Effects.open(initial, openWitness(slots, slot), owner.publicKey, meter.publicKey, true);
  await expect(run(ledger, 119)).rejects.toThrow();
  expect(ledger.list()).toEqual([]);
  await expect(run(ledger, 120)).rejects.toThrow();
  const { intent } = signed!;
  expect(Object.isFrozen(intent.rate)).toBe(true);
  initial.close();
  slots.close();
  using db = new Database(ledgerFile);
  using restored = new Database(witnessFile);
  const open = () => Effects.open(db, openWitness(restored, slot), owner.publicKey, meter.publicKey);
  const reopened = open();
  const original = reopened.inspect(attemptId);
  expect(original).toMatchObject({ status: 'unknown', rate, charge: null });
  const observed = createHash('sha256').update(JSON.stringify('ok')).digest('hex');
  const receipt = (micros: number, counts?: typeof usage, output = observed, approval = intent) => ({
    output, micros, usage: counts,
    signature: signDetached(settlementMessage(approval, output, micros, counts), meter.secretKey),
  });
  rate.inputMicrosPerMillion = 0;
  for (const bad of [
    { ...receipt(7, usage), extraFee: 1 }, receipt(7), receipt(6, usage), receipt(7, usage, 'b'.repeat(64)),
    receipt(7, { ...usage, version: 'price2' }), receipt(27, { ...usage, outputTokens: 11 }),
    receipt(103, { ...usage, inputTokens: 101 }), receipt(7, usage, observed, { ...intent, rate }),
  ]) {
    expect(() => reopened.settle(attemptId, bad)).toThrow();
    expect(open().inspect(attemptId)).toEqual(original);
  }
  reopened.settle(attemptId, receipt(7, usage));
  expect(open().inspect(attemptId)).toMatchObject({ status: 'settled', usage, charge: 7 });
  expect(() => reopened.settle(attemptId, receipt(7, usage))).toThrow();
  await expect(run(open(), 20)).rejects.toThrow();
  expect(invoked).toBe(1);
});
