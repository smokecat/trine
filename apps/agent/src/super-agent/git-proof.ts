import { createHash } from 'node:crypto';
import type { Delivery } from './delivery.ts';

// Raw commit bodies supplied by a trusted machine reader, never a worker.
// This subset supports one ordinary commit directly on the approved base.
export interface CommitPair {
  base: Uint8Array;
  candidate: Uint8Array;
}

function invalid(): never { throw Error('Invalid Git evidence'); }

function object(type: string, bytes: Buffer, algorithm: string) {
  return createHash(algorithm).update(type + ' ' + bytes.length + '\0').update(bytes).digest();
}

type Directory = Map<string, Directory | { mode: string; oid: Buffer }>;

type CheckObject = (type: 'tree' | 'blob', id: string, bytes: Buffer) => void;

function tree(files: Delivery['before'], algorithm: string, inspect?: CheckObject) {
  function checked(type: 'tree' | 'blob', bytes: Buffer) {
    const id = object(type, bytes, algorithm);
    inspect?.(type, id.toString('hex'), bytes);
    return id;
  }
  const root: Directory = new Map();
  for (const file of files) {
    const parts = file.path.split('/');
    const name = parts.pop()!;
    let dir = root;
    for (const part of parts) {
      if (!dir.has(part)) dir.set(part, new Map());
      const next = dir.get(part);
      if (!(next instanceof Map)) invalid();
      dir = next;
    }
    if (dir.has(name) || (file.mode !== 0o644 && file.mode !== 0o755)) invalid();
    dir.set(name, { mode: file.mode === 0o755 ? '100755' : '100644',
      oid: checked('blob', Buffer.from(file.base64, 'base64')) });
  }
  function write(dir: Directory): Buffer {
    // Git orders a subtree as if its name ended with a slash.
    const entries = Array.from(dir, ([name, entry]) => {
      const folder = entry instanceof Map;
      const mode = folder ? '40000' : entry.mode;
      const oid = folder ? write(entry) : entry.oid;
      return { key: Buffer.from(name + (folder ? '/' : '')), bytes: Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), oid]) };
    });
    entries.sort((a, b) => Buffer.compare(a.key, b.key));
    return checked('tree', Buffer.concat(entries.map(e => e.bytes)));
  }
  return write(root).toString('hex');
}

export function verifyCommits(delivery: Delivery, pair: CommitPair, inspect?: CheckObject) {
  const { baseCommit, candidateCommit } = delivery;
  if (baseCommit.length !== candidateCommit.length) invalid();
  const algorithm = baseCommit.length === 40 ? 'sha1' : 'sha256';
  function check(raw: Uint8Array, expected: string, files: Delivery['before'], parent?: string) {
    if (!(raw instanceof Uint8Array) || raw.byteLength > 65536) invalid();
    const bytes = Buffer.from(raw);
    if (object('commit', bytes, algorithm).toString('hex') !== expected) invalid();
    const end = bytes.indexOf('\n\n');
    if (end < 0 || bytes.includes(0)) invalid();
    const lines = bytes.subarray(0, end).toString('latin1').split('\n');
    if (lines.shift() !== 'tree ' + tree(files, algorithm, inspect)) invalid();
    if (parent && lines.shift() !== 'parent ' + parent) invalid();
    if (!parent) while (lines[0]?.startsWith('parent ')) {
      const id = lines.shift()!.slice(7);
      if (id.length !== expected.length || !/^[a-f0-9]+$/.test(id)) invalid();
    }
    if (lines.length !== 2 || !lines[0]?.startsWith('author ') || !lines[1]?.startsWith('committer ')) invalid();
  }
  check(pair.base, baseCommit, delivery.before);
  check(pair.candidate, candidateCommit, delivery.after, baseCommit);
}
