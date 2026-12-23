import { type TouchEvent, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { describeSlot, movable, type PlacementControls } from './placement.js';

// A tap on the row can synthesize a click on a button that was disabled
// at touch start and became enabled when the placement was cancelled.
function preventRetargetedTap(event: TouchEvent) {
  if (event.target === event.currentTarget) {
    event.preventDefault();
  }
}

export function PlacementFeedback({
  actions,
  editing,
  summary,
}: {
  actions: PlacementControls;
  editing: boolean;
  summary?: string;
}) {
  const { blocked, error, message } = actions;
  return (
    <div className="placement-feedback">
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
  onEdit,
  onBegin,
  onReset,
  onFinish,
}: {
  actions: PlacementControls;
  editing: boolean;
  disabled: boolean;
  onEdit: (enabled: boolean) => void;
  onBegin: () => void;
  onReset: () => void;
  onFinish: () => void;
}) {
  const { active, blocked, canUndo, error, hasChanges, id, message, place } = actions;
  const group = useRef<HTMLFieldSetElement>(null);
  const reveal = useEffectEvent(() => {
    const fieldset = group.current!;
    if (message || error) {
      fieldset.querySelector('.placement-feedback')!.scrollIntoView({ block: 'nearest' });
    }
    const focused = document.activeElement;
    if (focused && fieldset.contains(focused) && !focused.matches(':disabled')) {
      focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });
  // Follow each published result, even if a repeated action produced the
  // same warning after the user scrolled the panel.
  useLayoutEffect(() => {
    reveal();
  }, [actions]);
  useLayoutEffect(() => {
    const fieldset = group.current!;
    const resize = new ResizeObserver(reveal);
    resize.observe(fieldset);
    resize.observe(fieldset.closest('.placement-panel, .controls-scroll')!);
    return () => resize.disconnect();
  }, []);
  // A successful action removes or disables its button. Keep keyboard
  // navigation on the map unless the user has already moved elsewhere.
  function finish(button: HTMLButtonElement) {
    if (document.activeElement === button || document.activeElement === document.body) {
      onFinish();
    }
  }
  let summary = editing ? 'Drag or select a node' : 'Drag to pan';
  if (id && place) {
    const mode = !movable(id) ? 'Locked' : place.pinned ? 'Pinned' : 'Automatic';
    summary = `${id} · ${describeSlot(place.slot)} · ${mode}`;
  }
  return (
    <fieldset
      ref={group}
      className="placement-actions"
      data-placing={active}
      aria-label="Node placement"
      disabled={disabled}
    >
      <div className="placement-options" onTouchEnd={preventRetargetedTap}>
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
        {hasChanges && (editing || blocked) && (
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
        <div className="choices" onTouchEnd={preventRetargetedTap}>
          <button
            disabled={active || !id || !place || !movable(id)}
            onClick={() => {
              if (id && actions.begin(id)) {
                onBegin();
              }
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
    </fieldset>
  );
}
