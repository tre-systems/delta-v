import { DurableObject } from 'cloudflare:workers';
import type { PlayerToken, RoomCode } from '../shared/ids';
import { isValidScenario } from '../shared/map-data';
import {
  OFFICIAL_QUICK_MATCH_BOT_WAIT_MS,
  QUICK_MATCH_SCENARIO,
  type QuickMatchQueuedResponse,
  type QuickMatchResponse,
} from '../shared/matchmaking';
import {
  buildDefaultUsername,
  buildOfficialQuickMatchBotProfile,
  hasOfficialQuickMatchBot,
  isOfficialQuickMatchBotPlayerKey,
  normalizePlayerKey,
  normalizeUsername,
  type PublicPlayerProfile,
  playerKeyRole,
} from '../shared/player';
import { claimPlayerName } from './leaderboard/player-store';
import { validateUsername } from './leaderboard/username';
import type { LiveMatchEntry } from './matches-list';
import {
  generatePlayerToken,
  generateRoomCode,
  QUICK_MATCH_VERIFIED_AGENT_HEADER,
} from './protocol';
import { insertServerEvent } from './reporting';

interface StoredLiveMatchEntry extends LiveMatchEntry {
  playerKeys?: string[];
}

const MAX_LIVE_AGE_MS = 2 * 60 * 60 * 1000;
const LIVE_SWEEP_ALARM_MS = 10 * 60 * 1000;
const liveStorageKey = (code: string): string => `live:${code}`;
const LIVE_INDEX_KEY = 'live:_index';

type QueueStatus = 'queued' | 'matched';

interface QueueEntry {
  ticket: string;
  scenario: string;
  rendezvousCode: string | null;
  agentSandbox?: boolean;
  player: PublicPlayerProfile;
  /** Set on enqueue when the Worker verified an agent Bearer for this playerKey. */
  leaderboardAgentVerified?: boolean;
  queuedAt: number;
  lastSeenAt: number;
  officialBotDeclinedAt?: number;
  status: QueueStatus;
  matched?: Extract<QuickMatchResponse, { status: 'matched' }>;
}

type NormalizedQuickMatchRequest = Pick<
  QueueEntry,
  'scenario' | 'rendezvousCode' | 'agentSandbox' | 'player'
> & {
  acceptOfficialBotMatch: boolean;
  declineOfficialBotMatch: boolean;
};

type QuickMatchPayloadResult =
  | { ok: true; value: NormalizedQuickMatchRequest }
  | { ok: false; error: string; message: string };

interface Env {
  GAME: DurableObjectNamespace;
  DB?: D1Database;
  /** When `'1'`, lone quick-match tickets can pair with a dev-only bot after a wait (see `DEV_QUICK_MATCH_BOT_FILL_WAIT_MS`). */
  DEV_MODE?: string;
  /** Set to `'0'` to disable the production Official Bot quick-match fallback. */
  OFFICIAL_QUICK_MATCH_BOT_ENABLED?: string;
}

const participantKindForKey = (playerKey: string): 'human' | 'agent' =>
  playerKey.startsWith('agent_') ? 'agent' : 'human';

const reportMatchmakerEvent = (
  ctx: DurableObjectState,
  env: Env,
  event:
    | 'matchmaker_paired'
    | 'matchmaker_pairing_split'
    | 'matchmaker_official_bot_filled'
    | 'matchmaker_official_bot_declined',
  props: Record<string, unknown>,
): void => {
  if (event === 'matchmaker_pairing_split') {
    console.error(`[${event}]`, props);
  } else {
    console.log(`[${event}]`, props);
  }
  insertServerEvent(env.DB, (p) => ctx.waitUntil(p), event, props);
};

const isOfficialQuickMatchBotEnabled = (env: Env): boolean =>
  env.OFFICIAL_QUICK_MATCH_BOT_ENABLED !== '0';

const buildQueuedResponse = (
  entry: Pick<QueueEntry, 'ticket' | 'scenario' | 'agentSandbox' | 'queuedAt'>,
  now: number,
  env: Env,
): QuickMatchQueuedResponse => {
  const waitedMs = now - entry.queuedAt;
  const offerEnabled = isOfficialQuickMatchBotEnabled(env);
  return {
    status: 'queued',
    ticket: entry.ticket,
    scenario: entry.scenario,
    ...(entry.agentSandbox === true ? { agentSandbox: true } : {}),
    officialBotOfferAvailable:
      entry.agentSandbox !== true &&
      offerEnabled &&
      waitedMs >= OFFICIAL_QUICK_MATCH_BOT_WAIT_MS,
    officialBotWaitMsRemaining: offerEnabled
      ? entry.agentSandbox === true
        ? null
        : Math.max(OFFICIAL_QUICK_MATCH_BOT_WAIT_MS - waitedMs, 0)
      : null,
  };
};

