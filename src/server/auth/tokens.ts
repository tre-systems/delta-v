// HMAC-signed token helpers (agentToken & matchToken) and signing secret resolution.
// Format: <base64url(payload)>.<base64url(HMAC-SHA256 signature)>.

import { isOfficialQuickMatchBotPlayerKey } from '../../shared/player';
import { fromBase64Url, sha256Hex, toBase64Url } from '../crypto';
import type { Env } from '../env';

const encoder = new TextEncoder();

// --- Signing secret resolution ---

const DEV_SECRET =
  'delta-v-dev-only-agent-token-secret-do-not-use-in-production';

export class MissingAgentTokenSecretError extends Error {
  constructor() {
    super(
      'AGENT_TOKEN_SECRET is not set. Configure it via `wrangler secret put AGENT_TOKEN_SECRET` for production, or set DEV_MODE=1 for local dev.',
    );
    this.name = 'MissingAgentTokenSecretError';
  }
}

export const isAgentTokenSecretSet = (env: Env): boolean =>
  Boolean(env.AGENT_TOKEN_SECRET && env.AGENT_TOKEN_SECRET.length >= 16);

export const resolveAgentTokenSecret = (env: Env): string => {
  if (isAgentTokenSecretSet(env)) return env.AGENT_TOKEN_SECRET as string;
  if (env.DEV_MODE === '1') return DEV_SECRET;
  throw new MissingAgentTokenSecretError();
};

// --- Generic HMAC token primitives ---

const importKey = async (secret: string): Promise<CryptoKey> =>
  crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );

export interface SignedTokenPayload {
  kind: string;
  iat: number;
  exp: number;
}

export interface SignTokenOptions {
  secret: string;
  ttlMs: number;
  payload: Omit<SignedTokenPayload, 'iat' | 'exp'> & Record<string, unknown>;
  now?: number;
}

export const signToken = async (opts: SignTokenOptions): Promise<string> => {
  const issuedAt = opts.now ?? Date.now();
  const fullPayload = {
    ...opts.payload,
    iat: issuedAt,
    exp: issuedAt + opts.ttlMs,
  } satisfies SignedTokenPayload & Record<string, unknown>;
  const payloadBytes = encoder.encode(JSON.stringify(fullPayload));
  const key = await importKey(opts.secret);
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, payloadBytes),
  );
  return `${toBase64Url(payloadBytes)}.${toBase64Url(sig)}`;
};

export type VerifyResult<T> =
  | { ok: true; payload: T }
  | {
      ok: false;
      reason: 'malformed' | 'badSignature' | 'expired' | 'wrongKind';
    };

export interface VerifyTokenOptions {
  secret: string;
  expectedKind: string;
  now?: number;
}

export const verifyToken = async <T extends SignedTokenPayload>(
  token: string,
  opts: VerifyTokenOptions,
): Promise<VerifyResult<T>> => {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot >= token.length - 1) {
    return { ok: false, reason: 'malformed' };
  }
  const payloadStr = token.slice(0, dot);
  const sigStr = token.slice(dot + 1);

  let payloadBytes: Uint8Array;
  let sigBytes: Uint8Array;
  try {
    payloadBytes = fromBase64Url(payloadStr);
    sigBytes = fromBase64Url(sigStr);
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  const key = await importKey(opts.secret);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as BufferSource,
    payloadBytes as BufferSource,
  );
  if (!valid) return { ok: false, reason: 'badSignature' };

  let parsed: T;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as T;
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  if (parsed.kind !== opts.expectedKind) {
    return { ok: false, reason: 'wrongKind' };
  }

  const now = opts.now ?? Date.now();
  if (typeof parsed.exp !== 'number' || parsed.exp <= now) {
    return { ok: false, reason: 'expired' };
  }

  return { ok: true, payload: parsed };
};

// --- Agent identity token (24h default) ---

export const AGENT_TOKEN_KIND = 'delta-v.agent.v1';
export const AGENT_TOKEN_DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;

export interface AgentTokenPayload extends SignedTokenPayload {
  kind: typeof AGENT_TOKEN_KIND;
  playerKey: string;
}

export const issueAgentToken = async (opts: {
  secret: string;
  playerKey: string;
  ttlMs?: number;
  now?: number;
}): Promise<{ token: string; expiresAt: number }> => {
  const ttlMs = opts.ttlMs ?? AGENT_TOKEN_DEFAULT_TTL_MS;
  const now = opts.now ?? Date.now();
  const token = await signToken({
    secret: opts.secret,
    ttlMs,
    now,
    payload: { kind: AGENT_TOKEN_KIND, playerKey: opts.playerKey },
  });
  return { token, expiresAt: now + ttlMs };
};

export const verifyAgentToken = (
  token: string,
  opts: { secret: string; now?: number },
): Promise<VerifyResult<AgentTokenPayload>> =>
  verifyToken<AgentTokenPayload>(token, {
    secret: opts.secret,
    expectedKind: AGENT_TOKEN_KIND,
    now: opts.now,
  });

export const extractBearerToken = (header: string | null): string | null => {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) return null;
  const value = trimmed.slice(7).trim();
  return value.length > 0 ? value : null;
};

export const isValidAgentPlayerKey = (raw: unknown): raw is string =>
  typeof raw === 'string' &&
  raw.length >= 8 &&
  raw.length <= 64 &&
  /^[A-Za-z0-9_-]+$/.test(raw) &&
  raw.startsWith('agent_') &&
  !raw.startsWith('agent_oauth_') &&
  !raw.startsWith('agent_devqm_') &&
  !isOfficialQuickMatchBotPlayerKey(raw);

// --- Per-match credential token (4h default) ---

export const MATCH_TOKEN_KIND = 'delta-v.match.v1';
export const MATCH_TOKEN_DEFAULT_TTL_MS = 4 * 60 * 60 * 1_000;

export interface MatchTokenPayload extends SignedTokenPayload {
  kind: typeof MATCH_TOKEN_KIND;
  code: string;
  playerToken: string;
  agentTokenHash: string;
}

export const hashAgentToken = (agentToken: string): Promise<string> =>
  sha256Hex(agentToken);

export const issueMatchToken = async (opts: {
  secret: string;
  code: string;
  playerToken: string;
  agentToken?: string;
  agentBinding?: string;
  ttlMs?: number;
  now?: number;
}): Promise<{ token: string; expiresAt: number }> => {
  const ttlMs = opts.ttlMs ?? MATCH_TOKEN_DEFAULT_TTL_MS;
  const now = opts.now ?? Date.now();
  const binding = opts.agentBinding ?? opts.agentToken;
  if (!binding) {
    throw new Error('issueMatchToken requires agentToken or agentBinding');
  }
  const agentTokenHash = await hashAgentToken(binding);
  const token = await signToken({
    secret: opts.secret,
    ttlMs,
    now,
    payload: {
      kind: MATCH_TOKEN_KIND,
      code: opts.code,
      playerToken: opts.playerToken,
      agentTokenHash,
    },
  });
  return { token, expiresAt: now + ttlMs };
};

export const verifyMatchToken = (
  token: string,
  opts: { secret: string; now?: number },
): Promise<VerifyResult<MatchTokenPayload>> =>
  verifyToken<MatchTokenPayload>(token, {
    secret: opts.secret,
    expectedKind: MATCH_TOKEN_KIND,
    now: opts.now,
  });
