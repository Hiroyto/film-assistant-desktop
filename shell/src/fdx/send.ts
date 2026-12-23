// send.ts — "Send to Final Draft" (fase 1): a escrita cirúrgica no .fdx observado.
//
// O renderer (lib/fdxSync) manda um PLANO por cena do arquivo — editar o texto
// de uma linha, mudar o tipo, inserir uma linha, apagar uma linha — ancorado
// nos ids que o próprio Final Draft grava em cada <Paragraph>. Daqui:
//
//   1. applySendPlan (PURO): confere cada cena (slugline e textos que o plano
//      viu) e troca SÓ os bytes dos parágrafos editados, achados pelos offsets
//      de ./spans. Nada fora deles é re-serializado.
//   2. verifySendPlan (PURO): reparseia o antes e o depois com o parseFdx e
//      confere que cada cena fora do plano saiu idêntica, que as do plano saíram
//      exatamente como o plano mandou, que os marcadores do arquivo não mudaram
//      e que os bytes fora das cenas do plano são os mesmos.
//   3. createFdxSender (fs, sem electron): o pipeline de I/O do FDX_SEND — lista
//      de permissão (só o arquivo observado), um envio por vez, sonda de "aberto
//      no Final Draft", sha256 da leitura do plano, cópias (fixa, 'before',
//      cópia visível no 1º envio), escrita atômica (temp na mesma pasta + fsync +
//      rename com retry), releitura conferida (senão volta os bytes de antes),
//      cópia 'after' e o eco (releitura na fila do watcher, origin 'self').
//      Também FDX_PROBE, FDX_BACKUPS, FDX_RESTORE e FDX_REVEAL.
//
// Medido no Final Draft 13 (Windows): com o documento aberto o FD trava o
// arquivo (open r+ / escrita -> EBUSY, rename por cima -> EPERM; ler e copiar
// funcionam) e solta ao fechar; o FD aceita os remendos daqui sem marcar o
// documento como alterado. macOS não foi medido: lá a sonda não detecta e o
// roteirista confirma que fechou o arquivo.
//
// O registro dos handlers IPC fica no watcher.ts (registerFdx), que tem a fila
// de leituras e o arquivo observado.
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { XMLValidator } from 'fast-xml-parser';
import type {
  FdxBackupEntry,
  FdxParagraph,
  FdxParaType,
  FdxPayload,
  FdxProbeResult,
  FdxRestoreRequest,
  FdxSceneRefusal,
  FdxSendOp,
  FdxSendRefusal,
  FdxSendRequest,
  FdxSendResult,
  FdxSendScene,
  FdxSendSceneResult,
} from '../ipc/channels';
import { lineTypeOf, parseFdx } from './parse';
import { checkMarks, marksHold, moveMarks, withMarkValues } from './marks';
import { bodyOffsets, bodyText, cleanText, fileFlags, isSceneHeadingType, scanFdx, wsBefore } from './spans';
import type { FdxParaSpan, FdxRunSpan, FdxSpans } from './spans';
import { decodeFdxBytes } from './fileMeta';
import {
  addHistoryCopy,
  ensurePinned,
  getVisibleCopy,
  goneCoworkedFile,
  isCopyOfGoneFile,
  linkMovedFile,
  listBackupEntries,
  makeVisibleCopy,
  removeHistoryCopy,
  samePath,
} from './backups';

// ---- remendo (PURO) ---------------------------------------------------------

/** Tipo de linha do editor -> Type do Final Draft (o inverso do lineTypeOf). */
export const FD_TYPE_OF: Record<FdxParaType, string> = {
  scene: 'Scene Heading',
  description: 'Action',
  character: 'Character',
  parenthetical: 'Parenthetical',
  dialogue: 'Dialogue',
  transition: 'Transition',
};

/** Types do FD que o envio pode apagar ou retipar (os 6 do editor menos o
 *  slugline, mais General/Shot, que o editor mostra como ação). */
const EDITABLE_FD_TYPES = new Set(['action', 'character', 'parenthetical', 'dialogue', 'transition', 'general', 'shot']);
const isEditableFdType = (fdType: string): boolean => EDITABLE_FD_TYPES.has(fdType.toLowerCase().trim());

/** Folga (em caracteres) na comparação com uma marca que o app não sabe levar
 *  junto (ver marksHold): a régua não foi medida para ela, então uma que termina
 *  até aqui antes da 1ª mudança também segura a cena. */
const MARK_SLACK = 64;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Tira o que o XML 1.0 não aceita (controles, U+FFFE/U+FFFF, surrogate solto). */
function stripInvalidXml(s: string): string {
  // eslint-disable-next-line no-control-regex
  const noCtrl = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  let out = '';
  for (let i = 0; i < noCtrl.length; i++) {
    const c = noCtrl.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = noCtrl.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { out += noCtrl[i] + noCtrl[i + 1]; i++; }
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) continue;
    out += noCtrl[i];
  }
  return out;
}

/** O texto que vai para o arquivo: XML válido e limpo como o parse.ts o lê. A
 *  quebra de linha manual (\v, do Word) e a de página (\f, de um PDF) são
 *  espaço em branco: viram espaço ANTES do corte do que o XML não aceita —
 *  cortadas, colavam as palavras ("the\fglass" -> "theglass"). */
export const sendableText = (s: unknown): string =>
  // eslint-disable-next-line no-control-regex
  cleanText(stripInvalidXml((typeof s === 'string' ? s : '').replace(/[\u000B\u000C]/g, ' ')));

/** Escapa texto de um <Text> no estilo do FD: só &, < e > (aspas ficam cruas). */
export const escapeXmlText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Uma troca de bytes no XML: [start, end) -> text. */
interface Replacement {
  start: number;
  end: number;
  text: string;
  order: number;
}

class SceneRefused extends Error {
  constructor(readonly refusal: FdxSceneRefusal, readonly paragraphId?: string, readonly detail?: string) {
    super(refusal);
  }
}
function refuse(refusal: FdxSceneRefusal, paragraphId?: string, detail?: string): never {
  throw new SceneRefused(refusal, paragraphId, detail);
}

/** Uma linha da cena no modelo do plano (para remendar e para conferir). */
interface Entry {
  span?: FdxParaSpan;
  fdType: string;
  text: string;
  id?: string;
  deleted?: boolean;
  /** Linhas novas inseridas logo depois desta, na ordem. */
  after: Entry[];
}

/** Uma cena que passou: o que trocar e como ela tem de sair. */
export interface PlannedScene {
  key: string;
  headingId: string;
  replacements: Replacement[];
  expected: { heading: string; paragraphs: FdxParagraph[] };
  inserted: string[];
  deleted: number;
}

export interface SendPlanOutcome {
  /** O XML com as cenas aceitas remendadas (as recusadas ficam como estavam). */
  xml: string;
  results: FdxSendSceneResult[];
  planned: PlannedScene[];
}

/** O espaço antes de um elemento reduzido a "quebra + recuo" (a última linha). */
function lineLead(ws: string): string {
  const k = ws.lastIndexOf('\n');
  if (k < 0) return ws;
  return (ws[k - 1] === '\r' ? '\r\n' : '\n') + ws.slice(k + 1);
}

/** Chave da formatação REAL de um run: ignora AdornmentStyle (corretor) e trata
 *  RevisionID="0" e Style="" como ausentes. */
function realFormatting(r: FdxRunSpan): string {
  return r.attrs
    .filter((a) => a.name !== 'AdornmentStyle')
    .filter((a) => !(a.name === 'RevisionID' && a.value.trim() === '0') && !(a.name === 'Style' && a.value === ''))
    .map((a) => `${a.name}=${a.value}`)
    .sort()
    .join('\u0000');
}

