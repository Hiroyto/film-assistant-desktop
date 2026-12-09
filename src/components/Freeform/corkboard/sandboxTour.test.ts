// The sandbox guide's card keeps clear of what it points at and what opened
// around it (Ben, 2026-11-08: "the modal is covering the only sticky").
import React from 'react';
import { render, act } from '@testing-library/react';
import { placeCard, SandboxCoach } from './sandboxTour';

const view = { w: 1400, h: 800 };
const card = { w: 320, h: 180 };
const overlaps = (p: { left: number; top: number }, b: { left: number; top: number; width: number; height: number }) =>
  p.left < b.left + b.width && b.left < p.left + card.w && p.top < b.top + b.height && b.top < p.top + card.h;

test('beside the target when there is room', () => {
  const t = { left: 200, top: 300, width: 300, height: 140 };
  const p = placeCard(t, card, [], view);
  expect(overlaps(p, t)).toBe(false);
  // Close to it: within a short reach of one of its edges.
  const gapX = Math.max(0, t.left - (p.left + card.w), p.left - (t.left + t.width));
  const gapY = Math.max(0, t.top - (p.top + card.h), p.top - (t.top + t.height));
  expect(Math.max(gapX, gapY)).toBeLessThan(60);
});

test('never on a sticky that opened beside the target', () => {
  const t = { left: 500, top: 300, width: 400, height: 160 };
  const sticky = { left: 920, top: 300, width: 160, height: 100 };
  const chips = { left: 450, top: 250, width: 600, height: 36 };
  const p = placeCard(t, card, [sticky, chips], view);
  for (const b of [t, sticky, chips]) expect(overlaps(p, b)).toBe(false);
});

test('a centred card when there is nothing to point at', () => {
  const p = placeCard(null, card, [], view);
  expect(p.left).toBe((view.w - card.w) / 2);
});

test('beside its target even when board cards are around; clear of the target (2026-11-08)', () => {
  const t = { left: 100, top: 100, width: 300, height: 140 };
  const cards = [{ left: 100, top: 260, width: 300, height: 140 }, { left: 420, top: 100, width: 300, height: 140 }];
  const p = placeCard(t, card, [], view, [], cards);
  expect(overlaps(p, t)).toBe(false);
  const gapX = Math.max(0, t.left - (p.left + card.w), p.left - (t.left + t.width));
  const gapY = Math.max(0, t.top - (p.top + card.h), p.top - (t.top + t.height));
  expect(Math.max(gapX, gapY)).toBeLessThan(60);
});

// The walk after an import (the new story modal's import door).
describe('importTourSteps', () => {
  const { importTourSteps } = require('./sandboxTour');
  const api = () => ({ openCard: jest.fn(), closeCard: jest.fn(), showScenes: jest.fn(), showView: jest.fn(), finish: jest.fn() });
  afterEach(() => { document.body.innerHTML = ''; });

  test('points at the scene numbered 1, not the first in the page', () => {
    document.body.innerHTML = '<div data-stage-item="evt_b"><span data-order-no>2</span></div><div data-stage-item="evt_a"><span data-order-no>1</span></div>';
    const steps = importTourSteps(api());
    expect(steps[0].target!()!.getAttribute('data-stage-item')).toBe('evt_a');
  });

  test('an import that made no beats gets no beat step', () => {
    const ids = (has?: any) => importTourSteps(api(), has).map((s: any) => s.id);
    expect(ids()).toContain('import-beat');
    expect(ids({ beats: false, world: true })).not.toContain('import-beat');
    expect(ids({ beats: false, world: true })).toHaveLength(ids().length - 1);
  });

  test('an import that made no World cards is not told they were found', () => {
    const world = (has: any) => importTourSteps(api(), has).find((s: any) => s.id === 'import-world').body;
    expect(world({ beats: true, world: true })).toMatch(/found in your pages/);
    expect(world({ beats: true, world: false })).toMatch(/None were found/);
    expect(world({ beats: true, world: false })).not.toMatch(/—/);
  });

  test('ends on one action that finishes the guide', () => {
    const a = api();
    const steps = importTourSteps(a);
    const last = steps[steps.length - 1];
    expect(last.actions).toHaveLength(1);
    last.actions[0].run();
    expect(a.finish).toHaveBeenCalled();
  });

  test('no em dashes in the copy', () => {
    for (const s of importTourSteps(api())) expect(`${s.title} ${s.body}`).not.toMatch(/—/);
  });
});

