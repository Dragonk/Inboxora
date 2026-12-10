/** In-process admission for attachment transfers.
 *
 * A slot is bounded globally and per user, and the returned release is
 * idempotent: a route may call it from `finally` and from a response close
 * handler without double-counting. */
export class TransferGate {
  private active = 0;
  private readonly users = new Map<string, number>();
  constructor(private readonly globalLimit: number, private readonly perUserLimit = 1) {
    if (!Number.isSafeInteger(globalLimit) || globalLimit < 1 || !Number.isSafeInteger(perUserLimit) || perUserLimit < 1) {
      throw new RangeError('Transfer limits must be positive integers');
    }
  }
  get activeCount(): number { return this.active; }
  tryAcquire(userId: string): (() => void) | null {
    if (this.active >= this.globalLimit || (this.users.get(userId) ?? 0) >= this.perUserLimit) return null;
    this.active++;
    this.users.set(userId, (this.users.get(userId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const remaining = (this.users.get(userId) ?? 1) - 1;
      if (remaining <= 0) this.users.delete(userId); else this.users.set(userId, remaining);
    };
  }
}