const adornmentOf = (r: FdxRunSpan): string | undefined => r.attrs.find((a) => a.name === 'AdornmentStyle')?.value.trim();

/** A tag do run único que substitui runs de mesma formatação: a de um run que
 *  não é marca do corretor (AdornmentStyle ≠ -1), crua; senão a do 1º run sem
 *  o AdornmentStyle="-1". */
function collapsedOpenTag(runs: FdxRunSpan[]): string {
  const base = runs.find((r) => adornmentOf(r) !== '-1' && !r.selfClosing);
  if (base) return base.openTag;
  const first = runs.find((r) => adornmentOf(r) !== '-1') ?? runs[0];
  const attrs = first.attrs.filter((a) => !(a.name === 'AdornmentStyle' && a.value.trim() === '-1'));
  return `<Text${attrs.map((a) => ` ${a.name}=${a.quote}${a.raw}${a.quote}`).join('')}>`;
}

const isWsChar = (c: string): boolean => /\s/.test(c);

/** A troca de texto de UM parágrafo. Edição dentro de um run só: só aquele run
 *  muda. Cruzando runs: se todos têm a mesma formatação real, viram UM run com
 *  ela; senão a cena é recusada (mixed-formatting). */
function textReplacements(para: FdxParaSpan, next: string, order: number): Replacement[] {
  const runs = para.runs;
  if (!runs.length) refuse('mixed-formatting', para.id, 'the line has no text runs');
  const joined = runs.map((r) => r.text).join('');
  const bounds: Array<[number, number]> = [];
  let acc = 0;
  for (const r of runs) {
    bounds.push([acc, acc + r.text.length]);
    acc += r.text.length;
  }
  // mapa: cada caractere do texto limpo -> o trecho do texto juntado que o gerou
  const cStart: number[] = [];
  const cEnd: number[] = [];
  let k = 0;
  let e = joined.length;
  while (k < e && isWsChar(joined[k])) k++;
  while (e > k && isWsChar(joined[e - 1])) e--;
  const lead = k;
  while (k < e) {
    if (isWsChar(joined[k])) {
      let m = k;
      while (m < e && isWsChar(joined[m])) m++;
      cStart.push(k);
      cEnd.push(m);
      k = m;
    } else {
      cStart.push(k);
      cEnd.push(k + 1);
      k++;
    }
  }
  const cur = para.text;
  /** O texto juntado com SÓ o trecho editado trocado: o espaço do resto da
   *  linha (dois espaços, NBSP, tab) fica como o roteirista deixou. */
  let kept: string | null = null;
  if (cStart.length === cur.length) {
    let p = 0;
    const max = Math.min(cur.length, next.length);
    while (p < max && cur[p] === next[p]) p++;
    let s = 0;
    while (s < max - p && cur[cur.length - 1 - s] === next[next.length - 1 - s]) s++;
    const cs = p;
    const ce = cur.length - s;
    const js = cs < cur.length ? cStart[cs] : cur.length ? cEnd[cur.length - 1] : lead;
    const je = ce > cs ? cEnd[ce - 1] : js;
    const piece = next.slice(p, next.length - s);
    const candidate = joined.slice(0, js) + piece + joined.slice(je);
    if (cleanText(candidate) === next) kept = candidate;
    let target = -1;
    if (je > js) {
      const hit = bounds.map((b, i) => (b[0] < je && b[1] > js ? i : -1)).filter((i) => i >= 0);
      if (hit.length === 1) target = hit[0];
    } else {
      // inserção pura: no run do caractere anterior (continua o estilo dele); senão no do seguinte
      target = bounds.findIndex(([bs, be]) => bs < js && js <= be);
      if (target < 0) target = bounds.findIndex(([bs, be]) => bs <= js && js < be);
    }
    const run = target >= 0 ? runs[target] : undefined;
    if (run && !run.complex && !run.selfClosing && kept !== null) {
      const bs = bounds[target][0];
      const runText = run.text.slice(0, js - bs) + piece + run.text.slice(je - bs);
      return [{ start: run.innerStart, end: run.innerEnd, text: escapeXmlText(runText), order }];
    }
  }
  if (runs.some((r) => r.complex)) refuse('mixed-formatting', para.id, 'a text run holds markup');
  if (para.interleaved) refuse('mixed-formatting', para.id, 'other elements sit between the text runs');
  const key = realFormatting(runs[0]);
  if (!runs.every((r) => realFormatting(r) === key)) refuse('mixed-formatting', para.id);
  const first = runs[0];
  const last = runs[runs.length - 1];
  // Um run só, com o texto juntado em que só o trecho editado mudou (sem o
  // mapa, o texto limpo: aí o espaço do resto da linha se perde).
  return [{ start: first.start, end: last.end, text: `${collapsedOpenTag(runs)}${escapeXmlText(kept ?? next)}</Text>`, order }];
}

/** Molde de um parágrafo novo: recuo dos irmãos, do <Text> e do </Paragraph>. */
interface InsertShape {
  lead: string;
  runLead: string;
  closeLead: string;
}

function insertShape(xml: string, spans: FdxSpans, anchor: FdxParaSpan): InsertShape {
  const withRuns = (p: FdxParaSpan): boolean => !p.selfClosing && p.runs.length > 0;
  const model = withRuns(anchor) ? anchor : spans.paragraphs.find(withRuns);
  const firstRun = model?.runs[0];
  return {
    lead: lineLead(xml.slice(anchor.wsStart, anchor.start)),
    runLead: model && firstRun ? lineLead(xml.slice(wsBefore(xml, firstRun.start, model.openEnd), firstRun.start)) : '',
    closeLead: model ? lineLead(xml.slice(wsBefore(xml, model.closeStart, model.openEnd), model.closeStart)) : '',
  };
}

const paragraphXml = (e: Entry, shape: InsertShape): string =>
  `${shape.lead}<Paragraph Type="${escapeXmlText(e.fdType)}" id="${e.id}">${shape.runLead}<Text>${escapeXmlText(e.text)}</Text>${shape.closeLead}</Paragraph>`;

/** As linhas novas depois de `e`, na ordem final (uma inserida depois de outra
 *  nova vem logo depois dela). */
function flattenAfter(e: Entry): Entry[] {
  return e.after.flatMap((n) => [n, ...flattenAfter(n)]);
}

const isParaType = (t: unknown): t is FdxParaType => typeof t === 'string' && Object.prototype.hasOwnProperty.call(FD_TYPE_OF, t);
const isOp = (op: unknown): op is FdxSendOp => {
  const o = op as Partial<Record<string, unknown>> | null;
  if (!o || typeof o !== 'object') return false;
  if (o.op === 'edit') return typeof o.id === 'string' && typeof o.expect === 'string' && typeof o.text === 'string' && (o.type === undefined || isParaType(o.type));
  if (o.op === 'delete') return typeof o.id === 'string' && typeof o.expect === 'string';
  if (o.op === 'insert') return typeof o.afterId === 'string' && typeof o.newId === 'string' && typeof o.text === 'string' && isParaType(o.type);
  return false;
};

