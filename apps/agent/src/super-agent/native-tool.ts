/** Trusted scope supplied by the dispatcher. Tool arguments are always untrusted. */
export interface NativeScope {
  topicId: string;
  projectId?: string;
  owner: string;
  runId: string;
  callId: string;
  readOnly: boolean;
  /** Engine access of this request, which can be narrower than the machine's. */
  engineAccess?: 'full' | 'restricted';
  approved?: boolean;
  /** Recheck the exact snapshot used for a write inside the tool transaction. */
  verifyPreview?(snapshot: unknown): void;
  signal: AbortSignal;
  guard(): void;
  /** Bind an unscoped run to a newly created project, before any other tool can run. */
  bind(projectId: string): void;
}

export interface NativeTool {
  name: string;
  /** Include the accepted argument shape and semantics for the controller. */
  description: string;
  effect: 'read' | 'write' | 'remote' | 'delegate';
  /** Same snapshot must still be current when the approval returns. */
  preview?(args: unknown, scope: NativeScope): unknown;
  run(args: unknown, scope: NativeScope): Promise<unknown> | unknown;
}

/** Only explicitly classified diagnostics may be passed to the model or device. */
export class NativeToolError extends Error {}
