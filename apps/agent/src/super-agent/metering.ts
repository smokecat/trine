// Trusted synthetic adapter contract. Counts include all billable input.
// The adapter must enforce maxOutputTokens, including hidden reasoning.
export interface Meter {
  countInput(body: string): number;
  maxInputTokens: number;
  maxOutputTokens: number;
  inputMicros: number;
  outputMicros: number;
}

export interface Quote {
  inputTokens: number;
  reservedMicros: number;
}

export function amount(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}

export function sameMeter(a?: Meter, b?: Meter) {
  return a?.countInput === b?.countInput && a?.maxInputTokens === b?.maxInputTokens &&
    a?.maxOutputTokens === b?.maxOutputTokens && a?.inputMicros === b?.inputMicros &&
    a?.outputMicros === b?.outputMicros;
}

export function quote(body: string, meter: Meter | undefined, remaining?: number): Quote | undefined | false {
  if (!meter) return remaining === undefined ? undefined : false;
  const { maxInputTokens, maxOutputTokens, inputMicros, outputMicros } = meter;
  if (![maxInputTokens, maxOutputTokens, inputMicros, outputMicros].every(amount)) return false;
  let inputTokens: number;
  try { inputTokens = meter.countInput(body); } catch { return false; }
  if (!amount(inputTokens) || !inputTokens || inputTokens > maxInputTokens) return false;
  const reservedMicros = inputTokens * inputMicros + maxOutputTokens * outputMicros;
  if (!amount(reservedMicros) || (remaining !== undefined && (!amount(remaining) || reservedMicros > remaining))) return false;
  return { inputTokens, reservedMicros };
}

// Synthetic workers enforce a whole-call ceiling, including any internal work.
// Only the adapter receives this handle. Never infer a charge from its output.
export interface CallBudget {
  readonly maxMicros: number;
  reportMicros(actual: number): void;
}

export class CallCharge {
  readonly budget?: CallBudget;
  #reported?: number;

  constructor(readonly role: 'execution' | 'implementation' | 'samples' | 'integration' | 'review' | 'tests',
    readonly maximum?: number) {
    if (maximum !== undefined) this.budget = Object.freeze({
      maxMicros: maximum,
      reportMicros: (actual: number) => {
        this.#reported = this.#reported === undefined && amount(actual) ? actual : NaN;
      },
    });
  }

  result(current?: number) {
    if (current !== this.maximum) return false;
    if (this.#reported === undefined) return;
    return amount(this.#reported) && this.#reported <= this.maximum! ? this.#reported : false;
  }
}
