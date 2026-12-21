// Interactive tutorial system for new players.
// Shows contextual tips during the first game.
// Tips are shown at specific game phases and dismissed
// by the player. Tutorial state is persisted in
// localStorage so it only shows once.

import { byId, listen, setTrustedHTML, text, visible } from './dom';
import { createDisposalScope, withScope } from './reactive';
import { isMobileViewport } from './ui-breakpoints';
import { getWebLocalStorage } from './web-local-storage';

const STORAGE_KEY = 'deltav_tutorial_done';
const PROGRESS_STORAGE_KEY = 'deltav_tutorial_progress';

export interface TutorialCreateDeps {
  openHelpSection?: (sectionElementId: string) => void;
}

export interface TutorialPhaseContext {
  training?: boolean;
  targetBody?: string | null;
  movementFeedback?: string | null;
  canLandBody?: string | null;
  hasWeakGravity?: boolean;
}

const helpSectionForTutorialStep = (step: TutorialStep): string => {
  switch (step.id) {
    case 'welcome':
    case 'select-ship':
    case 'fuel':
      return 'help-group-movement';
    case 'gravity':
    case 'orbit-landing':
    case 'weak-gravity':
      return 'help-group-gravity';
    case 'ordnance-intro':
      return 'help-group-ordnance';
    case 'combat-intro':
      return 'help-group-combat';
    default:
      return 'help-group-phases';
  }
};

interface TutorialStep {
  id: string;
  phase: 'astrogation' | 'ordnance' | 'combat' | 'any';
  text: string;
  // Touch-friendly text shown on mobile
  mobileText?: string;
  // Only show after this turn number
  minTurn?: number;
  // Only show once per game
  once?: boolean;
  // Full-phase tips are useful when reached, but should not block first-run
  // onboarding completion in Beginner routes that never enter those phases.
  completionOptional?: boolean;
  // Contextual predicate for situation-triggered tips (orbit/landing, weak gravity).
  matchesContext?: (context: TutorialPhaseContext) => boolean;
}

export interface Tutorial {
  onTelemetry:
    | ((event: string, props?: Record<string, unknown>) => void)
    | null;
  isActive: () => boolean;
  onPhaseChange: (
    phase: string,
    turn: number,
    context?: TutorialPhaseContext,
  ) => void;
  onGameplayAction: (action: string) => void;
  hideTip: () => void;
  reset: () => void;
  dispose: () => void;
}

const STEPS: TutorialStep[] = [
  {
    id: 'orbit-landing',
    phase: 'astrogation',
    text: 'You are in orbit. Click LAND (costs 1 fuel) and press Confirm to touch down.',
    mobileText:
      'You are in orbit. Tap LAND (costs 1 fuel) and press Confirm to touch down.',
    once: true,
    completionOptional: true,
    matchesContext: (context) => Boolean(context.canLandBody),
  },
  {
    id: 'weak-gravity',
    phase: 'astrogation',
    text: 'Weak moon gravity ahead. Click the dashed gravity arrow (or press G) to ignore a single moon pull.',
    mobileText:
      'Weak moon gravity ahead. Tap the dashed gravity arrow to ignore a single moon pull.',
    once: true,
    completionOptional: true,
    matchesContext: (context) => Boolean(context.hasWeakGravity),
  },
  {
    id: 'welcome',
    phase: 'astrogation',
    text: 'Your ship is selected. Choose a numbered burn circle to change its dashed route.',
    mobileText:
      'Your ship is selected. Tap a numbered burn circle to change its dashed route.',
  },
  {
    id: 'select-ship',
    phase: 'astrogation',
    text: "Choose this turn's burn. Check the top Fuel readout and dashed preview before pressing Confirm.",
    mobileText:
      "Choose this turn's burn. Check the top Fuel readout and dashed preview before pressing Confirm.",
  },
  {
    id: 'gravity',
    phase: 'astrogation',
    text: 'Watch the dashed route near colored gravity rings. Gravity bends your path on the following turn.',
    minTurn: 2,
  },
  {
    id: 'fuel',
    phase: 'astrogation',
    text: 'Check the top Fuel readout before confirming. Drifting is free; each burn costs 1 fuel.',
    minTurn: 3,
  },
  {
    id: 'ordnance-intro',
    phase: 'ordnance',
    text: 'Select a ship that can launch ordnance—or skip this optional phase.',
    mobileText:
      'Tap a ship that can launch ordnance—or skip this optional phase.',
    once: true,
    completionOptional: true,
  },
  {
    id: 'combat-intro',
    phase: 'combat',
    text: 'Select an enemy to see the odds. Fire if damage is possible, or finish combat.',
    mobileText:
      'Tap an enemy to see the odds. Fire if damage is possible, or finish combat.',
    once: true,
    completionOptional: true,
  },
];

const COMPLETION_STEPS = STEPS.filter((step) => !step.completionOptional);

