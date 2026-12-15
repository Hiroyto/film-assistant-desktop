// components/Freeform/corkboard/sceneCast.ts
//
// WHO IS IN A SCENE, ON ITS CARD (FIL-743, Luisa: "a dot per character on
// scene cards"; Ben, 2026-12-14: initials, five at most, then a + to click,
// the name on hover). Read from the cast links the scene already has;
// nothing is worked out or guessed here.
//
// Pure: the story's cards and cast links in, each scene's marks out.

export const CAST_CAP = 5;
/** A character nobody has given a color (the character card's own amber). */
export const CAST_PLAIN = '#b8892f';

export type CastMark = { id: string; name: string; initials: string; color: string };

type Card = { id: string; type: string; deleted_at?: string | null; working_name?: string | null; working_title?: string | null; set_colors?: Record<string, string> | null };

const nameOf = (c: Card) => String(c.working_name || c.working_title || '').trim();

/** One letter, or two where another character on the board shares the first
 *  ("Morpheus" and "Mouse" read "Mo" and "Mu"). */
function initialsFor(names: string[]): Map<string, string> {
  const first = (n: string) => (n.match(/[A-Za-z0-9]/)?.[0] ?? '?').toUpperCase();
  const count = new Map<string, number>();
  for (const n of names) count.set(first(n), (count.get(first(n)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const n of names) {
    const f = first(n);
    if ((count.get(f) ?? 0) < 2) { out.set(n, f); continue; }
    // The next letter that tells it apart: of a second word, else of the name.
    const words = n.split(/\s+/).filter(Boolean);
    const second = words.length > 1 ? words[words.length - 1].match(/[A-Za-z0-9]/)?.[0] : n.replace(/[^A-Za-z0-9]/g, '')[1];
    out.set(n, f + (second ? second.toLowerCase() : ''));
  }
  return out;
}

/** Each scene's characters, the ones in the most scenes first (so the leads
 *  lead and a walk-on falls behind the +), then by name. `colorSet` is the
 *  set a followed character's color is kept under. */
export function sceneCast(cards: Card[], involves: Array<{ from: string; to: string }> | undefined, colorSet: string, palette: string[]): Map<string, CastMark[]> {
  const chars = new Map(cards.filter((c) => !c.deleted_at && c.type === 'character' && nameOf(c)).map((c) => [c.id, c]));
  const scenes = new Set(cards.filter((c) => !c.deleted_at && c.type === 'event').map((c) => c.id));
  const presence = new Map<string, number>();
  const seen = new Set<string>();
  const pairs: Array<{ scene: string; char: string }> = [];
  for (const e of involves ?? []) {
    if (!scenes.has(e.from) || !chars.has(e.to) || seen.has(`${e.from}|${e.to}`)) continue;
    seen.add(`${e.from}|${e.to}`);
    pairs.push({ scene: e.from, char: e.to });
    presence.set(e.to, (presence.get(e.to) ?? 0) + 1);
  }
  const initials = initialsFor([...chars.values()].map(nameOf));
  const out = new Map<string, CastMark[]>();
  for (const p of pairs) {
    const c = chars.get(p.char)!;
    const name = nameOf(c);
    const own = String(c.set_colors?.[colorSet] ?? '').toLowerCase();
    out.set(p.scene, [...(out.get(p.scene) ?? []), { id: c.id, name, initials: initials.get(name) ?? '?', color: palette.includes(own) ? own : CAST_PLAIN }]);
  }
  out.forEach((list) => list.sort((a, b) => (presence.get(b.id) ?? 0) - (presence.get(a.id) ?? 0) || a.name.localeCompare(b.name)));
  return out;
}
