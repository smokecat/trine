import { signDetached, verifyDetached, type SignKeyPair } from '@trine/core/crypto';
import { coverageMessage, registrationMessage, cutLimit, rowLimit, type Cut, type SenderFrame } from '@trine/core/protocol';
import type { KvAdapter } from './adapters.ts';
import type { RelayFrame } from './outbox.ts';

interface Identity {
  machine: string;
  pairing: string;
  agentKey: string;
  agentSigner: string;
  device: string;
  boxKey: string;
  signer: SignKeyPair;
}
interface State {
  pending: SenderFrame[];
  frozen?: { cut: Cut; length: number; signature: string };
  confirmed?: { cut: Cut; signature: string };
}
function hold(ok: unknown): asserts ok {
  if (!ok) throw Error('Sender history unavailable');
}

// Only a single writer may own the adapter. An acknowledged prefix can be
// removed only by the pinned machine, never by relay transport receipts.
export class SenderJournal {
  private readonly key: string;
  private readonly binding: string;
  constructor(private db: KvAdapter, private id: Identity, create = false) {
    this.key = JSON.stringify(['c2a-journal',id.machine,id.device]);
    this.binding = JSON.stringify([this.key,id.pairing,id.agentKey,id.agentSigner,id.boxKey,id.signer.publicKey]);
    if (create) {
      hold(this.db.get(this.key) === null);
      this.save({ pending: [] });
    }
    this.load();
  }

  private save(state: State) {
    const body = JSON.stringify([this.binding,state]);
    hold(state.pending.length <= rowLimit && new TextEncoder().encode(body).length <= cutLimit);
    const value = JSON.stringify([body,signDetached(body,this.id.signer.secretKey)]);
    this.db.set(this.key,value);
    hold(this.db.get(this.key) === value);
  }

  private load(): State {
    const data = this.db.get(this.key);
    hold(data);
    const [body,signature] = JSON.parse(data);
    hold(verifyDetached(body,signature,this.id.signer.publicKey));
    const [binding,state] = JSON.parse(body);
    hold(binding === this.binding);
    return state;
  }

  // A failed transport must not cause the caller to reseal or renumber a
  // retained frame. Reconcile the original coordinates before any retry.
  send(frame: RelayFrame, transmit: (frame: RelayFrame) => void) {
    const copy = Object.freeze({ ...frame });
    this.retain(copy);
    transmit(copy);
  }

  // Called before transmission. An uncertain write stays in the manifest
  // until explicit reconciliation, including across reloads.
  retain(frame: RelayFrame) {
    const state = this.load();
    const session = frame.sessionId ?? '';
    hold(frame.type === 'relay' && frame.machineId === this.id.machine && frame.recipientDeviceId === undefined &&
      !!frame.nonce && !!frame.ciphertext &&
      Number.isSafeInteger(frame.seq) && frame.seq > 0 &&
      !state.pending.some(row => row[1] === session && row[3] >= frame.seq));
    state.pending.push(['frame', session, this.id.device, frame.seq, frame.nonce, frame.ciphertext]);
    this.save(state);
  }

  sign(cut: Cut) {
    hold(cut[1] === this.id.machine && cut[2] === this.id.pairing);
    const state = this.load();
    hold(!state.confirmed || state.confirmed.cut[3] < cut[3]);
    if (state.frozen) {
      hold(JSON.stringify(state.frozen.cut) === JSON.stringify(cut));
      return state.frozen.signature;
    }
    const message = coverageMessage(cut,this.id.agentKey,this.id.device,this.id.boxKey,state.pending);
    const signature = signDetached(message,this.id.signer.secretKey);
    state.frozen = { cut, length: state.pending.length, signature };
    this.save(state);
    return signature;
  }

  confirm(cut: Cut, signature: string) {
    const state = this.load();
    if (state.confirmed?.signature === signature) {
      hold(JSON.stringify(state.confirmed.cut) === JSON.stringify(cut));
      return;
    }
    hold(state.frozen && JSON.stringify(state.frozen.cut) === JSON.stringify(cut));
    const message = registrationMessage(cut,state.frozen.signature);
    hold(verifyDetached(message,signature,this.id.agentSigner));
    state.pending.splice(0,state.frozen.length);
    delete state.frozen;
    state.confirmed = { cut, signature };
    this.save(state);
  }
}
