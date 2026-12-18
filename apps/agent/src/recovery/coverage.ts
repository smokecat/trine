import { verifyDetached, type BoxKeyPair } from '@trine/core/crypto';
import { coverageMessage, type Cut, type CutRow, type SenderFrame } from '@trine/core/protocol';
import type { Recipient } from '../net/recipients.ts';
import { openInbound } from '../net/envelope.ts';

export interface Coverage {
  machine: string;
  pairing: string;
  agent: BoxKeyPair;
  devices: readonly Recipient[];
  // Independent authenticated path. Only the cut identity goes to senders.
  signatures(cut: Cut): Promise<ReadonlyMap<string, string>>;
}

export async function verifyCoverage(source: Coverage, cut: Cut, rows: CutRow[]) {
  if (source.machine !== cut[1] || source.pairing !== cut[2] || !source.devices.length) return false;
  const peers = source.devices.map(peer => ({ ...peer }));
  for (const field of ['deviceId', 'signPubKey', 'boxPubKey'] as const) {
    if (new Set(peers.map(peer => peer[field])).size !== peers.length) return false;
  }
  const signatures = await source.signatures([...cut]);
  if (signatures.size !== peers.length) return false;
  const senders = new Map(peers.map(peer => [peer.deviceId, peer]));
  const frames = new Map<string, SenderFrame[]>();
  for (const row of rows) {
    const [kind, session, sender, seq] = row;
    const peer = senders.get(sender);
    if (!peer || !sender) return false;
    if (kind !== 'frame') continue;
    const result = openInbound({
      type: 'relay', machineId: source.machine, seq, ...(session ? { sessionId: session } : {}),
      nonce: row[4], ciphertext: row[5],
    }, [peer], source.agent.secretKey);
    if (!result.ok) return false;
    const group = frames.get(sender) ?? [];
    group.push(row);
    frames.set(sender, group);
  }
  return peers.every(peer => {
    const message = coverageMessage(cut, source.agent.publicKey, peer.deviceId, peer.boxPubKey,
      frames.get(peer.deviceId) ?? []);
    return verifyDetached(message, signatures.get(peer.deviceId) ?? '', peer.signPubKey);
  });
}
