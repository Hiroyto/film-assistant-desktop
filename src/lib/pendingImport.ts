// lib/pendingImport.ts
//
// THE SCRIPT PICKED IN THE NEW STORY MODAL (Ben, 2026-11-15: the modal's two
// doors are "Start from scratch" and "Import your script"). The file is picked
// on the dashboard before the story exists; the board starts the import once
// it opens. A File does not survive router state on every browser, so it is
// held here, in memory, under the story's id. A refresh between the two drops
// it, and the board's own Import script button is still there.

const pending = new Map<string, File>();

export function stashImport(storyId: string, file: File): void {
  pending.set(storyId, file);
}

/** Whether a script is waiting for this story (the board holds its first-run guide back). */
export function hasPendingImport(storyId: string | undefined): boolean {
  return !!storyId && pending.has(storyId);
}

/** The waiting script, handed over once. */
export function takeImport(storyId: string | undefined): File | null {
  if (!storyId) return null;
  const f = pending.get(storyId) ?? null;
  pending.delete(storyId);
  return f;
}
