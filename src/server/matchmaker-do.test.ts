import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

import { OFFICIAL_QUICK_MATCH_BOT_WAIT_MS } from '../shared/matchmaking';
import {
  OFFICIAL_QUICK_MATCH_BOT_PLAYER_KEY,
  OFFICIAL_QUICK_MATCH_BOT_USERNAME,
} from '../shared/player';
import type { Env } from './env';
import { handleLiveMatchesList } from './matches-list';
import { MatchmakerDO } from './matchmaker-do';

type MockStorage = DurableObjectStorage & {
  data: Map<string, unknown>;
};

const createMockStorage = (): MockStorage => {
  const data = new Map<string, unknown>();

  return {
    data,
    get: vi.fn(async (key: string) => data.get(key)),
    put: vi.fn(async (key: string, value?: unknown) => {
      data.set(key, value);
      return true;
    }),
    delete: vi.fn(async (key: string) => {
      data.delete(key);
    }),
    deleteAll: vi.fn(async () => {
      data.clear();
    }),
    setAlarm: vi.fn(async () => {}),
  } as unknown as MockStorage;
};

const createCtx = () => ({
  storage: createMockStorage(),
  waitUntil(_promise: Promise<unknown>) {},
});

const createMatchmaker = (options?: {
  devMode?: string;
  officialBotEnabled?: string;
}) => {
  const initFetch = vi.fn<(request: Request) => Promise<Response>>(
    async (_request) => Response.json({ ok: true }, { status: 201 }),
  );
  const ctx = createCtx();
  const gameStub = {
    fetch: initFetch,
  } as unknown as DurableObjectStub;
  const matchmaker = new MatchmakerDO(
    ctx as unknown as DurableObjectState,
    {
      GAME: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(() => gameStub),
      },
      ...(options?.devMode !== undefined ? { DEV_MODE: options.devMode } : {}),
      ...(options?.officialBotEnabled !== undefined
        ? { OFFICIAL_QUICK_MATCH_BOT_ENABLED: options.officialBotEnabled }
        : {}),
    } as unknown as {
      GAME: DurableObjectNamespace;
      DEV_MODE?: string;
      OFFICIAL_QUICK_MATCH_BOT_ENABLED?: string;
    },
  );

  return { matchmaker, ctx, initFetch };
};

