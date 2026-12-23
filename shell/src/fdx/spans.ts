// spans.ts — leitor FIEL AOS BYTES do corpo de um .fdx (fase 1 do "Send to Final Draft").
// O parse.ts (fast-xml-parser) diz O QUE o roteiro contém; este módulo diz ONDE
// cada coisa está no texto do arquivo, para a escrita cirúrgica (./send) trocar
// só os bytes dos parágrafos editados e nunca re-serializar o resto.
//
// Varre o XML uma vez, à mão (comentários, CDATA, <?…?>, DOCTYPE e `>` dentro de
// valor de atributo pulados), e devolve cada <Paragraph> FILHO do 1º <Content>
// de <FinalDraft> — o mesmo conjunto que o parse.ts lê — com os offsets do
// elemento, do espaço antes dele, da tag de abertura e dos runs <Text> FILHOS
// DIRETOS. Os <Paragraph> aninhados (SceneProperties/CharacterArcBeat do FD 13,
// <DualDialogue>, ScriptNote) nunca viram parágrafo do corpo: só entram na
// contagem de ids. XML malformado lança FdxScanError: quem escreve recusa.
//
// O texto limpo de cada parágrafo sai EXATAMENTE como o parse.ts o calcula
// (entidades decodificadas, espaços colapsados, trim): um run sem `&` nem `<` é
// o próprio texto cru; um run com entidade/CDATA/comentário é decodificado pelo
// MESMO fast-xml-parser, com as MESMAS opções do parse.ts (espelho abaixo).
//
// PURO (só fast-xml-parser, sem electron/fs): o jest importa direto.
import { XMLParser } from 'fast-xml-parser';
import type { FdxFileFlags } from '../ipc/channels';

/** XML que o leitor não entende (tag sem fechar, aninhamento errado…). */
export class FdxScanError extends Error {
  constructor(message: string, readonly at: number) {
    super(`${message} (offset ${at})`);
    this.name = 'FdxScanError';
  }
}

/** Um atributo de uma tag, com os offsets do VALOR cru (sem as aspas) no XML. */
export interface FdxAttr {
  name: string;
  /** Valor cru, como está no arquivo (entidades NÃO decodificadas). */
  raw: string;
  /** Valor decodificado (as 5 entidades XML + referências numéricas). */
  value: string;
  quote: '"' | "'";
  valueStart: number;
  valueEnd: number;
}

/** Um run <Text …>…</Text> filho direto de um parágrafo do corpo. */
export interface FdxRunSpan {
  /** O elemento inteiro: [start, end). */
  start: number;
  end: number;
  /** A tag de abertura crua (`<Text …>` ou `<Text …/>`). */
  openTag: string;
  attrs: FdxAttr[];
  selfClosing: boolean;
  /** O conteúdo cru: [innerStart, innerEnd) (vazio em <Text/>). */
  innerStart: number;
  innerEnd: number;
  raw: string;
  /** A tag de fechamento crua ('' em <Text/>). */
  closeTag: string;
  /** O texto do run decodificado como o parse.ts o lê (sem clean). */
  text: string;
  /** Há marcação dentro do run (CDATA, comentário, elemento): nunca é reescrito. */
  complex: boolean;
}

/** Um <Paragraph> filho direto do 1º <Content>. */
export interface FdxParaSpan {
  /** Posição entre os parágrafos do corpo (0, 1, …). */
  index: number;
  /** Início do espaço em branco logo antes do elemento (quebra + recuo). */
  wsStart: number;
  /** O elemento inteiro: [start, end). */
  start: number;
  end: number;
  /** Fim da tag de abertura. */
  openEnd: number;
  /** Início de `</Paragraph>` (= end num <Paragraph/>). */
  closeStart: number;
  /** A tag de fechamento crua ('' num <Paragraph/>). */
  closeTag: string;
  selfClosing: boolean;
  attrs: FdxAttr[];
  /** Valor do atributo Type ('' se ausente). */
  type: string;
  /** Valor do atributo id (ausente se não há ou é vazio). */
  id?: string;
  /** Tem um <DualDialogue> filho: o app não representa a fala dupla. */
  dual: boolean;
  /** Tem conteúdo que este leitor não conhece (um elemento fora de Text,
   *  SceneProperties, Alts e DualDialogue, ou texto solto): não se sabe quanto
   *  ele conta na régua das marcas por posição (ver bodyText). */
  odd: boolean;
  runs: FdxRunSpan[];
  /** Há outro filho (elemento, comentário, CDATA…) ENTRE o 1º e o último run. */
  interleaved: boolean;
  /** Texto limpo, idêntico ao do parse.ts (vazio na varredura sem texto). */
  text: string;
}

