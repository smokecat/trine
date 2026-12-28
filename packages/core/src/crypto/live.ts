import type { LiveFrame } from '../protocol/transport.ts';
import type { SideRequest, SideReply } from '../protocol/side-chat.ts';
import type { SpeechRequest, SpeechReply } from '../protocol/speech.ts';
import { openJson, sealJson } from './box.ts';

type Route = Pick<LiveFrame, 'machineId' | 'deviceId'>;
export type LiveBody = SideRequest | SideReply | SpeechRequest | SpeechReply;

/** Keep the encrypted payload disjoint from replayable events and bind both endpoints. */
export function sealLive(route: Route, body: LiveBody, peer: string, secret: string): LiveFrame {
  const header = { type: 'live' as const, machineId: route.machineId, deviceId: route.deviceId };
  return { ...header, ...sealJson({ ...header, body }, peer, secret) };
}

export function openLive(frame: LiveFrame, peer: string, secret: string): unknown {
  try {
    const payload = openJson(frame, peer, secret);
    if (payload && typeof payload === 'object' && 'type' in payload && payload.type === 'live' &&
        'machineId' in payload && payload.machineId === frame.machineId &&
        'deviceId' in payload && payload.deviceId === frame.deviceId && 'body' in payload) return payload.body;
  } catch { /* Drop malformed ciphertext without logging its contents. */ }
  return undefined;
}
