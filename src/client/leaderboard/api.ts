// Client-side fetch helpers for leaderboard callsign claim, rank lookup,
// and player recovery codes.

export interface ClaimedPlayer {
  username: string;
  isAgent: boolean;
  rating: number;
  rd: number;
  gamesPlayed: number;
}

export type ClaimNameResult =
  | { ok: true; player: ClaimedPlayer; renamed: boolean }
  | {
      ok: false;
      error:
        | 'invalid_name'
        | 'name_taken'
        | 'rate_limited'
        | 'unavailable'
        | 'network'
        | 'unknown';
      message?: string;
    };

export interface PostClaimNameOpts {
  playerKey: string;
  username: string;
  fetchImpl: typeof fetch;
}

export interface PlayerRank {
  username: string;
  rating: number;
  rd: number;
  gamesPlayed: number;
  provisional: boolean;
  rank: number | null;
}

export type FetchPlayerRankResult =
  | { ok: true; player: PlayerRank }
  | { ok: false; error: 'not_found' | 'network' | 'unavailable' | 'unknown' };

export type IssueRecoveryCodeResult =
  | { ok: true; recoveryCode: string }
  | {
      ok: false;
      error:
        | 'invalid_player'
        | 'not_claimed'
        | 'rate_limited'
        | 'unavailable'
        | 'network'
        | 'unknown';
    };

export interface RestoredPlayerProfile {
  playerKey: string;
  username: string;
}

export type RestoreRecoveryCodeResult =
  | { ok: true; profile: RestoredPlayerProfile }
  | {
      ok: false;
      error:
        | 'invalid_code'
        | 'not_found'
        | 'rate_limited'
        | 'unavailable'
        | 'network'
        | 'unknown';
    };

export type RevokeRecoveryCodeResult =
  | { ok: true }
  | {
      ok: false;
      error:
        | 'invalid_player'
        | 'rate_limited'
        | 'unavailable'
        | 'network'
        | 'unknown';
    };

const safeFetch = async (
  fetchImpl: typeof fetch,
  url: string,
  body?: Record<string, unknown>,
): Promise<Response | null> => {
  try {
    return body
      ? await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      : await fetchImpl(url);
  } catch {
    return null;
  }
};

const readJson = <T>(res: Response): Promise<T | null> =>
  res.json().catch(() => null) as Promise<T | null>;

const mapStatusError = <E extends string>(
  status: number,
  table: Partial<Record<number, E>>,
): { ok: false; error: E | 'unknown' } => ({
  ok: false,
  error: table[status] ?? 'unknown',
});

export const postClaimName = async (
  opts: PostClaimNameOpts,
): Promise<ClaimNameResult> => {
  const res = await safeFetch(opts.fetchImpl, '/api/claim-name', {
    playerKey: opts.playerKey,
    username: opts.username,
  });
  if (!res) return { ok: false, error: 'network' };

  if (res.status === 200) {
    const body = await readJson<{
      ok?: boolean;
      player?: ClaimedPlayer;
      renamed?: boolean;
    }>(res);
    if (body?.ok && body.player) {
      return {
        ok: true,
        player: body.player,
        renamed: Boolean(body.renamed),
      };
    }
    return { ok: false, error: 'unknown' };
  }
  if (res.status === 400) {
    const body = await readJson<{ error?: string; message?: string }>(res);
    return {
      ok: false,
      error: 'invalid_name',
      message: body?.message ?? body?.error,
    };
  }
  return mapStatusError(res.status, {
    409: 'name_taken',
    429: 'rate_limited',
    503: 'unavailable',
  });
};

export const fetchPlayerRank = async (opts: {
  playerKey: string;
  fetchImpl: typeof fetch;
}): Promise<FetchPlayerRankResult> => {
  const res = await safeFetch(
    opts.fetchImpl,
    `/api/leaderboard/me?playerKey=${encodeURIComponent(opts.playerKey)}`,
  );
  if (!res) return { ok: false, error: 'network' };

  if (res.status === 200) {
    const body = await readJson<PlayerRank>(res);
    if (body && typeof body.username === 'string') {
      return { ok: true, player: body };
    }
    return { ok: false, error: 'unknown' };
  }
  return mapStatusError(res.status, { 404: 'not_found', 503: 'unavailable' });
};

export const issueRecoveryCode = async (opts: {
  playerKey: string;
  fetchImpl: typeof fetch;
}): Promise<IssueRecoveryCodeResult> => {
  const res = await safeFetch(opts.fetchImpl, '/api/player-recovery/issue', {
    playerKey: opts.playerKey,
  });
  if (!res) return { ok: false, error: 'network' };

  if (res.status === 200) {
    const body = await readJson<{ ok?: boolean; recoveryCode?: unknown }>(res);
    if (body?.ok && typeof body.recoveryCode === 'string') {
      return { ok: true, recoveryCode: body.recoveryCode };
    }
    return { ok: false, error: 'unknown' };
  }
  return mapStatusError(res.status, {
    400: 'invalid_player',
    404: 'not_claimed',
    429: 'rate_limited',
    503: 'unavailable',
  });
};

export const restoreRecoveryCode = async (opts: {
  recoveryCode: string;
  fetchImpl: typeof fetch;
}): Promise<RestoreRecoveryCodeResult> => {
  const res = await safeFetch(opts.fetchImpl, '/api/player-recovery/restore', {
    recoveryCode: opts.recoveryCode,
  });
  if (!res) return { ok: false, error: 'network' };

  if (res.status === 200) {
    const body = await readJson<{
      ok?: boolean;
      profile?: Partial<RestoredPlayerProfile>;
    }>(res);
    if (
      body?.ok &&
      typeof body.profile?.playerKey === 'string' &&
      typeof body.profile.username === 'string'
    ) {
      return {
        ok: true,
        profile: {
          playerKey: body.profile.playerKey,
          username: body.profile.username,
        },
      };
    }
    return { ok: false, error: 'unknown' };
  }
  return mapStatusError(res.status, {
    400: 'invalid_code',
    404: 'not_found',
    429: 'rate_limited',
    503: 'unavailable',
  });
};

export const revokeRecoveryCode = async (opts: {
  playerKey: string;
  fetchImpl: typeof fetch;
}): Promise<RevokeRecoveryCodeResult> => {
  const res = await safeFetch(opts.fetchImpl, '/api/player-recovery/revoke', {
    playerKey: opts.playerKey,
  });
  if (!res) return { ok: false, error: 'network' };

  if (res.status === 200) return { ok: true };
  return mapStatusError(res.status, {
    400: 'invalid_player',
    429: 'rate_limited',
    503: 'unavailable',
  });
};