/** Uma marca que o FD guarda POR POSIÇÃO no texto do corpo (ver bodyText): uma
 *  nota do roteiro (<ScriptNotes><ScriptNote Range="a,b">), uma faixa que o
 *  corretor ignora (<SpellCheckIgnoreLists><IgnoredRanges><Range Start End>) ou o
 *  texto apagado de uma revisão (<DeletedText><DeletedTextLocation Offset>). */
export interface FdxMark {
  kind: 'note' | 'ignored' | 'deleted';
  /** [de, até) na régua; null = sem posição legível. */
  at: [number, number] | null;
  /** Onde ela está escrita no XML (os valores dos atributos, sem as aspas) e como. */
  slots: Array<{ start: number; end: number; holds: 'range' | 'from' | 'to'; raw: string }>;
}

export interface FdxSpans {
  /** Os parágrafos do corpo, em ordem. */
  paragraphs: FdxParaSpan[];
  /** Quantas vezes cada id aparece num <Paragraph id> do documento inteiro (aninhados inclusive). */
  idCounts: Map<string, number>;
  flags: FdxFileFlags;
  /** As marcas por posição, na ordem do arquivo. Um envio que muda o tamanho do
   *  texto antes delas as faria cair em outras palavras: ./marks as leva junto. */
  marks: FdxMark[];
}

/** O que uma fala dupla conta na régua do FD, além do separador. */
const DUAL_FILL = '\uFFFC\uFFFC';

/**
 * A régua das marcas por posição: o texto do corpo como o FD 13 o conta, uma
 * linha por parágrafo. Cada linha = o texto DECODIFICADO dos runs diretos (sem
 * limpar, em unidades UTF-16: um emoji conta 2; a quebra manual de linha é um
 * \n, também num arquivo CRLF) + 2 por <DualDialogue> + 1 separador. Medido no
 * FD 13 do Windows (18/dez/2026) com o cursor gravado no arquivo
 * (<TextState Selection>, a mesma régua), digitando e relendo o que ele salvou;
 * as 12 notas do tutorial ("Tangle & Moss") caem nas palavras certas. Precisa da
 * varredura com texto.
 */
export function bodyText(spans: FdxSpans): string[] {
  return spans.paragraphs.map((p) => `${p.runs.map((r) => r.text).join('').replace(/\r\n?/g, '\n')}${p.dual ? DUAL_FILL : ''}\n`);
}

/** Onde cada linha da régua começa; o último item é o tamanho do corpo inteiro. */
export function bodyOffsets(lines: string[]): number[] {
  const out = [0];
  for (const l of lines) out.push(out[out.length - 1] + l.length);
  return out;
}

// ---- espelho do parse.ts -------------------------------------------------
// MESMAS opções do parser de parse.ts: um run com entidade/CDATA decodifica aqui
// exatamente como lá (o teste de spans compara com parseFdx em arquivos reais).
const fragmentParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: true,
  htmlEntities: true,
  trimValues: false,
  parseTagValue: false,
});

/** Igual ao textOf do parse.ts. */
function textOf(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf((node as Record<string, unknown>)['#text']);
  return '';
}

/** Igual ao clean do parse.ts. */
export const cleanText = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Mesma regra do lineTypeOf do parse.ts para "isto abre uma cena". */
export const isSceneHeadingType = (fdType: string): boolean => fdType.toLowerCase().trim() === 'scene heading';

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decodifica um valor de atributo (Type, id): as 5 entidades XML e as
 *  referências numéricas. Entidade desconhecida fica como está. */
