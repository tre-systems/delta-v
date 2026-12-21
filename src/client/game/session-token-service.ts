import { pickBy } from '../../shared/util';

export interface TokenStoreEntry {
  playerToken?: string;
  ts: number;
}

export type TokenStore = Record<string, TokenStoreEntry>;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const TOKEN_STORE_KEY = 'delta-v:tokens';
export const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_STORED_PLAYER_TOKENS = 8;

export const loadTokenStore = (
  storage: Pick<StorageLike, 'getItem'>,
  key = TOKEN_STORE_KEY,
): TokenStore => {
  try {
    return JSON.parse(storage.getItem(key) || '{}');
  } catch {
    return {};
  }
};

export const pruneExpiredTokens = (
  store: TokenStore,
  now: number,
  ttlMs = TOKEN_TTL_MS,
): TokenStore => {
  return pickBy(store, (entry) => now - entry.ts <= ttlMs) as TokenStore;
};

export const capStoredTokens = (
  store: TokenStore,
  maxEntries = MAX_STORED_PLAYER_TOKENS,
): TokenStore => {
  const sortedEntries = Object.entries(store).sort(
    (left, right) => right[1].ts - left[1].ts,
  );

  return Object.fromEntries(sortedEntries.slice(0, maxEntries));
};

export const saveTokenStore = (
  storage: Pick<StorageLike, 'setItem'>,
  store: TokenStore,
  now: number,
  key = TOKEN_STORE_KEY,
  ttlMs = TOKEN_TTL_MS,
  maxEntries = MAX_STORED_PLAYER_TOKENS,
): TokenStore => {
  const prunedStore = capStoredTokens(
    pruneExpiredTokens(store, now, ttlMs),
    maxEntries,
  );

  try {
    storage.setItem(key, JSON.stringify(prunedStore));
  } catch {
    // Ignore storage failures.
  }

  return prunedStore;
};

export const getStoredPlayerToken = (
  store: TokenStore,
  code: string,
  now = Date.now(),
  ttlMs = TOKEN_TTL_MS,
): string | null => {
  const entry = store[code];

  if (!entry || now - entry.ts > ttlMs) {
    return null;
  }

  return entry.playerToken ?? null;
};

export const deleteStoredPlayerToken = (
  store: TokenStore,
  code: string,
): TokenStore => {
  const { [code]: _removed, ...rest } = store;

  return rest;
};

export const setStoredPlayerToken = (
  store: TokenStore,
  code: string,
  playerToken: string,
  now: number,
): TokenStore => {
  return {
    ...store,
    [code]: {
      ...store[code],
      playerToken,
      ts: now,
    },
  };
};

export interface SessionTokenService {
  getStoredPlayerToken: (code: string) => string | null;
  storePlayerToken: (code: string, token: string) => void;
  clearStoredPlayerToken: (code: string) => void;
  clearAllStoredPlayerTokens: () => void;
}

export interface SessionTokenServiceDeps {
  storage: StorageLike;
  now?: () => number;
}

export const createSessionTokenService = (
  deps: SessionTokenServiceDeps,
): SessionTokenService => {
  const now = deps.now ?? (() => Date.now());

  const readTokenStore = (): TokenStore => {
    const store = loadTokenStore(deps.storage);
    const prunedStore = pruneExpiredTokens(store, now());

    if (Object.keys(prunedStore).length !== Object.keys(store).length) {
      saveTokenStore(deps.storage, prunedStore, now());
    }

    return prunedStore;
  };

  const writeTokenStore = (store: TokenStore): void => {
    saveTokenStore(deps.storage, store, now());
  };

  return {
    getStoredPlayerToken: (code) =>
      getStoredPlayerToken(readTokenStore(), code, now()),
    storePlayerToken: (code, token) => {
      writeTokenStore(
        setStoredPlayerToken(readTokenStore(), code, token, now()),
      );
    },
    clearStoredPlayerToken: (code) => {
      writeTokenStore(deleteStoredPlayerToken(readTokenStore(), code));
    },
    clearAllStoredPlayerTokens: () => {
      writeTokenStore({});
    },
  };
};
