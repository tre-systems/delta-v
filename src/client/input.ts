import {
  type HexCoord,
  hexEqual,
  type PixelCoord,
  pixelToHex,
} from '../shared/hex';
import type { SolarSystemMap } from '../shared/types/domain';
import { listen } from './dom';
import type { InputEvent } from './game/input-events';
import { createDisposalScope, withScope } from './reactive';
import type { Camera } from './renderer/camera';
import {
  createMinimapLayout,
  deriveMinimapBottomOffset,
  isPointInMinimap,
  projectMinimapToWorld,
  type ScreenPoint,
} from './renderer/minimap';
import { HEX_SIZE } from './renderer/renderer';

export interface InputCameraLike {
  pan: (dx: number, dy: number) => void;
  screenToWorld: (sx: number, sy: number) => PixelCoord;
}

export interface PointerInteractionManager {
  beginPointer: (x: number, y: number, touch?: boolean) => void;
  handlePointerMove: (
    camera: InputCameraLike,
    x: number,
    y: number,
  ) => HexCoord | null;
  endPointer: (x?: number, y?: number) => ScreenPoint | null;
  beginPinch: (distance: number) => void;
  updatePinch: (distance: number) => number | null;
  clearPinch: () => void;
}

interface ResolveMinimapCameraTargetInput {
  map: SolarSystemMap | null;
  screenWidth: number;
  screenHeight: number;
  screenX: number;
  screenY: number;
  hexSize: number;
  hudTopOffset: number;
  hudBottomOffset: number;
}

const TOUCH_DRAG_THRESHOLD = 8;
const MOUSE_DRAG_THRESHOLD = 3;

export const createPointerInteractionManager = (
  hexSize: number,
): PointerInteractionManager => {
  let isDragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragMoved = false;
  let isTouch = false;
  let lastPinchDist = 0;
  let lastHoverHex: HexCoord | null = null;

  const beginPointer = (x: number, y: number, touch = false): void => {
    isDragging = true;
    isTouch = touch;
    dragStartX = x;
    dragStartY = y;
    dragMoved = false;
  };

  const handlePointerMove = (
    camera: InputCameraLike,
    x: number,
    y: number,
  ): HexCoord | null => {
    if (isDragging) {
      const dx = x - dragStartX;
      const dy = y - dragStartY;
      const threshold = isTouch ? TOUCH_DRAG_THRESHOLD : MOUSE_DRAG_THRESHOLD;

      if (Math.abs(dx) > threshold || Math.abs(dy) > threshold) {
        dragMoved = true;
      }

      if (dragMoved) {
        camera.pan(dx, dy);
        dragStartX = x;
        dragStartY = y;
      }
    }

    const worldPos = camera.screenToWorld(x, y);
    const hex = pixelToHex(worldPos, hexSize);

    if (!lastHoverHex || !hexEqual(hex, lastHoverHex)) {
      lastHoverHex = hex;
      return hex;
    }

    return null;
  };

  const endPointer = (x = dragStartX, y = dragStartY): ScreenPoint | null => {
    if (!isDragging) {
      return null;
    }

    isDragging = false;

    return dragMoved ? null : { x, y };
  };

  const beginPinch = (distance: number): void => {
    isDragging = false;
    lastPinchDist = distance;
  };

  const updatePinch = (distance: number): number | null => {
    if (lastPinchDist <= 0) {
      lastPinchDist = distance;
      return null;
    }

    const factor = distance / lastPinchDist;
    lastPinchDist = distance;

    return factor;
  };

  const clearPinch = (): void => {
    lastPinchDist = 0;
  };

  return {
    beginPointer,
    handlePointerMove,
    endPointer,
    beginPinch,
    updatePinch,
    clearPinch,
  };
};

export const getPinchDistance = (
  first: ScreenPoint,
  second: ScreenPoint,
): number => {
  const dx = first.x - second.x;
  const dy = first.y - second.y;

  return Math.sqrt(dx * dx + dy * dy);
};

const WHEEL_LINE_PX = 32;
const WHEEL_PAGE_PX = 400;
const MIN_WHEEL_ZOOM_FACTOR = 0.25;
const MAX_WHEEL_ZOOM_FACTOR = 4;

export const getWheelZoomFactor = (
  deltaY: number,
  ctrlKey: boolean,
  deltaMode = 0,
): number => {
  const pixelDeltaY =
    deltaMode === 1
      ? deltaY * WHEEL_LINE_PX
      : deltaMode === 2
        ? deltaY * WHEEL_PAGE_PX
        : deltaY;
  const raw = 1 - pixelDeltaY * (ctrlKey ? 0.01 : 0.001);
  return Math.min(MAX_WHEEL_ZOOM_FACTOR, Math.max(MIN_WHEEL_ZOOM_FACTOR, raw));
};

export const resolveMinimapCameraTarget = ({
  map,
  screenWidth,
  screenHeight,
  screenX,
  screenY,
  hexSize,
  hudTopOffset,
  hudBottomOffset,
}: ResolveMinimapCameraTargetInput): ScreenPoint | null => {
  if (!map) {
    return null;
  }

  const layout = createMinimapLayout(
    map.bounds,
    screenWidth,
    screenHeight,
    hexSize,
    hudTopOffset,
    hudBottomOffset,
  );

  if (!isPointInMinimap(layout, { x: screenX, y: screenY })) {
    return null;
  }

  return projectMinimapToWorld(layout, {
    x: screenX,
    y: screenY,
  });
};

