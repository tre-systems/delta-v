import type {
  EngineEvent,
  EventEnvelope,
} from '../../shared/engine/engine-events';
import { migrateGameState } from '../../shared/engine/event-projector/support';
import type { ViewerId } from '../../shared/engine/game-engine';
import type { GameId } from '../../shared/ids';
import { buildMatchId, type ReplayTimeline } from '../../shared/replay';
import type { GameState, PlayerId } from '../../shared/types/domain';
import { isValidPlayerToken, type RoomConfig } from '../protocol';
import {
  getProjectedCurrentStateForViewer,
  projectCurrentStateFromEvents,
  projectReplayTimeline,
} from './projection';

type Storage = DurableObjectStorage;

export { projectReplayTimeline };

// --- Chunked event-stream storage ---

const EVENT_CHUNK_SIZE = 64;

const eventStreamKey = (gameId: GameId): string => `events:${gameId}`;
const eventChunkKey = (gameId: GameId, chunkIndex: number): string =>
  `events:${gameId}:chunk:${chunkIndex}`;
const eventChunkCountKey = (gameId: GameId): string =>
  `eventChunkCount:${gameId}`;
const eventSeqKey = (gameId: GameId): string => `eventSeq:${gameId}`;
const checkpointKey = (gameId: GameId): string => `checkpoint:${gameId}`;
export const matchCreatedAtKey = (gameId: GameId): string =>
  `matchCreatedAt:${gameId}`;
export const matchSeedKey = (gameId: GameId): string => `matchSeed:${gameId}`;

const getEventChunkCount = async (
  storage: Storage,
  gameId: GameId,
): Promise<number> =>
  (await storage.get<number>(eventChunkCountKey(gameId))) ?? 0;

const getEventChunk = async (
  storage: Storage,
  gameId: GameId,
  chunkIndex: number,
): Promise<EventEnvelope[]> =>
  (await storage.get<EventEnvelope[]>(eventChunkKey(gameId, chunkIndex))) ?? [];

export const getEventStream = async (
  storage: Storage,
  gameId: GameId,
): Promise<EventEnvelope[]> => {
  const chunkCount = await getEventChunkCount(storage, gameId);
  if (chunkCount === 0) return [];
  const chunks = await Promise.all(
    Array.from({ length: chunkCount }, (_, i) =>
      getEventChunk(storage, gameId, i),
    ),
  );
  return chunks.flat();
};

export const getEventStreamTail = async (
  storage: Storage,
  gameId: GameId,
  afterSeqExclusive: number,
): Promise<EventEnvelope[]> => {
  const chunkCount = await getEventChunkCount(storage, gameId);
  if (chunkCount === 0) return [];
  const stream: EventEnvelope[] = [];
  const startChunk = Math.max(
    0,
    Math.floor(afterSeqExclusive / EVENT_CHUNK_SIZE),
  );
  for (let i = startChunk; i < chunkCount; i++) {
    const chunk = await getEventChunk(storage, gameId, i);
    stream.push(...chunk.filter((env) => env.seq > afterSeqExclusive));
  }
  return stream;
};

export const getEventStreamLength = async (
  storage: Storage,
  gameId: GameId,
): Promise<number> => (await storage.get<number>(eventSeqKey(gameId))) ?? 0;

export const appendEnvelopedEvents = async (
  storage: Storage,
  gameId: GameId,
  actor: PlayerId | null,
  ...events: EngineEvent[]
): Promise<void> => {
  if (events.length === 0) return;

  const chunkCount = await getEventChunkCount(storage, gameId);
  let seq = (await storage.get<number>(eventSeqKey(gameId))) ?? 0;
  const now = Date.now();
  const updatedChunks = new Map<number, EventEnvelope[]>();
  let nextChunkCount = chunkCount;

  for (const event of events) {
    const nextSeq = seq + 1;
    const chunkIndex = Math.floor((nextSeq - 1) / EVENT_CHUNK_SIZE);
    const currentChunk =
      updatedChunks.get(chunkIndex) ??
      (await getEventChunk(storage, gameId, chunkIndex));
    currentChunk.push({ gameId, seq: nextSeq, ts: now, actor, event });
    updatedChunks.set(chunkIndex, currentChunk);
    seq = nextSeq;
    nextChunkCount = Math.max(nextChunkCount, chunkIndex + 1);
  }

  const entries: Record<string, unknown> = {};
  for (const [chunkIndex, chunk] of updatedChunks) {
    entries[eventChunkKey(gameId, chunkIndex)] = chunk;
  }
  entries[eventChunkCountKey(gameId)] = nextChunkCount;
  entries[eventSeqKey(gameId)] = seq;
  await storage.put(entries);
};

