import { CODE_LENGTH, SHIP_STATS } from '../../shared/constants';
import { getOrderableShipsForPlayer } from '../../shared/engine/util';
import { hexKey } from '../../shared/hex';
import { normalizePlayerToken, normalizeRoomCode } from '../../shared/ids';
import { computeCourse } from '../../shared/movement';
import type { SolarSystemMap } from '../../shared/types/domain';
import { initAudio, isMuted, setMuted } from '../audio';
import { byId, hide } from '../dom';
import {
  bindGameClientBrowserEvents,
  bindServiceWorkerControllerReload,
} from '../game-client-browser';
import type { InputHandler } from '../input';
import { TOAST } from '../messages';
import type { Renderer } from '../renderer/renderer';
import type { UIEvent } from '../ui/events';
import type { UIManager } from '../ui/ui';
import type { KeyboardAction } from './keyboard';
import { deriveKeyboardAction } from './keyboard';
import { getOrdnanceActionableShipIds } from './ordnance';
import type { ClientState } from './phase';
import type { KeyboardPlanningSnapshot } from './planning';
import { buildGameRoute } from './session-links';
import type { ClientSession } from './session-model';

type BrowserToastType = 'error' | 'info' | 'success';
type GamepadShortcutControl =
  | 'confirm'
  | 'cancel'
  | 'previousShip'
  | 'nextShip'
  | 'previousTarget'
  | 'nextTarget'
  | 'previousAttacker'
  | 'nextAttacker'
  | 'toggleLog'
  | 'focusNearestEnemy'
  | 'focusOwnFleet'
  | 'toggleHelp'
  | 'toggleMute';

// Deps for wiring browser-level events (keyboard, sound, tooltip, online/offline)
type BrowserBindingDeps = {
  canvas: HTMLCanvasElement;
  helpCloseBtn: HTMLElement;
  helpBtn: HTMLElement;
  soundBtn: HTMLElement;
  tooltipEl: HTMLElement;
  getState: () => ClientState;
  getMap: () => SolarSystemMap;
  hasGameState: () => boolean;
  getGameState: () => import('../../shared/types/domain').GameState | null;
  getPlanningState: () => KeyboardPlanningSnapshot;
  updateTooltip: (x: number, y: number) => void;
  onKeyboardAction: (action: KeyboardAction) => void;
  onToggleHelp: () => void;
  onUpdateSoundButton: () => void;
  showToast: (message: string, type: BrowserToastType) => void;
};

const deriveSelectedShipWeakGravityToggleChoices = (
  gameState: ReturnType<BrowserBindingDeps['getGameState']>,
  map: ReturnType<BrowserBindingDeps['getMap']>,
  planning: KeyboardPlanningSnapshot,
): Record<string, boolean> | null => {
  const selectedShip =
    gameState?.ships.find((ship) => ship.id === planning.selectedShipId) ??
    null;

  if (!selectedShip) return null;

  const burn = planning.burns.get(selectedShip.id) ?? null;

  if (burn === null || selectedShip.damage.disabledTurns > 0) {
    return null;
  }

  const weakGravityChoices =
    planning.weakGravityChoices.get(selectedShip.id) ?? {};
  const course = computeCourse(selectedShip, burn, map, {
    overload: planning.overloads.get(selectedShip.id) ?? null,
    weakGravityChoices,
    destroyedBases: gameState?.destroyedBases ?? [],
  });

  const weakEffects = course.enteredGravityEffects.filter(
    (gravityEffect) => gravityEffect.strength === 'weak',
  );

  if (weakEffects.length !== 1) {
    return null;
  }

  const key = hexKey(weakEffects[0].hex);

  return {
    ...weakGravityChoices,
    [key]: !weakGravityChoices[key],
  };
};