/** Planeja UMA cena (lança SceneRefused). */
function planScene(
  xml: string, spans: FdxSpans, scene: FdxSendScene, usedHeadings: Set<string>, usedNewIds: Set<string>, offsets: number[], held: number,
): PlannedScene {
  const paras = spans.paragraphs;
  const dup = (id: string): boolean => (spans.idCounts.get(id) ?? 0) > 1;
  const byId = new Map<string, FdxParaSpan>();
  for (const p of paras) if (p.id && !byId.has(p.id)) byId.set(p.id, p);

  if (!scene || typeof scene !== 'object') return refuse('heading-not-found', undefined, 'invalid scene');
  const headingId = scene.headingId;
  if (typeof headingId !== 'string' || !headingId) return refuse('heading-not-found');
  if (typeof scene.expectHeading !== 'string') refuse('heading-changed', headingId, 'invalid scene');
  if (dup(headingId)) refuse('duplicate-id', headingId);
  const head = byId.get(headingId);
  if (!head) return refuse('heading-not-found', headingId);
  if (!isSceneHeadingType(head.type)) refuse('heading-changed', headingId, 'the line is no longer a scene heading');
  if (head.text !== scene.expectHeading) refuse('heading-changed', headingId);
  if (usedHeadings.has(headingId)) refuse('duplicate-id', headingId, 'the scene is listed twice');
  if (!Array.isArray(scene.ops) || !scene.ops.every(isOp)) refuse('para-not-found', undefined, 'invalid operation');

  // a cena = os parágrafos depois do slugline até o próximo slugline
  let endIdx = head.index + 1;
  while (endIdx < paras.length && !isSceneHeadingType(paras[endIdx].type)) endIdx++;
  const body = paras.slice(head.index + 1, endIdx);
  const dual = body.find((p) => p.dual);
  if (dual) refuse('opaque', dual.id, 'the scene has dual dialogue');

  const headEntry: Entry = { span: head, fdType: head.type, text: head.text, id: head.id, after: [] };
  const entries: Entry[] = body.map((p) => ({ span: p, fdType: p.type, text: p.text, id: p.id, after: [] }));
  const entryById = new Map<string, Entry>();
  for (const en of [headEntry, ...entries]) if (en.id) entryById.set(en.id, en);
  const touched = new Set<string>();
  const newIds = new Set<string>();
  const replacements: Replacement[] = [];
  let order = 0;
  let deleted = 0;
  /** Onde (na régua do corpo, ver bodyText) começa a linha da 1ª mudança de
   *  TEXTO da cena: as marcas por posição depois dela andam. Retipar não conta. */
  let firstChange: { at: number; id?: string } | undefined;
  const changeAt = (span: FdxParaSpan | undefined, id: string | undefined): void => {
    const at = offsets[(span ?? head).index] ?? 0;
    if (!firstChange || at < firstChange.at) firstChange = { at, id };
  };

  for (const op of scene.ops) {
    if (op.op === 'insert') {
      if (!UUID_V4.test(op.newId)) refuse('duplicate-id', op.newId, 'the new line id must be a fresh lowercase UUID v4');
      if (spans.idCounts.has(op.newId) || usedNewIds.has(op.newId) || newIds.has(op.newId)) refuse('duplicate-id', op.newId);
      if (op.type === 'scene') refuse('type-not-editable', op.newId, 'adding a scene heading comes later');
      if (dup(op.afterId)) refuse('duplicate-id', op.afterId);
      const anchor = entryById.get(op.afterId);
      if (!anchor) refuse(byId.has(op.afterId) ? 'para-outside-scene' : 'para-not-found', op.afterId);
      const line: Entry = { fdType: FD_TYPE_OF[op.type], text: sendableText(op.text), id: op.newId, after: [] };
      anchor!.after.push(line);
      entryById.set(op.newId, line);
      changeAt(anchor!.span, op.afterId);
      newIds.add(op.newId);
      continue;
    }
    const id = op.id;
    if (dup(id)) refuse('duplicate-id', id);
    const target = byId.get(id);
    const entry = entryById.get(id);
    if (!target) refuse('para-not-found', id);
    if (!entry || !entry.span) refuse('para-outside-scene', id);
    const isHead = id === headingId;
    if (touched.has(id)) refuse('para-changed', id, 'more than one change for this line');
    touched.add(id);
    if (target!.text !== op.expect) refuse('para-changed', id);
    if (op.op === 'delete') {
      if (isHead) refuse('type-not-editable', id, 'the scene heading is never deleted');
      if (!isEditableFdType(target!.type)) refuse('type-not-editable', id);
      replacements.push({ start: target!.wsStart, end: target!.end, text: '', order: order++ });
      changeAt(target, id);
      entry!.deleted = true;
      deleted++;
      continue;
    }
    // edit
    if (op.type !== undefined && op.type !== lineTypeOf(target!.type)) {
      if (isHead || op.type === 'scene') refuse('type-not-editable', id, 'scene headings are not retyped here');
      if (!isEditableFdType(target!.type)) refuse('type-not-editable', id);
      const typeAttr = target!.attrs.find((a) => a.name === 'Type');
      if (!typeAttr) refuse('type-not-editable', id);
      replacements.push({ start: typeAttr!.valueStart, end: typeAttr!.valueEnd, text: FD_TYPE_OF[op.type], order: order++ });
      entry!.fdType = FD_TYPE_OF[op.type];
    }
    const next = sendableText(op.text);
    if (next !== target!.text) {
      replacements.push(...textReplacements(target!, next, order++));
      changeAt(target, id);
      entry!.text = next;
    }
  }

  // As notas e as faixas do corretor, guardadas por posição, andam com o texto
  // (moveMarks, no fim do plano). Uma marca que o app não sabe levar junto
  // (marksHold) cairia em outras palavras: a cena não vai.
  if (firstChange && held > firstChange.at - MARK_SLACK) {
    refuse('notes', firstChange.id, 'Final Draft keeps marks at fixed positions after this change that the app can\'t move');
  }

  // as linhas novas entram logo depois da âncora (no lugar dela, se ela sai)
  const inserted: string[] = [];
  for (const en of [headEntry, ...entries]) {
    const fresh = flattenAfter(en);
    if (!fresh.length || !en.span) continue;
    const shape = insertShape(xml, spans, en.span);
    replacements.push({ start: en.span.end, end: en.span.end, text: fresh.map((n) => paragraphXml(n, shape)).join(''), order: order++ });
    inserted.push(...fresh.map((n) => n.id as string));
  }

  // como a cena tem de sair (o parseFdx pula parágrafo vazio)
  const sequence = [...flattenAfter(headEntry), ...entries.flatMap((en) => [...(en.deleted ? [] : [en]), ...flattenAfter(en)])];
  const paragraphs: FdxParagraph[] = sequence
    .filter((en) => en.text)
    .map((en) => {
      const para: FdxParagraph = { type: lineTypeOf(en.fdType), text: en.text };
      if (en.id) para.id = en.id;
      return para;
    });

  usedHeadings.add(headingId);
  for (const n of newIds) usedNewIds.add(n);
  return { key: scene.key, headingId, replacements, expected: { heading: headEntry.text, paragraphs }, inserted, deleted };
}

/** Aplica as trocas (sem sobreposição). Na mesma posição, o que entra vem antes
 *  do que sai (uma linha nova depois de A e a linha logo abaixo de A apagada
 *  começam no mesmo byte); entre as que entram, a ordem do plano. */
function applyReplacements(xml: string, reps: Replacement[]): string {
  const sorted = [...reps].sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order);
  const out: string[] = [];
  let pos = 0;
  for (const r of sorted) {
    if (r.start < pos) throw new Error('trocas sobrepostas');
    out.push(xml.slice(pos, r.start), r.text);
    pos = r.end;
  }
  out.push(xml.slice(pos));
  return out.join('');
}