function decodeAttr(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (m, ent: string) => {
    if (ent[0] !== '#') return XML_ENTITIES[ent] ?? m;
    const code = ent[1] === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
  });
}

const isWs = (c: string): boolean => c === ' ' || c === '\t' || c === '\n' || c === '\r';

/** Recua sobre espaço em branco XML a partir de `pos` (sem passar de `floor`). */
export function wsBefore(xml: string, pos: number, floor = 0): number {
  let i = pos;
  while (i > floor && isWs(xml[i - 1])) i--;
  return i;
}

// ---- varredura --------------------------------------------------------------

interface OpenTag {
  name: string;
  start: number;
  end: number;
  attrs: FdxAttr[];
  selfClosing: boolean;
}

/** Lê uma tag de abertura em `lt` (o `<`). Valores de atributo podem ter `>`. */
function readOpenTag(xml: string, lt: number): OpenTag {
  const len = xml.length;
  let j = lt + 1;
  while (j < len && !isWs(xml[j]) && xml[j] !== '>' && xml[j] !== '/') j++;
  const name = xml.slice(lt + 1, j);
  if (!name) throw new FdxScanError('tag sem nome', lt);
  const attrs: FdxAttr[] = [];
  for (;;) {
    while (j < len && isWs(xml[j])) j++;
    if (j >= len) throw new FdxScanError(`tag <${name}> sem fim`, lt);
    if (xml[j] === '>') return { name, start: lt, end: j + 1, attrs, selfClosing: false };
    if (xml[j] === '/') {
      if (xml[j + 1] !== '>') throw new FdxScanError(`'/' solto em <${name}>`, j);
      return { name, start: lt, end: j + 2, attrs, selfClosing: true };
    }
    const nameStart = j;
    while (j < len && !isWs(xml[j]) && xml[j] !== '=' && xml[j] !== '>' && xml[j] !== '/') j++;
    const attrName = xml.slice(nameStart, j);
    while (j < len && isWs(xml[j])) j++;
    if (!attrName || xml[j] !== '=') throw new FdxScanError(`atributo sem valor em <${name}>`, j);
    j++;
    while (j < len && isWs(xml[j])) j++;
    const quote = xml[j];
    if (quote !== '"' && quote !== "'") throw new FdxScanError(`valor sem aspas em <${name}>`, j);
    const close = xml.indexOf(quote, j + 1);
    if (close < 0) throw new FdxScanError(`aspas sem fim em <${name}>`, j);
    const raw = xml.slice(j + 1, close);
    attrs.push({ name: attrName, raw, value: decodeAttr(raw), quote, valueStart: j + 1, valueEnd: close });
    j = close + 1;
  }
}

/** Pula um <!DOCTYPE …> (com subconjunto interno [...] e aspas). */
function skipDeclaration(xml: string, lt: number): number {
  let depth = 0;
  let quote = '';
  for (let j = lt + 2; j < xml.length; j++) {
    const c = xml[j];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '[') depth++;
    else if (c === ']') depth--;
    else if (c === '>' && depth <= 0) return j + 1;
  }
  throw new FdxScanError('declaração sem fim', lt);
}

const attrOf = (attrs: FdxAttr[], name: string): FdxAttr | undefined => attrs.find((a) => a.name === name);

/** O papel de um elemento aberto na pilha. */
type Role = 'root' | 'content' | 'para' | 'run' | 'locked' | 'other';
interface Frame {
  name: string;
  role: Role;
  para?: ParaBuild;
  run?: RunBuild;
  /** LockedPages: viu filho/texto. */
  locked?: boolean;
  /** Dentro de um bloco de marcas por posição (ver FdxSpans.marks). */
  marks?: 'notes' | 'deleted' | 'spell' | 'spell-ranges';
}

/** Os filhos de um parágrafo do corpo que não mudam a régua (ou têm a conta medida). */
const KNOWN_CHILDREN = new Set(['Text', 'SceneProperties', 'Alts', 'DualDialogue']);

