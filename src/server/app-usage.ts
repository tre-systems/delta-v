const clientActions = new Set([
  'tutorial_started',
  'tutorial_completed',
  'ai_game_started',
  'first_turn_completed',
  'match_replay_opened',
]);

const count = (dataset: AnalyticsEngineDataset | undefined, event: string) => {
  try {
    dataset?.writeDataPoint({
      indexes: ['delta-v'],
      blobs: [event],
      doubles: [1],
    });
  } catch {
    // Optional counters must not interrupt a game or reporting.
  }
};

export const recordClientAction = (
  dataset: AnalyticsEngineDataset | undefined,
  { event, mode }: Record<string, unknown>,
) => {
  if (typeof event === 'string' && clientActions.has(event))
    count(dataset, event);
  if (event === 'game_over' && mode === 'local')
    count(dataset, 'ai_game_ended');
};

// Online lifecycle is authoritative at the room, not one event per seat.
export const recordMatchAction = (
  dataset: AnalyticsEngineDataset | undefined,
  event: 'online_game_started' | 'online_game_ended',
  sandbox: boolean | undefined,
) => {
  if (!sandbox) count(dataset, event);
};
