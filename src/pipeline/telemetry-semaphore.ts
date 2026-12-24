/**
 * Global FIFO counting semaphore used to bound concurrent streaming telemetry
 * downloads/decompression across channels on memory-constrained VPS hosts.
 */
export class TelemetrySemaphore {
  private readonly maxConcurrency: number;
  private readonly waiters: Array<() => void> = [];
  private activeCount = 0;

  constructor(maxConcurrency = 1) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError(
        `TelemetrySemaphore maxConcurrency must be a positive integer, got ${maxConcurrency}`,
      );
    }
    this.maxConcurrency = maxConcurrency;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
    } else {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getWaitingCount(): number {
    return this.waiters.length;
  }

  getMaxConcurrency(): number {
    return this.maxConcurrency;
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Transfer slot directly to the oldest FIFO waiter so newcomers cannot jump ahead
      next();
      return;
    }
    this.activeCount = Math.max(0, this.activeCount - 1);
  }
}