const buildKeyboardShortcutContext = (
  deps: Pick<
    BrowserBindingDeps,
    'getState' | 'getMap' | 'hasGameState' | 'getGameState' | 'getPlanningState'
  >,
  typingInInput: boolean,
): Parameters<typeof deriveKeyboardAction>[0] => {
  const planning = deps.getPlanningState();
  const gameState = deps.getGameState();
  const map = deps.getMap();
  const selectedShip =
    gameState?.ships.find((ship) => ship.id === planning.selectedShipId) ??
    null;
  const burn = selectedShip
    ? (planning.burns.get(selectedShip.id) ?? null)
    : null;

  return {
    state: deps.getState(),
    hasGameState: deps.hasGameState(),
    typingInInput,
    selectedShipId: planning.selectedShipId,
    selectedShipCanOverload:
      selectedShip !== null &&
      burn !== null &&
      Boolean(SHIP_STATS[selectedShip.type]?.canOverload) &&
      selectedShip.fuel >= 2 &&
      !selectedShip.overloadUsed &&
      selectedShip.damage.disabledTurns === 0,
    selectedShipBurnDirection: burn,
    selectedShipOverloadDirection: selectedShip
      ? (planning.overloads.get(selectedShip.id) ?? null)
      : null,
    selectedShipWeakGravityChoices:
      gameState && map
        ? deriveSelectedShipWeakGravityToggleChoices(gameState, map, planning)
        : null,
    combatTargetId: planning.combatTargetId,
    torpedoAccelActive: planning.torpedoAccel !== null,
    torpedoAccelDirection: planning.torpedoAccel,
    torpedoAccelSteps: planning.torpedoAccelSteps,
    allShipsAcknowledged: gameState
      ? getOrderableShipsForPlayer(gameState, gameState.activePlayer).every(
          (ship) =>
            ship.damage.disabledTurns > 0 ||
            planning.acknowledgedShips.has(ship.id),
        )
      : false,
    allOrdnanceShipsAcknowledged: gameState
      ? getOrdnanceActionableShipIds(
          gameState,
          gameState.activePlayer,
          map,
        ).every((shipId) => planning.acknowledgedOrdnanceShips.has(shipId))
      : true,
    hasSelectedShip: planning.selectedShipId !== null,
  };
};

const GAMEPAD_CONTROL_KEYS: Record<
  GamepadShortcutControl,
  { key: string; shiftKey: boolean }
> = {
  confirm: { key: 'Enter', shiftKey: false },
  cancel: { key: 'Escape', shiftKey: false },
  previousShip: { key: 'Tab', shiftKey: true },
  nextShip: { key: 'Tab', shiftKey: false },
  previousTarget: { key: '[', shiftKey: false },
  nextTarget: { key: ']', shiftKey: false },
  previousAttacker: { key: '{', shiftKey: false },
  nextAttacker: { key: '}', shiftKey: false },
  toggleLog: { key: 'l', shiftKey: false },
  focusNearestEnemy: { key: 'e', shiftKey: false },
  focusOwnFleet: { key: 'h', shiftKey: false },
  toggleHelp: { key: '/', shiftKey: false },
  toggleMute: { key: 'm', shiftKey: false },
};

const getGamepadShortcutAction = (
  deps: Pick<
    BrowserBindingDeps,
    'getState' | 'getMap' | 'hasGameState' | 'getGameState' | 'getPlanningState'
  >,
  control: GamepadShortcutControl,
): KeyboardAction =>
  deriveKeyboardAction(
    buildKeyboardShortcutContext(deps, false),
    GAMEPAD_CONTROL_KEYS[control],
  );

const bindMainBrowserEvents = (deps: BrowserBindingDeps): (() => void) =>
  bindGameClientBrowserEvents({
    canvas: deps.canvas,
    helpCloseBtn: deps.helpCloseBtn,
    helpBtn: deps.helpBtn,
    soundBtn: deps.soundBtn,
    getKeyboardAction: (event) =>
      deriveKeyboardAction(
        buildKeyboardShortcutContext(
          deps,
          event.target instanceof HTMLInputElement ||
            event.target instanceof HTMLTextAreaElement ||
            event.target instanceof HTMLSelectElement ||
            (event.target instanceof HTMLElement &&
              (event.target.isContentEditable ||
                event.target.hasAttribute('contenteditable'))),
        ),
        { key: event.key, code: event.code, shiftKey: event.shiftKey },
      ),
    onKeyboardAction: (action) => deps.onKeyboardAction(action),
    getGamepadShortcut: (control) => ({
      directAction: getGamepadShortcutAction(deps, control),
    }),
    onToggleHelp: () => deps.onToggleHelp(),
    onToggleSound: () => {
      setMuted(!isMuted());
      deps.onUpdateSoundButton();
    },
    onTooltipMove: (clientX, clientY) => deps.updateTooltip(clientX, clientY),
    onTooltipLeave: () => hide(deps.tooltipEl),
    onOffline: () => deps.showToast(TOAST.clientRuntime.offline, 'error'),
    onOnline: () => deps.showToast(TOAST.clientRuntime.backOnline, 'success'),
  });

// Light sanity check on archived-replay URL params. The server's /replay
// route already gatekeeps — this just avoids firing a session for values
// that clearly can't be a valid gameId (matches `ROOMCODE-mN` format).
const normalizeGameId = (raw: string | null): string | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^[A-Z0-9]{5}-m\d+$/.test(trimmed)) return null;
  return trimmed;
};

