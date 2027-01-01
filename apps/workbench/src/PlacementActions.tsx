import { useEffectEvent, useLayoutEffect, useRef } from 'react';
import type { HarborUpdate } from './scenes.js';
import { describeSlot, movable, type PlacementControls } from './placement.js';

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
  const hadFocus = useRef(false);
  const restoreFocus = useEffectEvent(() => {
    const element = box.current;
    if (!onFinish || !element) {
      return;
    }
    const hidden = element.getClientRects().length === 0;
    const focused = document.activeElement;
    if (hidden) {
      if (hadFocus.current || (focused && element.contains(focused))) {
        hadFocus.current = false;
        if (!focused || focused === document.body || element.contains(focused)) {
          onFinish();
        }
      }
    } else if (hadFocus.current && (!focused || focused === document.body)) {
      hadFocus.current = false;
      onFinish();
    }
  });
  useLayoutEffect(() => {
    restoreFocus();
  }, [actions]);
  useLayoutEffect(() => {
    if (!onFinish) {
      return;
    }
    const narrow = window.matchMedia('(max-width: 697px)');
    narrow.addEventListener('change', restoreFocus);
    return () => narrow.removeEventListener('change', restoreFocus);
  }, [onFinish]);
  return (
    <div
      ref={box}
      className="placement-feedback"
      onFocusCapture={() => {
        if (onFinish) {
          hadFocus.current = true;
        }
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          const hidden = event.currentTarget.getClientRects().length === 0;
          hadFocus.current = false;
          if (onFinish && hidden && event.relatedTarget === null) {
            onFinish();
          }
        }
      }}
    >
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
  const hadFocus = useRef(false);
  const revealFeedback = useEffectEvent(() => {
    const fieldset = group.current!;
    if (message || error) {
      fieldset.querySelector('.placement-feedback')!.scrollIntoView({ block: 'nearest' });
    }
  });
  const revealFocused = useEffectEvent(() => {
    const fieldset = group.current!;
    if (fieldset.getClientRects().length === 0) {
      // Narrow viewports hide the panel beside Assets. Return lost focus to the map.
      if (hadFocus.current || fieldset.contains(document.activeElement)) {
        hadFocus.current = false;
        if (
          !disabled &&
          (document.activeElement === document.body || fieldset.contains(document.activeElement))
        ) {
          onFinish();
        }
      }
      return;
    }
    const focused = document.activeElement;
    if (focused && fieldset.contains(focused)) {
      if (focused.matches(':disabled')) {
        hadFocus.current = false;
        if (!disabled) {
          onFinish();
        }
      } else {
        focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    } else if (hadFocus.current) {
      hadFocus.current = false;
      if (!disabled && (!focused || focused === document.body)) {
        onFinish();
      }
    }
  });
  // Follow each new feedback message or warning without yanking scroll on selection changes.
  useLayoutEffect(() => {
    revealFeedback();
  }, [feedbackRevision]);
  useLayoutEffect(() => {
    if (disabled || !group.current?.contains(document.activeElement)) {
      hadFocus.current = false;
    }
  }, [disabled, editing]);
  useLayoutEffect(() => {
    revealFocused();
  }, [actions]);
  useLayoutEffect(() => {
    const fieldset = group.current!;
    const container = fieldset.closest('.placement-panel, .controls-scroll')!;
    const resize = new ResizeObserver(revealFocused);
    resize.observe(fieldset);
    resize.observe(container);
    const narrow = window.matchMedia('(max-width: 697px)');
    narrow.addEventListener('change', revealFocused);
    return () => {
      resize.disconnect();
      narrow.removeEventListener('change', revealFocused);
    };
  }, []);
  // A successful action removes or disables its button. Keep keyboard
  // navigation on the map unless the user has already moved elsewhere.
  function finish(button: HTMLButtonElement) {
    if (document.activeElement === button || document.activeElement === document.body) {
      hadFocus.current = false;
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
      onFocusCapture={() => {
        hadFocus.current = true;
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          const hidden = event.currentTarget.getClientRects().length === 0;
          hadFocus.current = false;
          if (!disabled && hidden && event.relatedTarget === null) {
            onFinish();
          }
        }
      }}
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
