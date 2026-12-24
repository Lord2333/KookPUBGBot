export type LlmCircuitBreakerState = 'closed' | 'open' | 'half_open';

export interface LlmCircuitBreakerOptions {
  /** Consecutive failures required to open the circuit. Defaults to 3. */
  failureThreshold?: number;
  /** Cooldown duration in milliseconds while the circuit stays open. Defaults to 600_000 (10 min). */
  cooldownMs?: number;
  /** Injectable clock function for deterministic testing. Defaults to Date.now. */
  nowMs?: () => number;
}

export interface LlmCircuitBreakerSnapshot {
  state: LlmCircuitBreakerState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  cooldownRemainingMs: number;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 600_000;

/**
 * Per-channel circuit breaker for LLM advice and daily summary requests.
 *
 * - Opens after `failureThreshold` consecutive failures (or immediately on
 *   auth errors such as HTTP 401/403 via `{ immediateOpen: true }`).
 * - While open, rejects calls immediately for `cooldownMs` so callers fall back
 *   to deterministic rule-based commentary with zero HTTP latency.
 * - After cooldown elapses, transitions to `half_open` and admits exactly one
 *   probe request: success closes the breaker; failure re-opens for another
 *   `cooldownMs`.
 */
export class LlmCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly nowMs: () => number;

  private state: LlmCircuitBreakerState = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private openUntilMs: number | null = null;
  private probeInFlight = false;

  constructor(options: LlmCircuitBreakerOptions = {}) {
    const failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new RangeError(
        `LlmCircuitBreaker failureThreshold must be an integer >= 1, got ${failureThreshold}`,
      );
    }

    const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new RangeError(
        `LlmCircuitBreaker cooldownMs must be a finite number >= 0, got ${cooldownMs}`,
      );
    }

    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.nowMs = options.nowMs ?? Date.now;
  }

  canExecute(): boolean {
    if (this.state === 'closed') {
      return true;
    }

    if (this.state === 'half_open') {
      if (this.probeInFlight) {
        return false;
      }
      this.probeInFlight = true;
      return true;
    }

    const now = this.nowMs();
    if (this.openUntilMs !== null && now < this.openUntilMs) {
      return false;
    }

    this.state = 'half_open';
    this.probeInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.reset();
  }

  recordFailure(options?: { immediateOpen?: boolean }): void {
    const now = this.nowMs();
    this.consecutiveFailures += 1;

    if (
      options?.immediateOpen === true ||
      this.state === 'half_open' ||
      this.consecutiveFailures >= this.failureThreshold
    ) {
      this.state = 'open';
      this.openedAtMs = now;
      this.openUntilMs = now + this.cooldownMs;
      this.probeInFlight = false;
    }
  }

  reset(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.openUntilMs = null;
    this.probeInFlight = false;
  }

  getState(): LlmCircuitBreakerSnapshot {
    if (this.state === 'open') {
      const now = this.nowMs();
      if (this.openUntilMs !== null && now >= this.openUntilMs) {
        return {
          state: 'half_open',
          consecutiveFailures: this.consecutiveFailures,
          openedAtMs: this.openedAtMs,
          cooldownRemainingMs: 0,
        };
      }
      const cooldownRemainingMs =
        this.openUntilMs !== null ? Math.max(0, this.openUntilMs - now) : 0;
      return {
        state: 'open',
        consecutiveFailures: this.consecutiveFailures,
        openedAtMs: this.openedAtMs,
        cooldownRemainingMs,
      };
    }

    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      openedAtMs: this.openedAtMs,
      cooldownRemainingMs: 0,
    };
  }
}
