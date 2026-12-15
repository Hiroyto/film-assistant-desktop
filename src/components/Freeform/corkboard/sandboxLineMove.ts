// components/Freeform/corkboard/sandboxLineMove.ts
//
// MOVING ON THE LINE, the part with no React in it (lifted out of
// freeform-sandbox.tsx for FIL-747 so the Scenes view's placement can be
// tested against the same code the board runs).
//
// A scene or a beat goes exactly where it is dropped in the order the Scenes
// view SHOWS, and that order becomes the line: every scene shown is linked to
// the next; every beat is pinned where it sits in the new order (right before the
// next scene, or after the last); beats side by side keep their order through
// the beat chain. `carry` moves a whole column: the beat and its scenes.

import type { Link } from './sandboxBeats';

const key = (p: Link) => `${p.from}|${p.to}`;

export function lineMoveDiff(a: {
  itemId: string; index: number; shown: string[]; carry?: string[];
  isScene: (id: string) => boolean; isBeat: (id: string) => boolean;
  /** Every scene on the board, shown or not. */
  sceneSet: Set<string>;
  precedes: Link[]; cross: Link[]; seqPrecedes: Link[];
}): { desired: string[]; remove: Link[]; add: Link[] } | null {
  const { itemId, index, shown, carry, isScene, isBeat, sceneSet } = a;
  if (!shown.includes(itemId)) return null;
  const block = carry?.length ? carry : [itemId];
  const rest = shown.filter((x) => !block.includes(x));
  const at = Math.max(0, Math.min(rest.length, index));
  const desired = [...rest.slice(0, at), ...block, ...rest.slice(at)];
  const rm: Link[] = []; const ad: Link[] = [];
  // THE ORDER SHOWN BECOMES THE LINE (Ben, 2026-12-12, FIL-747): a move in
  // the Scenes view links every scene shown into one chain, in the order the
  // writer now sees. Before this only the moved scene was linked, so scenes
  // made by hand (no links yet) stayed free and could land anywhere on the
  // next move. Links to scenes that are not shown are left alone.
  {
    const scenes = desired.filter(isScene);
    const shownScenes = new Set(scenes);
    const want = scenes.slice(1).map((to, i) => ({ from: scenes[i], to }));
    const wantKeys = new Set(want.map(key));
    const start = a.precedes.filter((p) => p.from !== p.to && shownScenes.has(p.from) && shownScenes.has(p.to));
    const startKeys = new Set(start.map(key));
    const seen = new Set<string>();
    for (const p of start) { const k = key(p); if (!wantKeys.has(k) && !seen.has(k)) { seen.add(k); rm.push(p); } }
    ad.push(...want.filter((w) => !startKeys.has(key(w))));
  }
  // Every beat pinned where it sits in the new order.
  const beats = desired.filter(isBeat);
  desired.forEach((b, k) => {
    if (!isBeat(b)) return;
    let nY: string | undefined; for (let q = k + 1; q < desired.length; q++) if (isScene(desired[q])) { nY = desired[q]; break; }
    let pX: string | undefined; for (let q = k - 1; q >= 0; q--) if (isScene(desired[q])) { pX = desired[q]; break; }
    const w: Link | null = nY ? { from: b, to: nY } : pX ? { from: pX, to: b } : null;
    const cur = a.cross.filter((c) => (c.from === b && sceneSet.has(c.to)) || (c.to === b && sceneSet.has(c.from)));
    for (const c of cur) if (!w || key(c) !== key(w)) rm.push(c);
    if (w && !cur.some((c) => key(c) === key(w))) ad.push(w);
  });
  // Beats side by side keep this order: the beat chain follows it.
  const beatSet = new Set(beats);
  const chainNow = a.seqPrecedes.filter((p) => beatSet.has(p.from) && beatSet.has(p.to));
  const chainWant = beats.slice(1).map((to, i) => ({ from: beats[i], to }));
  for (const c of chainNow) if (!chainWant.some((w) => key(w) === key(c))) rm.push(c);
  for (const w of chainWant) if (!chainNow.some((c) => key(c) === key(w))) ad.push(w);
  return { desired, remove: rm, add: ad };
}
