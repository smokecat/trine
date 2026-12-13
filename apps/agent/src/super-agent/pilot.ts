import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { RecipientBookSchema, type Recipient } from '../net/recipients.ts';
import { SuperApi } from './api.ts';
import { SuperStore } from './store.ts';
import type { Policy } from './controller.ts';
import { openWitness, provisionWitness } from './witness-store.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const identity = (r: Recipient) => hash(JSON.stringify([r.deviceId, r.boxPubKey, r.signPubKey, r.pairedAt]));
const modelName = z.string().regex(/^claude-[a-z0-9.-]{1,40}$/);
const configSchema = z.strictObject({
  slot: z.uuid(),
  owner: z.string().regex(/^[a-f0-9]{64}$/),
  model: modelName,
  home: z.string(),
});

function privatePath(path: string, directory: boolean) {
  const stat = lstatSync(path);
  if (
    realpathSync.native(path) !== path ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
  )
    throw Error('Private local path required');
}

// This file lives outside the agent backup. Never automatically provision on startup.
export function initializePilot(path: string, home: string, device: string, model: string) {
  privatePath(dirname(path), true);
  const book = RecipientBookSchema.parse(JSON.parse(readFileSync(join(home, 'recipients.json'), 'utf8')));
  const owners = book.recipients.filter((r) => r.deviceId === device);
  if (
    owners.length !== 1 ||
    realpathSync.native(home) !== home ||
    dirname(path) === home ||
    dirname(path).startsWith(home + '/')
  )
    throw Error('Invalid pilot configuration');
  modelName.parse(model);
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const db = new Database(path);
  try {
    const slot = provisionWitness(db);
    db.exec(`CREATE TABLE config(value TEXT NOT NULL);
      CREATE TABLE turns(id TEXT PRIMARY KEY, digest TEXT NOT NULL, prompt TEXT, expires INTEGER NOT NULL,
        state TEXT NOT NULL, answer TEXT, usage TEXT);`);
    db.run('INSERT INTO config VALUES(?)', [
      JSON.stringify({ slot, owner: identity(owners[0]!), model, home }),
    ]);
  } finally {
    db.close();
  }
}

export function openPilotFile(path: string) {
  privatePath(dirname(path), true);
  privatePath(path, false);
  const db = new Database(path, { readwrite: true, create: false, strict: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    const row = db.query<{ value: string }, []>('SELECT value FROM config').get();
    const config = configSchema.parse(JSON.parse(row!.value));
    return { db, config };
  } catch (error) {
    db.close();
    throw error;
  }
}

type Turn = {
  id: string;
  prompt: string;
  digest: string;
  expires: number;
  state: string;
  answer: string | null;
};
const active = "state IN ('waiting','approved','ready','sending','unknown')";
const getTurn = (db: Database, id: string) =>
  db.query<Turn, [string]>('SELECT * FROM turns WHERE id=?').get(id);

function cancel(db: Database, id: string) {
  db.run(
    `UPDATE turns SET state=CASE WHEN state='sending' THEN 'unknown' ELSE 'cancelled' END,
    prompt=NULL WHERE id=? AND state IN ('waiting','approved','ready','sending')`,
    [id],
  );
}

export function pilotApi(home: string, path: string, connection: ConstructorParameters<typeof SuperApi>[1]) {
  const { db, config } = openPilotFile(path);
  try {
    if (home !== config.home) throw Error('Wrong pilot home');
    const witness = openWitness(db, config.slot);
    const project = {
      projectId: config.slot,
      revision: 1,
      fingerprint: hash(JSON.stringify(config)),
      label: 'Claude 文本 · 逐次本机批准 · 按量付费',
    };
    let closed = false;
    let live: (() => boolean) | undefined;
    let current: string | undefined;
    const policy: Policy = {
      replyOnly: true,
      maxCalls: 1,
      maxTotalCalls: 1,
      maxInput: 16384,
      maxConcurrent: 1,
      timeoutMs: 180000,
      models: [
        {
          id: config.model,
          version: config.model,
          tier: 'standard',
          limits: { input: 16384, output: 1024, overhead: 0 },
          async run({ body, signal }) {
            const valid = live;
            if (!valid?.() || current) throw Error('Unavailable');
            const id = randomUUID();
            const expires = Date.now() + 120000;
            db.transaction(() => {
              if (db.query('SELECT 1 FROM turns WHERE ' + active).get()) throw Error('Review outstanding turn');
              db.run("INSERT INTO turns VALUES(?,?,?,?,'waiting',NULL,NULL)", [id, hash(body), body, expires]);
            }).immediate();
            current = id;
            const stop = () => {
              if (!closed) cancel(db, id);
            };
            signal.addEventListener('abort', stop, { once: true });
            try {
              while (!closed && !signal.aborted && valid()) {
                const turn = getTurn(db, id);
                if (!turn) break;
                if (turn.state === 'done') {
                  db.run('UPDATE turns SET answer=NULL WHERE id=?', [id]);
                  return { type: 'answer', text: turn.answer };
                }
                if (turn.state === 'approved' && Date.now() < expires) {
                  // Check freshness again before releasing the one-use permission.
                  store.checkContinuity();
                  db.run("UPDATE turns SET state='ready' WHERE id=? AND state='approved'", [id]);
                } else if (
                  !['waiting', 'ready', 'sending'].includes(turn.state) ||
                  (turn.state !== 'sending' && Date.now() >= expires)
                )
                  break;
                await Bun.sleep(100);
              }
              throw Error('Pilot stopped');
            } finally {
              signal.removeEventListener('abort', stop);
              stop();
              current = undefined;
            }
          },
        },
      ],
    };
    const store = new SuperStore(
      home,
      Date.now,
      new Map(),
      new Map([[project.fingerprint, policy]]),
      undefined,
      witness,
    );
    try {
      for (const row of db
        .query<{ id: string }, []>('SELECT id FROM turns WHERE ' + active + " AND state!='unknown'")
        .all())
        cancel(db, row.id);
      db.run("UPDATE turns SET answer=NULL WHERE state='done' AND answer IS NOT NULL");
    } catch (error) {
      store.close();
      throw error;
    }
    class Pilot extends SuperApi {
      override capability() {
        const info = super.capability();
        return info && ({ version: 1, enabled: info.enabled, paidText: true } as const);
      }
      override handle(event: Parameters<SuperApi['handle']>[0], sender: Recipient) {
        if (
          (event.type === 'super.open.request' && !event.paidText) ||
          (event.type === 'super.read.request' && event.query.type === 'task' && event.query.fileReport !== undefined) ||
          (event.type === 'super.command.request' &&
            ['task.retry', 'task.revise'].includes(event.command.action.type))
        )
          return { type: 'super.error', reqId: event.reqId, reason: 'unavailable' } as const;
        return super.handle(event, sender);
      }
      override forgetDevice(deviceId: string) {
        if (current) cancel(db, current);
        super.forgetDevice(deviceId);
      }
      override close() {
        if (closed) return;
        try {
          super.close();
        } finally {
          closed = true;
          db.close();
        }
      }
    }
    return new Pilot(
      store,
      (sender) => {
        if (identity(sender) !== config.owner) return;
        const generation = connection(sender);
        live = () => generation !== undefined && generation === connection(sender);
        return generation;
      },
      () => [project],
    );
  } catch (error) {
    db.close();
    throw error;
  }
}

type Usage = { input_tokens: number; output_tokens: number };
type Send = (model: string, prompt: string, signal: AbortSignal) => Promise<{ answer: string; usage: Usage }>;

// Only the operator process holds the dedicated API credential.
export function claudeText(key: string, request: typeof fetch = fetch): Send {
  if (!key.trim() || process.env.TRINE_RECOVERY_HOLD !== undefined)
    throw Error('Dedicated credential required');
  return async (model, prompt, signal) => {
    const response = await request('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': key },
      body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!response.ok) throw Error('Provider error');
    const message = z
      .object({
        stop_reason: z.literal('end_turn'),
        content: z.array(z.object({ type: z.literal('text'), text: z.string() })).min(1),
        usage: z.object({
          input_tokens: z.int().nonnegative(),
          output_tokens: z.int().nonnegative().max(1024),
        }),
      })
      .parse(await response.json());
    const answer = z
      .string()
      .trim()
      .min(1)
      .max(8192)
      .parse(message.content.map((c) => c.text).join('\n'));
    return { answer, usage: message.usage };
  };
}

