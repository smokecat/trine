// The synthetic store has one writer. Hold a whole parallel group's slots
// until all callbacks settle, including those ignoring an abort request.
export class Slots {
  private active = new Map<string, { fingerprint: string; count: number }>();

  available(id: string, fingerprint: string, count: number, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < count) return false;
    let needed = count;
    for (const [other, group] of this.active) {
      if (other !== id && group.fingerprint === fingerprint) needed += group.count;
    }
    return needed <= limit;
  }

  hold(id: string, fingerprint: string, count: number) {
    this.active.set(id, { fingerprint, count });
  }

  release(id: string) {
    this.active.delete(id);
  }
}

export type Schedule = (delay: number, fire: () => void) => () => void;

export const scheduleAlarm: Schedule = (delay, fire) => {
  const timer = setTimeout(fire, Math.min(delay, 2 ** 31 - 1));
  timer.unref();
  return () => clearTimeout(timer);
};
