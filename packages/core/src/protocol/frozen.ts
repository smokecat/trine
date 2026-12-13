import { z } from 'zod';

// Internal experiment only. No v1 frame can negotiate or release this data.
const key = z.string().max(256);
const seq = z.int().positive();
export const CutSchema = z.tuple([
  z.literal('c2a-cut-v1'), key.min(1), key.min(1), seq, z.uuid(),
]); // machine, pairing-set revision, connection generation, batch
export type Cut = z.infer<typeof CutSchema>;

const row = z.union([
  z.tuple([z.literal('high'), key, key, seq]),
  z.tuple([z.literal('frame'), key, key, seq, z.string().min(1), z.string().min(1)]),
  z.tuple([z.literal('queue'), key, key, seq,
    z.enum(['pending', 'delivered', 'recalled', 'expired']), z.int().nonnegative()]),
]);
export type CutRow = z.infer<typeof row>;
export const pageLimit = 256 * 1024;
export const cutLimit = 4 * 1024 * 1024;
export const pageCount = 64;
export const rowLimit = 4096;

export function cutPage(body: string): CutRow[] {
  if (body.length > pageLimit || new TextEncoder().encode(body).length > pageLimit) throw Error('Large page');
  const raw: unknown = JSON.parse(body);
  if (!Array.isArray(raw) || raw.length > 128) throw Error('Invalid page');
  const parsed = z.array(row).safeParse(raw);
  if (!parsed.success) throw Error('Invalid row');
  const rows = parsed.data;
  if (JSON.stringify(rows) !== body) throw Error('Noncanonical page');
  return rows;
}

// A trusted caller must supply the independently expected identity and seal.
// The ordered, length-delimited JSON includes empty pages and all row fields.
export function cutManifest(cut: Cut, pages: readonly string[]) {
  if (!pages.length || pages.length > pageCount) throw Error('Invalid page count');
  let bytes = 0, count = 0;
  const seen = new Set<string>();
  const parts = pages.map((body, index) => {
    const rows = cutPage(body);
    const size = new TextEncoder().encode(body).length;
    bytes += size;
    count += rows.length;
    if (bytes > cutLimit || count > rowLimit || (!rows.length && pages.length !== 1)) throw Error('Invalid cut');
    for (const [kind, session, sender, n] of rows) {
      const coordinate = JSON.stringify([kind, session, sender, kind === 'high' ? null : n]);
      if (seen.has(coordinate)) throw Error('Repeated coordinate');
      seen.add(coordinate);
    }
    return [index, size, rows.length, body];
  });
  return JSON.stringify([CutSchema.parse(cut), parts]);
}

// Independent agent-only endpoint. The machine is derived from the token.
const lease = { pairing: key.min(1), generation: seq, ticket: z.uuid() };
const batch = { ...lease, cut: CutSchema, seal: z.hash('sha256') };
export const RecoveryRequest = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('take'), pairing: key.min(1) }),
  z.strictObject({ op: z.literal('next'), ...lease }),
  z.strictObject({ op: z.literal('page'), ...batch, index: z.int().min(0).max(pageCount - 1) }),
  z.strictObject({ op: z.literal('decide'), ...batch }),
  z.strictObject({ op: z.literal('confirm'), ...batch, digest: z.hash('sha256') }),
]);
// The lease binds server operations. A fresh request ID also fences delayed
// HTTP responses, including decision arrays and confirmation receipts.
export const recoveryPath = '/recovery/v2';
export const RecoveryCall = z.strictObject({ requestId: z.uuid(), body: RecoveryRequest });
export const RecoveryReply = z.strictObject({ requestId: z.uuid(), result: z.unknown() });
export const RecoveryLease = z.strictObject({ ...lease, machine: key.min(1) });
export const RecoveryHeader = z.strictObject({ cut: CutSchema, seal: batch.seal, count: seq.max(pageCount) });
export const RecoveryDecisions = z.array(z.enum(['accepted', 'expired', 'recalled'])).max(rowLimit);
export const RecoveryPage = z.strictObject({ index: z.int().min(0).max(pageCount - 1), body: z.string().max(pageLimit) });
export const RecoveryReceipt = z.strictObject({ receipt: z.uuid() });

export type SenderFrame = Extract<CutRow, ['frame', ...unknown[]]>;

// A sender builds this from its independently retained unconfirmed writes.
// Never sign a list supplied by the relay. Empty senders also attest.
export function coverageMessage(cut: Cut, agentKey: string, sender: string, boxKey: string,
  frames: readonly SenderFrame[]) {
  if (!agentKey || !boxKey || !sender || frames.length > rowLimit || frames.some(f => f[2] !== sender))
    throw Error('Invalid coverage');
  const sorted = [...frames].sort((a,b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[3] - b[3]);
  return JSON.stringify(['trine-c2a-coverage-v1', CutSchema.parse(cut), agentKey, sender, boxKey, sorted]);
}

export function registrationMessage(cut: Cut, senderSignature: string) {
  return JSON.stringify(['trine-registration-v1', CutSchema.parse(cut), senderSignature]);
}