export async function approveTurn(path: string, confirm: (preview: string) => Promise<boolean>, send: Send) {
  const { db, config } = openPilotFile(path);
  try {
    const turn = db.query<Turn, []>("SELECT * FROM turns WHERE state='waiting'").get();
    if (!turn || turn.expires <= Date.now() || hash(turn.prompt) !== turn.digest)
      throw Error('No pending turn');
    const { id, prompt, digest, expires } = turn;
    const preview = JSON.stringify({ id, model: config.model, max_tokens: 1024, prompt }).replace(
      /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
      (c) => '\\u' + c.charCodeAt(0).toString(16),
    );
    const allowed = await confirm(preview);
    if (!allowed) {
      db.run("UPDATE turns SET state='denied',prompt=NULL WHERE id=? AND state='waiting'", [id]);
      return false;
    }
    if (
      !db.run(
        `UPDATE turns SET state='approved' WHERE id=? AND state='waiting'
      AND prompt=? AND digest=? AND expires=? AND expires>?`,
        [id, prompt, digest, expires, Date.now()],
      ).changes
    )
      throw Error('Approval obsolete');
    while (Date.now() < expires && getTurn(db, id)?.state === 'approved') await Bun.sleep(50);
    if (
      Date.now() >= expires ||
      !db.run(
        `UPDATE turns SET state='sending',prompt=NULL WHERE id=? AND state='ready'
      AND digest=? AND prompt=? AND expires=? AND expires>?`,
        [id, digest, prompt, expires, Date.now()],
      ).changes
    )
      throw Error('Permission expired');
    // Once claimed, never retry even on timeout or an unreadable response.
    const controller = new AbortController();
    const monitor = setInterval(() => {
      try {
        if (getTurn(db, id)?.state === 'sending') return;
      } catch {}
      controller.abort();
    }, 100);
    try {
      const { answer, usage } = await send(
        config.model,
        prompt,
        AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]),
      );
      if (
        !db.run("UPDATE turns SET state='done',answer=?,usage=? WHERE id=? AND state='sending'", [
          answer,
          JSON.stringify(usage),
          id,
        ]).changes
      )
        throw Error('Late result');
      return true;
    } finally {
      clearInterval(monitor);
      db.run("UPDATE turns SET state='unknown' WHERE id=? AND state='sending'", [id]);
    }
  } finally {
    db.close();
  }
}

export function reviewTurns(path: string, resolved?: string) {
  const { db } = openPilotFile(path);
  try {
    if (
      resolved &&
      !db.run("UPDATE turns SET state='reviewed' WHERE id=? AND state='unknown'", [resolved]).changes
    )
      throw Error('Not awaiting review');
    return db.query('SELECT id,digest,expires,state,usage FROM turns ORDER BY rowid DESC LIMIT 20').all();
  } finally {
    db.close();
  }
}
