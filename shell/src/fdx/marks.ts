// marks.ts — as marcas que o Final Draft guarda POR POSIÇÃO no texto do corpo
// (as notas do roteiro, as faixas que o corretor ignora; ver FdxMark em ./spans)
// andam junto do texto delas quando um envio muda o que vem antes.
//
// A régua (bodyText) e o que o FD faz com uma nota foram medidos no FD 13 do
// Windows em 18/dez/2026: texto que entra logo antes de uma nota a empurra; logo
// depois, não a estica; no meio, estica; a nota de um trecho apagado vira um
// ponto no lugar dele, e nunca some. Aqui é igual, menos numa coisa: no app o
// roteirista não vê as notas, então a nota de uma palavra TROCADA fica sobre o
// que entrou no lugar dela (no FD, digitar por cima da seleção a reduz a um ponto).
//
// A nota segue as PALAVRAS, não o parágrafo: o plano do envio (diffScene, em
// src/lib/fdxSync.ts) casa por posição as linhas mudadas, e as palavras de uma
// linha podem sair no parágrafo de outra. Por isso cada trecho mudado (as linhas
// entre duas que não mudaram) é comparado inteiro.
//
// PURO (sem electron/fs): o jest importa direto.
import { bodyOffsets, bodyText, scanFdx } from './spans';
import type { FdxMark, FdxSpans } from './spans';

/** Um trecho que sobreviveu: [from, to) na régua de antes = [now, …) na de agora. */
interface Kept {
  from: number;
  to: number;
  now: number;
}

/** A maior posição que SEGURA as cenas: até onde vai uma marca que o app não
 *  sabe levar junto (-Infinity = nenhuma). O texto apagado de revisões (a régua não foi
 *  medida para ele); e todas, se uma não é legível ou se a régua não serve para
 *  este arquivo (um conteúdo desconhecido antes da última marca, ou uma marca
 *  além do fim do texto). */
export function marksHold(spans: FdxSpans): number {
  if (!spans.marks.length) return -Infinity;
  const ends = spans.marks.map((m) => (m.at ? m.at[1] : Infinity));
  const last = Math.max(...ends);
  const offsets = bodyOffsets(bodyText(spans));
  const total = offsets[offsets.length - 1];
  if (last > total || spans.paragraphs.some((p) => p.odd && offsets[p.index] < last)) return last;
  return Math.max(...spans.marks.map((m, i) => (m.kind === 'deleted' ? ends[i] : -Infinity)));
}

// ---- o que sobreviveu ---------------------------------------------------------

/** Palavras, o fim de uma linha, os outros espaços e cada sinal de pontuação. */
const TOKEN = /[\p{L}\p{N}\p{M}_'\u2019]+|\n|[^\S\n]+|[^\p{L}\p{N}\p{M}_'\u2019\s]/gu;
const WORDY = /[\p{L}\p{N}]/u;
/** Acima disto a tabela de um trecho é grande demais (um roteiro inteiro reescrito). */
const MAX_TABLE = 4_000_000;

type Pair = [number, number];

/** Empurra cada vão de um lado só (uma frase que entrou ou saiu) para o começo de
 *  uma frase ou linha, quando o mesmo texto cabe nos dois lugares: em "She opens."
 *  -> "She waits. She opens.", entrou "She waits. ", não "waits. She ". */