describe('MatchmakerDO', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(Math, 'random').mockReturnValue(0.25);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('propagates the requested scenario to the paired room init', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario: 'convoy',
          player: { playerKey: 'playerkey1', username: 'Pilot One' },
        }),
      }),
    );
    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario: 'convoy',
          player: { playerKey: 'playerkey2', username: 'Pilot Two' },
        }),
      }),
    );

    const payload = (await response.json()) as {
      status: string;
      scenario: string;
    };
    expect(payload.status).toBe('matched');
    expect(payload.scenario).toBe('convoy');

    expect(initFetch).toHaveBeenCalledTimes(1);
    const initRequest = initFetch.mock.calls[0]?.[0];
    if (!initRequest) throw new Error('Expected init request');
    await expect(initRequest.json()).resolves.toMatchObject({
      scenario: 'convoy',
    });
  });

  it('does not match players across different requested scenarios', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario: 'duel',
          player: { playerKey: 'duelplayerA', username: 'Duel A' },
        }),
      }),
    );
    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario: 'convoy',
          player: { playerKey: 'convoyplayerB', username: 'Convoy B' },
        }),
      }),
    );

    const payload = (await response.json()) as { status: string };
    expect(payload.status).toBe('queued');
    expect(initFetch).not.toHaveBeenCalled();
  });

  it('rejects unknown quick-match scenarios with a field-specific error', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker } = createMatchmaker();

    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario: 'not-a-real-scenario',
          player: { playerKey: 'playerkey1', username: 'Pilot One' },
        }),
      }),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: 'unknown_scenario',
      message: 'scenario must be one of the published scenario keys.',
    });
  });

  it('returns 503 when the active queue is saturated', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker } = createMatchmaker();

    // Fill the queue with 200 unique queued players. All of them queue
    // against distinct keys so none pair with each other.
    for (let i = 0; i < 200; i++) {
      const playerKey = `saturate_${String(i).padStart(4, '0')}_xxxx`;
      const response = await matchmaker.fetch(
        new Request('https://matchmaker.internal/enqueue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            player: { playerKey, username: `Pilot ${i}` },
          }),
        }),
      );
      // Every enqueue up to the cap stays queued (no pair available in
      // isolation because of HEARTBEAT_TTL_MS semantics across entries).
      expect(response.status).toBeLessThan(500);
    }

    const blocked = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: { playerKey: 'saturate_overflow_z', username: 'Overflow' },
        }),
      }),
    );
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get('Retry-After')).toBe('30');
  });

  it('queues the first player and returns a ticket', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker } = createMatchmaker();

    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'queued',
      scenario: 'duel',
      ticket: expect.any(String),
      officialBotOfferAvailable: false,
      officialBotWaitMsRemaining: OFFICIAL_QUICK_MATCH_BOT_WAIT_MS,
    });
  });

  it('matches queued players together before bot fill', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey2',
            username: 'Pilot Two',
          },
        }),
      }),
    );

    const payload = (await response.json()) as {
      status: string;
      code?: string;
      playerToken?: string;
    };

    expect(payload).toMatchObject({
      status: 'matched',
      code: expect.any(String),
      playerToken: expect.any(String),
    });
    expect(initFetch).toHaveBeenCalledTimes(1);
    const firstInitRequest = initFetch.mock.calls[0]?.[0];
    expect(firstInitRequest).toBeInstanceOf(Request);
    if (!firstInitRequest) {
      throw new Error('Expected first init request');
    }
    await expect(firstInitRequest.json()).resolves.toMatchObject({
      scenario: 'duel',
      players: [
        expect.objectContaining({
          playerKey: 'playerkey2',
          username: 'Pilot Two',
          kind: 'human',
        }),
        expect.objectContaining({
          playerKey: 'playerkey1',
          username: 'Pilot One',
          kind: 'human',
        }),
      ],
    });
  });

  it('assigns agent kind by player key for either seat', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Delta-V-Verified-Agent-Key': '1',
        },
        body: JSON.stringify({
          player: {
            playerKey: 'agent_bot12345',
            username: 'Bot One',
          },
        }),
      }),
    );

    await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'humanplay123',
            username: 'Pilot Human',
          },
        }),
      }),
    );

    const firstInitRequest = initFetch.mock.calls[0]?.[0];
    expect(firstInitRequest).toBeInstanceOf(Request);
    if (!firstInitRequest) {
      throw new Error('Expected first init request');
    }
    await expect(firstInitRequest.json()).resolves.toMatchObject({
      players: [
        expect.objectContaining({
          playerKey: 'humanplay123',
          kind: 'human',
        }),
        expect.objectContaining({
          playerKey: 'agent_bot12345',
          kind: 'agent',
        }),
      ],
    });
  });

  it('keeps waiting for another queued player after the old bot-fill threshold', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );
    const queuedPayload = (await queued.json()) as { ticket: string };

    now.mockReturnValue(11_500);
    const response = await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'queued',
      ticket: queuedPayload.ticket,
      scenario: 'duel',
      officialBotOfferAvailable: false,
      officialBotWaitMsRemaining: 9_500,
    });
    expect(initFetch).not.toHaveBeenCalled();
  });

  it('fills a lone queue ticket with a dev bot when DEV_MODE=1 after the wait threshold', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker({ devMode: '1' });

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );
    const queuedPayload = (await queued.json()) as { ticket: string };

    now.mockReturnValue(11_500);
    const response = await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'matched',
      ticket: queuedPayload.ticket,
      scenario: 'duel',
      code: expect.any(String),
      playerToken: expect.any(String),
    });
    expect(initFetch).toHaveBeenCalledTimes(1);
    const initRequest = initFetch.mock.calls[0]?.[0];
    if (!initRequest) throw new Error('Expected init request');
    await expect(initRequest.json()).resolves.toMatchObject({
      players: expect.arrayContaining([
        expect.objectContaining({
          playerKey: 'playerkey1',
          kind: 'human',
        }),
        expect.objectContaining({
          playerKey: `agent_devqm_${queuedPayload.ticket}`,
          username: 'QM Bot',
          kind: 'agent',
        }),
      ]),
    });
  });

  it('does not fill a queued ticket with the official bot before the production wait threshold', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    const queuedPayload = (await queued.json()) as { ticket: string };

    now.mockReturnValue(11_000);
    await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    now.mockReturnValue(1_000 + OFFICIAL_QUICK_MATCH_BOT_WAIT_MS - 500);
    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          acceptOfficialBotMatch: true,
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'queued',
      ticket: queuedPayload.ticket,
      scenario: 'duel',
      officialBotOfferAvailable: false,
      officialBotWaitMsRemaining: 500,
    });
    expect(initFetch).not.toHaveBeenCalled();
  });

  it('fills a queued ticket with the official bot after the production wait threshold when explicitly accepted', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    const queuedPayload = (await queued.json()) as { ticket: string };

    now.mockReturnValue(11_000);
    await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    now.mockReturnValue(1_000 + OFFICIAL_QUICK_MATCH_BOT_WAIT_MS + 500);
    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          acceptOfficialBotMatch: true,
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'matched',
      ticket: queuedPayload.ticket,
      scenario: 'duel',
      code: expect.any(String),
      playerToken: expect.any(String),
    });
    expect(initFetch).toHaveBeenCalledTimes(1);
    const initRequest = initFetch.mock.calls[0]?.[0];
    if (!initRequest) throw new Error('Expected init request');
    await expect(initRequest.json()).resolves.toMatchObject({
      players: expect.arrayContaining([
        expect.objectContaining({
          playerKey: 'playerkey1',
          kind: 'human',
        }),
        expect.objectContaining({
          playerKey: OFFICIAL_QUICK_MATCH_BOT_PLAYER_KEY,
          username: OFFICIAL_QUICK_MATCH_BOT_USERNAME,
          kind: 'agent',
        }),
      ]),
    });
  });

  it('does not fill a queued ticket with the official bot when the server kill switch disables it', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker({
      officialBotEnabled: '0',
    });

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    const queuedPayload = (await queued.json()) as { ticket: string };

    now.mockReturnValue(11_000);
    await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    now.mockReturnValue(1_000 + OFFICIAL_QUICK_MATCH_BOT_WAIT_MS + 500);
    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          acceptOfficialBotMatch: true,
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'queued',
      ticket: queuedPayload.ticket,
      scenario: 'duel',
      officialBotOfferAvailable: false,
      officialBotWaitMsRemaining: null,
    });
    expect(initFetch).not.toHaveBeenCalled();
  });

  it('surfaces official bot offer availability on queued responses after the wait threshold', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const { matchmaker } = createMatchmaker();

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    const queuedPayload = (await queued.json()) as { ticket: string };

    now.mockReturnValue(11_000);
    await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    now.mockReturnValue(1_000 + OFFICIAL_QUICK_MATCH_BOT_WAIT_MS + 1_000);
    const response = await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'queued',
      ticket: queuedPayload.ticket,
      scenario: 'duel',
      officialBotOfferAvailable: true,
      officialBotWaitMsRemaining: 0,
    });
  });

  it('records an explicit official bot decline once after the offer is available', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { matchmaker } = createMatchmaker();

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    const queuedPayload = (await queued.json()) as { ticket: string };

    now.mockReturnValue(11_000);
    await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    now.mockReturnValue(1_000 + OFFICIAL_QUICK_MATCH_BOT_WAIT_MS + 1_000);
    const firstDecline = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          declineOfficialBotMatch: true,
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    await expect(firstDecline.json()).resolves.toMatchObject({
      status: 'queued',
      ticket: queuedPayload.ticket,
      officialBotOfferAvailable: true,
      officialBotWaitMsRemaining: 0,
    });
    expect(logSpy).toHaveBeenCalledWith(
      '[matchmaker_official_bot_declined]',
      expect.objectContaining({
        ticket: queuedPayload.ticket,
        scenario: 'duel',
        // Raw playerKey is no longer written; the role label is enough
        // for "agent vs human" filtering and avoids storing a stable
        // account-shaped identifier in the public events table.
        playerRole: 'human',
        waitedMs: OFFICIAL_QUICK_MATCH_BOT_WAIT_MS + 1_000,
      }),
    );

    const callsAfterFirstDecline = logSpy.mock.calls.length;
    await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          declineOfficialBotMatch: true,
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    expect(logSpy.mock.calls).toHaveLength(callsAfterFirstDecline);
  });

  it('allows the stable official bot to pair even when the live registry reports that key as active elsewhere', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    await matchmaker.fetch(
      new Request('https://matchmaker.internal/live/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'OTHER',
          scenario: 'duel',
          startedAt: 1_000,
          playerKeys: [OFFICIAL_QUICK_MATCH_BOT_PLAYER_KEY, 'someone_else'],
        }),
      }),
    );

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    const queuedPayload = (await queued.json()) as { ticket: string };

    now.mockReturnValue(11_000);
    await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );

    now.mockReturnValue(1_000 + OFFICIAL_QUICK_MATCH_BOT_WAIT_MS + 500);
    const response = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          acceptOfficialBotMatch: true,
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'matched',
      ticket: queuedPayload.ticket,
      code: expect.any(String),
      playerToken: expect.any(String),
    });
    expect(initFetch).toHaveBeenCalledTimes(1);
  });

  it('can assign the waiting player to seat 0 when the shuffle flips', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const { matchmaker, initFetch } = createMatchmaker();

    const queued = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey1',
            username: 'Pilot One',
          },
        }),
      }),
    );
    const queuedPayload = (await queued.json()) as { ticket: string };

    await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: {
            playerKey: 'playerkey2',
            username: 'Pilot Two',
          },
        }),
      }),
    );

    const initRequest = initFetch.mock.calls[0]?.[0];
    if (!initRequest) throw new Error('Expected init request');
    const initBody = (await initRequest.json()) as {
      players: [{ playerKey: string }, { playerKey: string }];
      playerToken: string;
      guestPlayerToken: string;
    };
    expect(initBody).toMatchObject({
      players: [
        expect.objectContaining({ playerKey: 'playerkey1' }),
        expect.objectContaining({ playerKey: 'playerkey2' }),
      ],
    });

    const matchedQueued = await matchmaker.fetch(
      new Request(
        `https://matchmaker.internal/ticket/${queuedPayload.ticket}`,
        {
          method: 'GET',
        },
      ),
    );
    const matchedPayload = (await matchedQueued.json()) as {
      playerToken: string;
    };
    expect(matchedPayload.playerToken).toBe(initBody.playerToken);
  });

  it('cycles Duel quick-match seats across stable-key pairings and maps tokens to assigned seats', async () => {
    const now = vi.spyOn(Date, 'now');
    const random = vi.spyOn(Math, 'random');
    const { matchmaker, initFetch } = createMatchmaker();
    const pairCount = 8;
    const leftSeatCounts = [0, 0];
    const rightSeatCounts = [0, 0];

    for (let i = 0; i < pairCount; i++) {
      now.mockReturnValue(1_000 + i * 100);
      random.mockReturnValue(i % 2 === 0 ? 0.25 : 0.75);

      const leftKey = `stableleft${i}`;
      const rightKey = `stableright${i}`;

      const leftResponse = await matchmaker.fetch(
        new Request('https://matchmaker.internal/enqueue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scenario: 'duel',
            player: {
              playerKey: leftKey,
              username: `Left ${i}`,
            },
          }),
        }),
      );
      const leftQueued = (await leftResponse.json()) as { ticket: string };

      const rightResponse = await matchmaker.fetch(
        new Request('https://matchmaker.internal/enqueue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scenario: 'duel',
            player: {
              playerKey: rightKey,
              username: `Right ${i}`,
            },
          }),
        }),
      );
      const rightMatched = (await rightResponse.json()) as {
        playerToken: string;
        status: string;
      };

      expect(rightMatched.status).toBe('matched');
      const initRequest = initFetch.mock.calls[i]?.[0];
      if (!initRequest) {
        throw new Error(`Expected init request ${i}`);
      }
      const initBody = (await initRequest.json()) as {
        scenario: string;
        playerToken: string;
        guestPlayerToken: string;
        players: [{ playerKey: string }, { playerKey: string }];
      };
      expect(initBody.scenario).toBe('duel');

      const leftSeat = initBody.players.findIndex(
        (player) => player.playerKey === leftKey,
      );
      const rightSeat = initBody.players.findIndex(
        (player) => player.playerKey === rightKey,
      );
      expect(leftSeat).not.toBe(-1);
      expect(rightSeat).not.toBe(-1);
      leftSeatCounts[leftSeat] += 1;
      rightSeatCounts[rightSeat] += 1;

      const leftStatus = await matchmaker.fetch(
        new Request(`https://matchmaker.internal/ticket/${leftQueued.ticket}`, {
          method: 'GET',
        }),
      );
      const leftMatched = (await leftStatus.json()) as { playerToken: string };
      const seatTokens = [initBody.playerToken, initBody.guestPlayerToken];
      expect(leftMatched.playerToken).toBe(seatTokens[leftSeat]);
      expect(rightMatched.playerToken).toBe(seatTokens[rightSeat]);
    }

    expect(initFetch).toHaveBeenCalledTimes(pairCount);
    expect(leftSeatCounts).toEqual([pairCount / 2, pairCount / 2]);
    expect(rightSeatCounts).toEqual([pairCount / 2, pairCount / 2]);
  });

  it('registers, lists, filters hidden, deregisters, and sweeps stale live matches', async () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(10_000);
    const { matchmaker } = createMatchmaker();

    const regPublic = await matchmaker.fetch(
      new Request('https://matchmaker.internal/live/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'PUB01',
          scenario: 'duel',
          startedAt: 10_000,
          playerKeys: ['human_aaa12345', 'human_bbb12345'],
        }),
      }),
    );
    expect(regPublic.status).toBe(200);

    const regHidden = await matchmaker.fetch(
      new Request('https://matchmaker.internal/live/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'HID02',
          scenario: 'duel',
          startedAt: 12_000,
          publicVisible: false,
          playerKeys: ['agent_sandbox1'],
        }),
      }),
    );
    expect(regHidden.status).toBe(200);

    const publicList = (await (
      await matchmaker.fetch(
        new Request('https://matchmaker.internal/live/list'),
      )
    ).json()) as { matches: Array<{ code: string }> };
    expect(publicList.matches.map((m) => m.code)).toEqual(['PUB01']);

    const allList = (await (
      await matchmaker.fetch(
        new Request('https://matchmaker.internal/live/list?includeHidden=1'),
      )
    ).json()) as { matches: Array<{ code: string }> };
    expect(allList.matches.map((m) => m.code)).toEqual(['HID02', 'PUB01']);

    const del = await matchmaker.fetch(
      new Request('https://matchmaker.internal/live/deregister/PUB01', {
        method: 'DELETE',
      }),
    );
    expect(del.status).toBe(200);

    // Advance past the 2-hour live match TTL and verify alarm sweeps HID02.
    now.mockReturnValue(12_000 + 2 * 60 * 60 * 1000 + 1);
    await matchmaker.alarm();
    const afterSweep = (await (
      await matchmaker.fetch(
        new Request('https://matchmaker.internal/live/list?includeHidden=1'),
      )
    ).json()) as { matches: Array<{ code: string }> };
    expect(afterSweep.matches).toEqual([]);
  });

  it('handleLiveMatchesList proxies to MatchmakerDO and returns safe fallback on error', async () => {
    const okEnv = {
      MATCHMAKER: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(
          () =>
            ({
              fetch: vi.fn(async () =>
                Response.json({
                  matches: [{ code: 'LIVE1', scenario: 'duel', startedAt: 1 }],
                }),
              ),
            }) as unknown as DurableObjectStub,
        ),
      },
    } as unknown as Env;

    const okRes = await handleLiveMatchesList(okEnv);
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toEqual({
      matches: [{ code: 'LIVE1', scenario: 'duel', startedAt: 1 }],
    });

    const failEnv = {
      MATCHMAKER: {
        idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
        get: vi.fn(
          () =>
            ({
              fetch: vi.fn(async () => {
                throw new Error('DO down');
              }),
            }) as unknown as DurableObjectStub,
        ),
      },
    } as unknown as Env;

    const failRes = await handleLiveMatchesList(failEnv);
    expect(failRes.status).toBe(200);
    await expect(failRes.json()).resolves.toEqual({ matches: [] });
  });

  it('returns 409 player_already_active instead of another waiter ticket if caller becomes active mid-enqueue', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    // Player A enqueues and waits.
    const waiterRes = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: { playerKey: 'player_waiter_1', username: 'Waiter' },
        }),
      }),
    );
    expect(waiterRes.status).toBe(200);
    const waiterPayload = (await waiterRes.json()) as {
      status: string;
      ticket: string;
    };
    expect(waiterPayload.status).toBe('queued');

    // Simulate the race where Player B passes the initial upfront check, then
    // becomes active in a live match before matchEntries() inspects them.
    const findActiveSpy = vi.spyOn(
      matchmaker as unknown as {
        findActiveMatchForPlayer: (
          playerKey: string,
        ) => Promise<{ code: string; scenario: string } | null>;
      },
      'findActiveMatchForPlayer',
    );
    let bChecks = 0;
    findActiveSpy.mockImplementation(async (playerKey: string) => {
      if (playerKey === 'player_racer_2') {
        bChecks += 1;
        return bChecks === 1 ? null : { code: 'RACE1', scenario: 'duel' };
      }
      return null;
    });

    const racerRes = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: { playerKey: 'player_racer_2', username: 'Racer' },
        }),
      }),
    );

    expect(racerRes.status).toBe(409);
    const racerBody = (await racerRes.json()) as Record<string, unknown>;
    expect(racerBody).toMatchObject({
      ok: false,
      error: 'player_already_active',
      hint: expect.stringContaining('RACE1'),
    });
    // Must NEVER return Waiter's ticket!
    expect(racerBody.ticket).toBeUndefined();
    expect(initFetch).not.toHaveBeenCalled();

    // Waiter must still be safely queued.
    const waiterStatus = await matchmaker.fetch(
      new Request(`https://matchmaker.internal/ticket/${waiterPayload.ticket}`),
    );
    expect(waiterStatus.status).toBe(200);
    await expect(waiterStatus.json()).resolves.toMatchObject({
      status: 'queued',
      ticket: waiterPayload.ticket,
    });
  });

  it('prunes stale active waiters and keeps scanning to match with the next eligible waiter', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { matchmaker, initFetch } = createMatchmaker();

    // Queue Player A, then register Player A as active in a live match
    // (simulating stale queue entry). Queue Player C in a different rendezvous
    // first? No — if Player A is already queued, wait: enqueue Player A first,
    // then mark A active, then enqueue Player C (A gets pruned when C arrives?
    // To test A + C BOTH sitting in queue ahead of B, seed queue with A and C
    // via two distinct scenarios or register A active AFTER A & C are in queue).
    const resA = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: { playerKey: 'player_stale_a', username: 'Stale A' },
        }),
      }),
    );
    expect(resA.status).toBe(200);

    // Seed a second waiter C directly behind stale waiter A so both are queued
    // in the same scenario when B arrives.
    const storageQueue =
      (await (
        matchmaker as unknown as {
          readQueue: () => Promise<Array<Record<string, unknown>>>;
        }
      ).readQueue()) ?? [];
    storageQueue.push({
      ticket: 'TICKETC123456',
      scenario: 'duel',
      rendezvousCode: null,
      agentSandbox: false,
      player: { playerKey: 'player_valid_c', username: 'Valid C' },
      queuedAt: 1_000,
      lastSeenAt: 1_000,
      status: 'queued',
    });
    await (
      matchmaker as unknown as {
        writeQueue: (entries: Array<Record<string, unknown>>) => Promise<void>;
      }
    ).writeQueue(storageQueue);

    // Register Player A as active in a live match.
    await matchmaker.fetch(
      new Request('https://matchmaker.internal/live/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'LIVEA',
          scenario: 'duel',
          startedAt: 1_000,
          playerKeys: ['player_stale_a', 'someone_else'],
        }),
      }),
    );

    // Player B enqueues: matchEntries hits stale Player A first, prunes A,
    // and MUST keep scanning to match Player B with Valid C immediately!
    const resB = await matchmaker.fetch(
      new Request('https://matchmaker.internal/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          player: { playerKey: 'player_fresh_b', username: 'Fresh B' },
        }),
      }),
    );
    expect(resB.status).toBe(200);
    const payloadB = (await resB.json()) as {
      status: string;
      code?: string;
      ticket: string;
    };
    expect(payloadB.status).toBe('matched');
    expect(payloadB.code).toBeDefined();
    expect(initFetch).toHaveBeenCalledTimes(1);

    // Confirm Player C got matched in the same room and stale Player A was pruned.
    const statusC = await matchmaker.fetch(
      new Request('https://matchmaker.internal/ticket/TICKETC123456'),
    );
    expect(statusC.status).toBe(200);
    await expect(statusC.json()).resolves.toMatchObject({
      status: 'matched',
      code: payloadB.code,
    });
  });
});
