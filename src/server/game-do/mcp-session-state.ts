import type { PlayerId } from '../../shared/types/domain';
import type { S2C } from '../../shared/types/protocol';

export interface HostedMcpBufferedEvent {
  id: number;
  message: S2C;
  receivedAt: number;
  type: S2C['type'];
}

const MAX_BUFFERED_EVENTS_PER_SEAT = 200;

const eventsKey = (playerId: PlayerId): string => `mcpEvents:${playerId}`;
const eventSeqKey = (playerId: PlayerId): string => `mcpEventSeq:${playerId}`;
const enabledKey = (playerId: PlayerId): string => `mcpEnabled:${playerId}`;

// Buffer mutations are read-modify-write over the events + seq keys, and
// GameDO fires several per publish through un-awaited waitUntil tasks that
// interleave at await points. Serialize them per DO storage so concurrent
// appends (or a clear racing an append) cannot both read the same seq and
// clobber each other's write.
const mutationChains = new WeakMap<DurableObjectStorage, Promise<unknown>>();
const enabledCache = new WeakMap<
  DurableObjectStorage,
  [boolean | undefined, boolean | undefined]
>();

const getEnabledTuple = (
  storage: DurableObjectStorage,
): [boolean | undefined, boolean | undefined] => {
  let tuple = enabledCache.get(storage);
  if (!tuple) {
    tuple = [undefined, undefined];
    enabledCache.set(storage, tuple);
  }
  return tuple;
};

const serializeMutation = <T>(
  storage: DurableObjectStorage,
  run: () => Promise<T>,
): Promise<T> => {
  const next = (mutationChains.get(storage) ?? Promise.resolve()).then(
    run,
    run,
  );
  mutationChains.set(storage, next);
  return next;
};

export const enableHostedMcpSeatEvents = async (
  storage: DurableObjectStorage,
  playerId: PlayerId,
): Promise<void> => {
  getEnabledTuple(storage)[playerId] = true;
  await storage.put(enabledKey(playerId), true);
};

const writeSeatEvent = async (
  storage: DurableObjectStorage,
  playerId: PlayerId,
  messageOrFactory: S2C | (() => S2C),
): Promise<void> => {
  const tuple = getEnabledTuple(storage);
  let enabled = tuple[playerId];
  if (enabled === undefined) {
    enabled = (await storage.get<boolean>(enabledKey(playerId))) === true;
    tuple[playerId] = enabled;
  }
  if (!enabled) {
    return;
  }
  const message =
    typeof messageOrFactory === 'function'
      ? messageOrFactory()
      : messageOrFactory;
  const [current, nextIdRaw] = await Promise.all([
    storage.get<HostedMcpBufferedEvent[]>(eventsKey(playerId)),
    storage.get<number>(eventSeqKey(playerId)),
  ]);
  const nextId = nextIdRaw ?? 1;
  const events = current ?? [];
  events.push({
    id: nextId,
    receivedAt: Date.now(),
    type: message.type,
    message,
  });
  const trimmed = events.slice(-MAX_BUFFERED_EVENTS_PER_SEAT);
  await storage.put({
    [eventsKey(playerId)]: trimmed,
    [eventSeqKey(playerId)]: nextId + 1,
  });
};

export const appendHostedMcpSeatEvent = (
  storage: DurableObjectStorage,
  playerId: PlayerId,
  message: S2C | (() => S2C),
): Promise<void> => {
  if (enabledCache.get(storage)?.[playerId] === false) {
    return Promise.resolve();
  }
  return serializeMutation(storage, () =>
    writeSeatEvent(storage, playerId, message),
  );
};

export const readHostedMcpSeatEvents = (
  storage: DurableObjectStorage,
  playerId: PlayerId,
  options?: {
    afterEventId?: number;
    limit?: number;
    clear?: boolean;
  },
): Promise<{
  bufferedRemaining: number;
  events: HostedMcpBufferedEvent[];
  latestEventId: number;
}> =>
  serializeMutation(storage, async () => {
    const [stored, nextIdRaw] = await Promise.all([
      storage.get<HostedMcpBufferedEvent[]>(eventsKey(playerId)),
      storage.get<number>(eventSeqKey(playerId)),
    ]);
    const events = stored ?? [];
    const filtered = events.filter((event) =>
      options?.afterEventId === undefined
        ? true
        : event.id > options.afterEventId,
    );
    const selected = filtered.slice(-(options?.limit ?? 50));
    if (options?.clear) {
      await storage.put(eventsKey(playerId), []);
    }
    return {
      events: selected,
      bufferedRemaining: options?.clear ? 0 : events.length,
      latestEventId: (nextIdRaw ?? 1) - 1,
    };
  });

export const clearHostedMcpSeatEvents = (
  storage: DurableObjectStorage,
  playerId: PlayerId,
): Promise<void> =>
  serializeMutation(storage, async () => {
    await storage.put(eventsKey(playerId), []);
  });

export const clearAllHostedMcpSessionState = (
  storage: DurableObjectStorage,
): Promise<void> =>
  serializeMutation(storage, async () => {
    enabledCache.set(storage, [false, false]);
    await storage.put({
      [eventsKey(0)]: [],
      [eventsKey(1)]: [],
      [eventSeqKey(0)]: 1,
      [eventSeqKey(1)]: 1,
      [enabledKey(0)]: false,
      [enabledKey(1)]: false,
    });
  });
