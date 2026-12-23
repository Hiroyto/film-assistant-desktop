/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// As notas do Final Draft num envio pelo caminho REAL: o roteiro do app ->
// computeOutgoing (o plano) -> applySendPlan/verifySendPlan (o arquivo). O plano
// casa por posição as linhas mudadas, então as palavras de uma linha podem sair
// no parágrafo de outra: a nota tem de seguir as palavras. Os casos vieram de uma
// revisão (18/dez/2026) em que a nota caía em outras palavras sem aviso nenhum.
jest.mock('./fdxClient', () => ({}));
jest.mock('./freeformApi', () => ({}));
jest.mock('./storySession', () => ({}));
jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn(async () => ({})) }));

import type { FdxSendScene as ShellScene } from '../../shell/src/ipc/channels';
import { parseFdx } from '../../shell/src/fdx/parse';
import { applySendPlan, verifySendPlan } from '../../shell/src/fdx/send';
import { bodyText, scanFdx } from '../../shell/src/fdx/spans';
import { computeOutgoing } from './fdxSync';

type AppLine = [type: string, text: string];
const FD: Record<string, string> = { scene: 'Scene Heading', description: 'Action', character: 'Character', dialogue: 'Dialogue', parenthetical: 'Parenthetical' };
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const uid = (n: number): string => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const fileOf = (lines: AppLine[], notes: Array<[number, number]>): string => [
  '<?xml version="1.0" encoding="UTF-8" standalone="no" ?>', '<FinalDraft DocumentType="Script" Template="No" Version="5">', '  <Content>',
  ...lines.map(([t, x], i) => `    <Paragraph Type="${FD[t]}" id="${uid(i + 1)}">\n      <Text>${esc(x)}</Text>\n    </Paragraph>`),
  '  </Content>', '  <Revisions ActiveSet="1" RevisionMode="No"/>',
  `  <ScriptNotes>${notes.map(([a, b], i) => `\n    <ScriptNote Id="${i + 1}" Range="${a},${b}"/>`).join('')}\n  </ScriptNotes>`, '</FinalDraft>', '',
].join('\n');
const bodyOf = (xml: string): string => bodyText(scanFdx(xml)).join('');
let fresh = 0;

/** Envia o roteiro do app para o arquivo; devolve o texto e as notas de depois. */
function throughApp(before: AppLine[], after: AppLine[], notes: Array<[number, number]>): { body: string; notes: Array<[number, number]>; under: string[] } {
  const xml = fileOf(before, notes);
  const parsed = parseFdx(xml);
  const html = after.map(([t, x], i) => `<p${i ? '' : ' data-scene-id="e1"'} data-line-type="${t}">${esc(x)}</p>`).join('');
  const { plans } = computeOutgoing({
    cards: [{ eventId: 'e1', title: 'Card', html, fileScenes: parsed.scenes as never }],
    file: { fileName: 'a.fdx', ok: true, format: 'fdx', flags: { revisionMode: false, lockedPages: false, hasIds: true }, encodingOk: true, sha256: 'x', dirty: false },
    newId: () => `bbbbbbbb-0000-4000-8000-${String(++fresh).padStart(12, '0')}`, now: 'T',
  });
  const out = applySendPlan(xml, Object.values(plans).map((p) => p.send) as ShellScene[]);
  expect(out.results.map((r) => r.refusal ?? 'ok')).toEqual(out.results.map(() => 'ok'));
  expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
  const body = bodyOf(out.xml);
  expect(body).toBe(after.map(([, x]) => `${x}\n`).join(''));
  const moved = scanFdx(out.xml).marks.map((m) => m.at!);
  return { body, notes: moved, under: moved.map(([a, b]) => body.slice(a, b)) };
}
/** A nota sobre a k-ésima vez (0 = a 1ª) que `text` aparece no corpo. */
const noteOn = (lines: AppLine[], text: string, k = 0): [number, number] => {
  const body = lines.map(([, x]) => `${x}\n`).join('');
  let at = body.indexOf(text);
  for (let i = 0; i < k; i++) at = body.indexOf(text, at + 1);
  if (at < 0) throw new Error(`"${text}" não achado`);
  return [at, at + text.length];
};

