import {
  isValidScenario,
  SCENARIOS,
  type ScenarioKey,
} from '../../shared/map-data';
import type { GameState, PlayerId } from '../../shared/types/domain';
import { byId, hide, listen, show, text } from '../dom';
import { getObjective } from '../game/hud-view-model';
import { createDisposalScope, effect, signal, withScope } from '../reactive';

interface AsymmetricBriefing {
  readonly seats: readonly [string, string];
}

const BRIEFING_BY_SCENARIO: Partial<Record<ScenarioKey, AsymmetricBriefing>> = {
  convoy: {
    seats: [
      "Escort the colonist liner and tanker from Mars to Venus. Land a ship carrying passengers to win — the pirates will hunt the liner the moment it leaves Mars's gravity well.",
      'Hunt the colonist convoy as it tries to break out of Mars for Venus. Destroy the liner before any colonists reach safety; the escort frigate is the only thing standing in your way.',
    ],
  },
  evacuation: {
    seats: [
      'Evacuate survivors from Ceres to Terra. The transport carries the colonists; corvette and frigate escorts must keep it alive long enough to land. The carrier is everything — lose it and the mission fails.',
      'A crowded transport is fleeing Ceres for Terra. Cut it off — destroy the carrier or kill every colonist aboard before any reach Terra.',
    ],
  },
  escape: {
    seats: [
      'Three pilgrim transports are breaking out of Terra. One carries the fugitives — keep the ★ ship hidden in the formation and fly it off the north map edge to escape. Decoy transports cannot win by escaping alone.',
      'Three transports are trying to flee Terra. One carries the fugitives. Inspect, capture, or destroy the fugitive ship before it escapes off the map edge; the other transports are decoys.',
    ],
  },
  blockade: {
    seats: [
      'Slip the packet ship past the corvette and land it on Mars. You start with a head-start velocity and carry mines and cargo, while the corvette is a warship with deeper fuel reserves and overload bursts — keep your speed up and race for Mars.',
      'A packet ship is trying to break through to Mars. Intercept it before it can land. The packet starts faster than you do, so you need to maneuver into its path or shoot through the cone.',
    ],
  },
};

export const getScenarioBriefingCopy = (
  scenario: ScenarioKey,
  playerId: PlayerId,
): string | null => {
  const briefing = BRIEFING_BY_SCENARIO[scenario];
  if (!briefing) {
    return null;
  }
  return briefing.seats[playerId] ?? null;
};

export const asymmetricBriefingScenarioKeysForTest =
  (): readonly ScenarioKey[] =>
    Object.keys(BRIEFING_BY_SCENARIO) as ScenarioKey[];

export interface ScenarioBriefingView {
  show: (
    state: GameState,
    playerId: PlayerId,
    copyOverride?: ScenarioBriefingCopyOverride,
    onDismiss?: () => void,
  ) => void;
  hide: () => void;
  dispose: () => void;
}

export interface ScenarioBriefingCopyOverride {
  title: string;
  description: string;
}

export const createScenarioBriefingView = (): ScenarioBriefingView => {
  const scope = createDisposalScope();
  const briefingEl = byId('scenarioBriefing');
  const titleEl = byId('scenarioBriefingTitle');
  const descriptionEl = byId('scenarioBriefingDescription');
  const objectiveEl = byId('scenarioBriefingObjective');
  const startBtn = byId<HTMLButtonElement>('scenarioBriefingStartBtn');
  const visibleSignal = signal(false);
  const backgroundIds = [
    'gameCanvas',
    'hudBoardSummary',
    'hud',
    'shipList',
    'gameLog',
    'logLatestBar',
    'tutorialTip',
    'phaseAlert',
  ] as const;
  let returnFocusEl: HTMLElement | null = null;
  let pendingOnDismiss: (() => void) | null = null;

  const setBackgroundInert = (inert: boolean): void => {
    for (const id of backgroundIds) {
      document.getElementById(id)?.toggleAttribute('inert', inert);
    }
  };

  const closeInternal = (runOnDismiss: boolean): void => {
    const callback = runOnDismiss ? pendingOnDismiss : null;
    pendingOnDismiss = null;
    visibleSignal.value = false;
    setBackgroundInert(false);
    const restoreTarget = returnFocusEl;
    returnFocusEl = null;
    if (restoreTarget && document.contains(restoreTarget)) {
      queueMicrotask(() => restoreTarget.focus({ preventScroll: true }));
    }
    callback?.();
  };

  const dismiss = (): void => closeInternal(true);
  const hideBriefing = (): void => closeInternal(false);

  withScope(scope, () => {
    effect(() => {
      if (visibleSignal.value) {
        show(briefingEl, 'flex');
        document.body.classList.add('scenario-briefing-active');
        queueMicrotask(() => startBtn.focus({ preventScroll: true }));
      } else {
        hide(briefingEl);
        document.body.classList.remove('scenario-briefing-active');
      }
    });

    listen(startBtn, 'click', dismiss);
    listen(briefingEl, 'click', (event) => {
      if (event.target === briefingEl) {
        dismiss();
      }
    });
    listen(briefingEl, 'keydown', (event) => {
      const keyEvent = event as KeyboardEvent;
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault();
        dismiss();
        return;
      }
      if (keyEvent.key === 'Tab') {
        keyEvent.preventDefault();
        startBtn.focus({ preventScroll: true });
      }
    });
  });

  return {
    show: (state, playerId, copyOverride, onDismiss) => {
      pendingOnDismiss = onDismiss ?? null;
      const scenarioKey = isValidScenario(state.scenario)
        ? state.scenario
        : null;
      const scenario = scenarioKey ? SCENARIOS[scenarioKey] : null;
      text(titleEl, copyOverride?.title ?? scenario?.name ?? state.scenario);
      // Asymmetric scenarios (Convoy, Lunar Evacuation, Escape,
      // Blockade Runner) carry per-seat briefing narration so the
      // pirate / interceptor seat doesn't read the escort-side story.
      // Symmetric scenarios fall through to the shared
      // `scenario.description`. See scenario-briefing-copy.ts.
      const seatCopy =
        scenarioKey && playerId >= 0
          ? getScenarioBriefingCopy(scenarioKey, playerId)
          : null;
      text(
        descriptionEl,
        copyOverride?.description ??
          seatCopy ??
          scenario?.description ??
          'Complete the objective before the enemy.',
      );
      text(objectiveEl, getObjective(state, playerId));
      returnFocusEl = document.activeElement as HTMLElement | null;
      setBackgroundInert(true);
      visibleSignal.value = true;
    },
    hide: hideBriefing,
    dispose: () => {
      pendingOnDismiss = null;
      setBackgroundInert(false);
      document.body.classList.remove('scenario-briefing-active');
      scope.dispose();
    },
  };
};
