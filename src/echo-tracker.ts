export class EchoTracker {
  private readonly ids = new Set<string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly ttlMs: number;

  constructor(ttlMs: number = 120_000) {
    this.ttlMs = ttlMs;
  }

  track(id: string): void {
    if (!id) return;
    const prev = this.timers.get(id);
    if (prev) {
      clearTimeout(prev);
    }
    this.ids.add(id);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      this.ids.delete(id);
    }, this.ttlMs);
    timer.unref?.();
    this.timers.set(id, timer);
  }

  isSelfEcho(id: string | null | undefined): boolean {
    if (!id) return false;
    return this.ids.has(id);
  }

  clear(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.ids.clear();
  }
}
