import { rowsLayout, rowsSlots, rowsSceneIndexAt, rowsBlockIndexAt, ROWS, type RowsGeo } from './sandboxRows';
import { moveBlock, stretchOf } from './sandboxColumns';

const g: RowsGeo = { cols: 3, x0: 20, w: 100, h: 60, gx: 10, gy: 10 };
const isBeat = (id: string) => id.startsWith('B');
const order = ['s0', 'B1', 's1', 's2', 's3', 's4', 'B2', 's5', 'B3'];

test('a header is a bar the full width, its scenes in rows under it, each sequence on a new line', () => {
  const m = rowsLayout(order, isBeat, g);
  const full = 3 * 110 - 10;
  // The scene before any header: a first row with no bar.
  expect(m.get('s0')).toEqual({ x: 20, y: ROWS.y0, w: 100, h: 60 });
  const b1 = m.get('B1')!;
  expect(b1.w).toBe(full); expect(b1.h).toBe(ROWS.headH); expect(b1.x).toBe(20);
  expect(b1.y).toBeGreaterThan(m.get('s0')!.y + 60);
  // Four scenes in three columns: a row of three, then one.
  const top = b1.y + ROWS.headH + ROWS.headGap;
  expect(m.get('s1')).toEqual({ x: 20, y: top, w: 100, h: 60 });
  expect(m.get('s3')).toEqual({ x: 240, y: top, w: 100, h: 60 });
  expect(m.get('s4')).toEqual({ x: 20, y: top + 70, w: 100, h: 60 });
  // The next header starts below the last row, never beside a scene.
  expect(m.get('B2')!.y).toBeGreaterThan(m.get('s4')!.y + 60);
  expect(m.get('s5')!.x).toBe(20);
  // No scene shares a line with a header.
  for (const [id, r] of m) if (!isBeat(id)) for (const b of ['B1', 'B2', 'B3']) { const h = m.get(b)!; expect(r.y + r.h <= h.y || r.y >= h.y + h.h).toBe(true); }
});

test('an empty sequence keeps a row for its Add a scene slot', () => {
  const slots = rowsSlots(order, isBeat, g);
  expect(slots.map((s) => s.beat)).toEqual(['B3']);
  expect(slots[0].after).toBe('B3');
  expect(slots[0].rect.y).toBe(rowsLayout(order, isBeat, g).get('B3')!.y + ROWS.headH + ROWS.headGap);
});

test('a scene lands in the block and cell it is dropped on', () => {
  const m = rowsLayout(order, isBeat, g);
  const drop = (id: string, at: { x: number; y: number }) => {
    const rest = order.filter((x) => x !== id);
    return moveBlock(order, [id], rowsSceneIndexAt(rest, isBeat, at, g));
  };
  // s5 onto s2's cell: it takes that place in B1; B2 is left empty.
  expect(drop('s5', m.get('s2')!)).toEqual(['s0', 'B1', 's1', 's5', 's2', 's3', 's4', 'B2', 'B3']);
  // s1 dropped under B3's bar: it becomes B3's first scene.
  const b3 = m.get('B3')!;
  expect(drop('s1', { x: 20, y: b3.y + ROWS.headH + ROWS.headGap })).toEqual(['s0', 'B1', 's2', 's3', 's4', 'B2', 's5', 'B3', 's1']);
  // Dropped far past a block's last scene, it joins the end of that block.
  const s4 = m.get('s4')!;
  expect(drop('s5', { x: 240, y: s4.y })).toEqual(['s0', 'B1', 's1', 's2', 's3', 's4', 's5', 'B2', 'B3']);
  // Onto the first row: among the scenes with no header.
  expect(drop('s3', { x: 20, y: ROWS.y0 })).toEqual(['s3', 's0', 'B1', 's1', 's2', 's4', 'B2', 's5', 'B3']);
});

test('a header moves with its scenes, to before the block it is dropped above, never ahead of the scenes with no header', () => {
  const m = rowsLayout(order, isBeat, g);
  const drop = (id: string, y: number) => {
    const block = [id, ...stretchOf(order, isBeat, id)];
    const rest = order.filter((x) => !block.includes(x));
    return moveBlock(order, block, rowsBlockIndexAt(rest, isBeat, y, g));
  };
  expect(drop('B2', m.get('B1')!.y - 4)).toEqual(['s0', 'B2', 's5', 'B1', 's1', 's2', 's3', 's4', 'B3']);
  expect(drop('B1', 9999)).toEqual(['s0', 'B2', 's5', 'B3', 'B1', 's1', 's2', 's3', 's4']);
  expect(drop('B2', -50)).toEqual(['s0', 'B2', 's5', 'B1', 's1', 's2', 's3', 's4', 'B3']);
});
