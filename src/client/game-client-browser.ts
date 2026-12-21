import { listen } from './dom';
import type { KeyboardAction } from './game/keyboard';
import { createDisposalScope, type Dispose, withScope } from './reactive';

export interface ServiceWorkerContainerLike extends EventTarget {
  controller: ServiceWorker | null;
  register(scriptURL: string): Promise<unknown>;
}

export interface LocationReloadLike {
  reload(): void;
}

type GamepadShortcut =
  | { key: string; shiftKey?: boolean }
  | { directAction: KeyboardAction };

type GamepadControl =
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

type GamepadButtonLike = {
  pressed: boolean;
  value?: number;
};

type GamepadLike = {
  buttons: ArrayLike<GamepadButtonLike>;
  connected?: boolean;
};

export interface NavigatorGamepadsLike {
  getGamepads?: () => ArrayLike<GamepadLike | null>;
}

export type RequestAnimationFrameLike = (
  callback: FrameRequestCallback,
) => number;

export type CancelAnimationFrameLike = (handle: number) => void;

export interface GameClientBrowserEventDeps {
  canvas: HTMLCanvasElement;
  helpCloseBtn: HTMLElement;
  helpBtn: HTMLElement;
  soundBtn: HTMLElement;
  getKeyboardAction: (event: KeyboardEvent) => KeyboardAction;
  getGamepadShortcut?: (control: GamepadControl) => GamepadShortcut;
  onKeyboardAction: (action: KeyboardAction) => void;
  onToggleHelp: () => void;
  onToggleSound: () => void;
  onTooltipMove: (clientX: number, clientY: number) => void;
  onTooltipLeave: () => void;
  onOffline: () => void;
  onOnline: () => void;
  documentLike?: Document;
  navigatorLike?: NavigatorGamepadsLike;
  requestAnimationFrameLike?: RequestAnimationFrameLike;
  cancelAnimationFrameLike?: CancelAnimationFrameLike;
  windowLike?: Window;
}

const GAMEPAD_BUTTON_TO_CONTROL: ReadonlyArray<
  readonly [index: number, control: GamepadControl]
> = [
  [0, 'confirm'],
  [1, 'cancel'],
  [2, 'toggleLog'],
  [3, 'focusNearestEnemy'],
  [4, 'previousShip'],
  [5, 'nextShip'],
  [8, 'toggleMute'],
  [9, 'toggleHelp'],
  [12, 'previousAttacker'],
  [13, 'nextAttacker'],
  [14, 'previousTarget'],
  [15, 'nextTarget'],
];

const isPressed = (button: GamepadButtonLike | null | undefined): boolean =>
  Boolean(button && (button.pressed || (button.value ?? 0) > 0.5));

const MODAL_OVERLAY_IDS = [
  'scenarioBriefing',
  'helpOverlay',
  'gameOver',
  'reconnectOverlay',
  'fleetBuilding',
] as const;

const isEditableTarget = (
  target: EventTarget | null,
): target is HTMLElement => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return target.isContentEditable || target.hasAttribute('contenteditable');
};

const isInteractiveActivationTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof Element)) {
    return false;
  }
  return Boolean(target.closest('button, a[href], summary, [role="button"]'));
};

const isElementVisible = (el: HTMLElement | null): boolean => {
  if (!el) return false;
  if (el.hasAttribute('hidden')) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.style.display === 'none') return false;
  if (
    typeof window !== 'undefined' &&
    typeof window.getComputedStyle === 'function'
  ) {
    if (window.getComputedStyle(el).display === 'none') {
      return false;
    }
  }
  return true;
};

const isModalOverlayOpen = (doc: Document): boolean => {
  for (const id of MODAL_OVERLAY_IDS) {
    if (isElementVisible(doc.getElementById(id))) {
      return true;
    }
  }
  const dialogs = doc.querySelectorAll<HTMLElement>(
    '[role="dialog"][aria-modal="true"], [role="alertdialog"]',
  );
  for (const dialog of Array.from(dialogs)) {
    if (isElementVisible(dialog)) {
      return true;
    }
  }
  return false;
};

const isFocusInsideUiChrome = (
  doc: Document,
  target: EventTarget | null,
  canvas: HTMLCanvasElement,
): boolean => {
  const active = doc.activeElement;
  const focusEl =
    active instanceof Element
      ? active
      : target instanceof Element
        ? target
        : null;
  if (!focusEl) {
    return false;
  }
  return (
    focusEl !== doc.body &&
    focusEl !== doc.documentElement &&
    focusEl !== canvas
  );
};

export const bindServiceWorkerControllerReload = (
  serviceWorker: ServiceWorkerContainerLike,
  location: LocationReloadLike,
): Dispose => {
  let hadServiceWorkerController = serviceWorker.controller !== null;
  let isReloadingForServiceWorker = false;

  serviceWorker.register('/sw.js').catch(() => {});

  return listen(serviceWorker, 'controllerchange', () => {
    if (!hadServiceWorkerController) {
      hadServiceWorkerController = true;

      return;
    }

    if (isReloadingForServiceWorker) {
      return;
    }

    isReloadingForServiceWorker = true;
    location.reload();
  });
};

