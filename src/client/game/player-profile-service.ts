import {
  buildDefaultUsername,
  normalizePlayerKey,
  normalizeUsername,
  type PublicPlayerProfile,
} from '../../shared/player';
import { createSecureRandomId } from '../secure-random-id';

export interface StoredPlayerProfile extends PublicPlayerProfile {
  updatedAt: number;
}

export interface PlayerProfileStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?: (key: string) => void;
}

export const PLAYER_PROFILE_STORAGE_KEY = 'delta-v:player-profile';

export const loadStoredPlayerProfile = (
  storage: Pick<PlayerProfileStorageLike, 'getItem'>,
  key = PLAYER_PROFILE_STORAGE_KEY,
): StoredPlayerProfile | null => {
  try {
    const raw = JSON.parse(
      storage.getItem(key) ?? 'null',
    ) as Partial<StoredPlayerProfile> | null;
    const playerKey = normalizePlayerKey(raw?.playerKey);

    if (!playerKey) {
      return null;
    }

    return {
      playerKey,
      username:
        normalizeUsername(raw?.username) ?? buildDefaultUsername(playerKey),
      updatedAt:
        typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
          ? raw.updatedAt
          : 0,
    };
  } catch {
    return null;
  }
};

export const saveStoredPlayerProfile = (
  storage: Pick<PlayerProfileStorageLike, 'setItem'>,
  profile: StoredPlayerProfile,
  key = PLAYER_PROFILE_STORAGE_KEY,
): void => {
  try {
    storage.setItem(key, JSON.stringify(profile));
  } catch {
    // Ignore storage failures.
  }
};

export const deleteStoredPlayerProfile = (
  storage: Pick<PlayerProfileStorageLike, 'removeItem'>,
  key = PLAYER_PROFILE_STORAGE_KEY,
): void => {
  try {
    storage.removeItem?.(key);
  } catch {
    // Ignore storage failures.
  }
};

export interface PlayerProfileService {
  getProfile: () => PublicPlayerProfile;
  setUsername: (username: string) => PublicPlayerProfile;
  restoreProfile: (profile: PublicPlayerProfile) => PublicPlayerProfile;
  resetProfile: () => PublicPlayerProfile;
}

export interface PlayerProfileServiceDeps {
  storage: PlayerProfileStorageLike;
  createPlayerKey?: () => string;
  now?: () => number;
}

export const createPlayerProfileService = (
  deps: PlayerProfileServiceDeps,
): PlayerProfileService => {
  const now = deps.now ?? (() => Date.now());
  const createPlayerKey = deps.createPlayerKey ?? createSecureRandomId;

  const ensureProfile = (): StoredPlayerProfile => {
    const existing = loadStoredPlayerProfile(deps.storage);

    if (existing) {
      return existing;
    }

    const playerKey = createPlayerKey();
    const profile: StoredPlayerProfile = {
      playerKey,
      username: buildDefaultUsername(playerKey),
      updatedAt: now(),
    };
    saveStoredPlayerProfile(deps.storage, profile);
    return profile;
  };

  const persistProfile = (
    profile: StoredPlayerProfile,
  ): StoredPlayerProfile => {
    saveStoredPlayerProfile(deps.storage, profile);
    return profile;
  };

  return {
    getProfile: () => {
      const profile = ensureProfile();
      return {
        playerKey: profile.playerKey,
        username: profile.username,
      };
    },
    setUsername: (username) => {
      const profile = ensureProfile();
      const nextUsername =
        normalizeUsername(username) ?? buildDefaultUsername(profile.playerKey);
      const saved = persistProfile({
        ...profile,
        username: nextUsername,
        updatedAt: now(),
      });
      return {
        playerKey: saved.playerKey,
        username: saved.username,
      };
    },
    restoreProfile: (profile) => {
      const playerKey = normalizePlayerKey(profile.playerKey);
      if (!playerKey) {
        const current = ensureProfile();
        return {
          playerKey: current.playerKey,
          username: current.username,
        };
      }

      const saved = persistProfile({
        playerKey,
        username:
          normalizeUsername(profile.username) ??
          buildDefaultUsername(playerKey),
        updatedAt: now(),
      });
      return {
        playerKey: saved.playerKey,
        username: saved.username,
      };
    },
    resetProfile: () => {
      deleteStoredPlayerProfile(deps.storage);
      const profile = ensureProfile();
      return {
        playerKey: profile.playerKey,
        username: profile.username,
      };
    },
  };
};
