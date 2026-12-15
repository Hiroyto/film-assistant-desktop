import { lineMoveDiff } from './sandboxLineMove';
import { beatLine, sceneLine, type Link } from './sandboxBeats';
import { columnsOf, columnSlots, columnsSceneIndexAt, columnsLayout, COL } from './sandboxColumns';
import { sequencesInOrder } from './storylineLabels';

// A board as the server holds it, and the order the Scenes view derives from
// it, by the same functions the page uses (freeform-sandbox.tsx beatRes and
// sandboxBoard.tsx sceneOrder).
type Board = { scenes: string[]; beats: string[]; precedes: Link[]; cross: Link[]; seq: Link[]; contains: Link[]; grid?: string[] };
// FIX=1 runs the model with the saved Scenes order breaking ties, as the fix does.
const FIX = process.env.LINE_FIX !== '0';
const key = (p: Link) => `${p.from}|${p.to}`;

function shownOf(b: Board): string[] {
  const entities: any[] = [
    ...b.scenes.map((id) => ({ id, type: 'event', state: 'parked' })),
    ...b.beats.map((id, i) => ({ id, type: 'sequence', state: 'parked', created_at: String(1000 + i) })),
  ];
  const chips = sequencesInOrder(entities, { sequence_precedes: b.seq, contains: b.contains } as any);
  const g = FIX ? b.grid ?? [] : [];
  const byGrid = (ids: string[]) => [...g.filter((x) => ids.includes(x)), ...ids.filter((x) => !g.includes(x))];
  const res = beatLine(chips.map((c) => ({ id: c.id, color: c.color, scenes: c.scenes })), b.scenes, b.precedes, b.cross, g);
  const lineLinks = [...b.precedes, ...res.links];
  return sceneLine(byGrid([...b.scenes, ...b.beats]), lineLinks);
}

function move(b: Board, itemId: string, index: number, carry?: string[]): { board: Board; desired: string[] } | null {
  const shown = shownOf(b);
  const sceneSet = new Set(b.scenes); const beatSet = new Set(b.beats);
  const d = lineMoveDiff({ itemId, index, shown, carry, isScene: (x) => sceneSet.has(x), isBeat: (x) => beatSet.has(x), sceneSet, precedes: b.precedes, cross: b.cross, seqPrecedes: b.seq });
  if (!d) return null;
  const gone = new Set(d.remove.map(key));
  const keep = (l: Link[]) => l.filter((p) => !gone.has(key(p)));
  const kind = (p: Link) => (beatSet.has(p.from) && beatSet.has(p.to) ? 'seq' : beatSet.has(p.from) || beatSet.has(p.to) ? 'cross' : 'pre');
  return { desired: d.desired, board: { ...b, grid: d.desired,
    precedes: [...keep(b.precedes), ...d.add.filter((x) => kind(x) === 'pre')],
    cross: [...keep(b.cross), ...d.add.filter((x) => kind(x) === 'cross')],
    seq: [...keep(b.seq), ...d.add.filter((x) => kind(x) === 'seq')] } };
}

/** A clean story: scenes in one chain, beats pinned before a scene. */
function cleanBoard(nScenes: number, beatAt: number[]): Board {
  const scenes = Array.from({ length: nScenes }, (_, i) => `s${i + 1}`);
  const beats = beatAt.map((_, i) => `B${i + 1}`);
  return { scenes, beats,
    precedes: scenes.slice(1).map((to, i) => ({ from: scenes[i], to })),
    cross: beatAt.map((k, i) => ({ from: beats[i], to: scenes[k] })),
    seq: beats.slice(1).map((to, i) => ({ from: beats[i], to })),
    contains: [] };
}

const isBeatIn = (b: Board) => (id: string) => b.beats.includes(id);

test('a clean story reads as its chain, beats before their scenes', () => {
  const b = cleanBoard(6, [0, 3]);
  expect(shownOf(b)).toEqual(['B1', 's1', 's2', 's3', 'B2', 's4', 's5', 's6']);
});

test('a scene dropped at the foot of column 1 lands there and no other scene changes column (FIL-747)', () => {
  const b = cleanBoard(6, [0, 3]);
  const before = columnsOf(shownOf(b), isBeatIn(b));
  // s5, from the middle of column 2, to the foot of column 1.
  const rest = shownOf(b).filter((x) => x !== 's5');
  const slot = columnSlots(shownOf(b), isBeatIn(b))[0];
  const index = columnsSceneIndexAt(rest, isBeatIn(b), { x: slot.rect.x, y: slot.rect.y });
  const r = move(b, 's5', index)!;
  const after = columnsOf(shownOf(r.board), isBeatIn(b));
  expect(shownOf(r.board)).toEqual(r.desired);
  expect(after[0].scenes).toEqual([...before[0].scenes, 's5']);
  expect(after[1].scenes).toEqual(before[1].scenes.filter((x) => x !== 's5'));
});