/** Remenda as cenas do plano no XML (sem BOM). Cada cena é aceita ou recusada
 *  por inteiro; o XML devolvido tem só as aceitas, com as notas e as faixas do
 *  corretor levadas junto do texto delas (./marks). Lança FdxScanError se o XML
 *  não puder ser lido. */
export function applySendPlan(xml: string, scenes: FdxSendScene[], spans: FdxSpans = scanFdx(xml)): SendPlanOutcome {
  const results: FdxSendSceneResult[] = [];
  const planned: PlannedScene[] = [];
  const usedHeadings = new Set<string>();
  const usedNewIds = new Set<string>();
  const offsets = spans.marks.length ? bodyOffsets(bodyText(spans)) : [];
  const held = marksHold(spans);
  for (const scene of Array.isArray(scenes) ? scenes : []) {
    const key = typeof scene?.key === 'string' ? scene.key : '';
    try {
      const plan = planScene(xml, spans, scene, usedHeadings, usedNewIds, offsets, held);
      // trocas sobrepostas na mesma cena não deveriam existir; se existirem, a cena não vai
      try {
        applyReplacements(xml, plan.replacements);
      } catch {
        refuse('para-changed', undefined, 'overlapping changes');
      }
      planned.push(plan);
      results.push({ key, ok: true });
    } catch (e) {
      if (!(e instanceof SceneRefused)) throw e;
      const res: FdxSendSceneResult = { key, ok: false, refusal: e.refusal };
      if (e.paragraphId) res.paragraphId = e.paragraphId;
      if (e.detail) res.detail = e.detail;
      results.push(res);
    }
  }
  const patched = applyReplacements(xml, planned.flatMap((p) => p.replacements));
  return { xml: patched === xml ? xml : moveMarks(spans, patched), results, planned };
}

// ---- conferência (PURO) ----------------------------------------------------

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** As faixas [início do espaço do slugline, fim do último parágrafo da cena)
 *  das cenas com estes sluglines, em ordem. */
function sceneRegions(spans: FdxSpans, headingIds: Set<string>): Array<{ id: string; start: number; end: number }> {
  const paras = spans.paragraphs;
  const out: Array<{ id: string; start: number; end: number }> = [];
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    if (!p.id || !headingIds.has(p.id) || !isSceneHeadingType(p.type)) continue;
    let j = i + 1;
    while (j < paras.length && !isSceneHeadingType(paras[j].type)) j++;
    out.push({ id: p.id, start: p.wsStart, end: paras[j - 1].end });
  }
  return out;
}

/** Confere o XML remendado contra o original e o plano. null = confere; senão
 *  o motivo (para o log). Nunca lança. */
export function verifySendPlan(oldXml: string, newXml: string, planned: PlannedScene[]): string | null {
  try {
    if (XMLValidator.validate(oldXml) === true && XMLValidator.validate(newXml) !== true) return 'the patched XML is not well-formed';
    const before = parseFdx(oldXml);
    const after = parseFdx(newXml);
    const oldSpans = scanFdx(oldXml);
    const moved = scanFdx(newXml);
    const marksWrong = checkMarks(oldSpans, moved);
    if (marksWrong) return marksWrong;
    // As marcas por posição conferidas: com os valores de antes no lugar delas,
    // o resto do arquivo é comparado byte a byte.
    const plainXml = withMarkValues(newXml, moved, oldSpans);
    const newSpans = plainXml === newXml ? moved : scanFdx(plainXml, { text: false });
    if (!deepEqual(fileFlags(oldXml), fileFlags(newXml))) return 'the file flags changed';
    if (before.title !== after.title) return 'the title changed';
    if (before.scenes.length !== after.scenes.length) return 'the number of scenes changed';
    const byHeading = new Map(planned.map((p) => [p.headingId, p]));
    let seen = 0;
    for (let i = 0; i < before.scenes.length; i++) {
      const o = before.scenes[i];
      const n = after.scenes[i];
      const plan = o.headingId ? byHeading.get(o.headingId) : undefined;
      if (!plan) {
        if (!deepEqual(o, n)) return `scene ${i + 1} changed outside the plan`;
        continue;
      }
      seen++;
      if (n.headingId !== o.headingId) return `scene ${i + 1}: heading id changed`;
      if (n.heading !== plan.expected.heading) return `scene ${i + 1}: heading text`;
      if (n.opaque) return `scene ${i + 1}: became opaque`;
      if (!deepEqual(n.paragraphs ?? [], plan.expected.paragraphs)) return `scene ${i + 1}: lines differ from the plan`;
    }
    if (seen !== planned.length) return 'a planned scene was not found';
    const expectedCount = before.paragraphCount + planned.reduce((s, p) => s + p.inserted.length - p.deleted, 0);
    if (after.paragraphCount !== expectedCount) return 'paragraph count';
    for (const p of planned) for (const id of p.inserted) if (newSpans.idCounts.get(id) !== 1) return `new line id ${id} is not unique`;
    // bytes fora das cenas do plano: idênticos
    const ids = new Set(planned.map((p) => p.headingId));
    const ro = sceneRegions(oldSpans, ids);
    const rn = sceneRegions(newSpans, ids);
    if (ro.length !== planned.length || rn.length !== ro.length) return 'scene regions';
    let po = 0;
    let pn = 0;
    for (let k = 0; k < ro.length; k++) {
      if (ro[k].id !== rn[k].id) return 'scene order';
      if (oldXml.slice(po, ro[k].start) !== plainXml.slice(pn, rn[k].start)) return 'bytes outside the planned scenes changed';
      po = ro[k].end;
      pn = rn[k].end;
    }
    if (oldXml.slice(po) !== plainXml.slice(pn)) return 'bytes after the planned scenes changed';
    return null;
  } catch (e) {
    return `check failed: ${(e as Error)?.message || String(e)}`;
  }
}

// ---- I/O: FDX_SEND / FDX_PROBE / FDX_BACKUPS / FDX_RESTORE / FDX_REVEAL -----

/** O que a sonda de "aberto em outro programa" sabe. */
export interface OpenProbe {
  exists: boolean;
  openElsewhere: boolean;
  readOnly: boolean;
  /** false = a plataforma não detecta (macOS/Linux). */
  detectable: boolean;
  /** O Windows negou a escrita (EPERM/EACCES: ACL, Controlled folder access,
   *  pasta de rede só leitura) — não é a trava do Final Draft (EBUSY). */
  denied?: boolean;
}

export interface FdxSenderDeps {
  /** userData/cowork (as pastas de cópias). */
  rootDir: () => string;
  /** O arquivo que o watcher observa agora (null = nenhum). */
  watchedPath: () => string | null;
  /** Avisa o watcher do sha256 que o app vai gravar: leituras com ele saem origin 'self'. */
  noteSelfWrite: (sha256: string) => void;
  /** Releitura na fila do watcher (mesmo watchId, próxima seq), já empurrada ao renderer. */
  echo: () => Promise<FdxPayload | null>;
  /** Mostra na pasta (shell.showItemInFolder). */
  reveal: (filePath: string) => void;
  platform?: NodeJS.Platform;
  /** Troca a sonda (testes). */
  probeOpen?: (realPath: string) => Promise<OpenProbe>;
  now?: () => Date;
  /** Quanto insistir no rename travado (EBUSY/EPERM/EACCES). Padrão 3000 ms. */
  renameRetryMs?: number;
}

export interface FdxSender {
  send: (req: unknown) => Promise<FdxSendResult>;
  probe: (args: unknown) => Promise<FdxProbeResult>;
  backups: (args: unknown) => Promise<FdxBackupEntry[]>;
  restore: (req: unknown) => Promise<FdxSendResult>;
  reveal: (args: unknown) => Promise<boolean>;
}

