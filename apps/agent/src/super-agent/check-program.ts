import { createHash } from 'node:crypto';
import type { Delivery } from './delivery.ts';

export type Role = 'review' | 'tests';
export type Program = Readonly<{
  version: string;
  implementation: string;
  signer: string;
  required: readonly string[];
  // Machine-owned source, independent of the pinned digest and candidate.
  load: () => string;
}>;
export type Method = Omit<Program, 'load'> & { readonly format: 'file-check-v1' };
export type Results = readonly (readonly [string, boolean])[];

type Instruction = [string, 'unchanged' | 'absent', string] | [string, 'sha256', string, string];

function requireValid(ok: boolean) {
  if (!ok) throw Error('Invalid check program');
}

// The exact bytes hashed here are the program we interpret. There are no
// imports, dynamic callbacks, filesystem paths to open or repository scripts.
export function compile(method: Method, load: Program['load']) {
  const source = load();
  requireValid(typeof source === 'string' && source.length <= 65536 && Buffer.byteLength(source) <= 65536 &&
    Buffer.from(source).toString() === source &&
    createHash('sha256').update(source).digest('hex') === method.implementation);
  const code: Instruction[] = JSON.parse(source);
  requireValid(Array.isArray(code) && code.length === method.required.length);
  for (const [index, instruction] of code.entries()) {
    requireValid(Array.isArray(instruction));
    const [id, op, path, hash] = instruction;
    requireValid(id === method.required[index] && typeof path === 'string' && !/[\x00-\x1f\x7f\\\ufffd]/.test(path) &&
      path.split('/').every(part => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
    requireValid(op === 'sha256' ? instruction.length === 4 && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)
      : (op === 'unchanged' || op === 'absent') && instruction.length === 3);
  }
  return (delivery: Delivery): Results => code.map(([id, op, path, hash]) => {
    const after = delivery.after.find(file => file.path === path);
    if (op === 'absent') return [id, !after];
    if (op === 'sha256') return [id, after?.sha256 === hash];
    const before = delivery.before.find(file => file.path === path);
    return [id, !!before && !!after && before.mode === after.mode && before.sha256 === after.sha256];
  });
}