const MATCHMAKER_STORAGE_KEY = 'quickMatchQueue';
const HEARTBEAT_TTL_MS = 15_000;
const MATCH_RESULT_TTL_MS = 60_000;
// Hard cap on the number of active queue entries. The legacy KV-backed
// MatchmakerDO serialises the entire queue under a single 128 KB value,
// so an unbounded enqueue path is a denial-of-service vector: an
// attacker fanning out from distinct playerKeys can inflate the queue
// until `storage.put` throws and every honest quick-match breaks. 200
// keeps typical-case latency small while leaving plenty of headroom
// above the expected concurrent-matchmaking population.
const MAX_ACTIVE_QUEUE_ENTRIES = 200;

/** After this wait, `DEV_MODE=1` may append a synthetic opponent for solo quick-match testing. */
const DEV_QUICK_MATCH_BOT_FILL_WAIT_MS = 10_000;

const isActiveQueueEntry = (entry: QueueEntry, now: number): boolean =>
  entry.status === 'queued' && now - entry.lastSeenAt <= HEARTBEAT_TTL_MS;

const isRetainableMatchedEntry = (entry: QueueEntry, now: number): boolean =>
  entry.status === 'matched' &&
  entry.matched !== undefined &&
  now - entry.lastSeenAt <= MATCH_RESULT_TTL_MS;

const isEligibleMatchCandidate = (
  candidate: QueueEntry,
  target: Pick<
    QueueEntry,
    'ticket' | 'player' | 'scenario' | 'rendezvousCode' | 'agentSandbox'
  >,
  now: number,
): boolean =>
  isActiveQueueEntry(candidate, now) &&
  candidate.ticket !== target.ticket &&
  candidate.player.playerKey !== target.player.playerKey &&
  candidate.scenario === target.scenario &&
  candidate.rendezvousCode === target.rendezvousCode &&
  (candidate.agentSandbox === true) === (target.agentSandbox === true);

type ActiveMatchRef = { code: string; scenario: string };

type MatchEntriesResult =
  | {
      ok: true;
      entries: QueueEntry[];
      leftActiveMatch: ActiveMatchRef | null;
    }
  | { ok: false };

const normalizeRendezvousCode = (raw: unknown): string | null | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.trim().toUpperCase();
  if (!/^[A-Z0-9]{3,16}$/.test(normalized)) {
    return null;
  }
  return normalized;
};

const normalizeQuickMatchRequest = (raw: unknown): QuickMatchPayloadResult => {
  if (
    raw === null ||
    typeof raw !== 'object' ||
    !('player' in raw) ||
    raw.player === null ||
    typeof raw.player !== 'object'
  ) {
    return {
      ok: false,
      error: 'invalid_player',
      message: 'Quick-match payload must include player.playerKey.',
    };
  }

  const playerRaw = raw.player as {
    playerKey?: unknown;
    username?: unknown;
  };
  const playerKey = normalizePlayerKey(playerRaw.playerKey);
  const rendezvousCode = normalizeRendezvousCode(
    (raw as { rendezvousCode?: unknown }).rendezvousCode,
  );

  if (!playerKey) {
    return {
      ok: false,
      error: 'invalid_player',
      message:
        'player.playerKey must be 8-64 characters using letters, numbers, "_" or "-".',
    };
  }

  if (rendezvousCode === null) {
    return {
      ok: false,
      error: 'invalid_rendezvous_code',
      message:
        'rendezvousCode must be 3-16 characters using letters and numbers.',
    };
  }

  const usernameRaw = playerRaw.username;
  const username =
    usernameRaw === undefined
      ? buildDefaultUsername(playerKey)
      : normalizeUsername(usernameRaw);

  if (!username) {
    return {
      ok: false,
      error: 'username_too_long',
      message:
        'player.username must be 2-20 characters using letters, numbers, spaces, "_" or "-".',
    };
  }
  if (usernameRaw !== undefined && !validateUsername(username).ok) {
    return {
      ok: false,
      error: 'username_not_allowed',
      message: 'player.username is reserved or not allowed.',
    };
  }

  const requestedScenarioRaw = (raw as { scenario?: unknown }).scenario;
  if (
    requestedScenarioRaw !== undefined &&
    (typeof requestedScenarioRaw !== 'string' ||
      !isValidScenario(requestedScenarioRaw))
  ) {
    return {
      ok: false,
      error: 'unknown_scenario',
      message: 'scenario must be one of the published scenario keys.',
    };
  }

  const scenario =
    typeof requestedScenarioRaw === 'string' &&
    isValidScenario(requestedScenarioRaw)
      ? requestedScenarioRaw
      : QUICK_MATCH_SCENARIO;

  return {
    ok: true,
    value: {
      scenario,
      rendezvousCode: rendezvousCode ?? null,
      agentSandbox:
        (raw as { agentSandbox?: unknown; unrated?: unknown }).agentSandbox ===
          true ||
        (raw as { agentSandbox?: unknown; unrated?: unknown }).unrated ===
          true ||
        Boolean(rendezvousCode),
      acceptOfficialBotMatch:
        (raw as { acceptOfficialBotMatch?: unknown }).acceptOfficialBotMatch ===
        true,
      declineOfficialBotMatch:
        (raw as { declineOfficialBotMatch?: unknown })
          .declineOfficialBotMatch === true,
      player: {
        playerKey,
        username,
      },
    },
  };
};

