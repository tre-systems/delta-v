// End-to-end smoke test for the hosted Stateless MCP endpoint (`POST /mcp`).
// Pairs two sandbox seats via `agentSandbox: true` + a shared `rendezvousCode`
// and plays recommended legal actions until gameOver.
//
// Usage:
//   npm run mcp:sandbox-smoke -- [--server http://127.0.0.1:8787] [--scenario duel] [--max-turns 40]

const parseArgs = () => {
  const args = process.argv.slice(2);
  let server = process.env.SERVER_URL ?? 'https://delta-v.tre.systems';
  let scenario = 'duel';
  let maxTurns = 40;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--server' && args[i + 1]) server = args[++i];
    else if (args[i] === '--scenario' && args[i + 1]) scenario = args[++i];
    else if (args[i] === '--max-turns' && args[i + 1]) {
      maxTurns = Number(args[++i]);
    }
  }
  return { server: server.replace(/\/+$/, ''), scenario, maxTurns };
};

interface RpcResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ text?: string }>;
}

const createClient = async (server: string, playerKey: string) => {
  const tokenRes = await fetch(`${server}/api/agent-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playerKey }),
  });
  if (!tokenRes.ok) {
    throw new Error(
      `agent-token failed (${tokenRes.status}): ${await tokenRes.text()}`,
    );
  }
  const { token } = (await tokenRes.json()) as { token: string };
  let rpcId = 0;

  const callTool = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(`${server}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
          'MCP-Protocol-Version': '2026-07-28',
          'MCP-Method': 'tools/call',
          'MCP-Name': name,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++rpcId,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': {
                name: 'delta-v-sandbox-smoke',
                version: '1.0',
              },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
      if (res.status === 429 && attempt < 3) {
        const retrySec = Number(res.headers.get('Retry-After') ?? '5');
        const delayMs = Math.min(Math.max(retrySec, 1), 65) * 1000;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      if (!res.ok) {
        throw new Error(`MCP ${name} HTTP ${res.status}: ${await res.text()}`);
      }
      const payload = (await res.json()) as {
        error?: { message?: string };
        result?: RpcResult;
      };
      if (payload.error) {
        throw new Error(`MCP ${name} RPC error: ${payload.error.message}`);
      }
      const result = payload.result ?? {};
      if (result.isError) {
        throw new Error(
          `MCP ${name} tool error: ${result.content?.[0]?.text ?? JSON.stringify(result)}`,
        );
      }
      return result.structuredContent ?? {};
    }
    throw new Error(`MCP ${name} exhausted retries after HTTP 429`);
  };

  return { callTool };
};

const playSeat = async (
  label: string,
  client: Awaited<ReturnType<typeof createClient>>,
  scenario: string,
  rendezvousCode: string,
  maxTurns: number,
): Promise<{ turns: number; outcome: unknown }> => {
  const matched = await client.callTool('delta_v_quick_match', {
    scenario,
    username: label,
    agentSandbox: true,
    rendezvousCode,
  });
  const matchToken = String(matched.matchToken ?? '');
  if (!matchToken) {
    throw new Error(
      `${label}: missing matchToken (${JSON.stringify(matched)})`,
    );
  }

  let turns = 0;
  let outcome: unknown = null;
  try {
    while (turns < maxTurns) {
      const obs = await client.callTool('delta_v_wait_for_turn', {
        matchToken,
        timeoutMs: 25_000,
      });
      const state = (obs.state ?? {}) as { phase?: string; outcome?: unknown };
      if (obs.gameOver === true || state.phase === 'gameOver') {
        outcome = state.outcome ?? null;
        break;
      }
      if (obs.actionable !== true) continue;
      const candidates = (obs.candidates ?? []) as Array<
        Record<string, unknown>
      >;
      const rec =
        typeof obs.recommendedIndex === 'number' ? obs.recommendedIndex : 0;
      const action = candidates[rec] ?? candidates[0];
      if (!action) break;
      await client.callTool('delta_v_send_action', {
        matchToken,
        action,
        waitForResult: true,
      });
      turns++;
    }
  } finally {
    await client
      .callTool('delta_v_close_session', { matchToken })
      .catch(() => {});
  }
  return { turns, outcome };
};

const main = async () => {
  const { server, scenario, maxTurns } = parseArgs();
  const suffix = Math.random().toString(36).slice(2, 8);
  const rendezvousCode = `smk${suffix}`;
  const [alpha, beta] = await Promise.all([
    createClient(server, `agent_smoke_a_${suffix}`),
    createClient(server, `agent_smoke_b_${suffix}`),
  ]);
  const [resA, resB] = await Promise.all([
    playSeat('SmokeAlpha', alpha, scenario, rendezvousCode, maxTurns),
    playSeat('SmokeBeta', beta, scenario, rendezvousCode, maxTurns),
  ]);
  console.log(
    JSON.stringify({ server, scenario, rendezvousCode, resA, resB }, null, 2),
  );
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
