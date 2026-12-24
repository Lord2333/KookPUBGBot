import { describe, expect, it } from 'vitest';
import { TelemetrySemaphore } from '../../src/pipeline/telemetry-semaphore.js';

describe('TelemetrySemaphore (RF-7)', () => {
  it('defaults to maxConcurrency=1 and strictly serializes 5 concurrent tasks in FIFO order', async () => {
    const semaphore = new TelemetrySemaphore();
    expect(semaphore.getMaxConcurrency()).toBe(1);

    let active = 0;
    let peakActive = 0;
    let peakWaiting = 0;
    const startOrder: number[] = [];
    const finishOrder: number[] = [];
    const resolvers: Array<() => void> = [];

    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
    };

    const tasks = [1, 2, 3, 4, 5].map((id) =>
      semaphore.run(async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        peakWaiting = Math.max(peakWaiting, semaphore.getWaitingCount());
        startOrder.push(id);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        active -= 1;
        finishOrder.push(id);
        return id * 10;
      }),
    );

    expect(semaphore.getActiveCount()).toBe(1);
    expect(semaphore.getWaitingCount()).toBe(4);
    peakWaiting = Math.max(peakWaiting, semaphore.getWaitingCount());

    // Release tasks one by one
    for (let i = 0; i < 5; i++) {
      resolvers[i]!();
      await flushMicrotasks();
    }

    const results = await Promise.all(tasks);
    expect(results).toEqual([10, 20, 30, 40, 50]);
    expect(peakActive).toBe(1);
    expect(peakWaiting).toBe(4);
    expect(startOrder).toEqual([1, 2, 3, 4, 5]);
    expect(finishOrder).toEqual([1, 2, 3, 4, 5]);
    expect(semaphore.getActiveCount()).toBe(0);
    expect(semaphore.getWaitingCount()).toBe(0);
  });

  it('allows up to maxConcurrency=2 concurrent tasks and queues extras FIFO', async () => {
    const semaphore = new TelemetrySemaphore(2);
    expect(semaphore.getMaxConcurrency()).toBe(2);

    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
    };

    let active = 0;
    let peakActive = 0;
    const started: number[] = [];
    const resolvers: Array<() => void> = [];

    const tasks = [1, 2, 3, 4].map((id) =>
      semaphore.run(async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        started.push(id);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        active -= 1;
      }),
    );

    expect(semaphore.getActiveCount()).toBe(2);
    expect(semaphore.getWaitingCount()).toBe(2);
    expect(started).toEqual([1, 2]);

    resolvers[0]!();
    await flushMicrotasks();
    expect(started).toEqual([1, 2, 3]);

    resolvers[1]!();
    await flushMicrotasks();
    expect(started).toEqual([1, 2, 3, 4]);

    resolvers[2]!();
    resolvers[3]!();
    await Promise.all(tasks);

    expect(peakActive).toBe(2);
    expect(semaphore.getActiveCount()).toBe(0);
    expect(semaphore.getWaitingCount()).toBe(0);
  });

  it('always releases the slot when fn throws synchronously or rejects asynchronously', async () => {
    const semaphore = new TelemetrySemaphore(1);

    await expect(
      semaphore.run(() => {
        throw new Error('sync failure');
      }),
    ).rejects.toThrow('sync failure');
    expect(semaphore.getActiveCount()).toBe(0);

    await expect(
      semaphore.run(async () => {
        throw new Error('async failure');
      }),
    ).rejects.toThrow('async failure');
    expect(semaphore.getActiveCount()).toBe(0);

    const recovered = await semaphore.run(async () => 'ok');
    expect(recovered).toBe('ok');
    expect(semaphore.getActiveCount()).toBe(0);
    expect(semaphore.getWaitingCount()).toBe(0);
  });

  it('validates maxConcurrency is a positive integer', () => {
    expect(() => new TelemetrySemaphore(0)).toThrow(RangeError);
    expect(() => new TelemetrySemaphore(-2)).toThrow(RangeError);
    expect(() => new TelemetrySemaphore(1.5)).toThrow(RangeError);
    expect(() => new TelemetrySemaphore(Number.NaN)).toThrow(RangeError);
  });
});