export const purgeMatchScopedStorage = async (
  storage: Storage,
  gameId: GameId,
): Promise<void> => {
  const chunkCount = await getEventChunkCount(storage, gameId);
  const allKeys = [
    ...Array.from({ length: chunkCount }, (_, i) => eventChunkKey(gameId, i)),
    eventStreamKey(gameId),
    eventChunkCountKey(gameId),
    eventSeqKey(gameId),
    matchCreatedAtKey(gameId),
    matchSeedKey(gameId),
  ];
  await Promise.all(allKeys.map((key) => storage.delete(key)));
};

// --- Checkpoints & metadata ---

export interface Checkpoint {
  gameId: GameId;
  seq: number;
  turn: number;
  phase: string;
  state: GameState;
  savedAt: number;
}

export const saveCheckpoint = async (
  storage: Storage,
  gameId: GameId,
  state: GameState,
  seq: number,
): Promise<void> => {
  await storage.put(checkpointKey(gameId), {
    gameId,
    seq,
    turn: state.turnNumber,
    phase: state.phase,
    state: migrateGameState(structuredClone(state)),
    savedAt: Date.now(),
  } satisfies Checkpoint);
};

export const getCheckpoint = async (
  storage: Storage,
  gameId: GameId,
): Promise<Checkpoint | null> => {
  const record = (await storage.get<Checkpoint>(checkpointKey(gameId))) ?? null;
  return record ? { ...record, state: migrateGameState(record.state) } : null;
};

export const deleteCheckpoint = async (
  storage: Storage,
  gameId: GameId,
): Promise<void> => {
  await storage.delete(checkpointKey(gameId));
};

export const saveMatchCreatedAt = async (
  storage: Storage,
  gameId: GameId,
  createdAt: number,
): Promise<void> => {
  await storage.put(matchCreatedAtKey(gameId), createdAt);
};

export const getMatchCreatedAt = async (
  storage: Storage,
  gameId: GameId,
): Promise<number | null> =>
  (await storage.get<number>(matchCreatedAtKey(gameId))) ?? null;

export const getMatchSeed = async (
  storage: Storage,
  gameId: GameId,
): Promise<number | null> =>
  (await storage.get<number>(matchSeedKey(gameId))) ?? null;

// --- Replay viewer identity & projection ---

export const getReplayViewerId = (
  roomConfig: RoomConfig,
  presentedTokenRaw: string | null,
  requestedViewerRaw: string | null = null,
): ViewerId | null => {
  if (!presentedTokenRaw || !isValidPlayerToken(presentedTokenRaw)) {
    return requestedViewerRaw === 'spectator' ? 'spectator' : null;
  }
  if (roomConfig.playerTokens[0] === presentedTokenRaw) return 0;
  if (roomConfig.playerTokens[1] === presentedTokenRaw) return 1;
  return requestedViewerRaw === 'spectator' ? 'spectator' : null;
};

export const getProjectedCurrentState = async (
  storage: Storage,
  gameId: GameId,
  viewerId: ViewerId,
): Promise<GameState | null> => {
  const checkpoint = await getCheckpoint(storage, gameId);
  const tail = await getEventStreamTail(storage, gameId, checkpoint?.seq ?? 0);
  return getProjectedCurrentStateForViewer(tail, checkpoint, viewerId);
};

export const getProjectedCurrentStateRaw = async (
  storage: Storage,
  gameId: GameId,
): Promise<GameState | null> => {
  const checkpoint = await getCheckpoint(storage, gameId);
  const tail = await getEventStreamTail(storage, gameId, checkpoint?.seq ?? 0);
  return projectCurrentStateFromEvents(tail, checkpoint);
};

export const getProjectedReplayTimeline = async (
  storage: Storage,
  gameId: GameId,
  viewerId: ViewerId,
): Promise<ReplayTimeline | null> => {
  const [checkpoint, createdAt, eventStream] = await Promise.all([
    getCheckpoint(storage, gameId),
    getMatchCreatedAt(storage, gameId),
    getEventStream(storage, gameId),
  ]);
  return projectReplayTimeline(checkpoint, eventStream, viewerId, createdAt);
};

// --- Match identity ---

export const allocateMatchIdentity = async (
  storage: Storage,
  code: string,
): Promise<{
  gameId: GameId;
  matchNumber: number;
  matchSeed: number;
}> => {
  const matchNumber = ((await storage.get<number>('matchNumber')) ?? 0) + 1;
  const gameId = buildMatchId(code, matchNumber);
  const seedBuf = new Uint32Array(1);
  crypto.getRandomValues(seedBuf);
  const matchSeed = seedBuf[0];

  await storage.put('matchNumber', matchNumber);
  await storage.put(matchSeedKey(gameId), matchSeed);

  return { gameId, matchNumber, matchSeed };
};