const H: AppLine = ['scene', 'INT. LIGHTHOUSE - NIGHT'];
const A: AppLine = ['description', 'Rain hammers the glass.'];
const B: AppLine = ['description', 'MARA (40s) trims the lamp wick by hand.'];
const REST: AppLine[] = [['character', 'MARA'], ['dialogue', 'Only me.'], ['character', 'JOE'], ['dialogue', 'Go home, Joe.']];
const act = (text: string): AppLine => ['description', text];

describe('a nota segue as palavras, também quando elas saem no parágrafo de outra linha', () => {
  const SCENE = [H, A, B, ...REST];
  it.each<[string, AppLine[], Array<[string, string]>]>([
    ['apagar a linha de cima e mudar o fim da outra', [H, act('MARA (40s) trims the lamp wick slowly.'), ...REST], [['lamp wick', 'lamp wick'], ['glass', '']]],
    ['linha nova antes e o mesmo retoque', [H, A, act('Thunder rolls over the sea.'), act('MARA (40s) trims the lamp wick slowly.'), ...REST], [['lamp wick', 'lamp wick'], ['glass', 'glass'], ['by hand', 'slowly']]],
    ['dividir a linha em duas', [H, A, act('MARA (40s) trims'), act('the lamp wick by hand.'), ...REST], [['lamp wick', 'lamp wick'], ['MARA (40s)', 'MARA (40s)']]],
    ['juntar duas linhas', [H, act(`${A[1]} ${B[1]}`), ...REST], [['lamp wick', 'lamp wick'], ['glass', 'glass']]],
    ['parêntese antes da fala e a fala mudada', [H, A, B, REST[0], ['parenthetical', '(softly)'], ['dialogue', 'Only me, Mara.'], ...REST.slice(2)], [['Only me', 'Only me'], ['Go home', 'Go home']]],
    ['cortar a primeira troca de falas e mexer na segunda', [H, A, B, REST[2], ['dialogue', 'Go home now, Joe.']], [['Go home, Joe.', 'Go home now, Joe.'], ['Joe.', 'Joe.'], ['Only me.', '']]],
    ['trocar duas linhas de lugar', [H, act(B[1]), act(A[1]), ...REST], [['lamp wick', 'lamp wick'], ['hammers the glass', 'hammers the glass']]],
    ['reescrever a linha inteira', [H, A, act('She checks every window twice.'), ...REST], [['lamp wick', 'She checks every window twice'], ['glass', 'glass']]],
    ['apagar só a linha da nota', [H, A, ...REST], [['lamp wick', ''], ['glass', 'glass']]],
  ])('%s', (_why, after, want) => {
    const out = throughApp(SCENE, after, want.map(([on]) => noteOn(SCENE, on)));
    expect(out.under).toEqual(want.map(([, now]) => now));
  });

  it('a linha apagada deixa a nota no começo da que vem depois, nunca numa palavra alheia', () => {
    const out = throughApp(SCENE, [H, act('Rain hammers the window.'), ...REST], [noteOn(SCENE, 'lamp wick')]);
    expect(out.under).toEqual(['']);
    expect(out.body.slice(out.notes[0][0]).startsWith('MARA\nOnly me.')).toBe(true);
  });

  it.each<[string, string, string, Array<[text: string, which: number, now: string, nowWhich: number]>]>([
    ['frase nova que começa igual', 'She opens the door.', 'She waits. She opens the door.', [['She opens', 0, 'She opens', 0], ['She', 0, 'She', 1]]],
    ['o nome repetido na frase nova', 'MARA (40s) trims the wick.', 'MARA looks up. MARA (40s) trims the wick.', [['MARA (40s)', 0, 'MARA (40s)', 0], ['MARA', 0, 'MARA', 1]]],
    ['a 1ª de duas frases iguais no começo sai', 'MARA turns. MARA (40s) leaves.', 'MARA (40s) leaves.', [['MARA', 1, 'MARA', 0], ['MARA (40s)', 0, 'MARA (40s)', 0]]],
    ['reticências não valem mais que um nome', 'Wait... MARA stops.', 'MARA waits... then stops.', [['MARA', 0, 'MARA', 0]]],
    ['travessões não valem mais que palavras', 'Wind -- rain -- MARA runs.', 'MARA runs -- wind -- rain.', [['MARA runs', 0, 'MARA runs', 0]]],
    ['idem, com a frase trocando de lugar', 'Nothing... MARA breathes.', 'MARA listens. Nothing... She breathes.', [['MARA', 0, 'MARA', 0]]],
    ['a palavra trocada cobre só a frase dela', 'She trims it by hand.', 'She trims it by candlelight. She hums. Rain falls outside.', [['hand', 0, 'candlelight', 0]]],
  ])('%s', (_why, was, now, notes) => {
    const before = [H, act(was)];
    const after = [H, act(now)];
    expect(throughApp(before, after, notes.map(([text, k]) => noteOn(before, text, k))).notes).toEqual(notes.map(([, , text, k]) => noteOn(after, text, k)));
  });
});