test("the next column's first scene dropped at the foot of column 1 moves alone", () => {
  const b = cleanBoard(6, [0, 3]);
  const rest = shownOf(b).filter((x) => x !== 's4');
  const slot = columnSlots(shownOf(b), isBeatIn(b))[0];
  const r = move(b, 's4', columnsSceneIndexAt(rest, isBeatIn(b), { x: slot.rect.x, y: slot.rect.y }))!;
  const after = columnsOf(shownOf(r.board), isBeatIn(b));
  expect(after[0].scenes).toEqual(['s1', 's2', 's3', 's4']);
  expect(after[1].scenes).toEqual(['s5', 's6']);
});

// Every move, on every kind of board the app can hold, must show what was
// dropped. Deterministic pseudo-random so a failure repeats.
function rng(seed: number) { let s = seed; return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; }; }

function randomBoard(rand: () => number, messy: boolean): Board {
  const n = 3 + Math.floor(rand() * 8);
  const nb = Math.floor(rand() * 4);
  const cuts = Array.from({ length: nb }, () => Math.floor(rand() * n)).sort((x, y) => x - y);
  const b = cleanBoard(n, [...new Set(cuts)]);
  if (!messy) return b;
  // What a real board picks up: scenes made by hand with no links, a beat
  // with no pin, and stored beat membership.
  const loose = 1 + Math.floor(rand() * 3);
  for (let i = 0; i < loose; i++) b.scenes.push(`h${i + 1}`);
  if (b.beats.length && rand() < 0.5) { const k = Math.floor(rand() * b.beats.length); b.cross = b.cross.filter((c) => c.from !== b.beats[k]); }
  for (const s of b.scenes) if (b.beats.length && rand() < 0.4) b.contains.push({ from: b.beats[Math.floor(rand() * b.beats.length)], to: s });
  return b;
}

function failures(messy: boolean, rounds: number): string[] {
  const out: string[] = [];
  for (let seed = 1; seed <= rounds; seed++) {
    const rand = rng(seed);
    let b = randomBoard(rand, messy);
    for (let step = 0; step < 12; step++) {
      const shown = shownOf(b);
      const scenesShown = shown.filter((x) => b.scenes.includes(x));
      const item = scenesShown[Math.floor(rand() * scenesShown.length)];
      const index = Math.floor(rand() * shown.length);
      const r = move(b, item, index);
      if (!r) continue;
      const got = shownOf(r.board);
      // And the links say it on their own: one chain, in the order shown.
      const sc = r.desired.filter((x) => b.scenes.includes(x));
      const chain = sc.slice(1).map((to, i) => `${sc[i]}|${to}`).sort().join();
      const links = [...new Set(r.board.precedes.map(key))].sort().join();
      if (links !== chain) { out.push(`seed ${seed} step ${step}: links are not the chain\n  wanted ${chain}\n  got    ${links}`); break; }
      if (got.join() !== r.desired.join()) { out.push(`seed ${seed} step ${step}: moved ${item} to ${index}\n  was     ${shown.join(' ')}\n  wanted  ${r.desired.join(' ')}\n  got     ${got.join(' ')}`); break; }
      b = r.board;
    }
  }
  return out;
}

test('on a clean story every scene move shows exactly what was dropped', () => {
  const f = failures(false, 400);
  if (f.length) console.log(`${f.length} of 400 clean boards failed\n` + f.slice(0, 3).join('\n'));
  expect(f).toEqual([]);
});

test('on a board with hand-made scenes, unpinned beats and stored membership too', () => {
  const f = failures(true, 400);
  if (f.length) console.log(`${f.length} of 400 messy boards failed\n` + f.slice(0, 4).join('\n'));
  expect(f).toEqual([]);
});

// Kept so the layout import is exercised with the geometry the slots use.
test('a column slot sits under its last scene', () => {
  const b = cleanBoard(3, [0]);
  const lay = columnsLayout(shownOf(b), isBeatIn(b));
  const slot = columnSlots(shownOf(b), isBeatIn(b))[0];
  expect(slot.rect.y).toBe(lay.get('s3')!.y + COL.sceneH + COL.gap);
});