function settleGaps(a: string[], b: string[], pairs: Pair[]): void {
  for (let g = 0; g <= pairs.length; g++) {
    const [pi, pj] = g ? pairs[g - 1] : [-1, -1];
    const [ni, nj] = g < pairs.length ? pairs[g] : [a.length, b.length];
    const inA = ni - pi - 1;
    const inB = nj - pj - 1;
    if ((inA === 0) === (inB === 0)) continue;
    const t = inA ? a : b; // o lado que tem o trecho a mais
    const n = inA || inB;
    const at = inA ? pi + 1 : pj + 1;
    const opens = (h: number): boolean => h === 0 || t[h - 1] === '\n' || (/^\s/.test(t[h - 1]) && /[.!?:;"\u201d)]/.test(t[h - 2] ?? ''));
    if (opens(at)) continue;
    let left = 0;
    while (left < g && pairs[g - 1 - left][0] === pi - left && pairs[g - 1 - left][1] === pj - left && t[at - 1 - left] === t[at + n - 1 - left] && !opens(at - left)) left++;
    if (left && opens(at - left)) {
      for (let k = 1; k <= left; k++) pairs[g - k] = inA ? [pairs[g - k][0] + n, pairs[g - k][1]] : [pairs[g - k][0], pairs[g - k][1] + n];
      continue;
    }
    let right = 0;
    while (g + right < pairs.length && pairs[g + right][0] === ni + right && pairs[g + right][1] === nj + right && t[at + right] === t[at + n + right] && !opens(at + right)) right++;
    if (right && opens(at + right)) {
      for (let k = 0; k < right; k++) pairs[g + k] = inA ? [pairs[g + k][0] - n, pairs[g + k][1]] : [pairs[g + k][0], pairs[g + k][1] - n];
      g += right;
    }
  }
}

/** Os trechos iguais entre dois textos, por palavras inteiras ("lamp" ->
 *  "lantern" é uma troca, não um "la" que ficou). `rough` = sem a tabela: só o
 *  começo e o fim iguais. null = a tabela seria grande demais. */
function keptInText(before: string, after: string, rough = false): Kept[] | null {
  const a = before.match(TOKEN) ?? [];
  const b = after.match(TOKEN) ?? [];
  const pairs: Pair[] = [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) { pairs.push([head, head]); head++; }
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  // o meio: a maior sequência comum (os espaços entram depois: sozinhos, casam com
  // qualquer um). Uma palavra vale mais que toda a pontuação: "..." não vence um nome.
  const solid = (t: string[]): number[] => t.map((_, i) => i).filter((i) => i >= head && i < t.length - tail && (t[i] === '\n' || !/^\s/.test(t[i])));
  const wa = solid(a);
  const wb = solid(b);
  if (wa.length && wb.length && !rough) {
    if (wa.length * wb.length > MAX_TABLE) return null;
    const w = wb.length + 1;
    const worth = wa.map((i) => (WORDY.test(a[i]) ? 1000 : 1));
    const best = new Uint32Array((wa.length + 1) * w);
    for (let i = wa.length - 1; i >= 0; i--) {
      for (let j = wb.length - 1; j >= 0; j--) {
        best[i * w + j] = a[wa[i]] === b[wb[j]] ? best[(i + 1) * w + j + 1] + worth[i] : Math.max(best[(i + 1) * w + j], best[i * w + j + 1]);
      }
    }
    for (let i = 0, j = 0; i < wa.length && j < wb.length;) {
      if (a[wa[i]] === b[wb[j]]) pairs.push([wa[i++], wb[j++]]);
      else if (best[(i + 1) * w + j] >= best[i * w + j + 1]) i++;
      else j++;
    }
  }
  for (let k = tail; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  // o espaço encostado numa palavra que ficou também ficou
  const all: Pair[] = [];
  for (let k = 0; k <= pairs.length; k++) {
    const [i, j] = k ? pairs[k - 1] : [-1, -1];
    const [ni, nj] = k < pairs.length ? pairs[k] : [a.length, b.length];
    if (k) all.push([i, j]);
    const left = i + 1 < ni && j + 1 < nj && a[i + 1] === b[j + 1] ? 1 : 0;
    if (left) all.push([i + 1, j + 1]);
    if (i + 1 + left < ni && j + 1 + left < nj && a[ni - 1] === b[nj - 1]) all.push([ni - 1, nj - 1]);
  }
  settleGaps(a, b, all);
  const oa = bodyOffsets(a);
  const ob = bodyOffsets(b);
  return all.map(([i, j]) => ({ from: oa[i], to: oa[i + 1], now: ob[j] }));
}

/** Um trecho mudado: [from, to) na régua de antes, [now, nowTo) na de agora. */
interface Run { from: number; to: number; now: number; nowTo: number }

interface Alignment {
  before: string;
  after: string;
  /** Onde começa cada linha de antes, e onde começa a de mesmo id agora (null = apagada). */
  lines: Array<{ at: number; now: number | null }>;
  runs: Run[];
  kept: Kept[];
}

/** Casa as linhas que não mudaram pelos ids (a ordem nunca muda num envio) e
 *  compara cada trecho entre elas. Lança se os ids não casam. */
function align(oldSpans: FdxSpans, newSpans: FdxSpans): Alignment {
  const before = bodyText(oldSpans);
  const after = bodyText(newSpans);
  const oa = bodyOffsets(before);
  const ob = bodyOffsets(after);
  const oldIds = new Set(oldSpans.paragraphs.map((p) => p.id));
  const newIds = new Set(newSpans.paragraphs.map((p) => p.id));
  const kept: Kept[] = [];
  const add = (k: Kept): void => {
    const last = kept[kept.length - 1];
    if (last && last.to === k.from && last.now + last.to - last.from === k.now) last.to = k.to;
    else kept.push({ ...k });
  };
  const addAll = (list: Kept[], from: number, now: number): void => list.forEach((k) => add({ from: from + k.from, to: from + k.to, now: now + k.now }));
  const runs: Run[] = [];
  const same: Pair[] = []; // as linhas de mesmo id do trecho em aberto
  let i0 = 0;
  let j0 = 0;
  const close = (i: number, j: number): void => {
    if (i > i0 || j > j0) {
      runs.push({ from: oa[i0], to: oa[i], now: ob[j0], nowTo: ob[j] });
      const whole = keptInText(before.slice(i0, i).join(''), after.slice(j0, j).join(''));
      if (whole) addAll(whole, oa[i0], ob[j0]);
      else for (const [x, y] of same) addAll(keptInText(before[x], after[y]) ?? keptInText(before[x], after[y], true)!, oa[x], ob[y]);
    }
    same.length = 0;
  };
  const lines: Alignment['lines'] = [];
  let j = 0;
  for (let i = 0; i < before.length; i++) {
    const id = oldSpans.paragraphs[i].id;
    while (j < after.length && newSpans.paragraphs[j].id !== id && !oldIds.has(newSpans.paragraphs[j].id)) j++; // linhas novas
    if (j < after.length && newSpans.paragraphs[j].id === id) {
      lines.push({ at: oa[i], now: ob[j] });
      if (before[i] === after[j]) {
        close(i, j);
        add({ from: oa[i], to: oa[i + 1], now: ob[j] });
        i0 = i + 1;
        j0 = j + 1;
      } else same.push([i, j]);
      j++;
    } else if (!newIds.has(id)) lines.push({ at: oa[i], now: null });
    else throw new Error('the lines of the patched file are out of order');
  }
  while (j < after.length && !oldIds.has(newSpans.paragraphs[j].id)) j++;
  if (j !== after.length) throw new Error('the lines of the patched file are out of order');
  close(before.length, after.length);
  return { before: before.join(''), after: after.join(''), lines, runs, kept };
}

// ---- a posição nova ---------------------------------------------------------------

/** Onde `text` (tirado de `from` em `before`) está em `after`, se ele tem palavra
 *  e aparece uma vez só em cada um, inteiro ("cat" não é o de "concatenate"). */
function onlyPlace(text: string, before: string, from: number, after: string): number | null {
  if (!WORDY.test(text) || before.indexOf(text) !== from || before.indexOf(text, from + 1) >= 0) return null;
  const at = after.indexOf(text);
  if (at < 0 || after.indexOf(text, at + 1) >= 0) return null;
  const cuts = (s: string, p: number): boolean => p > 0 && p < s.length && /[\p{L}\p{N}]{2}/u.test(s.slice(p - 1, p + 1));
  const glued = (cuts(after, at) && !cuts(before, from)) || (cuts(after, at + text.length) && !cuts(before, from + text.length));
  return glued ? null : at;
}

/** O fim de uma frase ou de uma linha. */
const BREAK = /[.!?]+(?=[\s"\u201d)]|$)|\n/;

/** A 1ª frase de after[a, b), sem espaço nas pontas. */
function firstPiece(after: string, a: number, b: number): [number, number] {
  let from = a;
  while (from < b && /\s/.test(after[from])) from++;
  const cut = BREAK.exec(after.slice(from, b));
  let to = cut ? from + cut.index : b;
  while (to > from && /\s/.test(after[to - 1])) to--;
  return [from, to];
}

/** A posição nova de uma marca. */
function moveOne([from, to]: [number, number], al: Alignment): [number, number] {
  const { before, after, kept } = al;
  const holding = (pos: number): Kept | undefined => kept.find((k) => k.from <= pos && pos < k.to);
  const nowOf = (pos: number): number | null => { const k = holding(pos); return k ? k.now + pos - k.from : null; };
  /** Fim (na régua de agora) do último trecho que sobreviveu antes de `pos`. */
  const endBefore = (pos: number): number => {
    let end = 0;
    for (const k of kept) if (k.from < pos) end = k.now + Math.min(pos, k.to) - k.from;
    return end;
  };
  /** Começo (na régua de agora) do primeiro trecho que sobreviveu a partir de `pos`. */
  const startAfter = (pos: number): number => {
    const k = kept.find((x) => x.to > pos);
    return k ? k.now + Math.max(pos, k.from) - k.from : after.length;
  };
  if (from === to) {
    const line = al.lines.find((l) => l.at === from);
    if (!line) { const p = nowOf(from - 1); return p === null ? [endBefore(from), endBefore(from)] : [p + 1, p + 1]; } // presa ao que vem antes dela, como no FD
    const p = before[from] === '\n' ? null : nowOf(from);
    const start = p === null ? null : after.lastIndexOf('\n', p - 1) + 1; // o começo da linha onde a 1ª palavra dela está
    const at = start !== null && start === line.now ? start : p ?? line.now ?? endBefore(from);
    return [at, at];
  }
  const text = before.slice(from, to);
  const whole = holding(from);
  if (whole && to <= whole.to) return [whole.now + from - whole.from, whole.now + to - whole.from];
  // o mesmo texto, inconfundível, no trecho mudado ou no roteiro inteiro (uma linha
  // que trocou de lugar); só se ela está toda em linhas mudadas: a ponta que está
  // numa linha que não mudou não sai dela
  const run = al.runs.find((r) => r.from <= from && to <= r.to);
  if (run) {
    const near = onlyPlace(text, before.slice(run.from, run.to), from - run.from, after.slice(run.now, run.nowTo));
    const place = near !== null ? run.now + near : onlyPlace(text, before, from, after);
    if (place !== null) return [place, place + text.length];
  }

  /** O que ficou dela: as palavras (nas linhas mudadas, um espaço ou uma vírgula
   *  iguais não dizem nada) e tudo o que está em linhas que não mudaram. */
  const changed = (pos: number): boolean => al.runs.some((r) => r.from <= pos && pos < r.to);
  const stayed: number[] = [];
  for (let p = from; p < to; p++) if (holding(p) && (WORDY.test(before[p]) || !changed(p))) stayed.push(p);
  if (!stayed.length) {
    // nenhuma: o que entrou entre as palavras vizinhas que ficaram
    const word = (pos: number, step: 1 | -1): number | null => {
      for (let p = pos; p >= 0 && p < before.length; p += step) if (WORDY.test(before[p]) && holding(p)) return p;
      return null;
    };
    const prev = word(from - 1, -1);
    const next = word(to, 1);
    const left = prev === null ? 0 : nowOf(prev)! + 1;
    const right = next === null ? after.length : nowOf(next)!;
    const inLine = (p: number | null): p is number => p !== null && !before.slice(Math.min(p, from), Math.max(p, to)).includes('\n');
    let at = endBefore(from);
    let piece: [number, number] = [at, at];
    if (inLine(prev)) piece = firstPiece(after, left, right);
    else if (inLine(next)) piece = lastPiece(after, left, right);
    else {
      // a linha dela saiu inteira: só uma linha inteira que entrou ocupa o lugar
      at = Math.min(prev === null ? 0 : after.indexOf('\n', left) + 1, right);
      const end = after.indexOf('\n', at);
      piece = end >= 0 && end <= right ? firstPiece(after, at, end) : [at, at];
    }
    return WORDY.test(after.slice(...piece)) ? piece : [at, at];
  }
  // parte ficou: cada ponta que saiu cobre o que entrou no lugar, até o fim da frase
  const first = stayed[0];
  const last = stayed[stayed.length - 1];
  let start = nowOf(from) ?? lastPiece(after, endBefore(from), nowOf(first)!)[0];
  let end = (nowOf(to - 1) ?? -1) + 1;
  if (!end) {
    const a = nowOf(last)! + 1;
    const b = startAfter(to);
    const [, pieceEnd] = firstPiece(after, a, b);
    end = WORDY.test(after.slice(a, pieceEnd)) ? pieceEnd : a;
  }
  start = Math.min(start, nowOf(first)!);
  end = Math.max(end, nowOf(last)! + 1);
  return [start, end];
}

/** A última frase de after[a, b), sem espaço nas pontas (um ponto em b sem nenhuma). */
function lastPiece(after: string, a: number, b: number): [number, number] {
  let to = b;
  while (to > a && /\s/.test(after[to - 1])) to--;
  let from = a;
  for (let cut = BREAK.exec(after.slice(from, to)); cut; cut = BREAK.exec(after.slice(from, to))) from += cut.index + cut[0].length;
  while (from < to && !WORDY.test(after[from])) from++;
  return from < to ? [from, to] : [b, b];
}

/** Escreve as posições `at` nas marcas (na ordem de `marks`). */
function writeMarks(xml: string, marks: FdxMark[], at: Array<[number, number] | null>): string {
  const slots = marks.flatMap((m, i) => {
    const pos = at[i];
    const same = !pos || (!!m.at && m.at[0] === pos[0] && m.at[1] === pos[1]);
    return same ? [] : m.slots.map((s) => ({ ...s, text: s.holds === 'range' ? `${pos![0]},${pos![1]}` : String(pos![s.holds === 'from' ? 0 : 1]) }));
  });
  return putSlots(xml, slots);
}

function putSlots(xml: string, list: Array<{ start: number; end: number; text: string }>): string {
  const slots = [...list].sort((a, b) => a.start - b.start);
  const out: string[] = [];
  let pos = 0;
  for (const s of slots) {
    out.push(xml.slice(pos, s.start), s.text);
    pos = s.end;
  }
  out.push(xml.slice(pos));
  return out.join('');
}

/** O XML remendado com as marcas levadas junto do texto delas. `before` = a
 *  varredura do XML de antes; em `patched` as marcas ainda têm as posições de
 *  antes. Lança se as linhas não casam (quem chama recusa o envio). */
export function moveMarks(before: FdxSpans, patched: string): string {
  if (!before.marks.some((m) => m.at && m.kind !== 'deleted')) return patched;
  const now = scanFdx(patched);
  if (now.marks.length !== before.marks.length) throw new Error('the marks of the patched file changed');
  const al = align(before, now);
  return writeMarks(patched, now.marks, before.marks.map((m) => (m.at && m.kind !== 'deleted' ? moveOne(m.at, al) : null)));
}

/** O XML com as marcas de `spans` escritas de novo como estão em `from`, letra por letra. */
export function withMarkValues(xml: string, spans: FdxSpans, from: FdxSpans): string {
  return putSlots(xml, spans.marks.flatMap((m, i) => m.slots.flatMap((s, k) => {
    const raw = from.marks[i].slots[k]?.raw;
    return raw === undefined || raw === s.raw ? [] : [{ ...s, text: raw }];
  })));
}

/**
 * Confere as marcas do arquivo remendado SEM refazer a conta de moveMarks: as
 * mesmas marcas, na mesma ordem; nenhuma fora do texto; a ponta de uma marca numa
 * linha que não mudou continua na mesma linha e no mesmo caractere; uma nota de
 * texto inconfundível (uma vez só antes e depois) está sobre ele; e as do texto
 * apagado, no lugar. null = confere; senão o motivo.
 */
export function checkMarks(before: FdxSpans, now: FdxSpans): string | null {
  if (before.marks.length !== now.marks.length) return 'the number of notes or marks changed';
  if (!before.marks.length) return null;
  const la = bodyText(before);
  const lb = bodyText(now);
  const oa = bodyOffsets(la);
  const ob = bodyOffsets(lb);
  const bodyOld = la.join('');
  const bodyNew = lb.join('');
  const textNow = new Map(now.paragraphs.map((p, i) => [p.id, lb[i]]));
  /** A linha e o caractere em que uma posição cai. */
  const where = (spans: FdxSpans, offsets: number[], pos: number): { index: number; id?: string; k: number } => {
    let index = 0;
    while (index < spans.paragraphs.length - 1 && offsets[index + 1] <= pos) index++;
    return { index, id: spans.paragraphs[index]?.id, k: pos - offsets[index] };
  };
  for (let i = 0; i < before.marks.length; i++) {
    const a = before.marks[i];
    const b = now.marks[i];
    if (a.kind !== b.kind || !a.at !== !b.at) return `mark ${i + 1} changed`;
    if (!a.at || !b.at) continue;
    if (a.kind === 'deleted') {
      if (a.at[0] !== b.at[0]) return `mark ${i + 1}: a revision mark moved`;
      continue;
    }
    if (b.at[1] > ob[ob.length - 1] && a.at[1] <= oa[oa.length - 1]) return `mark ${i + 1} is past the end of the text`;
    const text = bodyOld.slice(...a.at);
    const firstLine = where(before, oa, a.at[0]).index;
    const lastLine = where(before, oa, Math.max(a.at[0], a.at[1] - 1)).index;
    const allChanged = before.paragraphs.slice(firstLine, lastLine + 1).every((p, k) => textNow.get(p.id) !== la[firstLine + k]);
    if (text && allChanged && bodyNew.slice(...b.at) !== text) {
      const at = onlyPlace(text, bodyOld, a.at[0], bodyNew);
      if (at !== null && at !== b.at[0]) return `mark ${i + 1} is not on its words`;
    }
    // as pontas: o primeiro e o último caractere (num ponto, o que vem antes dele;
    // no começo de uma linha, o próprio lugar)
    const back = oa.includes(a.at[0]) && a.at[0] < oa[oa.length - 1] ? 0 : 1;
    const ends: Array<[number, number]> = text ? [[a.at[0], b.at[0]], [a.at[1] - 1, b.at[1] - 1]] : [[a.at[0] - back, b.at[0] - back]];
    for (const [pa, pb] of ends) {
      const wa = where(before, oa, pa);
      if (textNow.get(wa.id) !== la[wa.index]) continue; // a linha mudou ou saiu
      const wb = where(now, ob, pb);
      if (wb.id !== wa.id || wb.k !== wa.k) return `mark ${i + 1} moved off its words`;
    }
  }
  return null;
}
