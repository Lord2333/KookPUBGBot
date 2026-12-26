import type { ChannelTier } from '../config/channels-config.js';
import {
  PubgApiError,
  type PubgClient,
  type PubgPlayersRequestOptions,
  type PubgRequestPriority,
} from '../pubg/client.js';
import type { PubgPlatform, PubgPlayerSummary } from '../pubg/types.js';
import { redactSecretTokens } from '../security/secret-box.js';
import type { MatchStore } from '../storage/match-store.js';
import type { RosterStore, TrackedPlayer } from '../storage/roster-store.js';
import type { MatchProcessor, PipelineLogger } from './match-processor.js';
import {
  compilePollSchedule,
  resolvePollScheduleAt,
  type CompiledPollScheduleRule,
  type PollScheduleEntry,
} from './poll-schedule.js';

export interface PollOnceResult {
  polledPlayers: number;
  candidateMatches: number;
  pushedReports: number;
}

export interface PollScheduleStatus {
  mode: 'fixed' | 'scheduled' | 'active_boost';
  currentIntervalSec: number;
  fastIntervalSec: number;
  activeIdleMinutes: number;
  scheduledIntervalSec: number | null;
  activeCron: string | null;
  boostExpiresAtMs: number | null;
  boostRemainingSec: number | null;
  nextTransitionAtMs: number | null;
}

export interface ActivateFastPollingResult {
  activated: boolean;
  alreadyActive: boolean;
  rescheduled: boolean;
  status: PollScheduleStatus;
}

export interface MatchPollerOptions {
  rosterStore: Pick<RosterStore, 'listActive' | 'updatePubgName'> &
    Partial<Pick<RosterStore, 'listActiveForPolling'>>;
  matchStore: Pick<
    MatchStore,
    'baselineMatches' | 'isAutoPushPaused' | 'isMatchFullyDone' | 'setLastPollAt'
  >;
  pubgClient: Pick<PubgClient, 'fetchPlayersByIds'>;
  matchProcessor: Pick<MatchProcessor, 'processMatch'>;
  pollIntervalSec: number;
  pollSchedule?: readonly PollScheduleEntry[];
  timezone?: string;
  activeIdleMinutes?: number;
  initialJitterMs?: number;
  channelId?: string;
  tier?: ChannelTier;
  useSharedPubgPool?: boolean;
  beforePollSync?: () => Promise<void>;
  onAuthError?: (err: PubgApiError) => Promise<void> | void;
  onAuthRecovered?: () => void;
  onSessionIdle?: (referenceMatchMs: number) => Promise<void> | void;
  onPollCycleComplete?: () => Promise<void> | void;
  logger?: PipelineLogger;
  nowMs?: () => number;
  runImmediatelyOnStart?: boolean;
}

const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const DEFAULT_ACTIVE_IDLE_MINUTES = 26;
const MIN_DYNAMIC_DELAY_MS = 1_000;
const AUTH_COOLDOWN_STEPS_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000] as const;

const NOOP_LOGGER: PipelineLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPubgAuthError(err: unknown): err is PubgApiError {
  return err instanceof PubgApiError && (err.status === 401 || err.status === 403);
}