export const createTutorial = (deps: TutorialCreateDeps = {}): Tutorial => {
  const scope = createDisposalScope();
  const tipEl = byId('tutorialTip');
  const textEl = byId('tutorialTipText');
  const progressEl = byId('tutorialProgress');
  const openHelpBtnEl = byId<HTMLButtonElement>('tutorialOpenHelpBtn');

  const storage = getWebLocalStorage();
  let completed = storage?.getItem(STORAGE_KEY) === '1';
  let shownSteps = (() => {
    try {
      const saved = JSON.parse(storage?.getItem(PROGRESS_STORAGE_KEY) ?? '[]');
      const validStepIds = new Set(STEPS.map((step) => step.id));
      return new Set<string>(
        Array.isArray(saved)
          ? saved.filter(
              (stepId): stepId is string =>
                typeof stepId === 'string' && validStepIds.has(stepId),
            )
          : [],
      );
    } catch {
      return new Set<string>();
    }
  })();
  // Steps that already emitted `tutorial_step_shown`. Tracked separately
  // from shownSteps (which only grows on "Got it" clicks) so telemetry
  // dedupes per tutorial session while tips keep re-appearing visually.
  let stepShownTelemetry = new Set<string>();
  // Tracks `once: true` steps shown during the current game so they never
  // repeat on later turns even if the player didn't click "Got it".
  let seenOnceSteps = new Set<string>();
  let skipped = false;
  let activeStepId: string | null = null;
  // Cache mobile-ness at tutorial construction time. Re-evaluating on every
  // showStep() can flip copy mid-tutorial during device rotation, which is
  // jarring; users who rotate mid-tutorial keep their original variant and
  // get the other on the next session.
  let cachedMobile = isMobileViewport();
  let telemetryHandler:
    | ((event: string, props?: Record<string, unknown>) => void)
    | null = null;
  let tutorialStartTime: number | null = null;
  let openHelpTargetSection = 'help-group-phases';

  const emitTelemetry = (
    event: string,
    props?: Record<string, unknown>,
  ): void => {
    telemetryHandler?.(event, props);
  };

  const hideTip = (): void => {
    visible(tipEl, false);
    activeStepId = null;
  };

  const complete = (): void => {
    completed = true;
    try {
      storage?.setItem(STORAGE_KEY, '1');
      storage?.removeItem(PROGRESS_STORAGE_KEY);
    } catch {
      /* quota / private mode */
    }
  };

  const showStep = (
    step: TutorialStep,
    context: TutorialPhaseContext,
    turn: number,
  ): void => {
    // Funnel telemetry dedupes per tutorial session. A passive player who
    // never clicks "Got it" re-enters astrogation every turn with an empty
    // shownSteps set (it only grows in advance()), and hideTip() clears
    // activeStepId on every phase transition — so gating on either would
    // re-fire these events once per turn and inflate the funnel.
    if (tutorialStartTime === null) {
      tutorialStartTime = Date.now();
      emitTelemetry('tutorial_started', { step: step.id });
    }
    // Per-step display telemetry. The 2026-04-27 D1 audit found 116
    // `tutorial_started` events vs 0 `tutorial_completed` — `advance()`
    // (a "Got it" click) was the only completion signal, so a player
    // who reads a tip and just keeps playing produced no funnel data.
    // This event exposes per-step display drop-off so we can see which
    // steps players actually reach without depending on click-through.
    if (!stepShownTelemetry.has(step.id)) {
      stepShownTelemetry.add(step.id);
      emitTelemetry('tutorial_step_shown', { step: step.id });
    }

    activeStepId = step.id;
    if (step.once) {
      seenOnceSteps.add(step.id);
    }
    openHelpTargetSection = helpSectionForTutorialStep(step);

    const orbitLandingText =
      step.id === 'orbit-landing' && context.canLandBody
        ? cachedMobile
          ? `You are in orbit around ${context.canLandBody}. Tap LAND (costs 1 fuel) and press Confirm to touch down.`
          : `You are in orbit around ${context.canLandBody}. Click LAND (costs 1 fuel) and press Confirm to touch down.`
        : null;
    const trainingWelcome =
      step.id === 'welcome' && context.training && turn === 1
        ? `Try the glowing gold burn circle toward ${context.targetBody ?? 'the objective'}. It is a safe first burn, and you can Undo before confirming.`
        : null;
    const movementFeedback =
      step.id === 'select-ship' && context.movementFeedback
        ? `${context.movementFeedback.replace(/^Flight coach:\s*/, '')} ${step.text}`
        : null;
    text(
      textEl,
      orbitLandingText ??
        trainingWelcome ??
        movementFeedback ??
        (cachedMobile && step.mobileText ? step.mobileText : step.text),
    );

    visible(tipEl, true, 'block');
    visible(openHelpBtnEl, Boolean(deps.openHelpSection), 'inline-block');

    tipEl.style.animation = 'none';
    void tipEl.offsetHeight;
    tipEl.style.animation = '';

    setTrustedHTML(
      progressEl,
      COMPLETION_STEPS.map((candidate) => {
        const cls = shownSteps.has(candidate.id)
          ? 'done'
          : candidate.id === step.id
            ? 'active'
            : '';

        return `<div class="tutorial-dot ${cls}"></div>`;
      }).join(''),
    );
  };

  const advance = (): void => {
    if (completed) {
      hideTip();
      return;
    }

    if (activeStepId) {
      shownSteps.add(activeStepId);
      try {
        storage?.setItem(PROGRESS_STORAGE_KEY, JSON.stringify([...shownSteps]));
      } catch {
        /* quota / private mode */
      }
    }

    const completedRequiredSteps = COMPLETION_STEPS.every((step) =>
      shownSteps.has(step.id),
    );

    if (completedRequiredSteps) {
      emitTelemetry('tutorial_completed', {
        totalTimeMs:
          tutorialStartTime !== null
            ? Date.now() - tutorialStartTime
            : undefined,
      });
      complete();
    }

    hideTip();
  };

  const restoreGameplayFocus = (): void => {
    const canvas = document.getElementById('gameCanvas') as HTMLElement | null;
    if (canvas) {
      canvas.focus({ preventScroll: true });
      return;
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  };

  const skip = (): void => {
    skipped = true;
    emitTelemetry('tutorial_skipped', { step: activeStepId ?? undefined });
    complete();
    hideTip();
  };

  const isActive = (): boolean => {
    return !completed;
  };

  const onPhaseChange = (
    phase: string,
    turn: number,
    context: TutorialPhaseContext = {},
  ): void => {
    if (skipped) {
      return;
    }

    const allowContextualDuringTraining =
      completed && Boolean(context.training);
    if (completed && !allowContextualDuringTraining) {
      return;
    }

    const step = STEPS.find((candidate) => {
      if (allowContextualDuringTraining && !candidate.matchesContext) {
        return false;
      }

      if (shownSteps.has(candidate.id)) {
        return false;
      }

      if (candidate.once && seenOnceSteps.has(candidate.id)) {
        return false;
      }

      if (candidate.phase !== 'any' && candidate.phase !== phase) {
        return false;
      }

      if (candidate.minTurn && turn < candidate.minTurn) {
        return false;
      }

      if (candidate.matchesContext && !candidate.matchesContext(context)) {
        return false;
      }

      return true;
    });

    if (step) {
      showStep(step, context, turn);
      return;
    }

    hideTip();
  };

  const reset = (): void => {
    completed = false;
    skipped = false;
    shownSteps = new Set<string>();
    stepShownTelemetry = new Set<string>();
    seenOnceSteps = new Set<string>();
    activeStepId = null;
    tutorialStartTime = null;
    try {
      storage?.removeItem(STORAGE_KEY);
      storage?.removeItem(PROGRESS_STORAGE_KEY);
    } catch {
      /* quota / private mode */
    }
  };

  const onGameplayAction = (action: string): void => {
    if (
      (activeStepId === 'welcome' && action === 'burn_planned') ||
      ((activeStepId === 'select-ship' ||
        activeStepId === 'gravity' ||
        activeStepId === 'fuel') &&
        action === 'orders_confirmed') ||
      (activeStepId === 'orbit-landing' &&
        (action === 'landing_planned' || action === 'orders_confirmed')) ||
      (activeStepId === 'weak-gravity' &&
        (action === 'weak_gravity_toggled' || action === 'orders_confirmed')) ||
      (activeStepId === 'ordnance-intro' && action === 'ordnance_acted') ||
      (activeStepId === 'combat-intro' && action === 'combat_acted')
    ) {
      advance();
    }
  };

  const dispose = (): void => {
    scope.dispose();
  };

  withScope(scope, () => {
    listen(byId('tutorialNextBtn'), 'click', () => {
      advance();
      restoreGameplayFocus();
    });
    listen(byId('tutorialSkipBtn'), 'click', () => {
      skip();
      restoreGameplayFocus();
    });
    listen(openHelpBtnEl, 'click', () => {
      if (!deps.openHelpSection) {
        return;
      }
      deps.openHelpSection(openHelpTargetSection);
      emitTelemetry('tutorial_open_help', {
        step: activeStepId,
        section: openHelpTargetSection,
      });
    });
    // Only re-read the breakpoint on an explicit viewport change; no
    // re-render of the active step because rotating mid-step should not
    // re-flow the copy the user is currently reading.
    listen(window, 'resize', () => {
      cachedMobile = isMobileViewport();
    });
  });

  return {
    get onTelemetry() {
      return telemetryHandler;
    },
    set onTelemetry(nextHandler) {
      telemetryHandler = nextHandler;
    },
    isActive,
    onPhaseChange,
    onGameplayAction,
    hideTip,
    reset,
    dispose,
  };
};
