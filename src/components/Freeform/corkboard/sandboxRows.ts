// components/Freeform/corkboard/sandboxRows.ts
//
// THE GRID, A SEQUENCE TO A BLOCK (FIL-738; Ben, 2026-12-14). In the Scenes
// grid a header used to take a scene's cell, with the flow arrow running into
// and out of it, so it read as a scene the story passes through (the UK
// consultant, 2026-12-11). Here a header is a bar the full width of the grid,
// and its scenes start a fresh row under it: a header above what it heads, as
// in Columns, and a new sequence always on a new line (Luisa's act break).
// Scenes before the first header make a block with no bar.
//
// Pure: the order in (scenes and headers, as the line reads), rectangles out.

import type { Rect } from './sandboxTimeline';
import { columnsOf } from './sandboxColumns';

export const ROWS = { y0: 24, headH: 48, headGap: 12, blockGap: 10 };

export type RowsGeo = { cols: number; x0: number; w: number; h: number; gx: number; gy: number };

type Block = { beat: string | null; scenes: string[]; top: number; scenesTop: number; bottom: number };

const fullW = (g: RowsGeo) => g.cols * (g.w + g.gx) - g.gx;
const cell = (g: RowsGeo, k: number, top: number): Rect => ({ x: g.x0 + (k % g.cols) * (g.w + g.gx), y: top + Math.floor(k / g.cols) * (g.h + g.gy), w: g.w, h: g.h });

/** The blocks, each with where it starts, where its scenes start, and where the next begins. */
function blocksOf(order: string[], isBeat: (id: string) => boolean, g: RowsGeo): Block[] {
  let y = ROWS.y0;
  return columnsOf(order, isBeat).map((c) => {
    const top = y;
    if (c.beat) y += ROWS.headH + ROWS.headGap;
    const scenesTop = y;
    // An empty sequence keeps one row: its "Add a scene" slot.
    const rows = Math.max(c.beat ? 1 : 0, Math.ceil(c.scenes.length / g.cols));
    y += rows * (g.h + g.gy) + ROWS.blockGap;
    return { beat: c.beat, scenes: c.scenes, top, scenesTop, bottom: y };
  });
}

/** Rectangles for every scene and header. */
export function rowsLayout(order: string[], isBeat: (id: string) => boolean, g: RowsGeo): Map<string, Rect> {
  const out = new Map<string, Rect>();
  for (const b of blocksOf(order, isBeat, g)) {
    if (b.beat) out.set(b.beat, { x: g.x0, y: b.top, w: fullW(g), h: ROWS.headH });
    b.scenes.forEach((s, k) => out.set(s, cell(g, k, b.scenesTop)));
  }
  return out;
}

/** An empty sequence's "Add a scene" slot: the first cell under its bar. */
export function rowsSlots(order: string[], isBeat: (id: string) => boolean, g: RowsGeo): { beat: string; after: string; rect: Rect; empty: boolean }[] {
  return blocksOf(order, isBeat, g).filter((b) => b.beat && !b.scenes.length).map((b) => ({ beat: b.beat!, after: b.beat!, empty: true, rect: cell(g, 0, b.scenesTop) }));
}

/** Where a scene dropped with its top left at `pos` lands: its index in the
 *  order without it. The block its middle is over, then the cell in it. */
export function rowsSceneIndexAt(rest: string[], isBeat: (id: string) => boolean, pos: { x: number; y: number }, g: RowsGeo): number {
  const blocks = blocksOf(rest, isBeat, g);
  if (!blocks.length) return 0;
  const cx = pos.x + g.w / 2, cy = pos.y + g.h / 2;
  const b = blocks.find((x) => cy < x.bottom) ?? blocks[blocks.length - 1];
  const row = Math.max(0, Math.floor((cy - b.scenesTop) / (g.h + g.gy)));
  const col = Math.min(g.cols - 1, Math.max(0, Math.round((cx - g.x0 - g.w / 2) / (g.w + g.gx))));
  const k = Math.min(b.scenes.length, row * g.cols + col);
  const start = b.beat ? rest.indexOf(b.beat) + 1 : (b.scenes.length ? rest.indexOf(b.scenes[0]) : 0);
  return start + k;
}

/** Where a header (with its scenes) dropped with its top at `y` lands: its
 *  index in the order without it, before the first block whose middle is
 *  below its middle. Never ahead of the scenes with no header, which would
 *  then fall into it. */
export function rowsBlockIndexAt(rest: string[], isBeat: (id: string) => boolean, y: number, g: RowsGeo): number {
  const blocks = blocksOf(rest, isBeat, g);
  const mid = y + ROWS.headH / 2;
  let at = rest.length;
  for (const b of blocks) {
    if (mid < (b.top + b.bottom) / 2) { at = b.beat ? rest.indexOf(b.beat) : (b.scenes.length ? rest.indexOf(b.scenes[0]) : 0); break; }
  }
  const lead = blocks[0] && !blocks[0].beat ? blocks[0].scenes.length : 0;
  return Math.max(lead, at);
}
