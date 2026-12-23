import type { PlacementChange, PlacementEditor, PlacementPreview } from 'strategl';

// Compile this ESM consumer alone. Importing strategl/layout can make hidden types nameable.
export function placementParts(
  editor: PlacementEditor,
  preview: PlacementPreview,
  { transaction }: PlacementChange,
) {
  const state = editor.save();
  return [
    state,
    state.patch,
    state.patch.nodePins,
    editor.get(preview.nodeId),
    preview.target,
    transaction,
    transaction.forward,
    transaction.inverse,
  ] as const;
}