export class MatchPoller {
  private readonly rosterStore: MatchPollerOptions['rosterStore'];
  private readonly matchStore: MatchPollerOptions['matchStore'];
  private readonly pubgClient: MatchPollerOptions['pubgClient'];
  private readonly matchProcessor: MatchPollerOptions['matchProcessor'];
  private readonly pollIntervalSec: number;
  private readonly compiledSchedule: readonly CompiledPollScheduleRule[];
  private readonly timezone: string;
  private readonly activeIdleMinutes: number;
  private readonly initialJitterMs: number;
  private readonly channelId?: string;
  private readonly tier?: ChannelTier;
  private readonly useSharedPubgPool?: boolean;
  private readonly beforePollSync?: () => Promise<void>;
  private readonly onAuthError?: (err: PubgApiError) => Promise<void> | void;
  private readonly onAuthRecovered?: () => void;
  private readonly onSessionIdle?: (referenceMatchMs: number) => Promise<void> | void;
  private readonly onPollCycleComplete?: () => Promise<void> | void;
  private readonly logger: PipelineLogger;
  private readonly nowMs: () => number;
  private readonly runImmediatelyOnStart: boolean;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private inFlightPoll: Promise<PollOnceResult> | null = null;
  private stopRequested = false;
  private activeBoostExpiresAtMs: number | null = null;
  private sessionPendingSummaryExpiresAtMs: number | null = null;
  private sessionLastMatchAtMs: number | null = null;
  private authCooldownLevel = 0;
  private authCooldownUntilMs: number | null = null;

  constructor(options: MatchPollerOptions) {
    if (!Number.isFinite(options.pollIntervalSec) || options.pollIntervalSec <= 0) {
      throw new RangeError(
        `MatchPoller pollIntervalSec must be a positive finite number, got ${options.pollIntervalSec}`,
      );
    }

    const activeIdleMinutes = options.activeIdleMinutes ?? DEFAULT_ACTIVE_IDLE_MINUTES;
    if (!Number.isFinite(activeIdleMinutes) || activeIdleMinutes <= 0) {
      throw new RangeError(
        `MatchPoller activeIdleMinutes must be a positive finite number, got ${activeIdleMinutes}`,
      );
    }

    const initialJitterMs = options.initialJitterMs ?? 0;
    this.initialJitterMs =
      Number.isFinite(initialJitterMs) && initialJitterMs > 0 ? Math.floor(initialJitterMs) : 0;

    this.rosterStore = options.rosterStore;
    this.matchStore = options.matchStore;
    this.pubgClient = options.pubgClient;
    this.matchProcessor = options.matchProcessor;
    this.pollIntervalSec = options.pollIntervalSec;
    this.compiledSchedule = compilePollSchedule(options.pollSchedule ?? []);
    this.timezone = options.timezone ?? DEFAULT_TIMEZONE;
    this.activeIdleMinutes = activeIdleMinutes;
    this.channelId = options.channelId;
    this.tier = options.tier;
    this.useSharedPubgPool = options.useSharedPubgPool;
    this.beforePollSync = options.beforePollSync;
    this.onAuthError = options.onAuthError;
    this.onAuthRecovered = options.onAuthRecovered;
    this.onSessionIdle = options.onSessionIdle;
    this.onPollCycleComplete = options.onPollCycleComplete;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.runImmediatelyOnStart = options.runImmediatelyOnStart ?? true;
  }

  bootstrapPlayerMatches(matchIds: string[]): number {
    const cleaned = matchIds.map((id) => id.trim()).filter((id) => id.length > 0);
    return this.matchStore.baselineMatches(cleaned);
  }

  activateFastPolling(): ActivateFastPollingResult {
    const now = this.nowMs();
    if (this.sessionPendingSummaryExpiresAtMs !== null) {
      this.sessionPendingSummaryExpiresAtMs = now + this.activeIdleMinutes * 60_000;
    }

    if (this.compiledSchedule.length === 0) {
      return {
        activated: false,
        alreadyActive: false,
        rescheduled: false,
        status: this.getScheduleStatus(),
      };
    }

    const alreadyActive = this.activeBoostExpiresAtMs !== null && now < this.activeBoostExpiresAtMs;
    this.activeBoostExpiresAtMs = now + this.activeIdleMinutes * 60_000;

    let rescheduled = false;
    if (this.running && !this.stopRequested && this.inFlightPoll === null) {
      this.scheduleNextPoll();
      rescheduled = true;
    }

    this.logger.info(
      {
        alreadyActive,
        rescheduled,
        fastIntervalSec: this.pollIntervalSec,
        activeIdleMinutes: this.activeIdleMinutes,
      },
      alreadyActive
        ? 'Manually extended fast active-gaming polling window'
        : 'Manually activated fast active-gaming polling',
    );

    return {
      activated: true,
      alreadyActive,
      rescheduled,
      status: this.getScheduleStatus(),
    };
  }

