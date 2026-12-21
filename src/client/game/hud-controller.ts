import { SHIP_STATS } from '../../shared/constants';
import {
  type HexCoord,
  hexEqual,
  hexVecLength,
  pixelToHex,
} from '../../shared/hex';
import { computeCourse } from '../../shared/movement';
import type {
  GameState,
  PlayerId,
  Ship,
  SolarSystemMap,
} from '../../shared/types/domain';
import { isMuted } from '../audio';
import { hide, setTrustedHTML, show } from '../dom';
import type { Renderer } from '../renderer/renderer';
import { HEX_SIZE } from '../renderer/renderer';
import { formatCapacity } from '../ui/formatters';
import type { HUDInput } from '../ui/hud';
import type { UIManager } from '../ui/ui';
import { deriveHudViewModel } from './hud-view-model';
import { getObjectiveBearingScreenDegrees } from './navigation';
import type { ClientState } from './phase';
import type { HudPlanningSnapshot } from './planning';
import { getScenarioBriefingLines, getSelectedShip } from './selection';
import type { HudViewModel } from './types';

const TOOLTIP_HIDDEN_STATES = new Set<ClientState>([
  'menu',
  'connecting',
  'waitingForOpponent',
  'playing_movementAnim',
  'gameOver',
]);

export const getTooltipShip = (
  state: GameState | null,
  clientState: ClientState,
  playerId: PlayerId,
  hoverHex: HexCoord,
): Ship | null => {
  if (!state || TOOLTIP_HIDDEN_STATES.has(clientState)) {
    return null;
  }

  return (
    state.ships.find((ship) => {
      if (ship.lifecycle === 'destroyed') return false;
      if (ship.owner !== playerId && !ship.detected) return false;
      return hexEqual(ship.position, hoverHex);
    }) ?? null
  );
};

export const buildShipTooltipHtml = (
  _state: GameState,
  ship: Ship,
  playerId: PlayerId,
  _map: SolarSystemMap,
): string => {
  const stats = SHIP_STATS[ship.type];
  const name = stats?.name ?? ship.type;
  const isEnemy = ship.owner !== playerId;
  const nameClass = isEnemy ? 'tt-enemy' : 'tt-name';
  const speed = hexVecLength(ship.velocity);

  const combat = stats
    ? `${stats.combat}${stats.defensiveOnly ? 'D' : ''}`
    : '?';

  const parts = [
    `<div class="${nameClass}">${name}</div>`,
    `<div class="tt-stat">Combat: ${combat}</div>`,
    `<div class="tt-stat">Speed: ${speed.toFixed(1)}</div>`,
  ];

  if (!isEnemy) {
    parts.push(
      `<div class="tt-stat">Fuel: ${formatCapacity(ship.fuel)}/${stats ? formatCapacity(stats.fuel) : '?'}</div>`,
    );

    if (stats && stats.cargo > 0) {
      parts.push(
        `<div class="tt-stat">Cargo: ${formatCapacity(stats.cargo - ship.cargoUsed)}/${formatCapacity(stats.cargo)}</div>`,
      );
    }
  }

  if (ship.damage.disabledTurns > 0) {
    parts.push(
      `<div class="tt-warn">Disabled: ${ship.damage.disabledTurns}T</div>`,
    );
  }

  if (ship.lifecycle === 'landed') {
    parts.push('<div class="tt-stat">Landed</div>');
  }

  return parts.join('');
};

export const buildHudChromeInputFromViewModel = (
  hud: HudViewModel,
  crashWarning: { anyCrashed: boolean; crashBody: string | null },
  objectiveBearingDeg: number | null,
  clientState: ClientState,
): Omit<HUDInput, 'isMobile'> => ({
  turn: hud.turn,
  phase: hud.phase,
  isMyTurn: hud.isMyTurn,
  isSpectator: hud.isSpectator,
  activePlayer: hud.activePlayer,
  fuel: hud.fuel,
  maxFuel: hud.maxFuel,
  hasBurns: hud.hasBurns,
  cargoFree: hud.cargoFree,
  cargoMax: hud.cargoMax,
  objective: hud.objective,
  objectiveBearingDeg,
  emplaceBaseState: hud.emplaceBaseState,
  launchMineState: hud.launchMineState,
  launchTorpedoState: hud.launchTorpedoState,
  launchNukeState: hud.launchNukeState,
  torpedoAccelSteps: hud.torpedoAccelSteps,
  allOrdnanceShipsAcknowledged: hud.allOrdnanceShipsAcknowledged,
  queuedOrdnanceType: hud.queuedOrdnanceType,
  queuedLaunchCount: hud.queuedLaunchCount,
  speed: hud.speed,
  fuelToStop: hud.fuelToStop,
  courseSummary: hud.courseSummary,
  combatHudHint: hud.combatTargetLabel,
  combatAttackImpossible: hud.combatAttackImpossible,
  statusOverrideText:
    clientState === 'playing_movementAnim'
      ? 'Ships moving...'
      : clientState === 'playing_opponentTurn'
        ? 'Waiting for opponent...'
        : null,
  suppressActionButtons:
    clientState === 'playing_movementAnim' || clientState === 'gameOver',
  astrogationCtx: {
    selectedShipLanded: hud.selectedShipLanded,
    selectedShipDisabled: hud.selectedShipDisabled,
    selectedShipHasBurn: hud.selectedShipHasBurn,
    selectedShipInOrbit: hud.selectedShipInOrbit,
    selectedShipLandingBody: hud.selectedShipLandingBody,
    selectedShipLandingSet: hud.selectedShipLandingSet,
    allShipsAcknowledged: hud.allShipsAcknowledged,
    multipleShipsAlive: hud.multipleShipsAlive,
    hasSelection: hud.selectedId !== null,
    fleetGroupSize: hud.fleetGroupSize,
    orderableTotal: hud.orderableTotal,
    orderableOrdered: hud.orderableOrdered,
    anyCrashed: crashWarning.anyCrashed,
    crashBody: crashWarning.crashBody,
  },
});

