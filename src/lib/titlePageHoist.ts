// lib/titlePageHoist.ts
//
// THE TITLE PAGE IS ALWAYS FIRST (FIL-749, 2026-12-12).
//
// The script is stored scene by scene, and the document is those scenes'
// pages joined in story order. The title page has no slot of its own: it is
// the run of `title` paragraphs at the head of whichever scene was first when
// it was written or imported. So when that scene is moved down the order, the
// title page travels with it and lands mid-script.
//
// This puts it back. Given the scenes' regions in story order, any title
// lines found at the head of a later region are lifted out and placed at the
// head of the first region, which is where the editor keeps a title page.
// The regions then differ from what is stored, so the next save writes the
// title page into the new first scene and out of the old one.

const PARA = /<p\b[^>]*>[\s\S]*?<\/p>/g;
const SCENE_ID = /\sdata-scene-id="([^"]*)"/;

const isTitle = (p: string): boolean => /^<p\b[^>]*\sdata-line-type="title"/.test(p);
const openTag = (p: string): string => p.slice(0, p.indexOf('>') + 1);
const untag = (p: string): string => openTag(p).replace(SCENE_ID, '') + p.slice(p.indexOf('>') + 1);
const tag = (p: string, sceneId: string): string => `<p data-scene-id="${sceneId}"${untag(p).slice(2)}`;

/** A region split into its leading title paragraphs and the rest. Null when
 *  the region is not a flat run of paragraphs (left alone). */
function split(region: string): { titles: string[]; rest: string[]; sceneId: string } | null {
  const paras = region.match(PARA);
  if (!paras || paras.join('') !== region) return null;
  const sceneId = openTag(paras[0]).match(SCENE_ID)?.[1] ?? '';
  let n = 0;
  while (n < paras.length && isTitle(paras[n])) n++;
  return { titles: paras.slice(0, n), rest: paras.slice(n), sceneId };
}

/** The regions with the title page at the head of the first one. Regions are
 *  each scene's saved paragraphs, in story order, first paragraph tagged with
 *  the scene's id. Returns the same array when nothing has to move. */
export function hoistTitlePage(regions: string[]): string[] {
  if (regions.length < 2) return regions;
  const first = split(regions[0]);
  // A title page already at the top stays the title page.
  if (!first || !first.sceneId || first.titles.length > 0) return regions;
  for (let i = 1; i < regions.length; i++) {
    const r = split(regions[i]);
    if (!r || r.titles.length === 0) continue;
    // A scene that is nothing but title lines keeps them: an emptied region
    // would read as the writer deleting that scene's pages.
    if (r.rest.length === 0 || !r.sceneId) return regions;
    const out = regions.slice();
    const titles = r.titles.map(untag);
    out[0] = [tag(titles[0], first.sceneId), ...titles.slice(1), untag(first.rest[0]), ...first.rest.slice(1)].join('');
    out[i] = [tag(r.rest[0], r.sceneId), ...r.rest.slice(1)].join('');
    return out;
  }
  return regions;
}