const sha256Of = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const codeOf = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? '');
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const hasUtf8Bom = (buf: Buffer): boolean => buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
const FOUNTAIN_MESSAGE = 'Sending to .fountain files comes later — make this change in your Fountain editor.';
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
/** O Windows negou a escrita no arquivo (permissões, Controlled folder access). */
const deniedMessage = (name: string): string =>
  `Windows won't let the app change ${name} (its permissions, or a protection like Controlled folder access). Allow FilmAssistant to change it, or cowork with a copy in another folder.`;
/** A pasta não deixa criar o arquivo temporário ao lado do roteiro. */
const folderDeniedMessage = (name: string, platform: NodeJS.Platform): string => (platform === 'win32'
  ? `Windows won't let the app create files in the folder of ${name}, so nothing was written. Allow FilmAssistant to change files there (for example in Controlled folder access), or cowork with a copy in another folder.`
  : `The system won't let the app create files in the folder of ${name}, so nothing was written. Give yourself write permission on that folder, or cowork with a copy in another folder.`);
/** O rótulo da cópia do que outro programa gravou no instante da escrita do app. */
const FOREIGN_LABEL = 'Another program\'s version';

const DENIED_CODES = new Set(['EPERM', 'EACCES']);

/** Sonda padrão. win32: abrir r+ e fechar; EBUSY = outro programa (o Final
 *  Draft) segura o arquivo — medido no FD 13. EPERM/EACCES no open é o Windows
 *  negando a escrita (permissões, Controlled folder access): o arquivo conta
 *  como só leitura (`denied`), senão o roteirista ouviria "feche no Final
 *  Draft" para sempre. Outras plataformas não detectam. */
export async function defaultProbeOpen(realPath: string, platform: NodeJS.Platform = process.platform): Promise<OpenProbe> {
  const detectable = platform === 'win32';
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(realPath);
  } catch {
    return { exists: false, openElsewhere: false, readOnly: false, detectable };
  }
  let readOnly = (st.mode & 0o200) === 0;
  if (!readOnly && !detectable) {
    try {
      await fs.promises.access(realPath, fs.constants.W_OK);
    } catch {
      readOnly = true;
    }
  }
  if (!detectable || readOnly) return { exists: true, openElsewhere: false, readOnly, detectable };
  try {
    const fh = await fs.promises.open(realPath, 'r+');
    await fh.close();
    return { exists: true, openElsewhere: false, readOnly: false, detectable };
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return { exists: false, openElsewhere: false, readOnly: false, detectable };
    if (DENIED_CODES.has(codeOf(e))) return { exists: true, openElsewhere: false, readOnly: true, detectable, denied: true };
    // trava (ou erro desconhecido): para o lado seguro, "aberto em outro lugar"
    return { exists: true, openElsewhere: true, readOnly: false, detectable };
  }
}

type Target = { ok: true; real: string; name: string; stat: fs.Stats } | { ok: false; result: FdxSendResult };

