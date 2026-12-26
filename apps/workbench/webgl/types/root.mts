import type {
  PlacementBeginResult,
  PlacementChange,
  PlacementEditor,
  PlacementError,
  PlacementPreview,
} from 'strategl';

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
