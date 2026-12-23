/**
 * @jest-environment node
 */
// As marcas que o Final Draft guarda por posição (notas do roteiro, faixas do
// corretor) num envio: shell/src/fdx/marks.ts, pelo applySendPlan/verifySendPlan.
// - a régua (bodyText) nos casos medidos no FD 13 (emoji, fala dupla, quebra
//   manual de linha, CRLF) e nas 12 notas do tutorial, se ele está instalado;
// - o que acontece com cada nota: os casos medidos no FD (empurra, não estica,
//   atravessa, trecho apagado vira ponto) e a nossa diferença (palavra trocada);
// - o que segue recusado; a conferência pega nota fora do lugar;
// - um sorteio de edições: nenhuma nota de uma palavra que ficou sai dela.
import * as fs from 'fs';
import type { FdxParaType, FdxSendOp, FdxSendScene } from '../../shell/src/ipc/channels';
import { applySendPlan, verifySendPlan } from '../../shell/src/fdx/send';
import { bodyText, scanFdx } from '../../shell/src/fdx/spans';

const uid = (n: number): string => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Line = [type: string, text: string, extra?: string];
interface Doc { lines: Line[]; notes?: Array<[number, number]>; ignored?: Array<[number, number]>; tail?: string }
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const docXml = ({ lines, notes = [], ignored = [], tail = '' }: Doc): string => [
  '<?xml version="1.0" encoding="UTF-8" standalone="no" ?>',
  '<FinalDraft DocumentType="Script" Template="No" Version="5">',
  '  <Content>',
  ...lines.map(([type, text, extra = ''], i) => `    <Paragraph Type="${type}" id="${uid(i + 1)}">${extra}\n      <Text>${esc(text)}</Text>\n    </Paragraph>`),
  '  </Content>',
  `  <SpellCheckIgnoreLists>\n    <IgnoredRanges>${ignored.map(([a, b]) => `\n      <Range End="${b}" Start="${a}"/>`).join('')}\n    </IgnoredRanges>\n  </SpellCheckIgnoreLists>`,
  '  <LockedPages/>\n  <Revisions ActiveSet="1" RevisionMode="No"/>',
  `  <ScriptNotes>${notes.map(([a, b], i) => `\n    <ScriptNote Id="${i + 1}" Name="n${i}" Range="${a},${b}" Type="Producer">\n      <Paragraph>\n        <Text>check &amp; fix</Text>\n      </Paragraph>\n    </ScriptNote>`).join('')}\n  </ScriptNotes>${tail}`,
  '</FinalDraft>', '',
].join('\n');

const ruler = (xml: string): string => bodyText(scanFdx(xml)).join('');
const marksOf = (xml: string, kind: 'note' | 'ignored' = 'note'): Array<[number, number]> => scanFdx(xml).marks.filter((m) => m.kind === kind).map((m) => m.at!);
const under = (xml: string, kind?: 'note' | 'ignored'): string[] => marksOf(xml, kind).map(([a, b]) => ruler(xml).slice(a, b));

const HEAD: Line = ['Scene Heading', 'INT. LIGHTHOUSE - NIGHT'];
const LINES: Line[] = [
  HEAD,
  ['Action', 'Rain hammers the glass. MARA (40s) trims the lamp wick by hand.'],
  ['Character', 'MARA'],
  ['Dialogue', 'Nobody comes out here in weather like this.'],
  ['Scene Heading', 'EXT. JETTY - CONTINUOUS'],
  ['Action', 'A small boat knocks against the posts. Its lantern still lit.'],
];
const BODY = ruler(docXml({ lines: LINES }));
const at = (word: string, body = BODY): [number, number] => {
  const i = body.indexOf(word);
  if (i < 0 || body.indexOf(word, i + 1) >= 0) throw new Error(`"${word}" não é única`);
  return [i, i + word.length];
};
const edit = (lines: Line[], n: number, text: string, type?: FdxParaType): FdxSendOp => ({ op: 'edit', id: uid(n), expect: lines[n - 1][1], text, ...(type ? { type } : {}) });
const del = (lines: Line[], n: number): FdxSendOp => ({ op: 'delete', id: uid(n), expect: lines[n - 1][1] });
const NEW = ['0b5f0d6e-6c3a-4c1e-9d2f-1a2b3c4d5e6f', '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f'];
const insert = (after: number, text: string, k = 0): FdxSendOp => ({ op: 'insert', afterId: uid(after), newId: NEW[k], type: 'description', text });
const scene1 = (ops: FdxSendOp[]): FdxSendScene[] => [{ key: 'one', headingId: uid(1), expectHeading: HEAD[1], ops }];

