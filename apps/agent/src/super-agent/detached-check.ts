import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import { dirname } from 'node:path';
import { z } from 'zod';
import { fromBase64, isValidSignPublicKey, signDetached, toBase64, type SignKeyPair } from '@trine/core/crypto';
import { checkMessage, type Verdict } from './check-archive.ts';
import { compile, type Method, type Role } from './check-program.ts';
import type { Candidate } from './checks.ts';
import type { Delivery } from './delivery.ts';
import { isolatedCheck } from './linux-turn.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const digest = z.hash('sha256');
const version = z.string().regex(/^detached-python-v1-[0-9a-f]{64}$/);
const endpoint = z.strictObject({
  uid: z.int().nonnegative(),
  publicKey: z.string().refine(s => isValidSignPublicKey(s) && toBase64(fromBase64(s)) === s),
  socket: z.string().startsWith('/').refine(s => !s.includes('\0') && Buffer.byteLength(s) <= 107),
});
export const endpoints = z.strictObject({ review: endpoint, tests: endpoint }).refine(
  ({ review, tests }) => review.publicKey !== tests.publicKey && review.socket !== tests.socket,
);
const payload = z.strictObject({
  context: z.strictObject({ attempt: z.uuid(), candidate: digest, binding: digest }),
  role: z.enum(['review', 'tests']), pin: digest, reviewVersion: version, testsVersion: version,
  text: z.string().min(1).max(8192).refine(s => !!s.trim() && Buffer.from(s).toString() === s),
});
const verdict = z.strictObject({ passed: z.boolean(), signature: z.string().length(86) });

export function detachedProgram(program: string, signer: string) {
  const source = JSON.stringify([['project', 'unchanged', 'project']]);
  return { version: 'detached-python-v1-' + hash(program), implementation: hash(source),
    signer, required: ['project'], load: () => source };
}

export function checkSocketDirectory(socket: string) {
  const dir = dirname(socket);
  const stat = lstatSync(dir);
  if (realpathSync.native(dir) !== dir || !stat.isDirectory() || (stat.mode & 0o027))
    throw Error('Unsafe checker directory');
  return stat.uid;
}

export async function readPacket(stream: IncomingMessage, limit: number) {
  const pieces: Buffer[] = [];
  for await (const piece of stream) {
    limit -= piece.length;
    if (limit < 0) throw Error('Oversized checker packet');
    pieces.push(piece);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces)));
}

// Only the approved local endpoint receives candidate text. No redirects,
// TCP fallback, shared connection pool, agent credentials or repository paths.
export function detachedChecker(role: Role, target: z.infer<typeof endpoint>) {
  return async ({ context, delivery, signal }: Candidate): Promise<Verdict> => {
    if (!delivery || !context) throw Error('Missing delivery');
    const file = delivery.after.find(f => f.path === 'candidate.txt');
    if (!file) throw Error('Missing candidate');
    const body = JSON.stringify(payload.parse({ role, context, pin: delivery.baseCommit,
      reviewVersion: delivery.reviewVersion, testsVersion: delivery.testsVersion,
      text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(file.base64, 'base64')) }));
    const uid = checkSocketDirectory(target.socket);
    const socket = lstatSync(target.socket);
    if (uid !== target.uid || !socket.isSocket() || socket.uid !== uid || (socket.mode & 7)) throw Error('Unsafe checker socket');
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(55000)]);
    deadline.throwIfAborted();
    return new Promise((resolve, reject) => {
      const req = request({ socketPath: target.socket, method: 'POST', path: '/check', agent: false,
        signal: deadline, headers: { 'Content-Length': Buffer.byteLength(body) } }, res => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject(Error('Unavailable checker'));
          return;
        }
        readPacket(res, 512).then(data => verdict.parse(data)).then(resolve, reject);
      });
      req.on('error', reject);
      req.end(body);
    });
  };
}

// The signer constructs the only allowed export itself. It never receives a
// script, verdict, method, filesystem path or arbitrary bytes to sign.
export async function evaluateDetached(role: Role, pin: string, program: string, key: SignKeyPair,
  data: unknown, signal: AbortSignal): Promise<Verdict> {
  const input = payload.parse(data);
  const { context, reviewVersion, testsVersion } = input;
  const { load, ...spec } = detachedProgram(program, key.publicKey);
  const method: Method = { format: 'file-check-v1', ...spec };
  if (role !== input.role || pin !== input.pin || spec.version !== input[role === 'review' ? 'reviewVersion' : 'testsVersion'])
    throw Error('Unapproved checker input');
  const image = (path: string, text: string) => ({
    path, mode: 0o600, sha256: hash(text), base64: Buffer.from(text).toString('base64'),
  });
  const marker = image('project', pin);
  const delivery: Delivery = { baseCommit: pin, candidateCommit: hash(context.attempt), reviewVersion, testsVersion,
    before: [marker], after: [image('candidate.txt', input.text), marker] };
  const results = compile(method, load)(delivery);
  const answer = await isolatedCheck(program, JSON.stringify({ role, delivery }), signal);
  signal.throwIfAborted();
  if (answer !== 'pass\n' && answer !== 'fail\n') throw Error('Missing checker verdict');
  const passed = answer === 'pass\n' && results.every(([, ok]) => ok);
  return { passed, signature: signDetached(checkMessage(context, role, method, passed, results, delivery), key.secretKey) };
}
