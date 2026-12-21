import { sha256Hex } from './crypto';
import type { CreateRateLimiterBinding, Env } from './env';

// Reporting endpoints (/telemetry, /error) are called by the delta-v
// first-party client only. Cross-origin callers are never expected; a
// permissive wildcard CORS on these routes just gives third-party
// scripts a free channel to wake the rate-limited D1 insert path.
const DEFAULT_ALLOWED_ORIGIN = 'https://delta-v.tre.systems';

const isLocalDevelopmentOrigin = (origin: string): boolean => {
  try {
    const url = new URL(origin);
    const isWebProtocol = url.protocol === 'http:' || url.protocol === 'https:';
    const isLoopbackHost =
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname === '[::1]';

    return isWebProtocol && isLoopbackHost;
  } catch {
    return false;
  }
};

interface ReportingOriginOptions {
  // Wrangler rewrites both the local request URL and Origin host to the
  // configured production domain, preserving only the browser's HTTP scheme.
  // The Worker can distinguish that synthetic origin only through DEV_MODE.
  allowInsecureCanonicalOrigin?: boolean;
}

export const isReportingOriginAllowed = (
  request: Request,
  options: ReportingOriginOptions = {},
): boolean => {
  const origin = request.headers.get('Origin');
  if (!origin) return true;
  return (
    origin === DEFAULT_ALLOWED_ORIGIN ||
    isLocalDevelopmentOrigin(origin) ||
    (options.allowInsecureCanonicalOrigin === true &&
      origin === 'http://delta-v.tre.systems')
  );
};

export const resolveReportingAllowedOrigin = (
  request: Request,
  options: ReportingOriginOptions = {},
): string => {
  const origin = request.headers.get('Origin');
  if (!origin) return DEFAULT_ALLOWED_ORIGIN;
  // Allow the canonical production origin and exact loopback hosts for local
  // clients. `wrangler dev` rewrites its HTTP loopback Origin to the insecure
  // canonical origin, which the caller opts into only in DEV_MODE. Everything
  // else falls through so lookalike hosts fail CORS and the explicit check.
  if (
    origin === DEFAULT_ALLOWED_ORIGIN ||
    isLocalDevelopmentOrigin(origin) ||
    (options.allowInsecureCanonicalOrigin === true &&
      origin === 'http://delta-v.tre.systems')
  ) {
    return origin;
  }
  return DEFAULT_ALLOWED_ORIGIN;
};

export const buildReportingCorsHeaders = (
  request: Request,
  options: ReportingOriginOptions = {},
): Record<string, string> => ({
  'Access-Control-Allow-Origin': resolveReportingAllowedOrigin(
    request,
    options,
  ),
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  Vary: 'Origin',
});

const MAX_REPORT_BODY = 4096;
export const RATE_LIMIT_MAP_MAX_KEYS = 1000;

export const CREATE_RATE_WINDOW_MS = 60_000;
export const CREATE_RATE_LIMIT = 5;

export const TELEMETRY_RATE_WINDOW_MS = 60_000;
export const TELEMETRY_RATE_LIMIT = 120;

export const ERROR_REPORT_RATE_WINDOW_MS = 60_000;
export const ERROR_REPORT_RATE_LIMIT = 40;

export const JOIN_PROBE_WINDOW_MS = 60_000;
/** Preflight for real joins and quick-match ticket polling (per hashed IP, per isolate). */
export const JOIN_PROBE_LIMIT = 100;

export const REPLAY_PROBE_WINDOW_MS = 60_000;
/** Replay history probes — separate bucket so replay scraping cannot starve joins. */
export const REPLAY_PROBE_LIMIT = 250;

export const WS_CONNECT_WINDOW_MS = 60_000;
export const WS_CONNECT_LIMIT = 20;

export const ACTIVE_ROOM_WINDOW_MS = 5 * 60_000;
export const ACTIVE_ROOM_LIMIT = 25;

export const createRateMap = new Map<
  string,
  { count: number; windowStart: number }
>();

export const activeRoomMap = new Map<string, Map<string, number>>();

export const telemetryReportRateMap = new Map<
  string,
  { count: number; windowStart: number }
>();

export const errorReportRateMap = new Map<
  string,
  { count: number; windowStart: number }
>();

export const joinProbeRateMap = new Map<
  string,
  { count: number; windowStart: number }
>();

export const replayProbeRateMap = new Map<
  string,
  { count: number; windowStart: number }
>();

export const wsConnectRateMap = new Map<
  string,
  { count: number; windowStart: number }
>();

export class MissingIpHashSaltError extends Error {
  constructor() {
    super(
      'IP_HASH_SALT is not set. Configure it via `wrangler secret put IP_HASH_SALT` for production, or set DEV_MODE=1 for local dev.',
    );
    this.name = 'MissingIpHashSaltError';
  }
}