/** Envia e confere; devolve o XML. */
function send(doc: Doc, ops: FdxSendOp[]): string {
  const xml = docXml(doc);
  const out = applySendPlan(xml, scene1(ops));
  expect(out.results).toEqual([{ key: 'one', ok: true }]);
  expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
  return out.xml;
}
const refusalOf = (doc: Doc, ops: FdxSendOp[]): string | undefined => {
  const xml = docXml(doc);
  const out = applySendPlan(xml, scene1(ops));
  if (!out.results[0].ok) expect(out.xml).toBe(xml);
  return out.results[0].refusal;
};
const L2 = LINES[1][1];

describe('a régua das marcas (medida no FD 13)', () => {
  it('um emoji conta 2, a fala dupla 2 além do separador, a quebra manual 1, também em CRLF', () => {
    const lines: Line[] = [HEAD, ['Action', '\u{1F600} ab\ncd & e'], ['General', '', '\n      <DualDialogue>\n        <Paragraph Type="Dialogue"><Text>You?</Text></Paragraph>\n      </DualDialogue>'], ['Action', 'end']];
    const xml = docXml({ lines });
    const want = [HEAD[1].length + 1, '\u{1F600} ab\ncd & e'.length + 1, 3, 4];
    expect(bodyText(scanFdx(xml)).map((l) => l.length)).toEqual(want);
    expect(bodyText(scanFdx(xml.replace(/\n/g, '\r\n'))).map((l) => l.length)).toEqual(want);
  });

  const TUTORIAL = 'C:/Program Files (x86)/Final Draft 13/Tutorial/Tangle & Moss FD 13 - Script.fdxt';
  (fs.existsSync(TUTORIAL) ? it : it.skip)('tutorial do FD 13: as 12 notas caem nas palavras, e uma edição na cena 1 as leva junto', () => {
    const xml = fs.readFileSync(TUTORIAL, 'utf8').replace(/^\uFEFF/, '');
    const words = under(xml);
    expect(words.map((w) => w.slice(0, 22))).toEqual([
      'close on: A gold key', 'close on: A gold key', 'close on: A gold key', 'the key', 'the key', 'Meet TANGLE', expect.stringMatching(/^cut TO:\n/),
      'Perhaps.', 'She looks at him, as i', 'MOSSY!', 'If we lose each other,', '',
    ]);
    const paras = scanFdx(xml).paragraphs;
    const head = paras.find((p) => p.type === 'Scene Heading')!;
    const line = paras.slice(head.index + 1).find((p) => p.type === 'Action' && p.text)!;
    const out = applySendPlan(xml, [{ key: 'k', headingId: head.id!, expectHeading: head.text, ops: [{ op: 'edit', id: line.id!, expect: line.text, text: `So. ${line.text} The wind howls.` }] }]);
    expect(out.results).toEqual([{ key: 'k', ok: true }]);
    expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
    expect(under(out.xml)).toEqual(words);
    expect(marksOf(out.xml)).not.toEqual(marksOf(xml));
  });
});

