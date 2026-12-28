const HOUR_MS = 60 * 60_000;
export const FULL_CHECK_INTERVAL_MS = 7 * 24 * HOUR_MS;

/** A resident reader must also check the library while offline. */
export class LibraryMaintenance {
  private timer?: NodeJS.Timeout;
  private running = Promise.resolve();
  private stopped = false;

  constructor(
    public lastFullCheckAt: number,
    private readonly check: () => Promise<void>,
    private readonly onFailure: () => void
  ) {
    this.schedule();
  }

  stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    return this.running;
  }

  private remaining(): number {
    const age = Date.now() - this.lastFullCheckAt;
    if (!(this.lastFullCheckAt > 0 && age >= 0)) return 0;
    return Math.max(0, FULL_CHECK_INTERVAL_MS - age);
  }

  private schedule(remaining = this.remaining()): void {
    // Recheck wall time after sleep. A clock rollback cannot extend the
    // remaining timer budget, even when the last check is still in the past.
    const delay = Math.min(HOUR_MS, remaining);
    this.timer = setTimeout(() => {
      const left = Math.min(remaining - delay, this.remaining());
      if (left > 0) this.schedule(left);
      else this.running = this.run();
    }, delay);
    this.timer.unref();
  }

  private async run(): Promise<void> {
    try {
      await this.check();
    } catch {
      this.lastFullCheckAt = 0;
      if (!this.stopped) this.onFailure();
      return;
    }
    this.lastFullCheckAt = Date.now();
    if (!this.stopped) this.schedule();
  }
}
