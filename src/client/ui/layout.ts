export interface MeasuredEdge {
  top: number;
  bottom: number;
}

export interface HudLayoutOffsets {
  hudTopOffsetPx: number;
  hudBottomOffsetPx: number;
}

const HUD_TOP_FALLBACK_PX = 72;
const HUD_BOTTOM_FALLBACK_PX = 80;
const HUD_MIN_PX = 32;
const HUD_GAP_PX = 12;

export const deriveHudLayoutOffsets = (
  viewportHeight: number,
  topBarRect: Pick<MeasuredEdge, 'bottom'> | null,
  bottomBarRect: Pick<MeasuredEdge, 'top'> | null,
): HudLayoutOffsets => {
  const hudTopOffsetPx = topBarRect
    ? Math.max(HUD_MIN_PX, Math.ceil(topBarRect.bottom + HUD_GAP_PX))
    : HUD_TOP_FALLBACK_PX;

  const hudBottomOffsetPx = bottomBarRect
    ? Math.max(
        HUD_MIN_PX,
        Math.ceil(viewportHeight - bottomBarRect.top + HUD_GAP_PX),
      )
    : HUD_BOTTOM_FALLBACK_PX;

  return {
    hudTopOffsetPx,
    hudBottomOffsetPx,
  };
};

export const applyHudLayoutMetrics = (
  viewportHeight: number,
  topBarRect: DOMRect,
  bottomBarRect: DOMRect,
): void => {
  const offsets = deriveHudLayoutOffsets(
    viewportHeight,
    topBarRect,
    bottomBarRect,
  );
  const rootStyle = document.documentElement.style;

  rootStyle.setProperty('--hud-top-offset', `${offsets.hudTopOffsetPx}px`);
  rootStyle.setProperty(
    '--hud-bottom-offset',
    `${offsets.hudBottomOffsetPx}px`,
  );
};

export const clearHudLayoutMetrics = (): void => {
  const rootStyle = document.documentElement.style;

  rootStyle.removeProperty('--hud-top-offset');
  rootStyle.removeProperty('--hud-bottom-offset');
};

type CreateLayoutSyncInput = {
  isHudVisible: () => boolean;
  applyMetrics: () => void;
  clearMetrics: () => void;
};

export const createLayoutSync = ({
  isHudVisible,
  applyMetrics,
  clearMetrics,
}: CreateLayoutSyncInput) => {
  let frameId: number | null = null;

  const reset = () => {
    if (frameId !== null) {
      window.cancelAnimationFrame(frameId);
      frameId = null;
    }

    clearMetrics();
  };

  const sync = () => {
    if (!isHudVisible()) {
      reset();
      return;
    }

    applyMetrics();
  };

  const queue = () => {
    if (frameId !== null) return;

    frameId = window.requestAnimationFrame(() => {
      frameId = null;
      sync();
    });
  };

  return {
    reset,
    sync,
    queue,
  };
};