/** Os blocos filhos da raiz com marcas por posição no corpo. */
const MARK_BLOCKS: Record<string, NonNullable<Frame['marks']>> = {
  ScriptNotes: 'notes',
  DeletedText: 'deleted',
  SpellCheckIgnoreLists: 'spell',
};

/** Lê uma marca por posição. Falta de atributo, valor que não é número ou faixa
 *  invertida = sem posição legível (`at` null). */
function readMark(kind: FdxMark['kind'], attrs: FdxAttr[]): FdxMark {
  const names: Array<[string, FdxMark['slots'][number]['holds']]> = kind === 'note' ? [['Range', 'range']]
    : kind === 'deleted' ? [['Offset', 'from']] : [['Start', 'from'], ['End', 'to']];
  const found = names.map(([n]) => attrOf(attrs, n));
  const slots = found.flatMap((a, i) => (a ? [{ start: a.valueStart, end: a.valueEnd, holds: names[i][1], raw: a.raw }] : []));
  const nums = found.flatMap((a) => (a ? a.value.split(',') : ['']).map((t) => (/^\s*\d+\s*$/.test(t) ? Number(t) : NaN)));
  const [from, to = from] = nums;
  const ok = nums.length === (kind === 'deleted' ? 1 : 2) && nums.every((n) => Number.isSafeInteger(n)) && from <= to;
  return { kind, at: ok ? [from, to] : null, slots };
}
interface RunBuild extends Omit<FdxRunSpan, 'end' | 'innerEnd' | 'raw' | 'text' | 'closeTag'> {
  end: number;
  innerEnd: number;
}
interface ParaBuild extends Omit<FdxParaSpan, 'text' | 'interleaved' | 'closeTag'> {
  /** Offsets [start, end) dos filhos que não são run (elementos, comentários, CDATA…). */
  others: Array<[number, number]>;
}

export interface ScanOptions {
  /** false = não calcula o texto dos runs/parágrafos (só estrutura, ids e marcadores). */
  text?: boolean;
}

