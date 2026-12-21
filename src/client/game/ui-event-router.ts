import type { AIDifficulty } from '../../shared/ai';
import type { PlayerId } from '../../shared/types/domain';
import type { UIEvent } from '../ui/events';
import type { GameCommand } from './commands';

export type UIEventPlan =
  | { kind: 'quickMatch' }
  | { kind: 'cancelQuickMatch' }
  | { kind: 'acceptOfficialBotMatch' }
  | { kind: 'createGame'; scenario: string }
  | {
      kind: 'startSinglePlayer';
      scenario: string;
      difficulty: AIDifficulty;
      training?: true;
      playerSide?: PlayerId | null;
    }
  | { kind: 'resumeLocalGame' }
  | { kind: 'discardLocalGame' }
  | { kind: 'joinGame'; code: string; playerToken: string | null }
  | { kind: 'command'; command: GameCommand }
  | { kind: 'selectReplayMatch'; direction: 'prev' | 'next' }
  | { kind: 'toggleReplay' }
  | { kind: 'returnReplayToSummary' }
  | { kind: 'exitReplay' }
  | { kind: 'replayPlayPause' }
  | { kind: 'replayNav'; direction: 'start' | 'prev' | 'next' | 'end' }
  | { kind: 'replayCycleSpeed' }
  | { kind: 'sendChat'; text: string }
  | { kind: 'trackOnly'; event: 'scenario_browsed' };

export const resolveUIEventPlan = (event: UIEvent): UIEventPlan => {
  switch (event.type) {
    case 'browseScenarios':
      return { kind: 'trackOnly', event: 'scenario_browsed' };
    case 'quickMatch':
      return { kind: 'quickMatch' };
    case 'cancelQuickMatch':
      return { kind: 'cancelQuickMatch' };
    case 'acceptOfficialBotMatch':
      return { kind: 'acceptOfficialBotMatch' };
    case 'selectScenario':
      return { kind: 'createGame', scenario: event.scenario };
    case 'startSinglePlayer':
      return {
        kind: 'startSinglePlayer',
        scenario: event.scenario,
        difficulty: event.difficulty,
        ...(event.training ? { training: true as const } : {}),
        ...(event.playerSide !== undefined
          ? { playerSide: event.playerSide }
          : {}),
      };
    case 'resumeLocalGame':
      return { kind: 'resumeLocalGame' };
    case 'discardLocalGame':
      return { kind: 'discardLocalGame' };
    case 'join':
      return {
        kind: 'joinGame',
        code: event.code,
        playerToken: event.playerToken ?? null,
      };
    case 'undo':
      return { kind: 'command', command: { type: 'undoBurn' } };
    case 'skipShip':
      return { kind: 'command', command: { type: 'skipShipBurn' } };
    case 'confirm':
      return { kind: 'command', command: { type: 'confirmOrders' } };
    case 'landFromOrbit':
      return { kind: 'command', command: { type: 'landFromOrbit' } };
    case 'toggleOverload':
      return { kind: 'command', command: { type: 'toggleOverload' } };
    case 'selectFleet':
      return { kind: 'command', command: { type: 'selectFleet' } };
    case 'launchOrdnance':
      return {
        kind: 'command',
        command: {
          type: 'launchOrdnance',
          ordType: event.ordType,
        },
      };
    case 'emplaceBase':
      return { kind: 'command', command: { type: 'emplaceBase' } };
    case 'skipOrdnance':
      return { kind: 'command', command: { type: 'skipOrdnance' } };
    case 'skipOrdnanceShip':
      return { kind: 'command', command: { type: 'skipOrdnanceShip' } };
    case 'attack':
      return { kind: 'command', command: { type: 'confirmSingleAttack' } };
    case 'skipCombat':
      return { kind: 'command', command: { type: 'endCombat' } };
    case 'skipLogistics':
      return { kind: 'command', command: { type: 'skipLogistics' } };
    case 'confirmTransfers':
      return { kind: 'command', command: { type: 'confirmTransfers' } };
    case 'fleetReady':
      return {
        kind: 'command',
        command: {
          type: 'fleetReady',
          purchases: event.purchases,
        },
      };
    case 'rematch':
      return { kind: 'command', command: { type: 'requestRematch' } };
    case 'replayMatchPrev':
      return { kind: 'selectReplayMatch', direction: 'prev' };
    case 'replayMatchNext':
      return { kind: 'selectReplayMatch', direction: 'next' };
    case 'toggleReplay':
      return { kind: 'toggleReplay' };
    case 'returnReplayToSummary':
      return { kind: 'returnReplayToSummary' };
    case 'exitReplay':
      return { kind: 'exitReplay' };
    case 'replayPlayPause':
      return { kind: 'replayPlayPause' };
    case 'replayStart':
      return { kind: 'replayNav', direction: 'start' };
    case 'replayPrev':
      return { kind: 'replayNav', direction: 'prev' };
    case 'replayNext':
      return { kind: 'replayNav', direction: 'next' };
    case 'replayEnd':
      return { kind: 'replayNav', direction: 'end' };
    case 'replayCycleSpeed':
      return { kind: 'replayCycleSpeed' };
    case 'exit':
      return { kind: 'command', command: { type: 'exitToMenu' } };
    case 'selectShip':
      return {
        kind: 'command',
        command: {
          type: 'selectShip',
          shipId: event.shipId,
        },
      };
    case 'chat':
      return { kind: 'sendChat', text: event.text };
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
};