describe('as notas andam com o texto delas', () => {
  it('texto que entra: empurra a nota que começa ali, não estica a que acaba ali, estica a que atravessa, o ponto fica', () => {
    const [x] = at('MARA (40s)');
    const xml = send({ lines: LINES, notes: [at('Rain'), [x - 7, x - 1], [x - 4, x + 4], [x, x + 4], [x, x], at('lantern')], ignored: [at('hammers'), at('lantern')] },
      [edit(LINES, 2, L2.replace('MARA', 'Old MARA'))]);
    expect(under(xml)).toEqual(['Rain', 'glass.', 'ss. Old MARA', 'MARA', '', 'lantern']);
    expect(marksOf(xml)[4]).toEqual([x, x]); // como no FD: presa ao que vem antes
    expect(under(xml, 'ignored')).toEqual(['hammers', 'lantern']);
  });

  it('linha apagada: a nota dela vira um ponto no lugar (nunca some), a que passa dela encolhe', () => {
    const [s, e] = at(LINES[3][1]);
    const xml = send({ lines: LINES, notes: [[s, e], at('weather'), [e - 5, e + 5], at('lantern')] }, [del(LINES, 4)]);
    expect(marksOf(xml).slice(0, 3)).toEqual([[s, s], [s, s], [s, s + 4]]);
    expect(under(xml)).toEqual(['', '', 'EXT.', 'lantern']);
  });

  it('palavra trocada: a nota fica sobre a nova, inteira, mesmo com outra edição na mesma linha', () => {
    const xml = send({ lines: LINES, notes: [at('lamp wick'), at('glass'), at('the lamp'), at('MARA (40s) trims')] },
      [edit(LINES, 2, 'Hard rain hammers the glass. MARA (50s) trims the candle by hand.')]);
    expect(under(xml)).toEqual(['candle', 'glass', 'the candle', 'MARA (50s) trims']);
  });

  it('linha inserida antes empurra; a nota no começo da linha seguinte segue nela, não na nova', () => {
    const start = at('Nobody')[0];
    const xml = send({ lines: LINES, notes: [at('Nobody'), [start, start], at('lantern')] }, [insert(3, 'She looks up.'), insert(1, 'Thunder.', 1)]);
    expect(under(xml)).toEqual(['Nobody', '', 'lantern']);
    expect(ruler(xml).slice(marksOf(xml)[1][0]).startsWith('Nobody comes')).toBe(true);
  });

  it('linha trocada por outra (apaga + insere): a nota da palavra cobre a frase nova', () => {
    const xml = send({ lines: LINES, notes: [at('weather')] }, [insert(4, 'Go home.'), del(LINES, 4)]);
    expect(under(xml)).toEqual(['Go home']);
  });

  it('só as posições mudam fora da cena; uma nota antes de tudo fica byte a byte', () => {
    const doc = { lines: LINES, notes: [at('LIGHTHOUSE'), at('lantern')] };
    const xml = docXml(doc);
    const out = send(doc, [edit(LINES, 2, `${L2} Again.`)]);
    const [a, b] = at('lantern');
    expect(out).toBe(xml.replace(`${L2}<`, `${L2} Again.<`).replace(`Range="${a},${b}"`, `Range="${a + 7},${b + 7}"`));
  });

  it('arquivo CRLF com quebra manual de linha antes da nota', () => {
    const lines: Line[] = [HEAD, ['Action', 'One\ntwo words.'], ['Scene Heading', 'EXT. B - DAY'], ['Action', 'Target here.']];
    const body = ruler(docXml({ lines }));
    const xml = docXml({ lines, notes: [at('Target', body), at('words', body)] }).replace(/\n/g, '\r\n');
    const out = applySendPlan(xml, scene1([{ op: 'edit', id: uid(2), expect: 'One two words.', text: 'One two more words.' }]));
    expect(out.results).toEqual([{ key: 'one', ok: true }]);
    expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
    expect(under(out.xml)).toEqual(['Target', 'words']);
  });
});

describe('o que segue recusado', () => {
  const ops = [edit(LINES, 2, `${L2} Again.`)];
  const note = [at('lantern')] as Array<[number, number]>;
  it.each<[string, Doc]>([
    ['texto apagado de uma revisão depois da mudança', { lines: LINES, notes: note, tail: `\n  <DeletedText>\n    <DeletedTextLocation Offset="${at('lantern')[0]}" RevisionID="1"/>\n  </DeletedText>` }],
    ['nota sem posição legível', { lines: LINES, tail: '\n  <ScriptNotes><ScriptNote Id="9" Range="?"/></ScriptNotes>' }],
    ['nota com uma posição só', { lines: LINES, tail: '\n  <ScriptNotes><ScriptNote Id="9" Range="12"/></ScriptNotes>' }],
    ['nota com a faixa invertida', { lines: LINES, notes: [[90, 80]] }],
    ['nota além do fim do texto (a régua não serve para o arquivo)', { lines: LINES, notes: [[BODY.length, BODY.length + 1]] }],
    ['conteúdo desconhecido no corpo antes da nota', { lines: [HEAD, LINES[1], ['Action', 'x', '\n      <Image Id="1"/>'], ...LINES.slice(3)], notes: [[150, 152]] }],
  ])('%s', (_why, doc) => {
    expect(refusalOf(doc, ops)).toBe('notes');
  });

  it('conteúdo desconhecido DEPOIS da última nota não atrapalha', () => {
    expect(refusalOf({ lines: [...LINES, ['Action', 'x', '\n      <Image Id="1"/>']], notes: note }, ops)).toBeUndefined();
  });
});