describe('sorteio pelo app', () => {
  it('500 envios: linhas divididas, juntadas, trocadas, apagadas e mudadas; nenhuma nota larga uma palavra que ficou', () => {
    let seed = 18122026;
    const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    let w = 0;
    const word = (): string => `w${++w}q`; // o "q" fecha a palavra: w1q não está dentro de w12q
    const types = ['description', 'description', 'dialogue', 'character'];
    const line = (): AppLine => [types[rnd(4)], Array.from({ length: 1 + rnd(9) }, word).join(' ') + ['.', '...', '', ' & more.'][rnd(4)]];
    for (let round = 0; round < 500; round++) {
      const before: AppLine[] = [H, ...Array.from({ length: 2 + rnd(7) }, line)];
      const body = before.map(([, x]) => `${x}\n`).join('');
      const all = [...body.matchAll(/w\d+q/g)];
      const notes = Array.from({ length: 8 }, (): [number, number] => {
        const i = rnd(all.length); const last = all[Math.min(all.length - 1, i + rnd(3))];
        return [all[i].index!, last.index! + last[0].length];
      });
      // e mais algumas em qualquer lugar (meia palavra, só o ponto, de uma linha a outra, um ponto): o envio nunca é barrado
      for (let k = 0; k < 8; k++) { const a = rnd(body.length); notes.push([a, Math.min(body.length, a + rnd(4) * rnd(12))]); }
      const after: AppLine[] = [H];
      for (let i = 1; i < before.length; i++) {
        const [t, x] = before[i];
        const roll = rnd(10);
        if (roll === 0) continue; // apagada
        if (roll === 1) after.push(line()); // uma nova antes
        const words = x.split(' ');
        if (roll === 2 && words.length > 1) { const k = 1 + rnd(words.length - 1); after.push([t, words.slice(0, k).join(' ')], [t, words.slice(k).join(' ')]); continue; }
        if (roll === 3 && after.length > 1) { const p = after[after.length - 1]; after[after.length - 1] = [p[0], `${p[1]} ${x}`]; continue; }
        if (roll >= 4 && roll <= 6) {
          const next = words.flatMap((q) => { const r = rnd(7); return r === 0 ? [] : r === 1 ? [word()] : r === 2 ? [word(), q] : [q]; });
          after.push([t, next.join(' ') || word()]);
        } else after.push([t, x]);
      }
      if (after.length === 1) after.push(line());
      const out = throughApp(before, after, notes);
      const still = new Set(out.body.match(/w\d+q/g) ?? []);
      expect(out.notes.filter(([a, b]) => a > b || b > out.body.length)).toEqual([]);
      const wrong = notes.slice(0, 8).filter(([a, b], i) => {
        const mine = body.slice(a, b).match(/w\d+q/g)!;
        const got = out.under[i];
        const stayed = mine.filter((q) => still.has(q));
        const ends = stayed.length < mine.length || (got.startsWith(mine[0]) && got.endsWith(mine[mine.length - 1]));
        return !ends || stayed.some((q) => !got.includes(q));
      });
      expect(wrong.map(([a, b]) => body.slice(a, b))).toEqual([]);
    }
  });
});
