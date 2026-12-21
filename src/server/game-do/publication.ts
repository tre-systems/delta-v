// State publication pipeline — named steps extracted from GameDO.publishStateChange.
// Each step is independently testable; the pipeline runner preserves ordering.

import type { EngineEvent } from '../../shared/engine/engine-events';
import type { GameState, PlayerId } from '../../shared/types/domain';
import {
  type AppliedRatingSummary,
  writeAndReportMatchRatingIfEligible,
} from '../leaderboard/rating-writer';
import type { RoomConfig, RoomPlayerProfile } from '../protocol';
import {
  appendEnvelopedEvents,
  getEventStreamLength,
  saveCheckpoint,
} from './archive';
import { scheduleArchiveCompletedMatch } from './match-archive';
import {
  resolveStateBearingMessage,
  type StatefulServerMessage,
} from './message-builders';
import { GAME_DO_STORAGE_KEYS } from './storage-keys';

export interface PublicationDeps {
  storage: DurableObjectStorage;
  env: { DB: D1Database; MATCH_ARCHIVE?: R2Bucket };
  waitUntil: (promise: Promise<unknown>) => void;
  getGameCode: () => Promise<string>;
  getRoomConfig: () => Promise<RoomConfig | null>;
  broadcastStateChange: (
    state: GameState,
    primaryMessage?: StatefulServerMessage,
    ratingDeltasByPlayerId?: Partial<Record<PlayerId, number>>,
  ) => void;
  startTurnTimer: (state: GameState) => Promise<void>;
}

export interface PublicationOptions {
  actor?: PlayerId | null;
  restartTurnTimer?: boolean;
  events?: EngineEvent[];
}

const roundRatingDelta = (after: number, before: number): number =>
  Math.round(after - before);

const ratingDeltaForPlayer = (
  applied: AppliedRatingSummary,
  player: RoomPlayerProfile,
): number | undefined => {
  if (player.playerKey === applied.aKey) {
    return roundRatingDelta(applied.ratingAfterA, applied.ratingBeforeA);
  }

  if (player.playerKey === applied.bKey) {
    return roundRatingDelta(applied.ratingAfterB, applied.ratingBeforeB);
  }

  return undefined;
};

const buildHumanRatingDeltas = (
  roomConfig: RoomConfig,
  applied: AppliedRatingSummary,
): Partial<Record<PlayerId, number>> | undefined => {
  if (
    applied.officialBotMatch ||
    roomConfig.players.some((player) => player.kind !== 'human')
  ) {
    return undefined;
  }

  const deltas: Partial<Record<PlayerId, number>> = {};

  for (const playerId of [0, 1] as const) {
    const delta = ratingDeltaForPlayer(applied, roomConfig.players[playerId]);
    if (delta !== undefined) {
      deltas[playerId] = delta;
    }
  }

  return Object.keys(deltas).length > 0 ? deltas : undefined;
};

// Pipeline runner: executes all steps in order, preserving the original
// behavioral contract of GameDO.publishStateChange.
export const runPublicationPipeline = async (
  deps: PublicationDeps,
  state: GameState,
  primaryMessage?: StatefulServerMessage,
  options?: PublicationOptions,
): Promise<void> => {
  const { actor = null, restartTurnTimer = true, events = [] } = options ?? {};

  const roomCode = await deps.getGameCode();
  const replayMessage = resolveStateBearingMessage(state, primaryMessage);
  let ratingDeltasByPlayerId: Partial<Record<PlayerId, number>> | undefined;

  // Step 1: Append events & persist authoritative currentState directly
  const eventSeq =
    events.length === 0
      ? await getEventStreamLength(deps.storage, state.gameId)
      : await (async () => {
          await appendEnvelopedEvents(
            deps.storage,
            state.gameId,
            actor,
            ...events,
          );
          return getEventStreamLength(deps.storage, state.gameId);
        })();

  await deps.storage.put(GAME_DO_STORAGE_KEYS.currentState, state);

  // Step 2: Checkpoint (for R2 replay archives)
  if (
    events.some(
      (event) => event.type === 'turnAdvanced' || event.type === 'gameOver',
    )
  ) {
    await saveCheckpoint(deps.storage, state.gameId, state, eventSeq);
  }

  // Step 3: Archive & rate if game over
  if (events.some((event) => event.type === 'gameOver')) {
    scheduleArchiveCompletedMatch(
      {
        storage: deps.storage,
        r2: deps.env.MATCH_ARCHIVE,
        db: deps.env.DB,
        waitUntil: deps.waitUntil,
      },
      state,
      roomCode,
    );

    // Step 4b: Update Glicko-2 ratings if game over (paired matches only)
    // The rating-writer itself no-ops on non-paired rooms and when either
    // participant lacks a `player` row.
    if (deps.env.DB) {
      const roomConfig = await deps.getRoomConfig();
      if (roomConfig) {
        const ratingResult = await writeAndReportMatchRatingIfEligible(
          {
            db: deps.env.DB,
            waitUntil: deps.waitUntil,
          },
          state,
          roomConfig,
        );
        if (ratingResult.ok && ratingResult.wrote && ratingResult.applied) {
          ratingDeltasByPlayerId = buildHumanRatingDeltas(
            roomConfig,
            ratingResult.applied,
          );
        }
      }
    }
  }

  // Step 5: Restart turn timer
  if (restartTurnTimer) {
    await deps.startTurnTimer(state);
  }

  // Step 6: Broadcast
  deps.broadcastStateChange(state, replayMessage, ratingDeltasByPlayerId);
};