export function createFdxSender(deps: FdxSenderDeps): FdxSender {
  const platform = deps.platform ?? process.platform;
  const probeOpen = deps.probeOpen ?? ((p: string) => defaultProbeOpen(p, platform));
  const now = deps.now ?? (() => new Date());
  const renameRetryMs = deps.renameRetryMs ?? 3000;
  let busy = false;

  const fail = (refusal: FdxSendRefusal, message: string, extra: Partial<FdxSendResult> = {}): FdxSendResult => ({
    ok: false,
    refusal,
    message,
    scenes: [],
    ...extra,
  });
  const makeId = (): string => `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  /** O caminho real do arquivo observado da última vez que ele existia (por
   *  caminho observado): o arquivo apagado ou movido com o watch ainda nele
   *  continua achando as cópias (a pasta delas é pelo caminho real). */
  const lastReal = new Map<string, string>();
  const keyOf = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  async function realOfWatched(watched: string): Promise<string> {
    try {
      const real = await fs.promises.realpath(watched);
      lastReal.set(keyOf(watched), real);
      return real;
    } catch {
      return lastReal.get(keyOf(watched)) ?? path.resolve(watched);
    }
  }
  /** O caminho real do arquivo observado quando `asked` é ele e ele sumiu do
   *  disco (null = `asked` não é o arquivo observado). */
  async function missingWatchedReal(asked: unknown): Promise<string | null> {
    const watched = deps.watchedPath();
    if (!watched || typeof asked !== 'string' || !asked) return null;
    const real = await realOfWatched(watched);
    return samePath(asked, watched) || samePath(asked, real) ? real : null;
  }
  /** Confere se o arquivo é um roteiro coworkado que mudou de nome ou de pasta
   *  (backups.linkMovedFile), pelo sha256 dos bytes de agora (`sha`, se o caller
   *  já os leu). */
  async function linkIfMoved(real: string, sha?: string): Promise<void> {
    if (!/\.fdx$/i.test(real)) return;
    await linkMovedFile(real, deps.rootDir(), async () => {
      if (sha !== undefined) return sha;
      try {
        return sha256Of(await fs.promises.readFile(real));
      } catch {
        return null;
      }
    });
  }

  /** Lista de permissão: o caminho tem de ser (pelo caminho real) o arquivo observado. */
  async function resolveTarget(p: unknown): Promise<Target> {
    const watched = deps.watchedPath();
    const asked = typeof p === 'string' ? p : '';
    const notWatched: Target = {
      ok: false,
      result: fail('not-watched', "This file isn't the one being coworked anymore — reconnect it, then try again."),
    };
    if (!watched || !asked) return notWatched;
    const realWatched = await realOfWatched(watched);
    let real: string;
    try {
      real = await fs.promises.realpath(asked);
    } catch {
      if (samePath(asked, watched) || samePath(asked, realWatched)) {
        return { ok: false, result: fail('io', `${path.basename(asked)} isn't there anymore — it may have been moved or renamed.`) };
      }
      return notWatched;
    }
    if (!samePath(real, realWatched)) return notWatched;
    try {
      const stat = await fs.promises.stat(real);
      if (!stat.isFile()) return notWatched;
      return { ok: true, real, name: path.basename(real), stat };
    } catch (e) {
      return { ok: false, result: fail('io', `Couldn't read ${path.basename(real)}: ${(e as Error).message}`) };
    }
  }

  /** O arquivo está fechado no Final Draft? (win32 sonda; senão a confirmação do roteirista) */
  async function checkClosed(real: string, name: string, confirmedClosed: unknown, verb: 'send' | 'restore'): Promise<FdxSendResult | null> {
    const pr = await probeOpen(real);
    if (!pr.exists) return fail('io', `${name} isn't there anymore — it may have been moved or renamed.`);
    if (pr.denied) return fail('io', deniedMessage(name));
    if (pr.readOnly) return fail('io', `${name} is read-only. Turn off read-only for it, then try again.`);
    if (pr.detectable) {
      return pr.openElsewhere ? fail('open-elsewhere', `Close ${name} in Final Draft first (File › Close), then ${verb} again.`) : null;
    }
    return confirmedClosed === true ? null : fail('not-confirmed-closed', `Confirm that ${name} is closed in Final Draft, then ${verb} again.`);
  }

  async function renameWithRetry(from: string, to: string): Promise<void> {
    const t0 = Date.now();
    for (;;) {
      try {
        await fs.promises.rename(from, to);
        return;
      } catch (e) {
        if (!LOCK_CODES.has(codeOf(e)) || Date.now() - t0 >= renameRetryMs) throw e;
        await delay(100);
      }
    }
  }

  /** Escrita atômica: temp na MESMA pasta, fsync, (re)confere o sha do alvo,
   *  rename por cima com retry. O temp sai em todo caminho. Criar o temp com
   *  EPERM/EACCES é a PASTA negando (`denied`): o Final Draft não trava a pasta,
   *  só o arquivo (o rename travado é que é dele). */
  async function atomicWrite(
    real: string,
    bytes: Buffer,
    expectSha: string | null,
    mode: number,
  ): Promise<{ ok: true } | { ok: false; why: 'base-changed' | 'locked' | 'denied' | 'io'; error?: string }> {
    const tmp = path.join(path.dirname(real), `~$${path.basename(real)}.fa-${randomBytes(4).toString('hex')}.tmp`);
    try {
      try {
        const fh = await fs.promises.open(tmp, 'wx');
        try {
          await fh.writeFile(bytes);
          await fh.sync();
        } finally {
          await fh.close();
        }
      } catch (e) {
        return { ok: false, why: DENIED_CODES.has(codeOf(e)) ? 'denied' : 'io', error: (e as Error)?.message };
      }
      if (platform !== 'win32') await fs.promises.chmod(tmp, mode & 0o7777).catch(() => undefined);
      if (expectSha) {
        const cur = await fs.promises.readFile(real);
        if (sha256Of(cur) !== expectSha) return { ok: false, why: 'base-changed' };
      }
      await renameWithRetry(tmp, real);
      if (platform !== 'win32') {
        // durabilidade do rename (POSIX); no Windows não se abre pasta assim
        try {
          const dh = await fs.promises.open(path.dirname(real), 'r');
          await dh.sync().catch(() => undefined);
          await dh.close();
        } catch { /* melhor esforço */ }
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, why: LOCK_CODES.has(codeOf(e)) ? 'locked' : 'io', error: (e as Error)?.message };
    } finally {
      await fs.promises.unlink(tmp).catch(() => undefined);
    }
  }

  /** A recusa de uma escrita que não aconteceu. O rename travado (EBUSY/EPERM/
   *  EACCES) só é "o Final Draft" quando a sonda, depois dele, vê o arquivo
   *  aberto lá (EBUSY); com a sonda dizendo livre é outro programa (sync,
   *  backup, outro editor que abre sem travar a escrita) ou o Windows negando a
   *  troca — mandar fechar o Final Draft seria um conselho que não resolve. */
  const writeFailure = async (
    real: string, name: string, w: { why: 'base-changed' | 'locked' | 'denied' | 'io'; error?: string },
    extra: Partial<FdxSendResult>, verb: 'send' | 'restore',
  ): Promise<FdxSendResult> => {
    if (w.why === 'base-changed') return fail('base-changed', `${name} changed since you ${verb === 'send' ? 'reviewed' : 'looked'} — review again.`, extra);
    if (w.why === 'locked') {
      const pr = await probeOpen(real).catch(() => null);
      if (pr?.openElsewhere) return fail('open-elsewhere', `Close ${name} in Final Draft first (File › Close), then ${verb} again.`, extra);
      // no macOS a sonda não vê o Final Draft (detectable: false): a recusa é do
      // sistema (arquivo travado no Finder, permissões da pasta), não "do Windows"
      const system = platform === 'win32' ? 'Windows' : 'the system';
      return fail(
        'io',
        `Another program is using ${name}, or ${system} won't let the app replace it, so nothing was ${verb === 'send' ? 'written' : 'restored'}. Close other programs that may have it open (a sync or backup tool, another editor), then try again.`,
        extra,
      );
    }
    if (w.why === 'denied') return fail('io', folderDeniedMessage(name, platform), extra);
    return fail('io', `Couldn't write ${name}${w.error ? `: ${w.error}` : '.'} Nothing was changed.`, extra);
  };

  /** Relê o arquivo logo depois da escrita, insistindo um pouco num
   *  EBUSY/EPERM/EACCES passageiro (um sync ou antivírus que abre o arquivo
   *  logo depois do rename). null = não deu para ler. */
  async function readBack(real: string): Promise<Buffer | null> {
    const t0 = Date.now();
    for (;;) {
      try {
        return await fs.promises.readFile(real);
      } catch (e) {
        if (!LOCK_CODES.has(codeOf(e)) || Date.now() - t0 >= renameRetryMs) return null;
        await delay(100);
      }
    }
  }

  /** Relê o arquivo e confere o sha256; senão devolve os bytes de antes. Se no
   *  disco há OUTRO conteúdo (não o gravado, não o de antes: um sync que trouxe
   *  a versão de um colaborador no mesmo instante, outro programa), ele é
   *  guardado como cópia 'before-restore' antes ('kept': é a única que há, fica
   *  fora da rotação). Nada é posto por cima do que não se pôde guardar, nem de
   *  um conteúdo que mudou DE NOVO depois de visto (a volta confere o sha256 do
   *  que foi visto): 'stuck', o arquivo fica como está. A releitura não volta (o
   *  arquivo preso por outro programa): 'unread' — o rename deu certo, então o
   *  arquivo deve ter o que o app gravou, e nada é posto por cima. `protect`:
   *  cópias que a rotação não apaga. */
  async function verifyOnDisk(
    real: string, writtenSha: string, previous: Buffer, mode: number, keep: { sendId: string; protect?: string[] },
  ): Promise<'ok' | 'restored' | 'kept' | 'stuck' | 'unread'> {
    const back = await readBack(real);
    if (!back) {
      console.warn('[fdx] a releitura depois da escrita falhou; nada posto por cima do que não se pôde ver', real);
      return 'unread';
    }
    const backSha = sha256Of(back);
    if (backSha === writtenSha) return 'ok';
    if (back.equals(previous)) return 'restored'; // já está como era
    let kept = false;
    if (back.length) {
      const copy = await addHistoryCopy(real, deps.rootDir(), {
        kind: 'before-restore', bytes: back, at: now(), sendId: keep.sendId, label: FOREIGN_LABEL, protect: keep.protect, keep: true,
      });
      if (!copy) {
        console.warn('[fdx] outro conteúdo no disco e sem lugar para guardá-lo; nada posto por cima', real);
        return 'stuck';
      }
      kept = true;
    }
    const put = await atomicWrite(real, previous, backSha, mode);
    if (!put.ok) return 'stuck';
    return kept ? 'kept' : 'restored';
  }

  /** O aviso de uma escrita cuja releitura não conferiu (verifyOnDisk). */
  const verifyMessage = (name: string, outcome: 'restored' | 'kept' | 'stuck' | 'unread', beforePath: string, verb: 'send' | 'restore'): string => {
    if (outcome === 'unread') {
      return `${name} was written, but another program is holding it, so the app couldn't read it back to check. It most likely has the ${verb === 'send' ? 'text you sent' : 'restored copy'}; the app checks again as soon as the file is free. The copy from before is at ${beforePath}.`;
    }
    const as = verb === 'send' ? 'written' : 'restored';
    if (outcome === 'restored') return `${name} didn't read back as ${as}, so it was put back as it was.`;
    if (outcome === 'kept') {
      return `${name} didn't read back as ${as}: another program changed it at the same moment. It was put back as it was, and what that program wrote is kept as a copy in Backups… ("${FOREIGN_LABEL}").`;
    }
    return `${name} didn't read back as ${as} and couldn't be put back, so it was left as it is. The copy from before is at ${beforePath}.`;
  };

  const isRequest = (r: unknown): r is FdxSendRequest => {
    const q = r as Partial<FdxSendRequest> | null;
    return !!q && typeof q.path === 'string' && typeof q.baseSha256 === 'string' && Array.isArray(q.scenes);
  };

  async function send(reqIn: unknown): Promise<FdxSendResult> {
    if (!isRequest(reqIn)) return fail('io', 'Invalid send request.');
    const req = reqIn;
    const dry = req.dryRun === true;
    const target = await resolveTarget(req.path);
    if (!target.ok) return target.result;
    const { real, name, stat } = target;
    if (!/\.fdx$/i.test(real)) {
      return fail('not-fdx', /\.fountain$/i.test(real) ? FOUNTAIN_MESSAGE : 'Only Final Draft (.fdx) files can be updated from here.');
    }
    if (stat.nlink > 1) {
      return fail('link', `${name} has more than one name on disk (a hard link), so the app won't replace it. Cowork with a regular copy instead.`);
    }
    if (!dry) {
      if (busy) return fail('busy', 'Another send or restore is still running — try again in a moment.');
      busy = true;
    }
    try {
      if (!dry) {
        const closed = await checkClosed(real, name, req.confirmedClosed, 'send');
        if (closed) return closed;
      }
      let bytes: Buffer;
      try {
        bytes = await fs.promises.readFile(real);
      } catch (e) {
        return fail('io', `Couldn't read ${name}: ${(e as Error).message}`);
      }
      const sha = sha256Of(bytes);
      if (sha !== req.baseSha256) return fail('base-changed', `${name} changed since you reviewed — review again.`, { sha256Before: sha });
      const decoded = decodeFdxBytes(bytes);
      if (!decoded.encodingOk) {
        return fail('encoding', `${name} isn't saved as UTF-8, so the app won't write to it. Save it again in Final Draft, then try again.`, { sha256Before: sha });
      }
      const xml = decoded.text;
      let spans: FdxSpans;
      try {
        spans = scanFdx(xml);
      } catch (e) {
        console.warn('[fdx] envio: XML ilegível', e);
        return fail('io', `${name} couldn't be read as a Final Draft file, so nothing was written.`, { sha256Before: sha });
      }
      if (spans.flags.revisionMode) {
        return fail('revision-mode', `Final Draft is in revision mode for ${name} — sending would mix with your revisions. Turn revision mode off in Final Draft to send changes.`, { sha256Before: sha });
      }
      if (spans.flags.lockedPages) {
        return fail('locked-pages', `${name} has locked pages — sending is off for locked drafts. Unlock the pages in Final Draft to send changes.`, { sha256Before: sha });
      }
      if (!spans.flags.hasIds) {
        return fail('no-ids', `${name} has no line ids (older Final Draft). Open it in Final Draft 13 and save once, then try again.`, { sha256Before: sha });
      }
      if (!req.scenes.length) return fail('scenes', 'Nothing to send.', { sha256Before: sha });

      let out: SendPlanOutcome;
      try {
        out = applySendPlan(xml, req.scenes, spans);
      } catch (e) {
        console.warn('[fdx] envio: o remendo falhou', e);
        return fail('verify-failed', `The update to ${name} didn't check out, so nothing was written.`, { sha256Before: sha });
      }
      const refused = out.results.filter((r) => !r.ok).length;
      if (refused) {
        return fail('scenes', `${plural(refused, 'scene', 'scenes')} can't be updated from here — review them.`, { scenes: out.results, sha256Before: sha });
      }
      const why = verifySendPlan(xml, out.xml, out.planned);
      if (why) {
        console.warn('[fdx] envio: a conferência em memória falhou', why);
        return fail('verify-failed', `The update to ${name} didn't check out, so nothing was written.`, { scenes: out.results, sha256Before: sha });
      }
      if (dry) return { ok: true, scenes: out.results, sha256Before: sha };

      const newBytes = Buffer.concat([hasUtf8Bom(bytes) ? UTF8_BOM : Buffer.alloc(0), Buffer.from(out.xml, 'utf8')]);
      const newSha = sha256Of(newBytes);
      const sendId = makeId();
      if (newSha === sha) {
        // o plano não muda nenhum byte: nada a gravar
        deps.noteSelfWrite(sha);
        const payload = (await deps.echo()) ?? undefined;
        return { ok: true, scenes: out.results, sha256Before: sha, sha256After: sha, sendId, ...(payload ? { payload } : {}) };
      }

      // cópias: a fixa (íntegra) e a 'before' (obrigatória) antes de escrever;
      // a visível (1º envio, não fatal) só DEPOIS de uma escrita que deu certo —
      // feita antes, um envio que falhava a gastava, e a do envio seguinte (o 1º
      // de verdade) não vinha, sem os saves do Final Draft do meio.
      const at = now();
      const root = deps.rootDir();
      const noBackup = fail('no-backup', `Couldn't save a safety copy of ${name}, so nothing was written. Check the free disk space, then try again.`, { scenes: out.results, sha256Before: sha });
      await linkMovedFile(real, root, async () => sha); // renomeado: as cópias de antes seguem com ele
      if (!(await ensurePinned(real, root, bytes, at))) return noBackup;
      const before = await addHistoryCopy(real, root, { kind: 'before', bytes, at, sendId, label: typeof req.label === 'string' ? req.label : undefined, wrote: newSha });
      if (!before) return noBackup;

      deps.noteSelfWrite(newSha);
      const written = await atomicWrite(real, newBytes, sha, stat.mode);
      if (!written.ok) {
        await removeHistoryCopy(real, root, before.path);
        return writeFailure(real, name, written, { scenes: out.results, sha256Before: sha }, 'send');
      }
      const onDisk = await verifyOnDisk(real, newSha, bytes, stat.mode, { sendId });
      if (onDisk !== 'ok' && onDisk !== 'unread') {
        return fail('verify-failed', verifyMessage(name, onDisk, before.path, 'send'), { scenes: out.results, sha256Before: sha, sendId, backups: { before } });
      }
      // 'unread' também foi gravado: as cópias são as de um envio (a visível, dos
      // bytes de ANTES — a do envio seguinte já teria o texto do app)
      const visibleCopy = (await makeVisibleCopy(real, root, bytes, at)) ?? undefined;
      const after = await addHistoryCopy(real, root, { kind: 'after', bytes: newBytes, at: now(), sendId, label: typeof req.label === 'string' ? req.label : undefined });
      if (!after) console.warn('[fdx] envio gravado, mas a cópia "after" falhou', real);
      const done = {
        scenes: out.results,
        sha256Before: sha,
        sha256After: newSha,
        sendId,
        backups: { before, ...(after ? { after } : {}), ...(visibleCopy ? { visibleCopy } : {}) },
      };
      if (onDisk === 'unread') {
        void deps.echo(); // entra na fila do watcher, que insiste enquanto o arquivo está preso
        return fail('verify-failed', verifyMessage(name, onDisk, before.path, 'send'), { ...done, unverified: true });
      }
      const payload = (await deps.echo()) ?? undefined;
      return { ok: true, ...done, ...(payload ? { payload } : {}) };
    } finally {
      if (!dry) busy = false;
    }
  }

  async function probe(args: unknown): Promise<FdxProbeResult> {
    const p = (args as { path?: unknown } | null)?.path;
    const target = await resolveTarget(p);
    if (!target.ok) return { exists: false, openElsewhere: false, detectable: platform === 'win32', readOnly: false };
    const pr = await probeOpen(target.real);
    const out: FdxProbeResult = { exists: pr.exists, openElsewhere: pr.openElsewhere, detectable: pr.detectable, readOnly: pr.readOnly };
    if (!pr.exists) return out;
    try {
      const bytes = await fs.promises.readFile(target.real);
      out.sha256 = sha256Of(bytes);
      if (/\.fdx$/i.test(target.real)) out.flags = fileFlags(decodeFdxBytes(bytes).text);
    } catch { /* sem sha/flags */ }
    return out;
  }

  async function backups(args: unknown): Promise<FdxBackupEntry[]> {
    const asked = (args as { path?: unknown } | null)?.path;
    const target = await resolveTarget(asked);
    // O arquivo apagado ou movido: as cópias continuam dele — é justamente
    // quando o roteirista precisa delas. Com o watch ainda nele, ou sem watch
    // nenhum (trocar de story ou reabrir o app soltam o watch de um arquivo
    // sumido): um caminho que não existe mais e deixou cópias.
    const real = target.ok
      ? target.real
      : (await missingWatchedReal(asked)) ?? (typeof asked === 'string' ? await goneCoworkedFile(asked, deps.rootDir()) : null);
    if (!real) return [];
    try {
      if (target.ok) await linkIfMoved(real);
      return await listBackupEntries(real, deps.rootDir());
    } catch (e) {
      console.warn('[fdx] lista de cópias falhou', e);
      return [];
    }
  }

  const isRestore = (r: unknown): r is FdxRestoreRequest => {
    const q = r as Partial<FdxRestoreRequest> | null;
    return !!q && typeof q.path === 'string' && typeof q.backupPath === 'string' && typeof q.expectSha256 === 'string';
  };

  async function restore(reqIn: unknown): Promise<FdxSendResult> {
    if (!isRestore(reqIn)) return fail('io', 'Invalid restore request.');
    const req = reqIn;
    const target = await resolveTarget(req.path);
    if (!target.ok) return target.result;
    const { real, name, stat } = target;
    if (!/\.fdx$/i.test(real)) {
      return fail('not-fdx', /\.fountain$/i.test(real) ? FOUNTAIN_MESSAGE : 'Only Final Draft (.fdx) files can be updated from here.');
    }
    if (stat.nlink > 1) {
      return fail('link', `${name} has more than one name on disk (a hard link), so the app won't replace it. Cowork with a regular copy instead.`);
    }
    if (busy) return fail('busy', 'Another send or restore is still running — try again in a moment.');
    busy = true;
    try {
      const closed = await checkClosed(real, name, req.confirmedClosed, 'restore');
      if (closed) return closed;
      let current: Buffer;
      try {
        current = await fs.promises.readFile(real);
      } catch (e) {
        return fail('io', `Couldn't read ${name}: ${(e as Error).message}`);
      }
      const curSha = sha256Of(current);
      if (curSha !== req.expectSha256) return fail('base-changed', `${name} changed since you looked — review again.`, { sha256Before: curSha });

      // a cópia tem de ser deste arquivo (listada — com as do nome de antes, se
      // ele foi renomeado) ou a cópia visível dele
      const root = deps.rootDir();
      await linkIfMoved(real, curSha);
      const listed = await listBackupEntries(real, root);
      const visible = await getVisibleCopy(real, root);
      const entry = listed.find((e) => samePath(e.path, req.backupPath));
      const source = entry
        ? { path: entry.path, sha256: entry.sha256 }
        : visible && samePath(visible.path, req.backupPath)
          ? { path: visible.path, sha256: visible.sha256 }
          : null;
      if (!source) return fail('no-backup', `That copy isn't one of ${name}'s backups.`, { sha256Before: curSha });
      let backupBytes: Buffer;
      try {
        backupBytes = await fs.promises.readFile(source.path);
      } catch {
        return fail('no-backup', "That copy isn't there anymore, so nothing was restored.", { sha256Before: curSha });
      }
      const backupSha = sha256Of(backupBytes);
      if (backupSha !== source.sha256) {
        return fail('no-backup', 'That copy changed since it was saved, so it won\'t be restored.', { sha256Before: curSha });
      }
      const sendId = makeId();
      if (backupSha === curSha) {
        deps.noteSelfWrite(curSha);
        const payload = (await deps.echo()) ?? undefined;
        return { ok: true, scenes: [], sha256Before: curSha, sha256After: curSha, sendId, ...(payload ? { payload } : {}) };
      }
      // A cópia que volta nunca sai na rotação desta vez: sendo a mais velha de
      // um histórico cheio, a cópia 'before-restore' a apagava — e, com a escrita
      // falhando, aquela versão sumia de vez.
      const protect = [source.path];
      const beforeRestore = await addHistoryCopy(real, root, { kind: 'before-restore', bytes: current, at: now(), sendId, protect, wrote: backupSha });
      if (!beforeRestore) {
        return fail('no-backup', `Couldn't save a safety copy of ${name}, so nothing was restored. Check the free disk space, then try again.`, { sha256Before: curSha });
      }
      deps.noteSelfWrite(backupSha);
      const written = await atomicWrite(real, backupBytes, curSha, stat.mode);
      if (!written.ok) {
        await removeHistoryCopy(real, root, beforeRestore.path);
        return writeFailure(real, name, written, { sha256Before: curSha }, 'restore');
      }
      const onDisk = await verifyOnDisk(real, backupSha, current, stat.mode, { sendId, protect });
      if (onDisk !== 'ok') {
        const unread = onDisk === 'unread';
        if (unread) void deps.echo();
        return fail('verify-failed', verifyMessage(name, onDisk, beforeRestore.path, 'restore'), {
          sha256Before: curSha, sendId, backups: { before: beforeRestore }, ...(unread ? { unverified: true, sha256After: backupSha } : {}),
        });
      }
      const payload = (await deps.echo()) ?? undefined;
      return {
        ok: true,
        scenes: [],
        sha256Before: curSha,
        sha256After: backupSha,
        sendId,
        backups: { before: beforeRestore },
        ...(payload ? { payload } : {}),
      };
    } finally {
      busy = false;
    }
  }

  /** Mostra na pasta só: o arquivo observado, a cópia visível dele ou uma das
   *  cópias da lista dele (as do nome de antes também, se foi renomeado). O
   *  arquivo observado apagado ou movido continua achando as cópias; e as
   *  cópias de um arquivo coworkado que não existe mais seguem liberadas sem
   *  watch nenhum (trocar de story, reabrir o app). */
  async function reveal(args: unknown): Promise<boolean> {
    const asked = (args as { path?: unknown } | null)?.path;
    const watched = deps.watchedPath();
    if (typeof asked !== 'string' || !asked) return false;
    let real: string;
    try {
      real = await fs.promises.realpath(asked);
      if (!(await fs.promises.stat(real)).isFile()) return false;
    } catch {
      return false;
    }
    const root = deps.rootDir();
    let allowed = false;
    if (watched) {
      const realWatched = await realOfWatched(watched);
      allowed = samePath(real, realWatched);
      if (!allowed) {
        const visible = await getVisibleCopy(realWatched, root);
        allowed = !!visible && samePath(real, visible.path);
      }
      if (!allowed) {
        for (const e of await listBackupEntries(realWatched, root)) {
          if (samePath(real, await fs.promises.realpath(e.path).catch(() => e.path))) { allowed = true; break; }
        }
      }
    }
    if (!allowed) allowed = await isCopyOfGoneFile(real, root);
    if (!allowed) return false;
    deps.reveal(real);
    return true;
  }

  return { send, probe, backups, restore, reveal };
}