const ticketFromEntropy = (): string =>
  generatePlayerToken().replace(/_/g, 'A').replace(/-/g, 'B');

const invalidQuickMatchPayload = (
  error = 'invalid_payload',
  message = 'Invalid quick-match payload.',
): Response =>
  Response.json(
    {
      ok: false,
      error,
      message,
      hint: 'Send { player: { playerKey, username? }, scenario? } as JSON.',
    },
    { status: 400 },
  );

const playerAlreadyActiveResponse = (
  playerKey: string,
  active: { code: string; scenario: string } | null,
): Response =>
  Response.json(
    {
      ok: false,
      error: 'player_already_active',
      message: `Player ${playerKey} is already in an active match.`,
      ...(active
        ? {
            hint: `Reconnect to room ${active.code} (${active.scenario}) before queueing again.`,
          }
        : {}),
    },
    { status: 409 },
  );

/** Synthetic opponent profile for dev-only quick-match bot fill (`DEV_MODE=1`). */
const buildBotProfile = (humanTicket: string): PublicPlayerProfile => ({
  playerKey: `agent_devqm_${humanTicket}`,
  username: 'QM Bot',
});

export class MatchmakerDO extends DurableObject<Env> {
  private get storage(): DurableObjectStorage {
    return this.ctx.storage;
  }

  private async readQueue(): Promise<QueueEntry[]> {
    return (await this.storage.get<QueueEntry[]>(MATCHMAKER_STORAGE_KEY)) ?? [];
  }

  private async writeQueue(entries: QueueEntry[]): Promise<void> {
    await this.storage.put(MATCHMAKER_STORAGE_KEY, entries);
  }

  private pruneQueue(entries: QueueEntry[], now: number): QueueEntry[] {
    return entries.filter(
      (entry) =>
        isActiveQueueEntry(entry, now) || isRetainableMatchedEntry(entry, now),
    );
  }

