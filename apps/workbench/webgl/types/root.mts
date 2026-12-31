import type {
  PlacementBeginResult,
  PlacementChange,
  PlacementEditor,
  PlacementError,
  PlacementPreview,
  PolylineBatch,
} from 'strategl';

// Internal contour flags must not leak onto the public PolylineBatch type.
const polylineHasWall: 'wall' extends keyof PolylineBatch ? true : false = false;
void polylineHasWall;

// Compile this ESM consumer alone. Importing strategl/layout can make hidden types nameable.
export function placementParts(
  editor: PlacementEditor,
  preview: PlacementPreview,
  { transaction }: PlacementChange,
  started: PlacementBeginResult,
  error: PlacementError,
) {
  const state = editor.save();
  return [
    state,
    state.patch,
    state.patch.nodePins,
    state.automaticSlots,
    state.undoOf,
    editor.get(preview.nodeId),
    preview.target,
    preview.swap,
    transaction,
    transaction.forward,
    transaction.inverse,
    started,
    error.code,
  ] as const;
}
