import { insertServerEvent } from '../reporting';

const MAX_ENGINE_ERROR_FIELD_LENGTH = 1024;

export const isDurableObjectCodeUpdateError = (error: unknown): boolean => {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  return /durable object.*code (has been|was) updated/i.test(message);
};

interface TelemetryDeps {
  db: D1Database | undefined;
  waitUntil: (promise: Promise<unknown>) => void;
}

export const sanitizeEngineErrorField = (
  value: unknown,
): string | undefined => {
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  if (text.length <= MAX_ENGINE_ERROR_FIELD_LENGTH) return text;
  return `${text.slice(0, MAX_ENGINE_ERROR_FIELD_LENGTH)}...`;
};

export const reportGameDoEngineError = (
  deps: TelemetryDeps,
  code: string,
  phase: string,
  turn: number,
  err: unknown,
): void => {
  insertServerEvent(deps.db, deps.waitUntil, 'engine_error', {
    code,
    phase,
    turn,
    message: sanitizeEngineErrorField(err instanceof Error ? err.message : err),
    stack: sanitizeEngineErrorField(
      err instanceof Error ? err.stack : undefined,
    ),
  });
};

export const reportSideChannelFailure = (
  deps: TelemetryDeps,
  event:
    | 'live_registry_register_failed'
    | 'live_registry_deregister_failed'
    | 'mcp_observation_timeout'
    | 'matchmaker_pairing_split'
    | 'game_do_code_update_evicted',
  props: Record<string, unknown>,
): void => {
  console.error(`[${event}]`, props);
  insertServerEvent(deps.db, deps.waitUntil, event, props);
};

export const reportLifecycleEvent = (
  deps: TelemetryDeps,
  event:
    | 'game_started'
    | 'game_ended'
    | 'agent_autoplay_fired'
    | 'disconnect_grace_started'
    | 'disconnect_grace_expired'
    | 'disconnect_grace_resolved'
    | 'turn_timeout_fired'
    | 'matchmaker_paired'
    | 'mcp_action_accepted'
    | 'mcp_action_failed'
    | 'mcp_action_pending'
    | 'mcp_action_rejected'
    | 'mcp_action_validated'
    | 'rating_applied'
    | 'rating_skipped'
    | 'rating_failed',
  props: Record<string, unknown>,
): void => {
  console.log(`[${event}]`, props);
  insertServerEvent(deps.db, deps.waitUntil, event, props);
};

export const reportGameAbandoned = (
  deps: TelemetryDeps,
  props: {
    gameId: string;
    turn: number;
    phase: string;
    reason: string;
    scenario: string;
  },
): void => {
  insertServerEvent(deps.db, deps.waitUntil, 'game_abandoned', props);
};
