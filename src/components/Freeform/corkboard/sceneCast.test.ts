import { sceneCast, CAST_PLAIN } from './sceneCast';

const PALETTE = ['#7e22ce', '#b45309'];
const ch = (id: string, name: string, color?: string) => ({ id, type: 'character', working_name: name, ...(color ? { set_colors: { characters: color } } : null) });
const sc = (id: string) => ({ id, type: 'event', working_title: id });

const cards = [sc('s1'), sc('s2'), sc('s3'), ch('c_nell', 'Nell', '#7e22ce'), ch('c_tam', 'Tam'), ch('c_teo', 'Teo Marsh'), ch('c_clerk', 'Clerk')];
const involves = [
  { from: 's1', to: 'c_clerk' }, { from: 's1', to: 'c_nell' }, { from: 's1', to: 'c_tam' },
  { from: 's2', to: 'c_nell' }, { from: 's2', to: 'c_tam' },
  { from: 's3', to: 'c_nell' },
];

test('a scene lists who is in it, the ones in the most scenes first', () => {
  const m = sceneCast(cards, involves, 'characters', PALETTE);
  expect(m.get('s1')!.map((x) => x.name)).toEqual(['Nell', 'Tam', 'Clerk']);
  expect(m.get('s3')!.map((x) => x.name)).toEqual(['Nell']);
  expect(m.has('s9')).toBe(false);
});

test('a followed character wears their color; the others the plain one', () => {
  const s1 = sceneCast(cards, involves, 'characters', PALETTE).get('s1')!;
  expect(s1.find((x) => x.name === 'Nell')!.color).toBe('#7e22ce');
  expect(s1.find((x) => x.name === 'Tam')!.color).toBe(CAST_PLAIN);
});

test('two characters with one initial get a second letter', () => {
  const m = sceneCast(cards, [...involves, { from: 's2', to: 'c_teo' }], 'characters', PALETTE);
  const s2 = m.get('s2')!;
  expect(s2.find((x) => x.name === 'Tam')!.initials).toBe('Ta');
  expect(s2.find((x) => x.name === 'Teo Marsh')!.initials).toBe('Tm');
  expect(s2.find((x) => x.name === 'Nell')!.initials).toBe('N');
});

test('a link counted twice, a deleted character and a link to no scene are left out', () => {
  const m = sceneCast([...cards, { ...ch('c_gone', 'Gone'), deleted_at: 'x' }], [...involves, { from: 's1', to: 'c_nell' }, { from: 's1', to: 'c_gone' }, { from: 'nowhere', to: 'c_tam' }], 'characters', PALETTE);
  expect(m.get('s1')!.map((x) => x.name)).toEqual(['Nell', 'Tam', 'Clerk']);
});
