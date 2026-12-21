import type { AIDifficulty } from '../../shared/ai';
import type {
  FleetPurchase,
  OrdnanceType,
  PlayerId,
} from '../../shared/types/domain';
import { byId, listen } from '../dom';
import type { Dispose } from '../reactive';

export type { AIDifficulty } from '../../shared/ai';

export type UIEvent =
  // Menu / lobby
  | { type: 'browseScenarios' }
  | { type: 'quickMatch' }
  | { type: 'cancelQuickMatch' }
  | { type: 'acceptOfficialBotMatch' }
  | { type: 'selectScenario'; scenario: string }
  | {
      type: 'startSinglePlayer';
      scenario: string;
      difficulty: AIDifficulty;
      /** Replays the guided first-flight tutorial for this local match. */
      training?: true;
      /** Optional side override for asymmetric single-player scenarios. */
      playerSide?: PlayerId | null;
    }
  | { type: 'resumeLocalGame' }
  | { type: 'discardLocalGame' }
  | { type: 'join'; code: string; playerToken?: string | null }
  // In-game actions
  | { type: 'undo' }
  | { type: 'skipShip' }
  | { type: 'confirm' }
  | { type: 'landFromOrbit' }
  | { type: 'toggleOverload' }
  | { type: 'selectFleet' }
  | { type: 'launchOrdnance'; ordType: OrdnanceType }
  | { type: 'emplaceBase' }
  | { type: 'skipOrdnance' }
  | { type: 'skipOrdnanceShip' }
  | { type: 'attack' }
  | { type: 'skipCombat' }
  | { type: 'skipLogistics' }
  | { type: 'confirmTransfers' }
  | { type: 'fleetReady'; purchases: FleetPurchase[] }
  | { type: 'rematch' }
  | { type: 'replayMatchPrev' }
  | { type: 'replayMatchNext' }
  | { type: 'toggleReplay' }
  | { type: 'replayPlayPause' }
  | { type: 'replayStart' }
  | { type: 'replayPrev' }
  | { type: 'replayNext' }
  | { type: 'replayEnd' }
  | { type: 'replayCycleSpeed' }
  | { type: 'returnReplayToSummary' }
  | { type: 'exitReplay' }
  | { type: 'exit' }
  | { type: 'selectShip'; shipId: string }
  | { type: 'chat'; text: string };

export interface UIButtonEventBinding {
  id: string;
  event: UIEvent;
}

export const ACTION_BUTTON_BINDINGS = [
  { id: 'undoBtn', event: { type: 'undo' } },
  { id: 'skipShipBtn', event: { type: 'skipShip' } },
  { id: 'confirmBtn', event: { type: 'confirm' } },
  { id: 'landFromOrbitBtn', event: { type: 'landFromOrbit' } },
  { id: 'overloadBtn', event: { type: 'toggleOverload' } },
  { id: 'selectFleetBtn', event: { type: 'selectFleet' } },
  {
    id: 'launchMineBtn',
    event: { type: 'launchOrdnance', ordType: 'mine' },
  },
  {
    id: 'launchTorpedoBtn',
    event: { type: 'launchOrdnance', ordType: 'torpedo' },
  },
  {
    id: 'launchNukeBtn',
    event: { type: 'launchOrdnance', ordType: 'nuke' },
  },
  { id: 'emplaceBaseBtn', event: { type: 'emplaceBase' } },
  { id: 'nextOrdnanceBtn', event: { type: 'skipOrdnanceShip' } },
  { id: 'attackBtn', event: { type: 'attack' } },
  { id: 'fireBtn', event: { type: 'skipCombat' } },
  { id: 'skipLogisticsBtn', event: { type: 'skipLogistics' } },
  { id: 'confirmTransfersBtn', event: { type: 'confirmTransfers' } },
] as const satisfies readonly UIButtonEventBinding[];

export const STATIC_BUTTON_BINDINGS = [
  ...ACTION_BUTTON_BINDINGS,
  { id: 'rematchBtn', event: { type: 'rematch' } },
  { id: 'replayMatchPrevBtn', event: { type: 'replayMatchPrev' } },
  { id: 'replayMatchNextBtn', event: { type: 'replayMatchNext' } },
  { id: 'replayToggleBtn', event: { type: 'toggleReplay' } },
  { id: 'replayBarStartBtn', event: { type: 'replayStart' } },
  { id: 'replayBarPrevBtn', event: { type: 'replayPrev' } },
  { id: 'replayBarPlayBtn', event: { type: 'replayPlayPause' } },
  { id: 'replayBarNextBtn', event: { type: 'replayNext' } },
  { id: 'replayBarEndBtn', event: { type: 'replayEnd' } },
  { id: 'replayBarSpeedBtn', event: { type: 'replayCycleSpeed' } },
  { id: 'exitBtn', event: { type: 'exit' } },
  { id: 'exitGameBtn', event: { type: 'exit' } },
] as const satisfies readonly UIButtonEventBinding[];

export const ACTION_BUTTON_IDS = ACTION_BUTTON_BINDINGS.map(({ id }) => id);

export const bindStaticButtonEvents = (
  emit: (event: UIEvent) => void,
  trackDispose: (dispose: Dispose) => void,
): void => {
  for (const binding of STATIC_BUTTON_BINDINGS) {
    trackDispose(
      listen(byId(binding.id), 'click', () => {
        emit(binding.event);
      }),
    );
  }
  const replayBarSummaryBtn = document.getElementById('replayBarSummaryBtn');
  if (replayBarSummaryBtn) {
    trackDispose(
      listen(replayBarSummaryBtn, 'click', () => {
        emit({ type: 'returnReplayToSummary' });
      }),
    );
  }
};