  getScheduleStatus(): PollScheduleStatus {
    const now = this.nowMs();
    if (this.compiledSchedule.length === 0) {
      return {
        mode: 'fixed',
        currentIntervalSec: this.pollIntervalSec,
        fastIntervalSec: this.pollIntervalSec,
        activeIdleMinutes: this.activeIdleMinutes,
        scheduledIntervalSec: null,
        activeCron: null,
        boostExpiresAtMs: null,
        boostRemainingSec: null,
        nextTransitionAtMs: null,
      };
    }

    const resolved = resolvePollScheduleAt(this.compiledSchedule, now, this.timezone);
    const scheduledIntervalSec = resolved?.activeRule.intervalSec ?? this.pollIntervalSec;
    const fastIntervalSec = Math.min(this.pollIntervalSec, scheduledIntervalSec);

    if (this.activeBoostExpiresAtMs !== null && now < this.activeBoostExpiresAtMs) {
      const remainingSec = Math.max(1, Math.ceil((this.activeBoostExpiresAtMs - now) / 1000));
      return {
        mode: 'active_boost',
        currentIntervalSec: fastIntervalSec,
        fastIntervalSec,
        activeIdleMinutes: this.activeIdleMinutes,
        scheduledIntervalSec,
        activeCron: resolved?.activeRule.cron ?? null,
        boostExpiresAtMs: this.activeBoostExpiresAtMs,
        boostRemainingSec: remainingSec,
        nextTransitionAtMs: resolved?.nextTransitionMs ?? null,
      };
    }

    return {
      mode: 'scheduled',
      currentIntervalSec: scheduledIntervalSec,
      fastIntervalSec,
      activeIdleMinutes: this.activeIdleMinutes,
      scheduledIntervalSec,
      activeCron: resolved?.activeRule.cron ?? null,
      boostExpiresAtMs: null,
      boostRemainingSec: null,
      nextTransitionAtMs: resolved?.nextTransitionMs ?? null,
    };
  }

