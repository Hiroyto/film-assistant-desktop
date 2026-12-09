import { boardPath, isDemoStory, storyUnknown } from './boardRoute';

test('demo projects are the corkboard demo, and board links for them go there', () => {
  expect(isDemoStory('demo_project_affair')).toBe(true);
  expect(isDemoStory('story_1_abc')).toBe(false);
  expect(isDemoStory(undefined)).toBe(false);
  expect(boardPath('demo_project_fresh')).toBe('/freeform/demo_project_fresh/corkboard');
  expect(boardPath('story_1_abc')).toBe('/freeform/story_1_abc');
});

test('a story is unknown only once the list is loaded and does not hold it', () => {
  const works = { story_mine: { title: 'Mine' } };
  expect(storyUnknown('story_mine', works)).toBe(false);
  expect(storyUnknown('story_typo', works)).toBe(true);
  expect(storyUnknown('story_typo', undefined)).toBe(false);
  expect(storyUnknown('story_typo', null)).toBe(false);
  expect(storyUnknown('story_typo', {})).toBe(true);
});

test('just created, demo and first-run projects are never unknown', () => {
  expect(storyUnknown('story_new', {}, true)).toBe(false);
  expect(storyUnknown('demo_project_affair', {})).toBe(false);
  expect(storyUnknown('wow_abc', {})).toBe(false);
  expect(storyUnknown(undefined, {})).toBe(false);
});
