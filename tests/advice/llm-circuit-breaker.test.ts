import { describe, expect, it } from 'vitest';
import { LlmCircuitBreaker } from '../../src/advice/llm-circuit-breaker.js';

describe('LlmCircuitBreaker', () => {
  it('validates constructor options', () => {
    expect(() => new LlmCircuitBreaker({ failureThreshold: 0 })).toThrow(RangeError);
    expect(() => new LlmCircuitBreaker({ failureThreshold: 1.5 })).toThrow(RangeError);
    expect(() => new LlmCircuitBreaker({ cooldownMs: -1 })).toThrow(RangeError);
    expect(() => new LlmCircuitBreaker({ cooldownMs: Number.NaN })).toThrow(RangeError);
  });

  it('starts closed and opens after 3 consecutive failures for 10 minutes by default', () => {
    let now = 1_000_000;
    const breaker = new LlmCircuitBreaker({ nowMs: () => now });

    expect(breaker.getState()).toEqual({
      state: 'closed',
      consecutiveFailures: 0,
      openedAtMs: null,
      cooldownRemainingMs: 0,
    });
    expect(breaker.canExecute()).toBe(true);

    breaker.recordFailure();
    expect(breaker.getState()).toEqual({
      state: 'closed',
      consecutiveFailures: 1,
      openedAtMs: null,
      cooldownRemainingMs: 0,
    });
    expect(breaker.canExecute()).toBe(true);

    breaker.recordFailure();
    expect(breaker.getState().consecutiveFailures).toBe(2);
    expect(breaker.getState().state).toBe('closed');
    expect(breaker.canExecute()).toBe(true);

    // 3rd failure opens the circuit for 600_000 ms (10 minutes)
    breaker.recordFailure();
    expect(breaker.getState()).toEqual({
      state: 'open',
      consecutiveFailures: 3,
      openedAtMs: 1_000_000,
      cooldownRemainingMs: 600_000,
    });
    expect(breaker.canExecute()).toBe(false);

    // Still open 1 ms before cooldown elapses
    now += 599_999;
    expect(breaker.getState()).toEqual({
      state: 'open',
      consecutiveFailures: 3,
      openedAtMs: 1_000_000,
      cooldownRemainingMs: 1,
    });
    expect(breaker.canExecute()).toBe(false);
  });

  it('transitions to half_open after cooldown, allows exactly one probe, and closes on success', () => {
    let now = 5_000;
    const breaker = new LlmCircuitBreaker({
      failureThreshold: 3,
      cooldownMs: 600_000,
      nowMs: () => now,
    });

    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.canExecute()).toBe(false);

    now += 600_000;
    // Read-only snapshot reports half_open without consuming the probe slot
    expect(breaker.getState()).toEqual({
      state: 'half_open',
      consecutiveFailures: 3,
      openedAtMs: 5_000,
      cooldownRemainingMs: 0,
    });

    // Exactly one concurrent probe is allowed
    expect(breaker.canExecute()).toBe(true);
    expect(breaker.canExecute()).toBe(false);
    expect(breaker.canExecute()).toBe(false);
    expect(breaker.getState().state).toBe('half_open');

    breaker.recordSuccess();
    expect(breaker.getState()).toEqual({
      state: 'closed',
      consecutiveFailures: 0,
      openedAtMs: null,
      cooldownRemainingMs: 0,
    });
    expect(breaker.canExecute()).toBe(true);
    expect(breaker.canExecute()).toBe(true);
  });

  it('re-opens for a fresh 10-minute cooldown when the half_open probe fails', () => {
    let now = 10_000;
    const breaker = new LlmCircuitBreaker({ nowMs: () => now });

    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordFailure();

    now += 600_000;
    expect(breaker.canExecute()).toBe(true);
    expect(breaker.canExecute()).toBe(false);

    now += 500;
    breaker.recordFailure();
    expect(breaker.getState()).toEqual({
      state: 'open',
      consecutiveFailures: 4,
      openedAtMs: 610_500,
      cooldownRemainingMs: 600_000,
    });
    expect(breaker.canExecute()).toBe(false);

    now += 599_999;
    expect(breaker.canExecute()).toBe(false);
    now += 1;
    expect(breaker.canExecute()).toBe(true);
  });

  it('opens immediately on auth errors via immediateOpen and clears failures on success', () => {
    let now = 20_000;
    const breaker = new LlmCircuitBreaker({ failureThreshold: 3, cooldownMs: 600_000, nowMs: () => now });

    // Non-auth failure count clears after success
    breaker.recordFailure();
    breaker.recordFailure();
    breaker.recordSuccess();
    expect(breaker.getState().consecutiveFailures).toBe(0);

    // Single immediateOpen failure opens the circuit right away
    breaker.recordFailure({ immediateOpen: true });
    expect(breaker.getState()).toEqual({
      state: 'open',
      consecutiveFailures: 1,
      openedAtMs: 20_000,
      cooldownRemainingMs: 600_000,
    });
    expect(breaker.canExecute()).toBe(false);

    // Cooldown elapses -> probe allowed
    now += 600_000;
    expect(breaker.canExecute()).toBe(true);
  });

  it('supports manual reset from open and half_open states', () => {
    let now = 0;
    const breaker = new LlmCircuitBreaker({ failureThreshold: 3, cooldownMs: 600_000, nowMs: () => now });

    breaker.recordFailure({ immediateOpen: true });
    expect(breaker.getState().state).toBe('open');
    expect(breaker.canExecute()).toBe(false);

    breaker.reset();
    expect(breaker.getState()).toEqual({
      state: 'closed',
      consecutiveFailures: 0,
      openedAtMs: null,
      cooldownRemainingMs: 0,
    });
    expect(breaker.canExecute()).toBe(true);

    breaker.recordFailure({ immediateOpen: true });
    now += 600_000;
    expect(breaker.canExecute()).toBe(true);
    expect(breaker.getState().state).toBe('half_open');

    breaker.reset();
    expect(breaker.getState().state).toBe('closed');
    expect(breaker.canExecute()).toBe(true);
  });
});