export interface HudControllerDeps {
  getGameState: () => GameState | null;
  getPlayerId: () => PlayerId;
  getClientState: () => ClientState;
  getPlanningState: () => HudPlanningSnapshot;
  getMap: () => SolarSystemMap;
  ui: UIManager;
  renderer: Renderer;
  tooltipEl: HTMLElement;
}

export const createHudController = (deps: HudControllerDeps) => {
  const computeCrashWarning = (): {
    anyCrashed: boolean;
    crashBody: string | null;
  } => {
    const state = deps.getGameState();
    const map = deps.getMap();

    if (!state || !map) {
      return { anyCrashed: false, crashBody: null };
    }

    if (state.phase !== 'astrogation') {
      return { anyCrashed: false, crashBody: null };
    }
    const planning = deps.getPlanningState();
    for (const ship of state.ships) {
      if (ship.owner !== deps.getPlayerId() || ship.lifecycle === 'destroyed') {
        continue;
      }
      const burn = planning.burns.get(ship.id) ?? null;

      if (burn === null) continue;
      const overload = planning.overloads.get(ship.id) ?? null;
      const weakGravityChoices = planning.weakGravityChoices.get(ship.id) ?? {};
      const course = computeCourse(ship, burn, map, {
        overload,
        weakGravityChoices,
        destroyedBases: state.destroyedBases,
        land: planning.landingShips.has(ship.id),
      });

      if (course.outcome === 'crash') {
        return { anyCrashed: true, crashBody: course.crashBody };
      }
    }

    return { anyCrashed: false, crashBody: null };
  };

  const computeObjectiveBearingDeg = (): number | null => {
    const state = deps.getGameState();
    const map = deps.getMap();

    if (!state || !map) {
      return null;
    }

    const planning = deps.getPlanningState();
    const ship = getSelectedShip(
      state,
      deps.getPlayerId(),
      planning.selectedShipId,
    );

    return getObjectiveBearingScreenDegrees(
      state,
      deps.getPlayerId(),
      map,
      HEX_SIZE,
      ship,
    );
  };

  return {
    /** Derives HUD state and pushes it through `buildHudChromeInputFromViewModel` (single path to `ui.updateHUD`). */
    updateHUD: (precomputedHud?: HudViewModel) => {
      const state = deps.getGameState();

      if (!state) return;
      const hud =
        precomputedHud ??
        deriveHudViewModel(
          state,
          deps.getPlayerId(),
          deps.getPlanningState(),
          deps.getMap(),
        );

      deps.ui.updateHUD(
        buildHudChromeInputFromViewModel(
          hud,
          computeCrashWarning(),
          computeObjectiveBearingDeg(),
          deps.getClientState(),
        ),
      );
    },

    updateTooltip: (screenX: number, screenY: number) => {
      const gameState = deps.getGameState();
      const worldPos = deps.renderer.camera.screenToWorld(screenX, screenY);
      const hoverHex = pixelToHex(worldPos, HEX_SIZE);
      const ship = getTooltipShip(
        gameState,
        deps.getClientState(),
        deps.getPlayerId(),
        hoverHex,
      );

      if (!ship || !gameState) {
        hide(deps.tooltipEl);
        return;
      }
      setTrustedHTML(
        deps.tooltipEl,
        buildShipTooltipHtml(
          gameState,
          ship,
          deps.getPlayerId(),
          deps.getMap(),
        ),
      );
      show(deps.tooltipEl, 'block');
      deps.tooltipEl.style.left = `${screenX + 12}px`;
      deps.tooltipEl.style.top = `${screenY - 10}px`;
    },

    logScenarioBriefing: () => {
      const state = deps.getGameState();

      if (!state) return;
      for (const line of getScenarioBriefingLines(state, deps.getPlayerId())) {
        deps.ui.log.logText(line);
      }
    },

    updateSoundButton: () => {
      deps.ui.updateSoundButton(isMuted());
    },
  };
};

export type HudController = ReturnType<typeof createHudController>;