// Braindump is on both walks, in the same words (Ben, 2026-11-17).
test('both walks point at Braindump with the same copy, just before their last step', () => {
  const { importTourSteps, sandboxTourSteps } = require('./sandboxTour');
  const noop = () => {};
  const matrix = sandboxTourSteps({ hasTemplate: () => true, useTemplate: noop, openCard: noop, closeCard: noop, openSubplot: noop, showScenes: noop, showView: noop, clearTemplate: noop, finish: noop });
  const imported = importTourSteps({ openCard: noop, closeCard: noop, showScenes: noop, showView: noop, finish: noop });
  const a = matrix[matrix.length - 2];
  const b = imported[imported.length - 2];
  expect(a.id).toBe('braindump');
  expect(b.id).toBe('braindump');
  expect([a.title, a.body]).toEqual([b.title, b.body]);
  expect(`${a.title} ${a.body}`).not.toMatch(/\u2014/);
  document.body.innerHTML = '<button data-tour="sbx-braindump">Braindump</button>';
  expect(a.target!()).not.toBeNull();
  document.body.innerHTML = '';
});

// Both walks show the Characters and World views, not only their buttons (Ben, 2026-11-18).
test('both walks turn the board to Characters, then World, and back to the board before Braindump', () => {
  const { importTourSteps, sandboxTourSteps } = require('./sandboxTour');
  const noop = () => {};
  const run = (steps: any[], showView: jest.Mock) => {
    const seen: Array<[string, string]> = [];
    for (const s of steps) { showView.mockClear(); s.prepare?.(); for (const c of showView.mock.calls) seen.push([s.id, c[0]]); }
    return seen;
  };
  const mv = jest.fn();
  const matrix = sandboxTourSteps({ hasTemplate: () => true, useTemplate: noop, openCard: noop, closeCard: noop, openSubplot: noop, showScenes: noop, showView: mv, clearTemplate: noop, finish: noop });
  expect(matrix.map((s: any) => s.id).slice(-5)).toEqual(['scenes', 'characters', 'world', 'braindump', 'yours']);
  expect(run(matrix, mv)).toEqual([['characters', 'characters'], ['world', 'world'], ['braindump', 'board'], ['yours', 'board']]);
  const iv = jest.fn();
  const imported = importTourSteps({ openCard: noop, closeCard: noop, showScenes: noop, showView: iv, finish: noop });
  expect(run(imported, iv)).toEqual([['import-scenes', 'scenes'], ['import-characters', 'characters'], ['import-world', 'world'], ['import-script', 'board']]);
  // Each view step points at its place in the switcher.
  document.body.innerHTML = '<button data-tour="sbx-characters"></button><button data-tour="sbx-world"></button>';
  for (const id of ['characters', 'world']) expect(matrix.find((s: any) => s.id === id).target()).not.toBeNull();
  for (const s of matrix) expect(`${s.title} ${s.body}`).not.toMatch(/\u2014/);
  document.body.innerHTML = '';
});

// A view step shows the view (Ben, 2026-11-18: "i want to be able to see the board").
test('the view steps leave the board undimmed; the other steps still dim it', () => {
  const { importTourSteps, sandboxTourSteps } = require('./sandboxTour');
  const noop = () => {};
  const matrix = sandboxTourSteps({ hasTemplate: () => true, useTemplate: noop, openCard: noop, closeCard: noop, openSubplot: noop, showScenes: noop, showView: noop, clearTemplate: noop, finish: noop });
  const imported = importTourSteps({ openCard: noop, closeCard: noop, showScenes: noop, showView: noop, finish: noop });
  document.body.innerHTML = '<div data-board-view></div>';
  const board = document.querySelector('[data-board-view]');
  for (const [steps, ids] of [[matrix, ['scenes', 'characters', 'world']], [imported, ['import-scenes', 'import-characters', 'import-world']]] as const) {
    for (const id of ids) expect((steps as any[]).find((s) => s.id === id).open()).toEqual([board]);
  }
  expect(matrix.find((s: any) => s.id === 'beat').open).toBeUndefined();
  document.body.innerHTML = '';
});