export const createInputHandler = (
  canvas: HTMLCanvasElement,
  camera: Camera,
  onInput: (event: InputEvent) => void,
) => {
  const scope = createDisposalScope();
  const interactions = createPointerInteractionManager(HEX_SIZE);

  let map: SolarSystemMap | null = null;

  const onPointerDown = (x: number, y: number, touch = false) => {
    interactions.beginPointer(x, y, touch);
  };

  const onPointerMove = (x: number, y: number) => {
    const hex = interactions.handlePointerMove(camera, x, y);

    if (hex) {
      onInput({ type: 'hoverHex', hex });
    }
  };

  const handleMinimapClick = (screenX: number, screenY: number): boolean => {
    const rootStyles = getComputedStyle(document.documentElement);
    const hudTopOffset =
      parseFloat(rootStyles.getPropertyValue('--hud-top-offset')) || 0;
    const replayBarRect = document.body.classList.contains('replay-bar-active')
      ? (document.getElementById('replayBar')?.getBoundingClientRect() ?? null)
      : null;
    const hudBottomOffset = deriveMinimapBottomOffset(
      window.innerWidth,
      window.innerHeight,
      replayBarRect,
    );

    const target = resolveMinimapCameraTarget({
      map,
      screenWidth: window.innerWidth,
      screenHeight: window.innerHeight,
      screenX,
      screenY,
      hexSize: HEX_SIZE,
      hudTopOffset,
      hudBottomOffset,
    });

    if (!target) {
      return false;
    }

    camera.targetX = target.x;
    camera.targetY = target.y;

    return true;
  };

  const handleClick = (screenX: number, screenY: number, shiftKey = false) => {
    if (handleMinimapClick(screenX, screenY)) return;

    const worldPos = camera.screenToWorld(screenX, screenY);
    const hex = pixelToHex(worldPos, HEX_SIZE);

    onInput({ type: 'clickHex', hex, shiftKey });
  };

  const onPointerUp = (x: number, y: number, shiftKey = false) => {
    const clickPoint = interactions.endPointer(x, y);

    if (clickPoint) {
      handleClick(clickPoint.x, clickPoint.y, shiftKey);
    }
  };

  const onTouchStart = (e: TouchEvent) => {
    e.preventDefault();

    if (e.touches.length === 1) {
      onPointerDown(e.touches[0].clientX, e.touches[0].clientY, true);
    } else if (e.touches.length === 2) {
      interactions.beginPinch(
        getPinchDistance(
          { x: e.touches[0].clientX, y: e.touches[0].clientY },
          { x: e.touches[1].clientX, y: e.touches[1].clientY },
        ),
      );
    }
  };

  const onTouchMove = (e: TouchEvent) => {
    e.preventDefault();

    if (e.touches.length === 1) {
      onPointerMove(e.touches[0].clientX, e.touches[0].clientY);
    } else if (e.touches.length === 2) {
      const factor = interactions.updatePinch(
        getPinchDistance(
          { x: e.touches[0].clientX, y: e.touches[0].clientY },
          { x: e.touches[1].clientX, y: e.touches[1].clientY },
        ),
      );

      if (factor !== null) {
        const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        const cy = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        camera.zoomAt(cx, cy, factor);
      }
    }
  };

  const onTouchEnd = (e: TouchEvent) => {
    if (e.touches.length === 0) {
      const clickPoint = interactions.endPointer();

      if (clickPoint) {
        handleClick(clickPoint.x, clickPoint.y);
      }
      interactions.clearPinch();
    }
  };

  const onTouchCancel = () => {
    interactions.endPointer();
    interactions.clearPinch();
  };

  const handleDoubleClick = (screenX: number, screenY: number) => {
    const worldPos = camera.screenToWorld(screenX, screenY);

    camera.targetX = worldPos.x;
    camera.targetY = worldPos.y;
  };

  withScope(scope, () => {
    listen(canvas, 'mousedown', (event) => {
      const e = event as MouseEvent;
      if (e.button !== 0) return;
      onPointerDown(e.clientX, e.clientY);
    });

    listen(canvas, 'mousemove', (event) => {
      const e = event as MouseEvent;
      onPointerMove(e.clientX, e.clientY);
    });

    listen(window, 'mouseup', (event) => {
      const e = event as MouseEvent;
      if (e.button !== 0) return;
      onPointerUp(e.clientX, e.clientY, e.shiftKey);
    });

    listen(canvas, 'dblclick', (event) => {
      const e = event as MouseEvent;
      handleDoubleClick(e.clientX, e.clientY);
    });

    listen(
      canvas,
      'wheel',
      (event) => {
        const e = event as WheelEvent;
        e.preventDefault();
        const factor = getWheelZoomFactor(e.deltaY, e.ctrlKey, e.deltaMode);
        camera.zoomAt(e.clientX, e.clientY, factor);
      },
      { passive: false },
    );

    listen(
      canvas,
      'touchstart',
      (event) => {
        onTouchStart(event as TouchEvent);
      },
      { passive: false },
    );

    listen(
      canvas,
      'touchmove',
      (event) => {
        onTouchMove(event as TouchEvent);
      },
      { passive: false },
    );

    listen(canvas, 'touchend', (event) => {
      onTouchEnd(event as TouchEvent);
    });

    listen(canvas, 'touchcancel', onTouchCancel);
  });

  return {
    setMap: (nextMap: SolarSystemMap) => {
      map = nextMap;
    },
    dispose: () => {
      scope.dispose();
    },
  };
};

export type InputHandler = ReturnType<typeof createInputHandler>;
