import { useSyncExternalStore } from 'react';
import type { Engine } from 'strategl';
import { describeSlot, movable, type PlacementControls } from './placement.js';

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
    <fieldset className="placement-actions" aria-label="Node placement" disabled={disabled}>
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
        <div className="choices">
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