// A view step is one move (Ben, 2026-11-18: "still jumpy... the orange highlight
// is missing at first then re-calculating and moving again").
test('a view step is lit, ringed and carded at once, and its card does not move between views', () => {
  jest.useFakeTimers();
  document.body.innerHTML = '<button data-tour="sbx-characters"></button><button data-tour="sbx-world"></button><div data-board-view></div>';
  const rect = (left: number, top: number, width: number, height: number) => () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} });
  const chars = document.querySelector('[data-tour="sbx-characters"]') as any;
  const world = document.querySelector('[data-tour="sbx-world"]') as any;
  chars.getBoundingClientRect = rect(600, 60, 120, 30);
  world.getBoundingClientRect = rect(730, 60, 90, 30);
  (document.querySelector('[data-board-view]') as any).getBoundingClientRect = rect(20, 120, 1000, 500);
  const board = () => [...document.querySelectorAll('[data-board-view]')];
  const steps = [
    { id: 'characters', title: 'The people', body: 'Shown alone.', target: () => chars, open: board },
    { id: 'world', title: 'The world', body: 'Shown alone.', target: () => world, open: board },
  ];
  const host = document.createElement('div');
  document.body.appendChild(host);
  const { unmount } = render(React.createElement(SandboxCoach, { steps: steps as any, dark: false, onSkip: () => {} }), { container: host });
  const ring = () => document.querySelector('[data-coach-ring]') as HTMLElement | null;
  const card = () => { const el = document.querySelector('[data-coach-card]') as HTMLElement; return [el.style.left, el.style.top]; };
  // One frame in (the view is drawn by then): the button is ringed, the board has its hole, the card is in the board's corner.
  act(() => { jest.advanceTimersByTime(130); });
  expect(ring()).not.toBeNull();
  expect(ring()!.style.left).toBe('592px');
  expect(document.querySelectorAll('svg[data-coach-dim] mask rect').length).toBe(3);
  const at = card();
  expect(at[0]).not.toBe('-9999px');
  expect(parseInt(at[1], 10)).toBe(136);
  // On to the next view: the ring is on its button and the card has not moved.
  act(() => { (document.querySelector('[data-coach-next]') as HTMLElement).click(); });
  act(() => { jest.advanceTimersByTime(130); });
  expect(ring()!.style.left).toBe('722px');
  expect(card()).toEqual(at);
  // The board changes height as a view comes in: the hole follows it.
  (document.querySelector('[data-board-view]') as any).getBoundingClientRect = rect(20, 120, 1000, 260);
  act(() => { jest.advanceTimersByTime(900); });
  const hole = [...document.querySelectorAll('svg[data-coach-dim] mask rect')].pop()!;
  expect(hole.getAttribute('height')).toBe('260');
  expect(card()).toEqual(at);
  // And nothing re-places it afterwards.
  act(() => { jest.advanceTimersByTime(3000); });
  expect(ring()!.style.left).toBe('722px');
  expect(card()).toEqual(at);
  unmount();
  jest.useRealTimers();
  document.body.innerHTML = '';
});

test('with nowhere clear, the card stays beside its target instead of flying to a corner', () => {
  const t = { left: 600, top: 60, width: 120, height: 30 };
  const everywhere = [{ left: 0, top: 0, width: view.w, height: view.h }];
  const p = placeCard(t, card, everywhere, view);
  expect(Math.hypot(p.left + card.w / 2 - 660, p.top + card.h / 2 - 75)).toBeLessThan(260);
  expect(p).not.toEqual({ left: view.w - card.w - 16, top: view.h - card.h - 16 });
});

// A walk left part way picks up where it was (Ben, 2026-11-18).
describe('resuming a walk', () => {
  const { saveTourAt, clearTourAt, resumeTourAt, importTourSteps, sandboxTourSteps } = require('./sandboxTour');
  const noop = () => {};
  const ids = {
    matrix: sandboxTourSteps({ hasTemplate: () => true, useTemplate: noop, openCard: noop, closeCard: noop, openSubplot: noop, showScenes: noop, showView: noop, clearTemplate: noop, finish: noop }).map((x: any) => x.id),
    import: importTourSteps({ openCard: noop, closeCard: noop, showScenes: noop, showView: noop, finish: noop }).map((x: any) => x.id),
  };
  afterEach(() => localStorage.clear());

  test('nothing saved, nothing to resume', () => {
    expect(resumeTourAt('s1', ids)).toBeNull();
  });
  test('it comes back to the step it was on, for that story only', () => {
    saveTourAt('s1', 'import', 'import-cast');
    expect(resumeTourAt('s1', ids)).toEqual({ kind: 'import', id: 'import-cast' });
    expect(resumeTourAt('s2', ids)).toBeNull();
  });
  test('left on the step that points at Script, it goes on from the one after', () => {
    saveTourAt('s1', 'import', 'import-script');
    expect(resumeTourAt('s1', ids)).toEqual({ kind: 'import', id: 'braindump' });
  });
  test('a finished or ended walk does not come back', () => {
    saveTourAt('s1', 'matrix', 'beat');
    clearTourAt('s1');
    expect(resumeTourAt('s1', ids)).toBeNull();
  });
  test('left before the film was opened, or on a step that no longer exists: the usual start', () => {
    saveTourAt('s1', 'matrix', 'template');
    expect(resumeTourAt('s1', ids)).toBeNull();
    saveTourAt('s1', 'import', 'a-step-since-removed');
    expect(resumeTourAt('s1', ids)).toBeNull();
  });
  test('the guide opens on the step it is handed', () => {
    document.body.innerHTML = '';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const steps = [{ id: 'a', title: 'First', body: 'One.' }, { id: 'b', title: 'Second', body: 'Two.' }, { id: 'c', title: 'Third', body: 'Three.' }];
    const { unmount } = render(React.createElement(SandboxCoach, { steps: steps as any, dark: false, onSkip: () => {}, startId: 'b' }), { container: host });
    expect(document.querySelector('[data-coach-card]')!.getAttribute('data-coach-card')).toBe('b');
    unmount();
    document.body.innerHTML = '';
  });
  test('the import walk has the Scenes view step, before Characters', () => {
    const at = (id: string) => ids.import.indexOf(id);
    expect(at('import-scenes')).toBeGreaterThan(at('import-cast'));
    expect(at('import-scenes')).toBeLessThan(at('import-characters'));
  });
});