/** Varre o .fdx (sem BOM: o leitor do shell já tira). Lança FdxScanError. */
export function scanFdx(xml: string, opts: ScanOptions = {}): FdxSpans {
  const withText = opts.text !== false;
  const len = xml.length;
  const stack: Frame[] = [];
  const paragraphs: FdxParaSpan[] = [];
  const idCounts = new Map<string, number>();
  let rootSeen = false;
  let contentSeen = false;
  let revisionMode = false;
  let revisionsSeen = false;
  let lockedPages = false;
  let lockedSeen = false;
  const marks: FdxMark[] = [];
  /** Fim do último token de marcação (para o espaço antes de um parágrafo). */
  let lastTokenEnd = 0;
  let i = 0;

  const top = (): Frame | undefined => stack[stack.length - 1];
  /** Marca um nó (texto não-branco, comentário, CDATA, PI, elemento) dentro do
   *  elemento do topo: run vira complexo, parágrafo guarda o "outro filho",
   *  LockedPages conta como travado. */
  const markInside = (start: number, end: number, isText: boolean): void => {
    const t = top();
    if (!t) return;
    if (t.role === 'run' && t.run && !isText) t.run.complex = true;
    else if (t.role === 'para' && t.para) {
      t.para.others.push([start, end]);
      if (isText || xml.startsWith('<![CDATA[', start)) t.para.odd = true;
    }
    else if (t.role === 'locked') t.locked = true;
  };

  while (i < len) {
    const lt = xml.indexOf('<', i);
    const textEnd = lt < 0 ? len : lt;
    if (textEnd > i) {
      // texto entre tags: só importa se não for branco
      let blank = true;
      for (let k = i; k < textEnd; k++) if (!isWs(xml[k])) { blank = false; break; }
      if (!blank) markInside(i, textEnd, true);
    }
    if (lt < 0) break;

    if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt + 4);
      if (e < 0) throw new FdxScanError('comentário sem fim', lt);
      markInside(lt, e + 3, false);
      i = lastTokenEnd = e + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9);
      if (e < 0) throw new FdxScanError('CDATA sem fim', lt);
      markInside(lt, e + 3, false);
      i = lastTokenEnd = e + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const e = xml.indexOf('?>', lt + 2);
      if (e < 0) throw new FdxScanError('instrução sem fim', lt);
      markInside(lt, e + 2, false);
      i = lastTokenEnd = e + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      const e = skipDeclaration(xml, lt);
      markInside(lt, e, false);
      i = lastTokenEnd = e;
      continue;
    }

    if (xml[lt + 1] === '/') {
      const gt = xml.indexOf('>', lt + 2);
      if (gt < 0) throw new FdxScanError('tag de fechamento sem fim', lt);
      const name = xml.slice(lt + 2, gt).trim();
      const frame = stack.pop();
      if (!frame || frame.name !== name) throw new FdxScanError(`</${name}> fora de ordem`, lt);
      const end = gt + 1;
      if (frame.role === 'run' && frame.run) {
        frame.run.innerEnd = lt;
        frame.run.end = end;
      } else if (frame.role === 'para' && frame.para) {
        frame.para.closeStart = lt;
        frame.para.end = end;
        paragraphs.push(finishPara(xml, frame.para, withText));
      } else if (frame.role === 'locked') {
        if (frame.locked) lockedPages = true;
      }
      i = lastTokenEnd = end;
      continue;
    }

    // tag de abertura
    const tag = readOpenTag(xml, lt);
    const parent = top();
    if (tag.name === 'Paragraph') {
      const id = attrOf(tag.attrs, 'id')?.value;
      if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
    }
    let frame: Frame;
    if (!parent) {
      if (rootSeen) throw new FdxScanError('mais de um elemento raiz', lt);
      rootSeen = true;
      frame = { name: tag.name, role: tag.name === 'FinalDraft' ? 'root' : 'other' };
    } else if (parent.role === 'root' && tag.name === 'Content' && !contentSeen) {
      contentSeen = true;
      frame = { name: tag.name, role: 'content' };
    } else if (parent.role === 'root' && tag.name === 'Revisions' && !revisionsSeen) {
      revisionsSeen = true;
      revisionMode = (attrOf(tag.attrs, 'RevisionMode')?.value ?? '').trim().toLowerCase() === 'yes';
      frame = { name: tag.name, role: 'other' };
    } else if (parent.role === 'root' && tag.name === 'LockedPages' && !lockedSeen) {
      lockedSeen = true;
      frame = { name: tag.name, role: 'locked', locked: false };
    } else if (parent.role === 'root' && Object.prototype.hasOwnProperty.call(MARK_BLOCKS, tag.name)) {
      frame = { name: tag.name, role: 'other', marks: MARK_BLOCKS[tag.name] };
    } else if (parent.marks) {
      // Uma marca por posição: a nota, o texto apagado, a faixa do corretor.
      // O conteúdo de uma nota (os parágrafos dela) não é marca.
      const kind = parent.marks === 'notes' ? (tag.name === 'ScriptNote' ? 'note' : null)
        : parent.marks === 'deleted' ? (tag.name === 'DeletedTextLocation' ? 'deleted' : null)
          : parent.marks === 'spell-ranges' ? 'ignored' : null;
      if (kind) marks.push(readMark(kind, tag.attrs));
      frame = { name: tag.name, role: 'other', ...(parent.marks === 'spell' && tag.name === 'IgnoredRanges' ? { marks: 'spell-ranges' as const } : {}) };
    } else if (parent.role === 'content' && tag.name === 'Paragraph') {
      const id = attrOf(tag.attrs, 'id')?.value;
      const para: ParaBuild = {
        index: paragraphs.length,
        wsStart: wsBefore(xml, lt, lastTokenEnd),
        start: lt,
        end: tag.end,
        openEnd: tag.end,
        closeStart: tag.end,
        selfClosing: tag.selfClosing,
        attrs: tag.attrs,
        type: attrOf(tag.attrs, 'Type')?.value ?? '',
        dual: false,
        odd: false,
        runs: [],
        others: [],
      };
      if (id) para.id = id;
      frame = { name: tag.name, role: 'para', para };
    } else if (parent.role === 'para' && parent.para && tag.name === 'Text') {
      const run: RunBuild = {
        start: lt,
        end: tag.end,
        openTag: xml.slice(lt, tag.end),
        attrs: tag.attrs,
        selfClosing: tag.selfClosing,
        innerStart: tag.end,
        innerEnd: tag.end,
        complex: false,
      };
      parent.para.runs.push(run as FdxRunSpan);
      frame = { name: tag.name, role: 'run', run };
    } else {
      if (parent.role === 'para' && parent.para) {
        if (tag.name === 'DualDialogue') parent.para.dual = true;
        if (!KNOWN_CHILDREN.has(tag.name)) parent.para.odd = true;
      }
      markInside(lt, tag.end, false);
      frame = { name: tag.name, role: 'other' };
    }

    if (!tag.selfClosing) stack.push(frame);
    else if (frame.role === 'para' && frame.para) paragraphs.push(finishPara(xml, frame.para, withText)); // <Paragraph/>
    i = lastTokenEnd = tag.end;
  }
  if (stack.length) throw new FdxScanError(`<${stack[stack.length - 1].name}> sem fechar`, len);
  if (!rootSeen) throw new FdxScanError('sem elemento raiz', 0);

  const flags: FdxFileFlags = {
    revisionMode,
    lockedPages,
    hasIds: paragraphs.every((p) => !!p.id),
  };
  return { paragraphs, idCounts, flags, marks };
}

