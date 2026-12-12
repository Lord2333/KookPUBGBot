import type { PubgClient } from '../pubg/client.js';
import type { PubgPlatform, PubgPlayerSummary } from '../pubg/types.js';
import type { MatchStore } from '../storage/match-store.js';
import type { RosterStore, TrackedPlayer } from '../storage/roster-store.js';
import type { MatchProcessor, PipelineLogger } from './match-processor.js';

export interface PollOnceResult {
  polledPlayers: number;
  candidateMatches: number;
  pushedReports: number;
}

export interface MatchPollerOptions {
  rosterStore: Pick<RosterStore, 'listActive' | 'updatePubgName'>;
  matchStore: Pick<
    MatchStore,
    'baselineMatches' | 'isAutoPushPaused' | 'isMatchFullyDone' | 'setLastPollAt'
  >;
  pubgClient: Pick<PubgClient, 'fetchPlayersByIds'>;
  matchProcessor: Pick<MatchProcessor, 'processMatch'>;
  pollIntervalSec: number;
  logger?: PipelineLogger;
  nowMs?: () => number;
  runImmediatelyOnStart?: boolean;
}

const NOOP_LOGGER: PipelineLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class MatchPoller {
  private readonly rosterStore: MatchPollerOptions['rosterStore'];
  private readonly matchStore: MatchPollerOptions['matchStore'];
  private readonly pubgClient: MatchPollerOptions['pubgClient'];
  private readonly matchProcessor: MatchPollerOptions['matchProcessor'];
  private readonly pollIntervalSec: number;
  private readonly logger: PipelineLogger;
  private readonly nowMs: () => number;
  private readonly runImmediatelyOnStart: boolean;

  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlightPoll: Promise<PollOnceResult> | null = null;
  private stopRequested = false;

  constructor(options: MatchPollerOptions) {
    if (!Number.isFinite(options.pollIntervalSec) || options.pollIntervalSec <= 0) {
      throw new RangeError(
        `MatchPoller pollIntervalSec must be a positive finite number, got ${options.pollIntervalSec}`,
      );
    }

    this.rosterStore = options.rosterStore;
    this.matchStore = options.matchStore;
    this.pubgClient = options.pubgClient;
    this.matchProcessor = options.matchProcessor;
    this.pollIntervalSec = options.pollIntervalSec;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.runImmediatelyOnStart = options.runImmediatelyOnStart ?? true;
  }

  bootstrapPlayerMatches(matchIds: string[]): number {
    const cleaned = matchIds.map((id) => id.trim()).filter((id) => id.length > 0);
    return this.matchStore.baselineMatches(cleaned);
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

  start(): void {
    if (this.timer !== null) {
      return;
    }

    this.stopRequested = false;
    const intervalMs = this.pollIntervalSec * 1000;
    const timer = setInterval(() => {
      void this.runScheduledPoll();
    }, intervalMs);
    this.timer = timer;

    if (this.runImmediatelyOnStart) {
      void this.runScheduledPoll();
    }
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const pending = this.inFlightPoll;
    if (pending !== null) {
      await pending.catch(() => undefined);
    }
    if (this.timer === null) {
      this.stopRequested = false;
    }
  }

  private async runScheduledPoll(): Promise<void> {
    try {
      await this.pollOnce();
    } catch (err) {
      this.logger.error({ err: formatError(err) }, 'Scheduled poll cycle failed');
    }
  }

  private async executePollOnce(): Promise<PollOnceResult> {
    if (this.matchStore.isAutoPushPaused()) {
      this.logger.debug('Auto-push is paused; skipping poll cycle');
      return { polledPlayers: 0, candidateMatches: 0, pushedReports: 0 };
    }

    const activePlayers = this.rosterStore.listActive();
    if (activePlayers.length === 0) {
      this.matchStore.setLastPollAt(new Date(this.nowMs()).toISOString());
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

    const seenMatchIds = new Set<string>();
    const pendingCandidates: Array<{ platform: PubgPlatform; matchId: string }> = [];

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
        );
      } catch (err) {
        this.logger.error(
          { platform, playerCount: players.length, err: formatError(err) },
          'Failed to fetch PUBG player summaries for platform',
        );
        continue;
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