export const autoJoinFromUrl = (
  joinGame: (code: string, playerToken: string | null) => void,
  spectateGame: (code: string) => void,
  viewArchivedReplay: (code: string, gameId: string) => void,
  _resumeLocalGame: (() => boolean) | undefined,
  setMenuState: () => void,
): void => {
  const urlParams = new URLSearchParams(window.location.search);
  const code = normalizeRoomCode(urlParams.get('code'));
  const playerToken = normalizePlayerToken(urlParams.get('playerToken'));
  const viewer = urlParams.get('viewer');
  const archivedReplay = normalizeGameId(urlParams.get('archivedReplay'));

  if (code && code.length === CODE_LENGTH) {
    history.replaceState(null, '', buildGameRoute(code));
    if (archivedReplay) {
      // Archived-replay viewer path: no WebSocket, no playerToken. The
      // session controller fetches the timeline via the existing spectator
      // route (viewer=spectator) and hands it to the replay controller.
      viewArchivedReplay(code, archivedReplay);
      return;
    }
    if (viewer === 'spectator') {
      spectateGame(code);
    } else {
      joinGame(code, playerToken);
    }
    return;
  }
  // Always land on the home menu on `/` instead of silently auto-resuming
  // a saved local match; the menu displays an explicit "Resume Match" banner.
  history.replaceState(null, '', '/');
  setMenuState();
};

export const setupServiceWorkerReload = () => {
  if (
    'serviceWorker' in navigator &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1'
  ) {
    bindServiceWorkerControllerReload(navigator.serviceWorker, window.location);
  }
};

// Subset of MainInteractionController that setupClientRuntime needs.
// Avoids importing the full controller type to keep the dependency light.
type RuntimeInteractions = {
  handleKeyboardAction: (action: KeyboardAction) => void;
  handleUIEvent: (event: UIEvent) => void;
  toggleHelp: () => void;
  showToast: (message: string, type?: BrowserToastType) => void;
  joinGame: (code: string, playerToken?: string | null) => void;
  spectateGame: (code: string) => void;
  viewArchivedReplay: (code: string, gameId: string) => void;
};

type SetupClientRuntimeInput = {
  canvas: HTMLCanvasElement;
  map: SolarSystemMap;
  tooltipEl: HTMLElement;
  renderer: Renderer;
  input: InputHandler;
  ui: UIManager;
  ctx: Pick<ClientSession, 'state' | 'gameState' | 'planningState'>;
  interactions: RuntimeInteractions;
  updateTooltip: (x: number, y: number) => void;
  onUpdateSoundButton: () => void;
  resumeLocalGame?: () => boolean;
  setMenuState: () => void;
};

export const setupClientRuntime = ({
  canvas,
  map,
  tooltipEl,
  renderer,
  input,
  ui,
  ctx,
  interactions,
  updateTooltip,
  onUpdateSoundButton,
  resumeLocalGame,
  setMenuState,
}: SetupClientRuntimeInput): (() => void) => {
  renderer.setMap(map);
  input.setMap(map);
  ui.onEvent = (event) => interactions.handleUIEvent(event);

  const soundBtn = byId('soundBtn');
  onUpdateSoundButton();

  const disposeBrowserEvents = bindMainBrowserEvents({
    canvas,
    helpCloseBtn: byId('helpCloseBtn'),
    helpBtn: byId('helpBtn'),
    soundBtn,
    tooltipEl,
    getState: () => ctx.state,
    getMap: () => map,
    hasGameState: () => !!ctx.gameState,
    getGameState: () => ctx.gameState,
    getPlanningState: (): KeyboardPlanningSnapshot => ctx.planningState,
    updateTooltip,
    onKeyboardAction: (action) => interactions.handleKeyboardAction(action),
    onToggleHelp: () => interactions.toggleHelp(),
    onUpdateSoundButton,
    showToast: (message, type) => interactions.showToast(message, type),
  });

  const zoomInBtn = document.getElementById('zoomInBtn');
  const zoomOutBtn = document.getElementById('zoomOutBtn');
  const onZoomIn = () => {
    renderer.camera.zoomAt(
      canvas.clientWidth / 2,
      canvas.clientHeight / 2,
      1.25,
    );
  };
  const onZoomOut = () => {
    renderer.camera.zoomAt(
      canvas.clientWidth / 2,
      canvas.clientHeight / 2,
      0.8,
    );
  };
  zoomInBtn?.addEventListener('click', onZoomIn);
  zoomOutBtn?.addEventListener('click', onZoomOut);

  initAudio();
  renderer.start();
  autoJoinFromUrl(
    (code, playerToken) => interactions.joinGame(code, playerToken),
    (code) => {
      interactions.spectateGame(code);
      interactions.showToast(TOAST.spectator.urlWatchOnly, 'info');
    },
    (code, gameId) => interactions.viewArchivedReplay(code, gameId),
    resumeLocalGame,
    setMenuState,
  );

  return () => {
    zoomInBtn?.removeEventListener('click', onZoomIn);
    zoomOutBtn?.removeEventListener('click', onZoomOut);
    disposeBrowserEvents();
  };
};