  async pollOnce(): Promise<PollOnceResult> {
    if (this.inFlightPoll !== null) {
      this.logger.debug('Previous poll still in flight; skipping overlapping pollOnce call');
      return { polledPlayers: 0, candidateMatches: 0, pushedReports: 0 };
    }

    const runPromise = this.executePollOnce();
    this.inFlightPoll = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this.inFlightPoll === runPromise) {
        this.inFlightPoll = null;
      }
    }
  }

  resetAuthCooldown(): void {
    this.authCooldownLevel = 0;
    this.authCooldownUntilMs = null;
  }

  start(initialJitterMs?: number): void {
    if (this.running) {
      return;
    }

    this.running = true;
    this.stopRequested = false;

    const effectiveJitter =
      initialJitterMs !== undefined && Number.isFinite(initialJitterMs) && initialJitterMs > 0
        ? Math.floor(initialJitterMs)
        : this.initialJitterMs;

    if (this.runImmediatelyOnStart && effectiveJitter > 0) {
      const delayMs = Math.floor(Math.random() * effectiveJitter);
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.runScheduledPoll();
      }, delayMs);
      return;
    }

    // Always arm the next timer immediately so the event loop stays alive even while
    // an immediate startup poll is in flight; runScheduledPoll() will reschedule cleanly on finish.
    this.scheduleNextPoll();

    if (this.runImmediatelyOnStart) {
      void this.runScheduledPoll();
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stopRequested = true;
    this.clearScheduledTimer();

    const pending = this.inFlightPoll;
    if (pending !== null) {
      await pending.catch(() => undefined);
    }

    if (!this.running) {
      this.stopRequested = false;
    }
  }

  private clearScheduledTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private computeNextDelayMs(): number {
    if (this.compiledSchedule.length === 0) {
      return this.pollIntervalSec * 1000;
    }

    const now = this.nowMs();
    const resolved = resolvePollScheduleAt(this.compiledSchedule, now, this.timezone);
    if (!resolved) {
      return this.pollIntervalSec * 1000;
    }

    if (this.activeBoostExpiresAtMs !== null) {
      if (now < this.activeBoostExpiresAtMs) {
        const fastSec = Math.min(this.pollIntervalSec, resolved.activeRule.intervalSec);
        return fastSec * 1000;
      }
      this.activeBoostExpiresAtMs = null;
      this.logger.info(
        {
          scheduledIntervalSec: resolved.activeRule.intervalSec,
          activeCron: resolved.activeRule.cron,
        },
        'Active-gaming fast polling idle timeout reached; reverting to scheduled poll cadence',
      );
    }

    let delayMs = resolved.activeRule.intervalSec * 1000;
    if (resolved.nextTransitionMs !== null) {
      const untilTransitionMs = resolved.nextTransitionMs - now;
      if (untilTransitionMs > 0 && untilTransitionMs < delayMs) {
        delayMs = Math.max(MIN_DYNAMIC_DELAY_MS, untilTransitionMs);
      }
    }
    return delayMs;
  }

  private scheduleNextPoll(): void {
    this.clearScheduledTimer();
    if (!this.running || this.stopRequested) {
      return;
    }

    const delayMs = this.computeNextDelayMs();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runScheduledPoll();
    }, delayMs);
  }

  private async runScheduledPoll(): Promise<void> {
    try {
      await this.pollOnce();
    } catch (err) {
      this.logger.error(
        { err: redactSecretTokens(formatError(err)) },
        'Scheduled poll cycle failed',
      );
    } finally {
      if (this.running && !this.stopRequested) {
        this.scheduleNextPoll();
      }
    }
  }

  private async recordAuthError(err: PubgApiError): Promise<void> {
    const stepIndex = Math.min(this.authCooldownLevel, AUTH_COOLDOWN_STEPS_MS.length - 1);
    const cooldownMs = AUTH_COOLDOWN_STEPS_MS[stepIndex]!;
    this.authCooldownLevel += 1;
    this.authCooldownUntilMs = this.nowMs() + cooldownMs;

    this.logger.error(
      {
        status: err.status,
        cooldownMs,
        err: redactSecretTokens(formatError(err)),
      },
      'PUBG API authentication error; entering per-channel exponential cooldown',
    );

    if (this.onAuthError) {
      try {
        await this.onAuthError(err);
      } catch (cbErr) {
        this.logger.warn(
          { err: redactSecretTokens(formatError(cbErr)) },
          'onAuthError callback failed',
        );
      }
    }
  }

  private resolvePollRequestOptions(): PubgPlayersRequestOptions {
    if (
      this.channelId === undefined &&
      this.tier === undefined &&
      this.useSharedPubgPool === undefined
    ) {
      return { priority: 'background' };
    }
    const isBoosted =
      this.activeBoostExpiresAtMs !== null && this.nowMs() < this.activeBoostExpiresAtMs;
    const isSharedPool =
      this.useSharedPubgPool === true ||
      (this.useSharedPubgPool === undefined && this.tier === 'shared_trial');
    const priority: PubgRequestPriority =
      !isSharedPool || isBoosted ? 'byok_or_boost' : 'shared_background';
    return {
      priority,
      ...(this.channelId ? { channelId: this.channelId } : {}),
    };
  }

  private async invokeOnPollCycleComplete(): Promise<void> {
    if (!this.onPollCycleComplete) {
      return;
    }
    try {
      await this.onPollCycleComplete();
    } catch (err) {
      this.logger.error(
        { err: redactSecretTokens(formatError(err)) },
        'Unhandled error in onPollCycleComplete callback',
      );
    }
  }

  private async executePollOnce(): Promise<PollOnceResult> {
    if (this.matchStore.isAutoPushPaused()) {
      this.logger.debug('Auto-push is paused; skipping poll cycle');
      return { polledPlayers: 0, candidateMatches: 0, pushedReports: 0 };
    }

    if (this.authCooldownUntilMs !== null && this.nowMs() < this.authCooldownUntilMs) {
      this.logger.debug(
        { cooldownRemainingMs: this.authCooldownUntilMs - this.nowMs() },
        'Channel is in PUBG auth error cooldown; skipping poll cycle',
      );
      return { polledPlayers: 0, candidateMatches: 0, pushedReports: 0 };
    }

    if (this.beforePollSync) {
      try {
        await this.beforePollSync();
      } catch (err) {
        if (isPubgAuthError(err)) {
          await this.recordAuthError(err);
        } else {
          this.logger.warn(
            { err: redactSecretTokens(formatError(err)) },
            'beforePollSync failed; skipping poll cycle',
          );
        }
        return { polledPlayers: 0, candidateMatches: 0, pushedReports: 0 };
      }
      if (this.stopRequested) {
        return { polledPlayers: 0, candidateMatches: 0, pushedReports: 0 };
      }
    }

    const pollNowMs = this.nowMs();
    const activePlayers = this.rosterStore.listActiveForPolling
      ? this.rosterStore.listActiveForPolling(pollNowMs)
      : this.rosterStore.listActive();
    if (activePlayers.length === 0) {
      this.matchStore.setLastPollAt(new Date(pollNowMs).toISOString());
      if (!this.stopRequested && this.onPollCycleComplete) {
        this.sessionPendingSummaryExpiresAtMs = null;
        this.sessionLastMatchAtMs = null;
        await this.invokeOnPollCycleComplete();
      }
      return { polledPlayers: 0, candidateMatches: 0, pushedReports: 0 };
    }

    const playersByPlatform = new Map<PubgPlatform, TrackedPlayer[]>();
    for (const player of activePlayers) {
      const group = playersByPlatform.get(player.platform);
      if (group) {
        group.push(player);
      } else {
        playersByPlatform.set(player.platform, [player]);
      }
    }

    let polledPlayers = 0;
    let candidateMatches = 0;
    let pushedReports = 0;
    let newlyCompletedMatches = 0;

    const seenMatchIds = new Set<string>();
    const pendingCandidates: Array<{ platform: PubgPlatform; matchId: string }> = [];
    const requestOptions = this.resolvePollRequestOptions();

    for (const [platform, players] of playersByPlatform) {
      if (this.stopRequested) {
        break;
      }

      const playerByAccountId = new Map<string, TrackedPlayer>(
        players.map((player) => [player.accountId, player]),
      );

      let summaries: PubgPlayerSummary[];
      try {
        summaries = await this.pubgClient.fetchPlayersByIds(
          platform,
          players.map((player) => player.accountId),
          requestOptions,
        );
      } catch (err) {
        if (isPubgAuthError(err)) {
          await this.recordAuthError(err);
          break;
        }
        this.logger.error(
          {
            platform,
            playerCount: players.length,
            err: redactSecretTokens(formatError(err)),
          },
          'Failed to fetch PUBG player summaries for platform',
        );
        continue;
      }

      if (this.authCooldownLevel > 0 || this.authCooldownUntilMs !== null) {
        this.resetAuthCooldown();
        this.onAuthRecovered?.();
      }

      polledPlayers += players.length;

      for (const summary of summaries) {
        const existing = playerByAccountId.get(summary.accountId);
        if (existing && summary.name && summary.name !== existing.pubgName) {
          this.rosterStore.updatePubgName(summary.accountId, summary.name);
          this.logger.info(
            {
              accountId: summary.accountId,
              oldName: existing.pubgName,
              newName: summary.name,
            },
            'Updated renamed PUBG player in RosterStore',
          );
        }

        // PUBG /players returns matchIds newest-first; iterate in reverse so multiple rapid
        // matches discovered in one poll cycle are processed and pushed chronologically.
        for (let i = summary.matchIds.length - 1; i >= 0; i -= 1) {
          const matchId = summary.matchIds[i]!.trim();
          if (!matchId || seenMatchIds.has(matchId)) {
            continue;
          }
          seenMatchIds.add(matchId);
          if (this.matchStore.isMatchFullyDone(matchId)) {
            continue;
          }
          pendingCandidates.push({ platform, matchId });
        }
      }
    }

    candidateMatches = pendingCandidates.length;

    for (const candidate of pendingCandidates) {
      if (this.stopRequested) {
        break;
      }
      try {
        const result = await this.matchProcessor.processMatch(
          candidate.matchId,
          candidate.platform,
        );
        pushedReports += result.pushedRosters;
        if (result.pushedRosters > 0 || result.failedRosters > 0) {
          newlyCompletedMatches += 1;
        }
      } catch (err) {
        this.logger.error(
          {
            matchId: candidate.matchId,
            platform: candidate.platform,
            err: formatError(err),
          },
          'Unhandled error while processing candidate match',
        );
      }
    }

    if (!this.stopRequested) {
      const now = this.nowMs();

      if (this.compiledSchedule.length > 0) {
        if (newlyCompletedMatches > 0) {
          const wasBoosted =
            this.activeBoostExpiresAtMs !== null && now < this.activeBoostExpiresAtMs;
          this.activeBoostExpiresAtMs = now + this.activeIdleMinutes * 60_000;
          if (!wasBoosted) {
            this.logger.info(
              {
                fastIntervalSec: this.pollIntervalSec,
                activeIdleMinutes: this.activeIdleMinutes,
                completedMatches: newlyCompletedMatches,
              },
              'Completed match detected; switching to fast active-gaming polling',
            );
          } else {
            this.logger.debug(
              {
                activeIdleMinutes: this.activeIdleMinutes,
                completedMatches: newlyCompletedMatches,
              },
              'Completed match detected; extending fast active-gaming polling window',
            );
          }
        } else if (this.activeBoostExpiresAtMs !== null && now >= this.activeBoostExpiresAtMs) {
          this.activeBoostExpiresAtMs = null;
          this.logger.info(
            'Active-gaming fast polling idle timeout reached; reverting to scheduled poll cadence',
          );
        }
      }

      if (this.onPollCycleComplete) {
        this.sessionPendingSummaryExpiresAtMs = null;
        this.sessionLastMatchAtMs = null;
        await this.invokeOnPollCycleComplete();
      } else if (pushedReports > 0) {
        this.sessionLastMatchAtMs = now;
        this.sessionPendingSummaryExpiresAtMs = now + this.activeIdleMinutes * 60_000;
      } else if (
        this.sessionPendingSummaryExpiresAtMs !== null &&
        now >= this.sessionPendingSummaryExpiresAtMs
      ) {
        const referenceMatchMs = this.sessionLastMatchAtMs ?? now;
        this.sessionPendingSummaryExpiresAtMs = null;
        this.sessionLastMatchAtMs = null;
        if (this.onSessionIdle) {
          this.logger.info(
            { activeIdleMinutes: this.activeIdleMinutes, referenceMatchMs },
            'Session idle timeout reached after matches; triggering daily summary callback',
          );
          try {
            await this.onSessionIdle(referenceMatchMs);
          } catch (err) {
            this.logger.error(
              { err: formatError(err), referenceMatchMs },
              'Unhandled error in onSessionIdle callback',
            );
          }
        }
      }
    }

    if (!this.stopRequested && polledPlayers > 0) {
      this.matchStore.setLastPollAt(new Date(this.nowMs()).toISOString());
    }

    return {
      polledPlayers,
      candidateMatches,
      pushedReports,
    };
  }
}
