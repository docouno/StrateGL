import { useEffectEvent, useLayoutEffect, useRef, type FocusEvent, type RefObject } from 'react';
import type { HarborUpdate } from './scenes.js';
import { describeSlot, movable, type PlacementControls } from './placement.js';

const NARROW_PANEL_QUERY = '(max-width: 697px)';

function lostScrollFocus(target: Element): boolean {
  return (
    target instanceof HTMLElement &&
    target.matches('[role="status"]') &&
    !target.hasAttribute('tabindex') &&
    target.scrollHeight <= target.clientHeight &&
    target.scrollWidth <= target.clientWidth
  );
}

function useReturnFocusWhenHidden<T extends HTMLElement>({
  ref,
  onFinish,
  actions,
  watchKey,
  resetKey,
  scrollFocused = false,
}: {
  ref: RefObject<T | null>;
  onFinish: (() => void) | undefined;
  actions: PlacementControls;
  watchKey?: unknown;
  resetKey?: unknown;
  scrollFocused?: boolean;
}) {
  const hadFocus = useRef(false);
  const enabled = !!onFinish;
  const restoreFocus = useEffectEvent(() => {
    const element = ref.current;
    if (!onFinish || !element) {
      return;
    }
    const focused = document.activeElement;
    const inside = !!focused && element.contains(focused);
    if (!hadFocus.current && !inside) {
      return;
    }
    if (element.getClientRects().length === 0) {
      // Narrow viewports hide the panel beside Assets. Return lost focus to the map.
      hadFocus.current = false;
      if (!focused || focused === document.body || inside) {
        onFinish();
      }
      return;
    }
    if (inside) {
      if (focused.matches(':disabled') || lostScrollFocus(focused)) {
        hadFocus.current = false;
        onFinish();
      } else if (scrollFocused) {
        focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    } else if (hadFocus.current) {
      hadFocus.current = false;
      if (!focused || focused === document.body) {
        onFinish();
      }
    }
  });
  useLayoutEffect(() => {
    const element = ref.current;
    if (!enabled || !element) {
      hadFocus.current = false;
      return;
    }
    hadFocus.current = element.contains(document.activeElement);
    const container = element.closest('.panel, .placement-panel, .controls-scroll');
    const resize = new ResizeObserver(restoreFocus);
    resize.observe(element);
    if (container && container !== element) {
      resize.observe(container);
    }
    const narrow = window.matchMedia(NARROW_PANEL_QUERY);
    narrow.addEventListener('change', restoreFocus);
    return () => {
      resize.disconnect();
      narrow.removeEventListener('change', restoreFocus);
    };
  }, [enabled, ref]);
  useLayoutEffect(() => {
    if (!enabled || !ref.current?.contains(document.activeElement)) {
      hadFocus.current = false;
    }
  }, [enabled, ref, resetKey]);
  useLayoutEffect(() => {
    if (enabled) {
      restoreFocus();
    }
  }, [actions, enabled, watchKey]);
  return {
    clearFocus: () => {
      hadFocus.current = false;
    },
    focusProps: {
      onFocusCapture() {
        if (enabled) {
          hadFocus.current = true;
        }
      },
      onBlurCapture(event: FocusEvent<T>) {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          hadFocus.current = false;
          if (
            onFinish &&
            event.relatedTarget === null &&
            (event.currentTarget.getClientRects().length === 0 ||
              (event.target instanceof Element && lostScrollFocus(event.target)))
          ) {
            onFinish();
          }
        }
      },
    },
  };
}

