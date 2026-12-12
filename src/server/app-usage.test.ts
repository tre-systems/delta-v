import { expect, it, vi } from 'vitest';
import { recordClientAction, recordMatchAction } from './app-usage';

it('separates local games from room events and drops payload details', () => {
  const writeDataPoint = vi.fn();
  const sink = { writeDataPoint } as unknown as AnalyticsEngineDataset;
  recordClientAction(sink, { event: 'ai_game_started', anonId: 'private' });
  recordClientAction(sink, { event: 'game_over', mode: 'local' });
  recordClientAction(sink, { event: 'game_over', mode: 'multiplayer' });
  recordClientAction(sink, { event: 'online_game_started' });
  recordMatchAction(sink, 'online_game_started', true);
  recordMatchAction(sink, 'online_game_started', false);
  expect(writeDataPoint.mock.calls).toEqual(
    ['ai_game_started', 'ai_game_ended', 'online_game_started'].map((event) => [
      { indexes: ['delta-v'], blobs: [event], doubles: [1] },
    ]),
  );
  writeDataPoint.mockImplementation(() => {
    throw new Error('offline');
  });
  expect(() =>
    recordClientAction(sink, { event: 'tutorial_started' }),
  ).not.toThrow();
});
