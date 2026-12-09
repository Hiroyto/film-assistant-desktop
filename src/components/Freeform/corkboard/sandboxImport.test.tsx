// The import meter (2026-11-14): the step in words, whole, under four bars.
import React from 'react';
import { render } from '@testing-library/react';
import { ImportMeter } from './sandboxImport';

test('the meter names the current step in full, with where it is of four', () => {
  const run = { name: 'Heads and Tails Adjusted.fdx', startedAt: Date.now(), phase: 'structuring', before: { scenes: 0, characters: 0 } };
  const { container } = render(<ImportMeter run={run} dark={false} now={{ scenes: 0, characters: 0 }} onClose={() => {}} />);
  expect(container.querySelectorAll('[data-import-step]').length).toBe(4);
  expect(container.querySelector('[data-import-now]')!.textContent).toBe('Finding the structure2 of 4');
  expect(container.querySelector('[data-import-step="reading"]')!.getAttribute('data-state')).toBe('done');
  expect(container.querySelector('[data-import-step="structuring"]')!.getAttribute('data-state')).toBe('now');
});

// The board locks while a run is live, so a run that can never end must not
// come back live after a reload (2026-11-17).
describe('a run read back after a reload', () => {
  const { resumeImportRun, canStopWaiting, STOP_WAITING_AFTER_MS } = require('./sandboxImport');

  test('still reading the file: comes back stopped, with words to pick it again', () => {
    const r = resumeImportRun({ name: 'draft.fdx', startedAt: 1, phase: 'file' });
    expect(r.error).toMatch(/pick the script again/i);
    expect(r.error).not.toMatch(/—/);
  });

  test('already sent to the server: picked up as it was', () => {
    const saved = { name: 'draft.fdx', startedAt: 1, phase: 'reading', braindumpId: 'bd_1' };
    expect(resumeImportRun(saved)).toBe(saved);
  });

  test('nothing saved, or junk: no run', () => {
    expect(resumeImportRun(null)).toBeNull();
    expect(resumeImportRun('x' as any)).toBeNull();
    expect(resumeImportRun({} as any)).toBeNull();
  });

  test('the way out shows only once a live run is well past its time', () => {
    const run = { name: 'a.fdx', startedAt: 0, phase: 'reading', braindumpId: 'bd_1' };
    expect(canStopWaiting(run, STOP_WAITING_AFTER_MS.short - 1)).toBe(false);
    expect(canStopWaiting(run, STOP_WAITING_AFTER_MS.short + 1)).toBe(true);
    expect(canStopWaiting({ ...run, windowed: true }, STOP_WAITING_AFTER_MS.short + 1)).toBe(false);
    expect(canStopWaiting({ ...run, windowed: true }, STOP_WAITING_AFTER_MS.windowed + 1)).toBe(true);
    expect(canStopWaiting({ ...run, done: { scenes: 1, characters: 1 } }, 1e12)).toBe(false);
  });

  test('the meter offers Stop waiting on an overdue run, and not on a fresh one', () => {
    const onStop = jest.fn();
    const old = { name: 'a.fdx', startedAt: Date.now() - STOP_WAITING_AFTER_MS.short - 5000, phase: 'reading', braindumpId: 'bd_1' };
    const a = render(<ImportMeter run={old} dark={false} now={{ scenes: 0, characters: 0 }} onClose={() => {}} onStopWaiting={onStop} />);
    (a.container.querySelector('[data-import-stop-waiting]') as HTMLButtonElement).click();
    expect(onStop).toHaveBeenCalledTimes(1);
    a.unmount();
    const fresh = { ...old, startedAt: Date.now() };
    const b = render(<ImportMeter run={fresh} dark={false} now={{ scenes: 0, characters: 0 }} onClose={() => {}} onStopWaiting={onStop} />);
    expect(b.container.querySelector('[data-import-stop-waiting]')).toBeNull();
  });
});

// The long quiet before the first card (Ben, 2026-11-18: "looks like its broken").
test('the meter says how many scenes were found before any land, then counts them in', () => {
  const run = { name: 'tide-mill.fdx', startedAt: Date.now() - 20000, braindumpId: 'bd_1', phase: 'processing', windowed: true, found: 41, before: { scenes: 0, characters: 0 } };
  const quiet = render(<ImportMeter run={run} dark={false} now={{ scenes: 0, characters: 0 }} onClose={() => {}} />);
  expect(quiet.container.textContent).toMatch(/41 scenes found in your script; the first cards land in about a minute\./);
  quiet.unmount();
  const landing = render(<ImportMeter run={run} dark={false} now={{ scenes: 12, characters: 5 }} onClose={() => {}} />);
  expect(landing.container.textContent).toMatch(/12 scenes of 41, 5 characters so far\./);
  expect(landing.container.textContent).not.toMatch(/—/);
  landing.unmount();
});

// The walk round an import starts on what landed, however the run ended.
test('the walk may start at the end, when the scenes are down, or after a sent run stops', () => {
  const { importWalkReady } = require('./sandboxImport');
  const base = { name: 'tide-mill.fdx', startedAt: 1 };
  expect(importWalkReady(null)).toBe(false);
  expect(importWalkReady({ ...base, phase: 'file' })).toBe(false);
  expect(importWalkReady({ ...base, braindumpId: 'bd_1', phase: 'processing' })).toBe(false);
  expect(importWalkReady({ ...base, braindumpId: 'bd_1', phase: 'wiring' })).toBe(true);
  expect(importWalkReady({ ...base, braindumpId: 'bd_1', phase: 'wiring', done: { scenes: 4, characters: 2 } })).toBe(true);
  // Stop waiting, or a failure part way: cards may be on the board.
  expect(importWalkReady({ ...base, braindumpId: 'bd_1', phase: 'processing', error: 'Stopped waiting.' })).toBe(true);
  // Never sent: nothing was made.
  expect(importWalkReady({ ...base, phase: 'file', error: 'The file could not be read.' })).toBe(false);
});
