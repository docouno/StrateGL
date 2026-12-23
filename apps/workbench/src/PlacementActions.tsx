import { type TouchEvent, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { Engine } from 'strategl';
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
  summary,
}: {
  actions: PlacementControls;
  summary?: string;
}) {
  return (
    <div className="placement-feedback">
      {!actions.blocked && (
        <div role="status">
          {summary && <strong>{summary}</strong>}
          <span>{actions.message}</span>
        </div>
      )}
      {actions.error && <span role="alert">{actions.error}</span>}
    </div>
  );
}

export function PlacementActions({
  engine,
  actions,
  editing,
  disabled,
  onEdit,
  onBegin,
  onReset,
}: {
  engine: Engine;
  actions: PlacementControls;
  editing: boolean;
  disabled: boolean;
  onEdit: (enabled: boolean) => void;
  onBegin: () => void;
  onReset: () => void;
}) {
  const { interaction, placement } = engine;
  const { active, blocked, canUndo, error, hasChanges } = actions;
  const group = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    const fieldset = group.current!;
    const feedback = fieldset.querySelector('.placement-feedback')!;
    const resize = new ResizeObserver(() => {
      // The map stays interactive beside a scrolled drawer. Reveal a new
      // destination or warning and keep an already focused action in view.
      if (active || error) {
        feedback.scrollIntoView({ block: 'nearest' });
      }
      const focused = document.activeElement;
      if (focused && fieldset.contains(focused)) {
        focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    });
    resize.observe(fieldset);
    resize.observe(fieldset.closest('.placement-panel, .controls-scroll')!);
    return () => resize.disconnect();
  }, [active, error]);
  const selection = useSyncExternalStore(interaction.subscribe, () => interaction.selection);
  const id = selection.length === 1 ? selection[0] : undefined;
  const place = id ? placement?.get(id) : null;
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
            onClick={() => {
              if (actions.reset()) {
                onReset();
              }
            }}
          >
            Reset placement
          </button>
        )}
      </div>
      <PlacementFeedback actions={actions} summary={summary} />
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
            onClick={() => actions.cancel()}
          >
            Cancel
          </button>
          <button disabled={active || !canUndo} onClick={() => actions.undo()}>
            Undo
          </button>
        </div>
      )}
    </fieldset>
  );
}