  private async allocateQuickMatchRoom(
    scenario: string,
    players: [PublicPlayerProfile, PublicPlayerProfile],
    agentSandbox: boolean,
  ): Promise<{
    code: RoomCode;
    playerTokens: [PlayerToken, PlayerToken];
  } | null> {
    let conflicts = 0;
    for (let attempt = 0; attempt < 12; attempt++) {
      const code = generateRoomCode();
      const playerTokens = [
        generatePlayerToken(),
        generatePlayerToken(),
      ] as const;
      const stub = this.env.GAME.get(this.env.GAME.idFromName(code));
      const response = await stub.fetch(
        new Request('https://room.internal/init', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            code,
            scenario,
            playerToken: playerTokens[0],
            guestPlayerToken: playerTokens[1],
            players: [
              {
                ...players[0],
                kind: participantKindForKey(players[0].playerKey),
              },
              {
                ...players[1],
                kind: participantKindForKey(players[1].playerKey),
              },
            ],
            ...(agentSandbox ? { agentSandbox: true } : {}),
          }),
        }),
      );

      if (response.ok) {
        // Signal split recovery so the rate is visible in production D1.
        // A `conflicts` > 0 means the first room code collided, forcing us
        // to retry. Operators can query `event = 'matchmaker_pairing_split'`
        // to decide whether to invest in coalesced pairing.
        if (conflicts > 0) {
          reportMatchmakerEvent(
            this.ctx,
            this.env,
            'matchmaker_pairing_split',
            {
              code,
              conflicts,
              reason: 'room_code_collision',
            },
          );
        }
        return {
          code,
          playerTokens: [playerTokens[0], playerTokens[1]],
        };
      }

      if (response.status !== 409) {
        reportMatchmakerEvent(this.ctx, this.env, 'matchmaker_pairing_split', {
          code,
          reason: 'allocation_failed',
          status: response.status,
        });
        return null;
      }

      conflicts++;
    }

    reportMatchmakerEvent(this.ctx, this.env, 'matchmaker_pairing_split', {
      reason: 'max_retries_exceeded',
      attempts: 12,
    });
    return null;
  }

  private buildMatchedResponse(
    ticket: string,
    scenario: string,
    agentSandbox: boolean,
    code: RoomCode,
    playerToken: PlayerToken,
  ): Extract<QuickMatchResponse, { status: 'matched' }> {
    return {
      status: 'matched',
      ticket,
      scenario,
      ...(agentSandbox ? { agentSandbox: true } : {}),
      code,
      playerToken,
    };
  }

  private async ensureLeaderboardProfile(
    player: PublicPlayerProfile,
    leaderboardAgentVerified: boolean,
  ): Promise<void> {
    const db = this.env.DB;
    if (!db) return;

    const defaultUsername = buildDefaultUsername(player.playerKey);
    const normalizedCandidate = normalizeUsername(player.username);
    const validCandidate =
      normalizedCandidate && validateUsername(normalizedCandidate).ok
        ? normalizedCandidate
        : defaultUsername;
    const usernameCandidates = Array.from(
      new Set([validCandidate, defaultUsername]),
    );
    for (const username of usernameCandidates) {
      const isAgentSeat =
        participantKindForKey(player.playerKey) === 'agent' &&
        (leaderboardAgentVerified ||
          isOfficialQuickMatchBotPlayerKey(player.playerKey));
      // Identity classification (migration 0009). Distinguish the
      // matchmaker's auto-claim default from a real /api/claim-name so
      // future retention queries can prune unclaimed Pilot XXXX rows
      // without touching genuine returning players.
      const identityKind = isAgentSeat
        ? isOfficialQuickMatchBotPlayerKey(player.playerKey)
          ? 'official_bot'
          : 'agent'
        : username === defaultUsername
          ? 'default_human'
          : 'claimed_human';
      try {
        const outcome = await claimPlayerName({
          db,
          playerKey: player.playerKey,
          username,
          isAgent: isAgentSeat,
          now: Date.now(),
          identityKind,
        });
        if (outcome.ok) {
          return;
        }
      } catch (error) {
        console.error('[matchmaker_claim_failed]', {
          playerKey: player.playerKey,
          username,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }

    console.warn('[matchmaker_claim_skipped_name_taken]', {
      playerKey: player.playerKey,
      username: player.username,
    });
  }

  private liveMatches: Map<string, StoredLiveMatchEntry> | null = null;

  private async loadLiveMatches(): Promise<Map<string, StoredLiveMatchEntry>> {
    if (this.liveMatches) return this.liveMatches;

    const index = (await this.ctx.storage.get<string[]>(LIVE_INDEX_KEY)) ?? [];
    const map = new Map<string, StoredLiveMatchEntry>();
    if (index.length > 0) {
      const keys = index.map(liveStorageKey);
      const values = await this.ctx.storage.get<StoredLiveMatchEntry>(keys);
      for (const [, entry] of values) {
        if (entry) map.set(entry.code, entry);
      }
    }
    this.liveMatches = map;
    return map;
  }

  private async persistLiveMatch(entry: StoredLiveMatchEntry): Promise<void> {
    const map = await this.loadLiveMatches();
    map.set(entry.code, entry);
    await this.ctx.storage.put({
      [liveStorageKey(entry.code)]: entry,
      [LIVE_INDEX_KEY]: [...map.keys()],
    });
    if (typeof this.ctx.storage.getAlarm === 'function') {
      const existing = await this.ctx.storage.getAlarm();
      if (!existing) {
        await this.ctx.storage.setAlarm(Date.now() + LIVE_SWEEP_ALARM_MS);
      }
    }
  }

  private async removeLiveMatch(code: string): Promise<void> {
    const map = await this.loadLiveMatches();
    if (!map.has(code)) return;
    map.delete(code);
    await Promise.all([
      this.ctx.storage.delete(liveStorageKey(code)),
      this.ctx.storage.put(LIVE_INDEX_KEY, [...map.keys()]),
    ]);
  }

  override async alarm(): Promise<void> {
    const map = await this.loadLiveMatches();
    const now = Date.now();
    for (const [code, entry] of [...map.entries()]) {
      if (now - entry.startedAt > MAX_LIVE_AGE_MS) {
        await this.removeLiveMatch(code);
      }
    }
    if (map.size > 0 && typeof this.ctx.storage.setAlarm === 'function') {
      await this.ctx.storage.setAlarm(Date.now() + LIVE_SWEEP_ALARM_MS);
    }
  }

  private async findActiveMatchForPlayer(
    playerKey: string,
  ): Promise<{ code: string; scenario: string } | null> {
    if (isOfficialQuickMatchBotPlayerKey(playerKey)) {
      return null;
    }
    const map = await this.loadLiveMatches();
    const now = Date.now();
    for (const entry of map.values()) {
      if (
        now - entry.startedAt <= MAX_LIVE_AGE_MS &&
        entry.playerKeys?.includes(playerKey)
      ) {
        return { code: entry.code, scenario: entry.scenario };
      }
    }
    return null;
  }

  private async matchEntries(
    entries: QueueEntry[],
    leftIndex: number,
    rightIndex: number,
    now = Date.now(),
  ): Promise<MatchEntriesResult> {
    let working = [...entries];
    let currentLeftIndex = leftIndex;
    let currentRightIndex = rightIndex;
    const left = working[currentLeftIndex];

    if (!left) {
      return { ok: false };
    }

    const leftActive = await this.findActiveMatchForPlayer(
      left.player.playerKey,
    );

    while (currentRightIndex >= 0) {
      const right = working[currentRightIndex];
      if (!right) {
        return { ok: false };
      }

      const rightActive = await this.findActiveMatchForPlayer(
        right.player.playerKey,
      );

      if (leftActive) {
        return {
          ok: true,
          entries: working.filter(
            (_entry, index) =>
              !(
                index === currentLeftIndex ||
                (rightActive && index === currentRightIndex)
              ),
          ),
          leftActiveMatch: leftActive,
        };
      }

      if (rightActive) {
        working = working.filter(
          (_entry, index) => index !== currentRightIndex,
        );
        if (currentRightIndex < currentLeftIndex) {
          currentLeftIndex -= 1;
        }
        const currentLeft = working[currentLeftIndex];
        if (!currentLeft) {
          return { ok: true, entries: working, leftActiveMatch: null };
        }
        currentRightIndex = working.findIndex((entry) =>
          isEligibleMatchCandidate(entry, currentLeft, now),
        );
        continue;
      }

      const currentLeft = working[currentLeftIndex];
      if (!currentLeft) {
        return { ok: false };
      }

      const seatZeroUsesLeft = Math.random() < 0.5;
      const seatZeroPlayer = seatZeroUsesLeft
        ? currentLeft.player
        : right.player;
      const seatOnePlayer = seatZeroUsesLeft
        ? right.player
        : currentLeft.player;

      // Both entries are matched on scenario before reaching matchEntries,
      // so currentLeft.scenario and right.scenario agree — pick either.
      const room = await this.allocateQuickMatchRoom(
        currentLeft.scenario,
        [seatZeroPlayer, seatOnePlayer],
        currentLeft.agentSandbox === true ||
          Boolean(currentLeft.rendezvousCode),
      );

      if (!room) {
        return { ok: false };
      }

      const matchedAt = Date.now();
      working[currentLeftIndex] = {
        ...currentLeft,
        status: 'matched',
        lastSeenAt: matchedAt,
        matched: this.buildMatchedResponse(
          currentLeft.ticket,
          currentLeft.scenario,
          currentLeft.agentSandbox === true ||
            Boolean(currentLeft.rendezvousCode),
          room.code,
          seatZeroUsesLeft ? room.playerTokens[0] : room.playerTokens[1],
        ),
      };

      working[currentRightIndex] = {
        ...right,
        status: 'matched',
        lastSeenAt: matchedAt,
        matched: this.buildMatchedResponse(
          right.ticket,
          right.scenario,
          right.agentSandbox === true || Boolean(right.rendezvousCode),
          room.code,
          seatZeroUsesLeft ? room.playerTokens[1] : room.playerTokens[0],
        ),
      };

      // Emit role labels rather than the credential-shaped player keys.
      // The pairing event still tells operators "agent vs human" / "bot
      // filled" plus the room code, which is enough for live diagnostics
      // without immortalising the keys in the 30-day events table.
      reportMatchmakerEvent(this.ctx, this.env, 'matchmaker_paired', {
        code: room.code,
        scenario: right.scenario,
        leftRole: playerKeyRole(currentLeft.player.playerKey),
        rightRole: playerKeyRole(right.player.playerKey),
        seat0Role: playerKeyRole(seatZeroPlayer.playerKey),
        seat1Role: playerKeyRole(seatOnePlayer.playerKey),
        waitMsLeft: matchedAt - currentLeft.queuedAt,
        waitMsRight: matchedAt - right.queuedAt,
        officialBotMatch: hasOfficialQuickMatchBot([
          currentLeft.player,
          right.player,
        ]),
        agentSandbox: currentLeft.agentSandbox === true,
      });

      if (currentLeft.agentSandbox !== true) {
        this.ctx.waitUntil(
          Promise.all([
            this.ensureLeaderboardProfile(
              currentLeft.player,
              currentLeft.leaderboardAgentVerified ?? false,
            ),
            this.ensureLeaderboardProfile(
              right.player,
              right.leaderboardAgentVerified ?? false,
            ),
          ]),
        );
      }

      return { ok: true, entries: working, leftActiveMatch: null };
    }

    return { ok: true, entries: working, leftActiveMatch: null };
  }

  private async fillQueuedEntryWithBot(
    entries: QueueEntry[],
    humanIndex: number,
    botProfile: PublicPlayerProfile,
    now: number,
  ): Promise<MatchEntriesResult> {
    const human = entries[humanIndex];

    if (
      !human ||
      human.status !== 'queued' ||
      entries.length >= MAX_ACTIVE_QUEUE_ENTRIES
    ) {
      return { ok: false };
    }

    const botTicket = `bot_${human.ticket}`;
    const working = [...entries];
    working.push({
      ticket: botTicket,
      scenario: human.scenario,
      rendezvousCode: human.rendezvousCode,
      agentSandbox: human.agentSandbox,
      player: botProfile,
      queuedAt: now,
      lastSeenAt: now,
      status: 'queued',
    });

    const result = await this.matchEntries(
      working,
      humanIndex,
      working.length - 1,
      now,
    );
    if (!result.ok) {
      return result;
    }
    if (result.leftActiveMatch) {
      return {
        ...result,
        entries: result.entries.filter((entry) => entry.ticket !== botTicket),
      };
    }
    return result;
  }

  private async handleEnqueue(request: Request): Promise<Response> {
    let payload: unknown;

    try {
      payload = await request.json();
    } catch {
      return invalidQuickMatchPayload();
    }

    const parsed = normalizeQuickMatchRequest(payload);

    if (!parsed.ok) {
      return invalidQuickMatchPayload(parsed.error, parsed.message);
    }
    const requestPayload = parsed.value;

    const leaderboardAgentVerified =
      request.headers.get(QUICK_MATCH_VERIFIED_AGENT_HEADER) === '1';

    if (
      requestPayload.player.playerKey.startsWith('agent_') &&
      !leaderboardAgentVerified
    ) {
      return Response.json(
        {
          error: 'unauthorized_agent_key',
          message:
            'agent_* playerKeys require a matching Bearer agentToken for quick-match.',
        },
        { status: 403 },
      );
    }

    const existingActiveMatch = await this.findActiveMatchForPlayer(
      requestPayload.player.playerKey,
    );
    if (existingActiveMatch) {
      return playerAlreadyActiveResponse(
        requestPayload.player.playerKey,
        existingActiveMatch,
      );
    }

    const now = Date.now();
    let entries = this.pruneQueue(await this.readQueue(), now);
    const existingIndex = entries.findIndex(
      (entry) =>
        entry.player.playerKey === requestPayload.player.playerKey &&
        entry.scenario === requestPayload.scenario &&
        entry.rendezvousCode === requestPayload.rendezvousCode &&
        (entry.agentSandbox === true) === requestPayload.agentSandbox,
    );

    if (existingIndex >= 0) {
      const existing = entries[existingIndex];
      entries[existingIndex] = {
        ...existing,
        player: requestPayload.player,
        leaderboardAgentVerified,
        lastSeenAt: now,
      };

      if (
        existing.status === 'queued' &&
        requestPayload.declineOfficialBotMatch &&
        !requestPayload.acceptOfficialBotMatch &&
        existing.agentSandbox !== true &&
        isOfficialQuickMatchBotEnabled(this.env) &&
        now - existing.queuedAt >= OFFICIAL_QUICK_MATCH_BOT_WAIT_MS &&
        existing.officialBotDeclinedAt == null
      ) {
        const refreshedExisting = entries[existingIndex] ?? existing;
        entries[existingIndex] = {
          ...refreshedExisting,
          officialBotDeclinedAt: now,
        };
        reportMatchmakerEvent(
          this.ctx,
          this.env,
          'matchmaker_official_bot_declined',
          {
            ticket: existing.ticket,
            scenario: existing.scenario,
            playerRole: playerKeyRole(existing.player.playerKey),
            waitedMs: now - existing.queuedAt,
          },
        );
      }

      let leftActiveMatch: ActiveMatchRef | null = null;
      if (
        existing.status === 'queued' &&
        requestPayload.acceptOfficialBotMatch &&
        existing.agentSandbox !== true &&
        existing.rendezvousCode === null &&
        isOfficialQuickMatchBotEnabled(this.env) &&
        now - existing.queuedAt >= OFFICIAL_QUICK_MATCH_BOT_WAIT_MS
      ) {
        const matchResult = await this.fillQueuedEntryWithBot(
          entries,
          existingIndex,
          buildOfficialQuickMatchBotProfile(),
          now,
        );

        if (!matchResult.ok) {
          return new Response('Failed to allocate quick match', {
            status: 503,
          });
        }

        entries = matchResult.entries;
        leftActiveMatch = matchResult.leftActiveMatch;
        if (!leftActiveMatch) {
          reportMatchmakerEvent(
            this.ctx,
            this.env,
            'matchmaker_official_bot_filled',
            {
              ticket: existing.ticket,
              scenario: existing.scenario,
              playerRole: playerKeyRole(existing.player.playerKey),
              waitedMs: now - existing.queuedAt,
            },
          );
        }
      }

      await this.writeQueue(entries);
      const currentExisting = entries.find(
        (entry) => entry.ticket === existing.ticket,
      );
      if (!currentExisting) {
        return playerAlreadyActiveResponse(
          requestPayload.player.playerKey,
          leftActiveMatch ??
            (await this.findActiveMatchForPlayer(
              requestPayload.player.playerKey,
            )),
        );
      }

      return Response.json(
        currentExisting.matched ??
          buildQueuedResponse(currentExisting, now, this.env),
      );
    }

    const humanMatchIndex = entries.findIndex((entry) =>
      isEligibleMatchCandidate(
        entry,
        {
          ticket: '',
          player: requestPayload.player,
          scenario: requestPayload.scenario,
          rendezvousCode: requestPayload.rendezvousCode,
          agentSandbox: requestPayload.agentSandbox,
        },
        now,
      ),
    );

    // Reject new enqueues once storage is saturated. The cap counts
    // every retained entry (active queued + recently matched retained
    // for MATCH_RESULT_TTL_MS) because storage.put serialises the whole
    // array under one key and throws once the value exceeds the legacy
    // KV 128 KB ceiling. Only new rows pay this cost — in-place updates
    // for the same playerKey stay cheap, which is why the cap lives
    // after the existing-index branch.
    if (entries.length >= MAX_ACTIVE_QUEUE_ENTRIES) {
      return new Response('Quick match queue is saturated', {
        status: 503,
        headers: { 'Retry-After': '30' },
      });
    }

    const ticket = ticketFromEntropy();
    entries.push({
      ticket,
      scenario: requestPayload.scenario,
      rendezvousCode: requestPayload.rendezvousCode,
      agentSandbox: requestPayload.agentSandbox,
      player: requestPayload.player,
      leaderboardAgentVerified,
      queuedAt: now,
      lastSeenAt: now,
      status: 'queued',
    });

    let leftActiveMatch: ActiveMatchRef | null = null;
    if (humanMatchIndex >= 0) {
      const matchResult = await this.matchEntries(
        entries,
        entries.length - 1,
        humanMatchIndex,
        now,
      );

      if (!matchResult.ok) {
        return new Response('Failed to allocate quick match', { status: 503 });
      }

      entries = matchResult.entries;
      leftActiveMatch = matchResult.leftActiveMatch;
    }

    await this.writeQueue(entries);
    const current = entries.find((entry) => entry.ticket === ticket);

    if (!current) {
      return playerAlreadyActiveResponse(
        requestPayload.player.playerKey,
        leftActiveMatch ??
          (await this.findActiveMatchForPlayer(
            requestPayload.player.playerKey,
          )),
      );
    }

    return Response.json(
      current.matched ?? buildQueuedResponse(current, now, this.env),
    );
  }

  private async handleStatus(ticket: string): Promise<Response> {
    const now = Date.now();
    const entries = this.pruneQueue(await this.readQueue(), now);
    const index = entries.findIndex((entry) => entry.ticket === ticket);

    if (index < 0) {
      await this.writeQueue(entries);
      return Response.json(
        {
          status: 'expired',
          ticket,
          // No matching ticket in the queue — we don't know the requested
          // scenario any more, so fall back to the canonical default.
          scenario: QUICK_MATCH_SCENARIO,
          reason: 'Queue expired',
        } satisfies Extract<QuickMatchResponse, { status: 'expired' }>,
        { status: 410 },
      );
    }

    const current = entries[index];

    if (current.status === 'matched' && current.matched) {
      entries[index] = {
        ...current,
        lastSeenAt: now,
      };
      await this.writeQueue(entries);
      return Response.json(entries[index].matched);
    }

    entries[index] = {
      ...current,
      lastSeenAt: now,
    };

    if (
      current.status === 'queued' &&
      this.env.DEV_MODE === '1' &&
      now - current.queuedAt >= DEV_QUICK_MATCH_BOT_FILL_WAIT_MS &&
      entries.length < MAX_ACTIVE_QUEUE_ENTRIES
    ) {
      const botTicket = `devqm_${ticket}`;
      if (!entries.some((e) => e.ticket === botTicket)) {
        const botEntry: QueueEntry = {
          ticket: botTicket,
          scenario: current.scenario,
          rendezvousCode: current.rendezvousCode,
          agentSandbox: current.agentSandbox,
          player: buildBotProfile(ticket),
          queuedAt: now,
          lastSeenAt: now,
          status: 'queued',
        };
        const working = [...entries];
        working.push(botEntry);
        const botIndex = working.length - 1;
        const matchResult = await this.matchEntries(
          working,
          index,
          botIndex,
          now,
        );

        if (!matchResult.ok) {
          return new Response('Failed to allocate quick match', {
            status: 503,
          });
        }

        if (matchResult.leftActiveMatch) {
          const cleaned = matchResult.entries.filter(
            (e) => e.ticket !== botTicket,
          );
          await this.writeQueue(cleaned);
          return playerAlreadyActiveResponse(
            current.player.playerKey,
            matchResult.leftActiveMatch,
          );
        }

        await this.writeQueue(matchResult.entries);
        const humanRow = matchResult.entries.find((e) => e.ticket === ticket);
        if (!humanRow?.matched) {
          return new Response('Failed to resolve quick match', { status: 500 });
        }
        return Response.json(humanRow.matched);
      }
    }

    await this.writeQueue(entries);

    return Response.json(
      entries[index]?.matched ??
        buildQueuedResponse(
          {
            ticket,
            scenario: entries[index]?.scenario ?? QUICK_MATCH_SCENARIO,
            agentSandbox:
              (entries[index]?.agentSandbox ?? current.agentSandbox) === true,
            queuedAt: entries[index]?.queuedAt ?? current.queuedAt,
          },
          now,
          this.env,
        ),
    );
  }

  private queueMutationChain: Promise<unknown> = Promise.resolve();

  private serializeQueueMutation<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queueMutationChain.then(run, run);
    this.queueMutationChain = next.catch(() => {});
    return next;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/enqueue' && request.method === 'POST') {
      return this.serializeQueueMutation(() => this.handleEnqueue(request));
    }

    const ticketMatch = url.pathname.match(/^\/ticket\/([A-Za-z0-9]+)$/);
    if (ticketMatch && request.method === 'GET') {
      return this.serializeQueueMutation(() =>
        this.handleStatus(ticketMatch[1]),
      );
    }

    if (ticketMatch && request.method === 'DELETE') {
      return this.serializeQueueMutation(async () => {
        const now = Date.now();
        const entries = this.pruneQueue(await this.readQueue(), now);
        const nextEntries = entries.filter(
          (entry) =>
            !(entry.ticket === ticketMatch[1] && entry.status === 'queued'),
        );
        if (nextEntries.length !== entries.length) {
          await this.writeQueue(nextEntries);
        }
        return new Response(null, { status: 204 });
      });
    }

    // Live match registry (folded from former LiveRegistryDO)
    if (url.pathname === '/live/register' && request.method === 'POST') {
      const body = (await request.json()) as StoredLiveMatchEntry;
      if (!body.code || !body.scenario || !body.startedAt) {
        return new Response('Bad request', { status: 400 });
      }
      await this.persistLiveMatch(body);
      return new Response('OK', { status: 200 });
    }

    const deregMatch = url.pathname.match(
      /^\/live\/deregister\/([A-Z0-9]{5})$/,
    );
    if (deregMatch && request.method === 'DELETE') {
      await this.removeLiveMatch(deregMatch[1]);
      return new Response('OK', { status: 200 });
    }

    if (url.pathname === '/live/list' && request.method === 'GET') {
      const map = await this.loadLiveMatches();
      const now = Date.now();
      const includeHidden = url.searchParams.get('includeHidden') === '1';
      const playerKeyFilter = url.searchParams.get('playerKey');
      const entries: LiveMatchEntry[] = [];
      for (const entry of map.values()) {
        const visible = entry.publicVisible !== false;
        const matchesPlayer =
          !playerKeyFilter ||
          (entry.playerKeys?.includes(playerKeyFilter) ?? false);
        if (
          now - entry.startedAt <= MAX_LIVE_AGE_MS &&
          (visible || includeHidden) &&
          matchesPlayer
        ) {
          entries.push({
            code: entry.code,
            scenario: entry.scenario,
            startedAt: entry.startedAt,
            ...(visible ? {} : { publicVisible: false }),
          });
        }
      }
      entries.sort((a, b) => b.startedAt - a.startedAt);
      return Response.json({ matches: entries });
    }

    return new Response('Not found', { status: 404 });
  }
}