/** Fecha um parágrafo: textos dos runs, texto limpo e "outro filho entre runs". */
function finishPara(xml: string, b: ParaBuild, withText: boolean): FdxParaSpan {
  const runs = b.runs.map((r): FdxRunSpan => {
    const raw = xml.slice(r.innerStart, r.innerEnd);
    let text = '';
    if (withText) {
      text = !raw.includes('&') && !raw.includes('<') ? raw : textOf(fragmentParser.parse(xml.slice(r.start, r.end))?.Text);
    }
    return { ...r, raw, closeTag: xml.slice(r.innerEnd, r.end), text };
  });
  const first = runs[0];
  const last = runs[runs.length - 1];
  const interleaved = !!first && b.others.some(([s, e]) => s >= first.end && e <= last.start);
  const { others: _others, ...rest } = b;
  const closeTag = xml.slice(b.closeStart, b.end);
  return { ...rest, runs, interleaved, closeTag, text: withText ? cleanText(runs.map((r) => r.text).join('')) : '' };
}

/** Os marcadores de produção do .fdx. Nunca lança: XML que o leitor não
 *  entende dá hasIds:false (o shell não escreve nele de qualquer jeito) e os
 *  outros dois por busca simples. */
export function fileFlags(xml: string): FdxFileFlags {
  const body = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  try {
    return scanFdx(body, { text: false }).flags;
  } catch {
    return {
      revisionMode: /<Revisions\b[^>]*\bRevisionMode\s*=\s*["']\s*yes\s*["']/i.test(body),
      lockedPages: /<LockedPages\b[^>]*>\s*<(?!\/LockedPages)/i.test(body),
      hasIds: false,
    };
  }
}

/** Remonta o XML a partir das peças (para o teste de ida e volta): o que vem
 *  antes do 1º parágrafo, e cada parágrafo = espaço + abertura + filhos (runs
 *  remontados pela tag crua + conteúdo cru + fechamento) + fechamento. */
export function reassemble(xml: string, spans: FdxSpans): string {
  const out: string[] = [];
  let pos = 0;
  for (const p of spans.paragraphs) {
    out.push(xml.slice(pos, p.wsStart), xml.slice(p.wsStart, p.start), xml.slice(p.start, p.openEnd));
    let cur = p.openEnd;
    for (const r of p.runs) {
      out.push(xml.slice(cur, r.start), r.openTag);
      if (!r.selfClosing) out.push(r.raw, r.closeTag);
      cur = r.end;
    }
    if (!p.selfClosing) out.push(xml.slice(cur, p.closeStart), p.closeTag);
    pos = p.end;
  }
  out.push(xml.slice(pos));
  return out.join('');
}