describe('verifySendPlan pega uma nota fora do lugar', () => {
  const [a, b] = at('lantern');
  const xml = docXml({ lines: LINES, notes: [at('LIGHTHOUSE'), [a, b]] });
  const out = applySendPlan(xml, scene1([edit(LINES, 2, `${L2} Again.`)]));
  const good = `Range="${a + 7},${b + 7}"`;
  it.each<[string, (x: string) => string]>([
    ['não deslocada', (x) => x.replace(good, `Range="${a},${b}"`)],
    ['um caractere a mais', (x) => x.replace(good, `Range="${a + 8},${b + 8}"`)],
    ['fim errado', (x) => x.replace(good, `Range="${a + 7},${b + 8}"`)],
    ['outra nota mexida', (x) => x.replace(`Range="${at('LIGHTHOUSE')}"`, 'Range="0,3"')],
    ['uma nota a menos', (x) => x.replace(/\n {4}<ScriptNote Id="2"[\s\S]*?<\/ScriptNote>/, '')],
    ['o texto da nota', (x) => x.replace('check &amp; fix', 'check')],
  ])('%s', (_why, breakIt) => {
    expect(out.xml).toContain(good);
    const broken = breakIt(out.xml);
    expect(broken).not.toBe(out.xml);
    expect(verifySendPlan(xml, broken, out.planned)).toEqual(expect.any(String));
  });
});

describe('sorteio', () => {
  it('400 envios: toda nota de palavras que ficaram continua exatamente nelas, e nenhuma some', () => {
    let seed = 20261218;
    const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    let word = 0;
    const fresh = (): string => `w${++word}${['', '.', ',', '\u2019s', '\u{1F600}'][rnd(5)]}`;
    const text = (): string => Array.from({ length: 1 + rnd(9) }, fresh).join(' ');
    for (let round = 0; round < 400; round++) {
      const lines: Line[] = [HEAD, ...Array.from({ length: 2 + rnd(5) }, (): Line => [['Action', 'Dialogue', 'Character'][rnd(3)], text()]), ['Scene Heading', 'EXT. ROAD - DAY'], ['Action', text()], ['Action', text()]];
      const body = ruler(docXml({ lines }));
      const all = [...body.matchAll(/w\d+/g)];
      const notes = Array.from({ length: 6 }, (): [number, number] => {
        const a = all[rnd(all.length)]; const b = all[Math.min(all.length - 1, all.indexOf(a) + rnd(3))];
        return [a.index!, b.index! + b[0].length];
      });
      const inScene = lines.findIndex((l, i) => i > 0 && l[0] === 'Scene Heading'); // linhas 2..inScene
      const gone = new Set<string>();
      const ops: FdxSendOp[] = [];
      for (let n = 2; n <= inScene; n++) {
        const roll = rnd(5);
        if (roll === 0) { ops.push(del(lines, n)); lines[n - 1][1].split(' ').forEach((w) => gone.add(w.match(/w\d+/)![0])); }
        if (roll === 1 || roll === 2) {
          const next = lines[n - 1][1].split(' ').flatMap((w) => {
            const r = rnd(6);
            if (r === 0) { gone.add(w.match(/w\d+/)![0]); return []; }
            if (r === 1) { gone.add(w.match(/w\d+/)![0]); return [fresh()]; }
            return r === 2 ? [fresh(), w] : [w];
          });
          ops.push(edit(lines, n, (next.length ? next : [fresh()]).join(' ')));
        }
      }
      if (rnd(2)) ops.push(insert(1 + rnd(inScene), text()));
      const xml = send({ lines, notes, ignored: notes.slice(0, 2) }, ops);
      const now = ruler(xml);
      const moved = marksOf(xml);
      expect(moved).toHaveLength(notes.length);
      // cada nota: as palavras dela que ficaram, e as pontas na 1ª e na última se ficaram todas
      const wrong = notes.filter(([a, b], i) => {
        const words = body.slice(a, b).match(/w\d+/g)!;
        const got = now.slice(...moved[i]);
        const inIt = new Set(got.match(/w\d+/g) ?? []);
        const stayed = words.filter((w) => !gone.has(w));
        const whole = stayed.length < words.length || (got.startsWith(words[0]) && got.endsWith(words[words.length - 1]));
        return !whole || stayed.some((w) => !inIt.has(w));
      });
      expect(wrong).toEqual([]);
      expect(marksOf(xml, 'ignored')).toEqual(moved.slice(0, 2));
    }
  });
});
