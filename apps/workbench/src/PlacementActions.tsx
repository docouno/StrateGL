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
  const group = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    // Tab reveals a newly focused action, but shrinking the panel or
    // adding a warning can clip a button that already has focus.
    const fieldset = group.current!;
    const resize = new ResizeObserver(() => {
      const active = document.activeElement;
      if (active && fieldset.contains(active)) {
        active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    });
    resize.observe(fieldset);
    resize.observe(fieldset.closest('.placement-panel, .controls-scroll')!);
    return () => resize.disconnect();
  }, []);
  const selection = useSyncExternalStore(interaction.subscribe, () => interaction.selection);
  const id = selection.length === 1 ? selection[0] : undefined;
  const place = id ? placement?.get(id) : null;
  const { active, blocked, canUndo, error, hasChanges, message } = actions;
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
      {!blocked && (
        <div role="status">
          <strong>{summary}</strong>
          <span>{message || (editing ? 'Gate and Pier stay fixed.' : 'Editing is off.')}</span>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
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
