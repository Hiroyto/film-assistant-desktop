// lib/boardRoute.ts
//
// WHICH STORIES THE SANDBOX BOARD OPENS (2026-11-17). The sandbox became the
// default board at /freeform/:storyId, and with it took on two things the
// corkboard used to guard:
//
//   - A DEMO project (`demo_...`) is shared by everyone and belongs to the
//     corkboard demo. The sandbox moves a story onto the merged board when it
//     opens, which must never happen to a shared demo, so demo ids go to the
//     corkboard and are never moved.
//   - An UNKNOWN story id (a mistyped or stale link) goes back to the
//     dashboard instead of showing a raw error.

/** A shared demo project: the corkboard's, never moved onto the merged board. */
export function isDemoStory(storyId: string | undefined | null): boolean {
  return !!storyId && storyId.startsWith('demo_');
}

/** Where a board link for this story should really go. */
export function boardPath(storyId: string): string {
  return isDemoStory(storyId) ? `/freeform/${storyId}/corkboard` : `/freeform/${storyId}`;
}

/** The writer's stories are loaded and this id is not one of them. False
 *  while the list is still loading (the server checks ownership anyway), for
 *  a story just created (its record may not have landed in the list yet),
 *  and for demo and first-run projects, which are never in the list. */
export function storyUnknown(
  storyId: string | undefined | null,
  works: Record<string, unknown> | undefined | null,
  justCreated = false,
): boolean {
  if (!storyId || justCreated) return false;
  if (storyId.startsWith('demo_') || storyId.startsWith('wow_')) return false;
  if (!works) return false;
  return !works[storyId];
}