export const bindGameClientBrowserEvents = (
  deps: GameClientBrowserEventDeps,
): Dispose => {
  const scope = createDisposalScope();
  const documentLike = deps.documentLike ?? document;
  const navigatorLike = deps.navigatorLike ?? navigator;
  const requestAnimationFrameLike =
    deps.requestAnimationFrameLike ?? requestAnimationFrame;
  const cancelAnimationFrameLike =
    deps.cancelAnimationFrameLike ?? cancelAnimationFrame;
  const windowLike = deps.windowLike ?? window;
  let gamepadFrameId: number | null = null;
  let pressedControls = new Set<GamepadControl>();

  const dispatchAction = (action: KeyboardAction): void => {
    if (action.kind === 'none') {
      return;
    }
    deps.onKeyboardAction(action);
  };

  const dispatchGamepadShortcut = (shortcut: GamepadShortcut): void => {
    if ('directAction' in shortcut) {
      dispatchAction(shortcut.directAction);
      return;
    }

    dispatchAction(
      deps.getKeyboardAction({
        key: shortcut.key,
        shiftKey: shortcut.shiftKey ?? false,
      } as KeyboardEvent),
    );
  };

  withScope(scope, () => {
    listen(
      documentLike,
      'keydown',
      (event) => {
        const keyboardEvent = event as KeyboardEvent;

        if (isEditableTarget(keyboardEvent.target)) {
          if (keyboardEvent.key === 'Escape') {
            keyboardEvent.target.blur();
          }
          return;
        }

        if (isModalOverlayOpen(documentLike)) {
          return;
        }

        if (
          (keyboardEvent.key === 'Enter' || keyboardEvent.key === ' ') &&
          (isInteractiveActivationTarget(keyboardEvent.target) ||
            isInteractiveActivationTarget(documentLike.activeElement))
        ) {
          return;
        }

        if (
          keyboardEvent.key === 'Tab' &&
          isFocusInsideUiChrome(documentLike, keyboardEvent.target, deps.canvas)
        ) {
          return;
        }

        const action = deps.getKeyboardAction(keyboardEvent);

        if (action.kind === 'none') {
          return;
        }

        if (action.preventDefault) {
          keyboardEvent.preventDefault();
        }
        dispatchAction(action);
      },
      { capture: true },
    );

    listen(deps.helpCloseBtn, 'click', () => deps.onToggleHelp());
    listen(deps.helpBtn, 'click', () => deps.onToggleHelp());
    listen(deps.soundBtn, 'click', () => deps.onToggleSound());
    listen(deps.canvas, 'mousemove', (event) => {
      const mouseEvent = event as MouseEvent;
      deps.onTooltipMove(mouseEvent.clientX, mouseEvent.clientY);
    });
    listen(deps.canvas, 'mouseleave', () => deps.onTooltipLeave());
    listen(windowLike, 'offline', () => deps.onOffline());
    listen(windowLike, 'online', () => deps.onOnline());

    const getGamepadShortcut = deps.getGamepadShortcut;

    if (getGamepadShortcut && typeof navigatorLike.getGamepads === 'function') {
      const hasConnectedGamepad = (): boolean =>
        Array.from(navigatorLike.getGamepads?.() ?? []).some(
          (gamepad) => gamepad !== null && gamepad.connected !== false,
        );

      const stopGamepadPolling = () => {
        if (gamepadFrameId !== null) {
          cancelAnimationFrameLike(gamepadFrameId);
          gamepadFrameId = null;
        }
        pressedControls = new Set<GamepadControl>();
      };

      const pollGamepads = () => {
        const nextPressed = new Set<GamepadControl>();
        const gamepads = navigatorLike.getGamepads?.() ?? [];
        let anyConnected = false;

        for (const gamepad of Array.from(gamepads)) {
          if (!gamepad || gamepad.connected === false) {
            continue;
          }
          anyConnected = true;

          for (const [index, control] of GAMEPAD_BUTTON_TO_CONTROL) {
            if (isPressed(gamepad.buttons[index])) {
              nextPressed.add(control);
              if (!pressedControls.has(control)) {
                dispatchGamepadShortcut(getGamepadShortcut(control));
              }
            }
          }
        }

        pressedControls = nextPressed;
        if (anyConnected) {
          gamepadFrameId = requestAnimationFrameLike(pollGamepads);
        } else {
          gamepadFrameId = null;
        }
      };

      const startGamepadPolling = () => {
        if (gamepadFrameId === null && hasConnectedGamepad()) {
          gamepadFrameId = requestAnimationFrameLike(pollGamepads);
        }
      };

      listen(windowLike, 'gamepadconnected', startGamepadPolling);
      listen(windowLike, 'gamepaddisconnected', () => {
        if (!hasConnectedGamepad()) {
          stopGamepadPolling();
        }
      });

      startGamepadPolling();
    }
  });

  return () => {
    if (gamepadFrameId !== null) {
      cancelAnimationFrameLike(gamepadFrameId);
    }
    scope.dispose();
  };
};