const DEV_IP_HASH_SALT =
  'delta-v-dev-only-ip-hash-salt-do-not-use-in-production';

const resolveIpHashSalt = (
  env: Pick<Env, 'AGENT_TOKEN_SECRET' | 'IP_HASH_SALT' | 'DEV_MODE'>,
): string => {
  if (env.IP_HASH_SALT && env.IP_HASH_SALT.length >= 16) {
    return env.IP_HASH_SALT;
  }
  if (env.AGENT_TOKEN_SECRET && env.AGENT_TOKEN_SECRET.length >= 16) {
    return env.AGENT_TOKEN_SECRET;
  }
  if (env.DEV_MODE === '1') {
    return DEV_IP_HASH_SALT;
  }
  throw new MissingIpHashSaltError();
};

export const hashIp = async (
  ip: string,
  env: Pick<Env, 'AGENT_TOKEN_SECRET' | 'IP_HASH_SALT' | 'DEV_MODE'>,
): Promise<string> => sha256Hex(`${resolveIpHashSalt(env)}:${ip}`, 8);

export const checkWindowedRateLimit = (
  map: Map<string, { count: number; windowStart: number }>,
  key: string,
  limit: number,
  windowMs: number,
  maxKeys: number,
): boolean => {
  const now = Date.now();

  if (map.size >= maxKeys && !map.has(key)) {
    for (const [currentKey, value] of map) {
      if (now - value.windowStart >= windowMs) {
        map.delete(currentKey);
      }
    }
    while (map.size >= maxKeys) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  const entry = map.get(key);

  if (!entry || now - entry.windowStart >= windowMs) {
    map.set(key, { count: 1, windowStart: now });
    return false;
  }

  entry.count++;
  return entry.count > limit;
};

const pruneActiveRoomsForIp = (
  rooms: Map<string, number>,
  now = Date.now(),
): void => {
  for (const [code, expiresAt] of rooms) {
    if (expiresAt <= now) {
      rooms.delete(code);
    }
  }
};

export const isActiveRoomLimited = (
  ipHash: string,
  now = Date.now(),
): boolean => {
  const rooms = activeRoomMap.get(ipHash);
  if (!rooms) {
    return false;
  }
  pruneActiveRoomsForIp(rooms, now);
  if (rooms.size === 0) {
    activeRoomMap.delete(ipHash);
    return false;
  }
  return rooms.size >= ACTIVE_ROOM_LIMIT;
};

export const registerActiveRoom = (
  ipHash: string,
  code: string,
  now = Date.now(),
): void => {
  let rooms = activeRoomMap.get(ipHash);
  if (!rooms) {
    rooms = new Map();
    activeRoomMap.set(ipHash, rooms);
  } else {
    pruneActiveRoomsForIp(rooms, now);
  }

  rooms.set(code, now + ACTIVE_ROOM_WINDOW_MS);

  if (activeRoomMap.size > RATE_LIMIT_MAP_MAX_KEYS) {
    for (const [currentIpHash, currentRooms] of activeRoomMap) {
      pruneActiveRoomsForIp(currentRooms, now);
      if (currentRooms.size === 0) {
        activeRoomMap.delete(currentIpHash);
      }
    }
  }
};

export const tooManyRequests = (): Response =>
  Response.json(
    {
      ok: false,
      error: 'rate_limited',
      message: 'Too many requests',
    },
    {
      status: 429,
      headers: {
        'Retry-After': '60',
      },
    },
  );

export const insertServerEvent = (
  db: D1Database | undefined,
  waitUntil: (promise: Promise<unknown>) => void,
  event: string,
  props: Record<string, unknown>,
): void => {
  if (!db) return;
  waitUntil(
    db
      .prepare(
        'INSERT INTO events ' +
          '(ts, anon_id, event, props, ip_hash, ua) ' +
          'VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(Date.now(), null, event, JSON.stringify(props), 'server', null)
      .run()
      .catch((e: unknown) => console.error(`[D1 ${event} insert failed]`, e)),
  );
};

const sampleKeyToBucket = (sampleKey: string): number => {
  let hash = 2166136261;
  for (let index = 0; index < sampleKey.length; index++) {
    hash ^= sampleKey.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

export const shouldSampleOperationalLog = (
  sampleKey: string,
  oneIn = 8,
): boolean => {
  if (oneIn <= 1) {
    return true;
  }
  return sampleKeyToBucket(sampleKey) % oneIn === 0;
};

export const logSampledOperationalEvent = (
  label: string,
  sampleKey: string,
  payload: Record<string, unknown>,
  oneIn = 8,
): void => {
  if (!shouldSampleOperationalLog(sampleKey, oneIn)) {
    return;
  }
  console.log(`[${label}]`, payload);
};

export const isCreateRateLimited = async (
  env: { CREATE_RATE_LIMITER?: CreateRateLimiterBinding },
  ipHash: string,
): Promise<boolean> => {
  const localBlocked = checkWindowedRateLimit(
    createRateMap,
    ipHash,
    CREATE_RATE_LIMIT,
    CREATE_RATE_WINDOW_MS,
    RATE_LIMIT_MAP_MAX_KEYS,
  );
  if (env.CREATE_RATE_LIMITER) {
    const result = await env.CREATE_RATE_LIMITER.limit({
      key: `create:${ipHash}`,
    });

    return localBlocked || !result.success;
  }

  return localBlocked;
};

// Prefer the global [[ratelimits]] namespace when bound. In its absence
// (local dev, test environments, or mis-deployed workers) fall back to
// the per-isolate Map so the endpoint still has some rate protection.
// A distributed attacker cycling POPs previously bypassed the per-
// isolate counter entirely; the binding version enforces the limit
// across isolates.
export const isTelemetryReportRateLimited = async (
  env: { TELEMETRY_RATE_LIMITER?: CreateRateLimiterBinding },
  ipHash: string,
): Promise<boolean> => {
  if (env.TELEMETRY_RATE_LIMITER) {
    const result = await env.TELEMETRY_RATE_LIMITER.limit({
      key: `telemetry:${ipHash}`,
    });
    return !result.success;
  }
  return checkWindowedRateLimit(
    telemetryReportRateMap,
    ipHash,
    TELEMETRY_RATE_LIMIT,
    TELEMETRY_RATE_WINDOW_MS,
    RATE_LIMIT_MAP_MAX_KEYS,
  );
};

export const isErrorReportRateLimited = async (
  env: { ERROR_RATE_LIMITER?: CreateRateLimiterBinding },
  ipHash: string,
): Promise<boolean> => {
  if (env.ERROR_RATE_LIMITER) {
    const result = await env.ERROR_RATE_LIMITER.limit({
      key: `error:${ipHash}`,
    });
    return !result.success;
  }
  return checkWindowedRateLimit(
    errorReportRateMap,
    ipHash,
    ERROR_REPORT_RATE_LIMIT,
    ERROR_REPORT_RATE_WINDOW_MS,
    RATE_LIMIT_MAP_MAX_KEYS,
  );
};

// Hard cap on any single string field we persist. The /error and
// /telemetry bodies already cap at 4 KB total, but individual fields
// (`stack`, `ua`, etc.) can still arrive as multi-KB blobs before we
// serialize them back out; clip them here so a single row can't blow
// past the D1 row-size budget.
const MAX_STRING_FIELD_LEN = 1024;

const clipString = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  return value.length > MAX_STRING_FIELD_LEN
    ? value.slice(0, MAX_STRING_FIELD_LEN)
    : value;
};

// Field names that historically carried raw `playerKey` strings or
// shaped equivalents (a/b/winner key triplet from match_rating). The
// 2026-05-02 audit moved the lifecycle/matchmaker emit sites to role
// labels, but the public /telemetry gateway still accepts arbitrary
// JSON props from the client; this allow-list-by-name redaction is a
// defence in depth so a future caller can't immortalise an opaque
// account-shaped identifier in the 30-day events table by accident.
const REDACTED_KEY_FIELDS = new Set([
  'playerKey',
  'aKey',
  'bKey',
  'winnerKey',
  'loserKey',
  'leftKey',
  'rightKey',
  'seat0Key',
  'seat1Key',
  'opponentKey',
]);
const REDACTION_PLACEHOLDER = '<redacted>';

export const scrubReportPayload = (
  payload: Record<string, unknown>,
): Record<string, unknown> => {
  const scrubbed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (REDACTED_KEY_FIELDS.has(key) && typeof value === 'string') {
      scrubbed[key] = REDACTION_PLACEHOLDER;
      continue;
    }
    scrubbed[key] = clipString(value);
  }
  return scrubbed;
};

// Event names written only by the server itself (`ip_hash = 'server'` rows
// from the DOs and the Worker entrypoint). The public /telemetry gateway
// must not be able to mint them: engine_error / projection_parity_mismatch
// drive operator paging, and the lifecycle names drive official-bot and
// queue segmentation, so a forged row corrupts metrics or fires false
// alerts. Keep in sync with the emit sites in src/server/game-do/telemetry.ts,
// src/server/matchmaker-do.ts, and src/server/index.ts.
const SERVER_RESERVED_EVENTS = new Set([
  'engine_error',
  'projection_parity_mismatch',
  'game_abandoned',
  'game_started',
  'game_ended',
  'agent_autoplay_fired',
  'turn_timeout_fired',
  'server_create_request',
  'game_do_code_update_evicted',
  'mcp_observation_timeout',
]);

const SERVER_RESERVED_EVENT_PREFIXES = [
  'matchmaker_',
  'rating_',
  'mcp_action_',
  'disconnect_grace_',
  'live_registry_',
];

export const isServerReservedEvent = (event: unknown): boolean =>
  typeof event === 'string' &&
  (SERVER_RESERVED_EVENTS.has(event) ||
    SERVER_RESERVED_EVENT_PREFIXES.some((prefix) => event.startsWith(prefix)));

export const insertEvent = async (
  db: D1Database,
  payload: Record<string, unknown>,
  ipHash: string,
  ua: string | null,
  options?: {
    // Set only by the Worker's own audit paths (scheduleServerAuditEvent);
    // the public /telemetry and /error gateways must leave it unset.
    allowServerReserved?: boolean;
  },
): Promise<void> => {
  const scrubbed = scrubReportPayload(payload);
  const { event, anonId, ts, ...rest } = scrubbed;

  if (!options?.allowServerReserved && isServerReservedEvent(event)) {
    console.log('[telemetry] dropped client post using reserved event', event);
    return;
  }

  try {
    await db
      .prepare(
        'INSERT INTO events ' +
          '(ts, anon_id, event, props, ip_hash, ua) ' +
          'VALUES (?, ?, ?, ?, ?, ?)',
      )
      .bind(
        (ts as number) ?? Date.now(),
        (anonId as string) ?? null,
        (event as string) ?? 'unknown',
        JSON.stringify(rest),
        ipHash,
        clipString(ua) as string | null,
      )
      .run();
  } catch (err) {
    console.error('[D1 insert failed]', err);
  }
};

// Scheduled retention: delete events older than the given window. Driven
// from the Worker's [triggers.crons] handler (or by a manual SQL run
// documented in docs/OBSERVABILITY.md). Returns the number of rows
// removed so the caller can log it.
export const EVENTS_PURGE_BATCH_SIZE = 5000;
export const EVENTS_PURGE_MAX_BATCHES = 10;

export const purgeOldEvents = async (
  db: D1Database,
  maxAgeMs: number,
): Promise<number> => {
  const cutoff = Date.now() - maxAgeMs;
  let totalDeleted = 0;
  try {
    for (let batch = 0; batch < EVENTS_PURGE_MAX_BATCHES; batch++) {
      const result = await db
        .prepare(
          'DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE ts < ? LIMIT ?)',
        )
        .bind(cutoff, EVENTS_PURGE_BATCH_SIZE)
        .run();
      const meta = (result as { meta?: { changes?: number } }).meta;
      const deleted = meta?.changes ?? 0;
      totalDeleted += deleted;
      if (deleted < EVENTS_PURGE_BATCH_SIZE) {
        break;
      }
    }
    return totalDeleted;
  } catch (err) {
    console.error('[D1 purgeOldEvents failed]', err);
    return totalDeleted;
  }
};

export const EVENTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const handleReport = async (
  request: Request,
  logFn: (msg: string, payload: unknown) => void,
  label: string,
  options: ReportingOriginOptions = {},
): Promise<{ response: Response; payload?: Record<string, unknown> }> => {
  const headers = buildReportingCorsHeaders(request, options);
  if (!isReportingOriginAllowed(request, options)) {
    return {
      response: new Response('Origin not allowed', {
        status: 403,
        headers,
      }),
    };
  }
  const contentType = request.headers.get('content-type');

  if (!contentType?.includes('application/json')) {
    return {
      response: new Response('Content-Type must be JSON', {
        status: 415,
        headers,
      }),
    };
  }

  const contentLength = request.headers.get('content-length');

  if (contentLength && parseInt(contentLength, 10) > MAX_REPORT_BODY) {
    return {
      response: new Response('Payload too large', {
        status: 413,
        headers,
      }),
    };
  }

  let body: string;
  try {
    body = await request.text();
  } catch {
    return {
      response: new Response('Bad request', {
        status: 400,
        headers,
      }),
    };
  }

  if (body.length > MAX_REPORT_BODY) {
    return {
      response: new Response('Payload too large', {
        status: 413,
        headers,
      }),
    };
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(body);
  } catch {
    return {
      response: new Response('Invalid JSON', {
        status: 400,
        headers,
      }),
    };
  }

  const scrubbed = scrubReportPayload(payload);
  logFn(`[${label}]`, scrubbed);

  return {
    response: new Response(null, {
      status: 204,
      headers,
    }),
    payload: scrubbed,
  };
};
