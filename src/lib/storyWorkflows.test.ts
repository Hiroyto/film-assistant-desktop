// Routing de workflow. Desde a FIL-733 (web, 2026-12-12) o editor de outline foi
// aposentado: TODA story abre no board, diga o record o que disser — os três
// primeiros testes são os da web. O desktop guarda à parte só o que o device
// gravou (taggedStoryWorkflow): storySave empurra `workflow` só por evidência e
// worksFromLocal devolve o campo explícito, para nunca inventar um workflow a
// partir de um default.
import { markStoryWorkflow, resolveStoryWorkflow, taggedStoryWorkflow } from './storyWorkflows';
import { storyRows } from './storyDisplay';

beforeEach(() => localStorage.clear());

// FIL-733: the outline editor is retired. No record, however it is labelled,
// may route a story to the old setup screen.
test('every story is a board story, whatever its record says', () => {
  expect(resolveStoryWorkflow({ workflow: 'outline' }, 'story_old')).toBe('freeform');
  expect(resolveStoryWorkflow({ workflow: 'freeform' }, 'story_new')).toBe('freeform');
  expect(resolveStoryWorkflow({}, 'story_nofield')).toBe('freeform');
  expect(resolveStoryWorkflow(undefined, 'story_missing')).toBe('freeform');
});

test('a device that once marked a story as outline still opens it on the board', () => {
  localStorage.setItem('ff-story-workflows', JSON.stringify({ story_marked: 'outline' }));
  expect(resolveStoryWorkflow({}, 'story_marked')).toBe('freeform');
  localStorage.removeItem('ff-story-workflows');
});

test('the story lists treat an outline-labelled story with no board as a board story', () => {
  const rows = storyRows({ story_ghost: { title: 'Untitled Story', workflow: 'outline' } }, {});
  expect(rows).toHaveLength(1);
  expect(rows[0].isCorkboard).toBe(true);
});

describe('taggedStoryWorkflow (desktop)', () => {
  it('devolve só o que este device gravou — sem default', () => {
    expect(taggedStoryWorkflow('s1')).toBeUndefined();
    markStoryWorkflow('s1', 'freeform');
    expect(taggedStoryWorkflow('s1')).toBe('freeform');
    expect(taggedStoryWorkflow('s2')).toBeUndefined();
  });

  it('a tag de outline continua legível (o local-first não inventa freeform), mas não muda o destino', () => {
    markStoryWorkflow('s1', 'outline');
    expect(taggedStoryWorkflow('s1')).toBe('outline');
    expect(resolveStoryWorkflow({}, 's1')).toBe('freeform');
  });
});