export function PlacementFeedback({
  actions,
  editing,
  summary,
  onFinish,
}: {
  actions: PlacementControls;
  editing: boolean;
  summary?: string;
  onFinish?: (() => void) | undefined;
}) {
  const { blocked, error, message } = actions;
  const box = useRef<HTMLDivElement>(null);
  const { focusProps } = useReturnFocusWhenHidden({
    ref: box,
    onFinish,
    actions,
    watchKey: editing,
  });
  return (
    <div ref={box} className="placement-feedback" {...focusProps}>
      {!blocked && (
        <div role="status">
          {summary && <strong>{summary}</strong>}
          <span>{message || (editing ? 'Gate and Pier stay fixed.' : 'Editing is off.')}</span>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

export function PlacementActions({
  actions,
  editing,
  disabled,
  update,
  onSelectUpdate,
  onEdit,
  onUpdate,
  onBegin,
  onReset,
  onFinish,
}: {
  actions: PlacementControls;
  editing: boolean;
  disabled: boolean;
  update?: HarborUpdate | undefined;
  onSelectUpdate?: ((version: HarborUpdate) => void) | undefined;
  onUpdate?: ((version: HarborUpdate) => boolean) | undefined;
  onEdit: (enabled: boolean) => void;
  onBegin: () => void;
  onReset: () => void;
  onFinish: () => void;
}) {
  const { active, blocked, canUndo, error, feedbackRevision, hasChanges, id, message, place } =
    actions;
  const group = useRef<HTMLFieldSetElement>(null);
  const revealFeedback = useEffectEvent(() => {
    const fieldset = group.current!;
    if (message || error) {
      fieldset.querySelector('.placement-feedback')!.scrollIntoView({ block: 'nearest' });
    }
  });
  // Follow each new feedback message or warning without yanking scroll on selection changes.
  // Register before focus recovery so a focused control scrolls back into view last.
  useLayoutEffect(() => {
    revealFeedback();
  }, [feedbackRevision]);
  const { clearFocus, focusProps } = useReturnFocusWhenHidden({
    ref: group,
    onFinish: disabled ? undefined : onFinish,
    actions,
    resetKey: editing,
    scrollFocused: true,
  });
  // A successful action removes or disables its button. Keep keyboard
  // navigation on the map unless the user has already moved elsewhere.
  function finish(button: HTMLButtonElement) {
    if (document.activeElement === button || document.activeElement === document.body) {
      clearFocus();
      onFinish();
    }
  }
  let summary = editing ? 'Drag or select a node' : 'Drag to pan';
  if (id && place) {
    const mode = !movable(id) ? 'Locked' : place.pinned ? 'Pinned' : 'Automatic';
    summary = `${id} · ${describeSlot(place.slot)} · ${mode}`;
  }
  if (actions.version !== 'harbor-65') {
    summary = 'Updated Harbor · ' + summary;
  }
  return (
    <fieldset
      ref={group}
      className="placement-actions"
      data-placing={active}
      aria-label="Node placement"
      disabled={disabled}
      {...focusProps}
    >
      <div className="placement-options">
        {!blocked && (
          <label>
            <input
              type="checkbox"
              checked={editing}
              onChange={(event) => onEdit(event.target.checked)}
            />
            Edit placement
          </label>
        )}
        {hasChanges && (editing || blocked || actions.version !== 'harbor-65') && (
          <button
            disabled={active}
            onClick={({ currentTarget }) => {
              if (actions.reset()) {
                onReset();
                finish(currentTarget);
              }
            }}
          >
            Reset placement
          </button>
        )}
      </div>
      <PlacementFeedback actions={actions} editing={editing} summary={summary} />
      {!blocked && editing && (
        <div className="choices">
          <button
            disabled={active || !id || !place || !movable(id)}
            onClick={() => {
              if (!id) {
                return;
              }
              onBegin();
              actions.begin(id);
            }}
          >
            Choose destination
          </button>
          <button
            disabled={!active}
            onPointerDown={(event) => event.preventDefault()}
            onClick={({ currentTarget }) => {
              if (actions.cancel()) {
                finish(currentTarget);
              }
            }}
          >
            Cancel
          </button>
          <button
            disabled={active || !canUndo}
            onClick={({ currentTarget }) => {
              if (actions.undo()) {
                finish(currentTarget);
              }
            }}
          >
            Undo
          </button>
        </div>
      )}
      {onUpdate && update && onSelectUpdate && !blocked && actions.version === 'harbor-65' && (
        <div className="choices harbor-update">
          <select
            aria-label="Harbor update"
            disabled={active}
            value={update}
            onChange={(event) => onSelectUpdate(event.target.value as HarborUpdate)}
          >
            <option value="harbor-free">Keep A’s start free</option>
            <option value="harbor-occupied">Put E at A’s start</option>
          </select>
          <button
            type="button"
            disabled={active}
            onClick={({ currentTarget }) => {
              if (onUpdate(update)) {
                finish(currentTarget);
              }
            }}
          >
            Apply update
          </button>
        </div>
      )}
    </fieldset>
  );
}
