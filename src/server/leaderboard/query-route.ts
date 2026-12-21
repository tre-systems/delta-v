// GET /api/leaderboard — public read-only view of the Glicko-2
// leaderboard. Query params:
//   - limit (default 100, max 200): number of rows to return.
//   - includeProvisional (default false): include rows that haven't
//     cleared the provisional gate (see src/shared/rating/provisional.ts).
//
// Response:
//   { entries: [{ username, isAgent, isOfficialBot, rating, rd, gamesPlayed,
//                 provisional, lastPlayedAt }] }
//
// The D1 read is cached at the edge for 60 s — a brand-new match
// won't appear for up to a minute, which is fine for a public
// ladder and keeps read cost effectively zero under load. Rankings
// change on the minute, not the second.

import { OFFICIAL_QUICK_MATCH_BOT_USERNAME } from '../../shared/player';
import {
  isProvisional,
  MAX_RD_FOR_RANKED,
  MIN_DISTINCT_OPPONENTS,
  MIN_GAMES_PLAYED,
} from '../../shared/rating/provisional';
import type { Env } from '../env';
import { type JsonErrorBody, jsonError, jsonErrorBody } from '../json-errors';
import { isReservedTestUsername } from './username';

interface PlayerRow {
  username: string;
  is_agent: number;
  rating: number;
  rd: number;
  games_played: number;
  distinct_opponents: number;
  last_match_at: number | null;
}

export interface LeaderboardEntry {
  username: string;
  isAgent: boolean;
  isOfficialBot: boolean;
  rating: number;
  rd: number;
  gamesPlayed: number;
  provisional: boolean;
  lastPlayedAt: number | null;
}

export interface LeaderboardResponse {
  entries: LeaderboardEntry[];
  limit: number;
  includeProvisional: boolean;
}

type LeaderboardQueryError = {
  status: 400;
  body: JsonErrorBody;
};

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

const error = (message: string): LeaderboardQueryError => ({
  status: 400,
  body: jsonErrorBody('invalid_query', message),
});

const parseLimit = (raw: string | null): number | LeaderboardQueryError => {
  if (!raw) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw)) {
    return error(
      `Invalid limit: ${raw}. Expected an integer between 1 and ${MAX_LIMIT}.`,
    );
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_LIMIT) {
    return error(
      `Invalid limit: ${raw}. Expected an integer between 1 and ${MAX_LIMIT}.`,
    );
  }
  return parsed;
};

const parseBool = (raw: string | null): boolean | LeaderboardQueryError => {
  if (raw === null) return false;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return error(
    `Invalid includeProvisional value: ${raw}. Expected true or false.`,
  );
};

const toEntry = (row: PlayerRow): LeaderboardEntry => {
  const provisional = isProvisional({
    gamesPlayed: row.games_played,
    distinctOpponents: row.distinct_opponents,
    rd: row.rd,
  });
  return {
    username: row.username,
    isAgent: row.is_agent === 1,
    isOfficialBot: row.username === OFFICIAL_QUICK_MATCH_BOT_USERNAME,
    rating: Math.round(row.rating),
    rd: Math.round(row.rd),
    gamesPlayed: row.games_played,
    provisional,
    lastPlayedAt: row.last_match_at,
  };
};

const buildLeaderboardResponse = async (
  env: Env,
  limit: number,
  includeProvisional: boolean,
): Promise<Response> => {
  if (!env.DB) {
    return Response.json(
      {
        entries: [],
        limit,
        includeProvisional,
      } satisfies LeaderboardResponse,
      {
        headers: { 'Cache-Control': 'public, max-age=10, s-maxage=30' },
      },
    );
  }

  // Filter games_played > 0 and ranked provisional thresholds in SQL so
  // 0-game callsigns or provisional accounts never truncate established
  // players below 1500 rating.
  const fetchSize = Math.min(limit * 2, 600);
  const query = includeProvisional
    ? 'SELECT username, is_agent, rating, rd, games_played, ' +
      'distinct_opponents, last_match_at ' +
      'FROM player WHERE games_played > 0 ORDER BY rating DESC LIMIT ?'
    : 'SELECT username, is_agent, rating, rd, games_played, ' +
      'distinct_opponents, last_match_at ' +
      'FROM player WHERE games_played >= ? AND distinct_opponents >= ? ' +
      'AND rd <= ? ORDER BY rating DESC LIMIT ?';
  const stmt = env.DB.prepare(query);
  const { results } = await (includeProvisional
    ? stmt.bind(fetchSize)
    : stmt.bind(
        MIN_GAMES_PLAYED,
        MIN_DISTINCT_OPPONENTS,
        MAX_RD_FOR_RANKED,
        fetchSize,
      )
  ).all<PlayerRow>();

  const rows = (results ?? [])
    .filter((row) => !isReservedTestUsername(row.username))
    .filter((row) => row.games_played > 0)
    .map(toEntry);
  const filtered = includeProvisional
    ? rows
    : rows.filter((e) => !e.provisional);
  const entries = filtered.slice(0, limit);

  return Response.json(
    {
      entries,
      limit,
      includeProvisional,
    } satisfies LeaderboardResponse,
    {
      headers: {
        // 60s CDN cache + short browser cache so the page stays
        // responsive without hammering D1 on bursty traffic.
        'Cache-Control': 'public, max-age=10, s-maxage=60',
      },
    },
  );
};

export const handleLeaderboardQuery = async (
  request: Request,
  env: Env,
): Promise<Response> => {
  if (request.method !== 'GET') {
    return jsonError(405, 'method_not_allowed', 'Use GET on this endpoint.', {
      headers: { Allow: 'GET' },
    });
  }

  const url = new URL(request.url);
  for (const key of url.searchParams.keys()) {
    if (key !== 'limit' && key !== 'includeProvisional') {
      return Response.json(error(`Unsupported query parameter: ${key}`).body, {
        status: 400,
      });
    }
  }

  const limit = parseLimit(url.searchParams.get('limit'));
  if (typeof limit !== 'number') {
    return Response.json(limit.body, { status: limit.status });
  }
  const includeProvisional = parseBool(
    url.searchParams.get('includeProvisional'),
  );
  if (typeof includeProvisional !== 'boolean') {
    return Response.json(includeProvisional.body, {
      status: includeProvisional.status,
    });
  }

  return buildLeaderboardResponse(env, limit, includeProvisional);
};
