import { hoistTitlePage } from './titlePageHoist';

const p = (type: string, text: string, sceneId?: string) =>
  `<p${sceneId ? ` data-scene-id="${sceneId}"` : ''} data-line-type="${type}" data-block-id="b_${text.replace(/\W/g, '')}">${text}</p>`;

const cafe = (withTitle: boolean) =>
  (withTitle ? p('title', 'HANI AND ISHU', 'ev_cafe') + p('title', 'Written by A Writer') + p('scene', 'INT. CAFE - MORNING') : p('scene', 'INT. CAFE - MORNING', 'ev_cafe'))
  + p('description', 'Hani orders two coffees.');
const gates = p('scene', 'EXT. SCHOOL GATES - LATER', 'ev_gates') + p('description', 'Ishu waits.');
const hall = p('scene', 'INT. HALL - DAY', 'ev_hall') + p('description', 'A queue.');

test('a title page at the top is left exactly as it is', () => {
  const regions = [cafe(true), gates, hall];
  expect(hoistTitlePage(regions)).toBe(regions);
});

test('moving scene one down the order leaves the title page first', () => {
  const out = hoistTitlePage([gates, cafe(true), hall]);
  expect(out).toHaveLength(3);
  // The title lines open the document, under the new first scene's tag.
  expect(out[0].startsWith('<p data-scene-id="ev_gates" data-line-type="title"')).toBe(true);
  expect(out[0]).toContain('HANI AND ISHU');
  expect(out[0]).toContain('Written by A Writer');
  expect(out[0].indexOf('Written by A Writer')).toBeLessThan(out[0].indexOf('EXT. SCHOOL GATES'));
  // One region tag per region: the old head gave its tag to the title line.
  expect(out[0].match(/data-scene-id=/g)).toHaveLength(1);
  // The cafe scene keeps its pages and its tag, without the title lines.
  expect(out[1].startsWith('<p data-scene-id="ev_cafe" data-line-type="scene"')).toBe(true);
  expect(out[1]).not.toContain('HANI AND ISHU');
  expect(out[1]).toContain('Hani orders two coffees.');
  expect(out[1].match(/data-scene-id=/g)).toHaveLength(1);
  expect(out[2]).toBe(hall);
});

test('no text is lost or repeated by the move', () => {
  const before = [gates, hall, cafe(true)];
  const text = (rs: string[]) => rs.join('').replace(/<[^>]+>/g, '|').split('|').filter(Boolean).sort();
  expect(text(hoistTitlePage(before))).toEqual(text(before));
});

test('a script with no title page, or one scene, is untouched', () => {
  const none = [gates, cafe(false), hall];
  expect(hoistTitlePage(none)).toBe(none);
  const one = [cafe(true)];
  expect(hoistTitlePage(one)).toBe(one);
});

test('a scene that is only title lines keeps them', () => {
  const only = p('title', 'HANI AND ISHU', 'ev_cafe');
  const regions = [gates, only];
  expect(hoistTitlePage(regions)).toBe(regions);
});
