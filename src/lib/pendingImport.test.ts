import { hasPendingImport, stashImport, takeImport } from './pendingImport';

test('a stashed script is handed over once, to its own story', () => {
  const f = new File(['INT. ROOM - DAY'], 'draft.fountain');
  stashImport('story_a', f);
  expect(hasPendingImport('story_a')).toBe(true);
  expect(hasPendingImport('story_b')).toBe(false);
  expect(takeImport('story_b')).toBeNull();
  expect(takeImport('story_a')).toBe(f);
  expect(takeImport('story_a')).toBeNull();
  expect(hasPendingImport(undefined)).toBe(false);
});
