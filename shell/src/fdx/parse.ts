// parse.ts — parser PURO de .fdx (Final Draft XML) -> cenas. Sem dependências de
// electron/fs (só fast-xml-parser), para ser testável e reusável. Agrupa cada
// cena (Scene Heading + parágrafos do corpo até a próxima cena) e PRESERVA o
// tipo de cada parágrafo (ação/personagem/diálogo/…): é o que permite ao cowork
// salvar o texto da cena no formato tipado do editor de roteiro (data-line-type)
// em vez de re-adivinhar a formatação de um texto achatado.
//
// XXE: fast-xml-parser NÃO processa DTD/entidades externas — só as 5 entidades
// XML padrão (+ as do HTML e as referências numéricas, com htmlEntities). Não há
// superfície de XXE aqui.
import { XMLParser } from 'fast-xml-parser';
import type { FdxFileFlags, FdxParagraph, FdxParaType, FdxScene } from '../ipc/channels';
import { fileFlags } from './spans';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: true,
  // htmlEntities:true decodifica as referências numéricas (&#8217; / &#x2014;):
  // sem isto, um texto com apóstrofo curvo escapado chegava cru ("that&#8217;s").
  htmlEntities: true,
  // trimValues:false de propósito: o Final Draft grava um <Text> como VÁRIOS runs
  // (ex.: "CAPTAIN OWENS" -> ["CAPTAIN"," OWENS"]). Com trim, o espaço da junção
  // some e vira "CAPTAINOWENS". Sem trim, os runs preservam o espaço; o clean()
  // abaixo colapsa/trima no fim.
  trimValues: false,
  // parseTagValue:false: um run <Text>007</Text> ou <Text>12.50</Text> fica
  // texto; com o padrão virava número (7 / 12.5, "0x1F" -> 31, "1e3" -> 1000).
  // O FD corta runs em fronteira de estilo/revisão/spell-check, então um número
  // sozinho num run é comum. Atributos já ficam texto (parseAttributeValue false).
  parseTagValue: false,
});

function asArray<T>(v: T | T[] | undefined | null): T[] {
  return v == null ? [] : Array.isArray(v) ? v : [v];
}

/** Extrai texto de um nó <Text> que pode ser string, objeto {#text} ou array de runs. */
function textOf(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return textOf((node as Record<string, unknown>)['#text']);
  return '';
}

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** O id do próprio Final Draft (`<Paragraph id="GUID">`, FD 13+), se houver. */
const idOf = (p: Record<string, any> | undefined): string | undefined => {
  const id = p?.['@_id'];
  return id != null && String(id).length ? String(id) : undefined;
};

/** Limpa um cue de personagem: "RED (V.O.)" / "D.A. (CONT'D)" -> "RED" / "D.A." */
const cleanCharacterName = (s: string): string =>
  clean(s).replace(/\s*\([^)]*\)\s*$/, '').trim();

/** Tipo de parágrafo do Final Draft -> tipo de linha do editor de roteiro.
 *  Keep-bias: tipos desconhecidos (Cast List, New Act, Shot, General…) viram
 *  'description' — texto nunca é descartado por não ter um tipo mapeado. */
export function lineTypeOf(fdType: string): FdxParaType {
  const t = fdType.toLowerCase().trim();
  if (t === 'scene heading') return 'scene';
  if (t === 'character') return 'character';
  if (t === 'parenthetical') return 'parenthetical';
  if (t === 'dialogue') return 'dialogue';
  if (t === 'transition') return 'transition';
  return 'description';
}

export interface FdxParseResult {
  title?: string;
  scenes: FdxScene[];
  paragraphCount: number;
  /** Nomes únicos de personagens que falam no roteiro (dos cues de Character). */
  characters: string[];
  /** Roteiro reconstruído como texto (slugline/ação/CUE/diálogo) — entrada da
   *  extração por IA (runBraindumpExtraction, sourceFormat 'screenplay'). */
  fullText: string;
  /** Marcadores de produção (revisão, páginas travadas, ids): ./spans. */
  flags: FdxFileFlags;
}

/** Parseia o XML de um .fdx. Lança se o XML for inválido (caller trata retry). */
export function parseFdx(xml: string): FdxParseResult {
  // BOM UTF-8 antes do <?xml: o leitor do shell já tira, mas o parser é público.
  const doc = parser.parse(xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml) as Record<string, any>;
  const flags = fileFlags(xml);
  const fd = doc?.FinalDraft;
  if (!fd) return { scenes: [], paragraphCount: 0, characters: [], fullText: '', flags };

  // O corpo do roteiro é o 1º <Content> (a TitlePage tem o seu, à parte). Só os
  // <Paragraph> FILHOS dele contam: os aninhados (SceneProperties/CharacterArcBeat
  // do FD 13, <DualDialogue>) nunca viram parágrafo do corpo por conta própria.
  const content = Array.isArray(fd.Content) ? fd.Content[0] : fd.Content;
  const paras = asArray<Record<string, any>>(content?.Paragraph);

  const scenes: FdxScene[] = [];
  const allChars = new Set<string>();
  const ftLines: string[] = []; // roteiro reconstruído p/ a extração por IA
  let cur: FdxScene | null = null;
  let body: string[] = [];
  let paragraphs: FdxParagraph[] = [];
  let idx = 0;
  const flush = (): void => {
    if (!cur) return;
    cur.lineCount = body.length;
    cur.snippet = (body.find((l) => l.length > 0) || '').slice(0, 120);
    cur.paragraphs = paragraphs;
    scenes.push(cur);
  };
  /** Um parágrafo do corpo da cena atual (já limpo e não vazio). */
  const addBody = (scene: FdxScene, lineType: FdxParaType, text: string, id: string | undefined, opaque: boolean): void => {
    const para: FdxParagraph = { type: lineType, text };
    if (id) para.id = id;
    if (opaque) para.opaque = true;
    paragraphs.push(para);
    if (lineType === 'character') {
      const name = cleanCharacterName(text);
      if (name) {
        if (!scene.characters.includes(name)) scene.characters.push(name);
        allChars.add(name);
      }
      ftLines.push('', text);
    } else {
      body.push(text);
      ftLines.push(text);
    }
  };
  for (const p of paras) {
    const type = String(p?.['@_Type'] ?? '');
    const text = clean(textOf(p?.Text));
    const lineType = lineTypeOf(type);
    if (lineType === 'scene') {
      flush();
      const num = p?.['@_Number'] ?? p?.SceneProperties?.['@_Number'];
      cur = {
        index: idx,
        number: num != null && String(num).length ? String(num) : String(idx + 1),
        heading: text,
        snippet: '',
        lineCount: 0,
        characters: [],
        paragraphs: [],
      };
      const headingId = idOf(p);
      if (headingId) cur.headingId = headingId;
      idx++;
      body = [];
      paragraphs = [];
      if (text) ftLines.push('', text);
    } else if (cur) {
      // <DualDialogue>: o FD grava o bloco como um <Paragraph> invólucro (sem
      // <Text>, Type ausente ou o do 1º cue) com os <Paragraph Type="Character|
      // Parenthetical|Dialogue"> DENTRO. Antes essas falas sumiam da cena; agora
      // entram como parágrafos normais, marcados opaque (o app não representa a
      // fala dupla), e a cena inteira fica opaque: nunca é remendada.
      const dual = p?.DualDialogue != null;
      if (dual) cur.opaque = true;
      // parágrafo vazio (linha em branco do FD) — não é bloco
      if (text) addBody(cur, lineType, text, idOf(p), dual);
      if (!dual) continue;
      for (const block of asArray<Record<string, any>>(p.DualDialogue)) {
        for (const q of asArray<Record<string, any>>(block?.Paragraph)) {
          const qText = clean(textOf(q?.Text));
          if (qText) addBody(cur, lineTypeOf(String(q?.['@_Type'] ?? '')), qText, idOf(q), true);
        }
      }
    }
  }
  flush();

  // Título: 1º <Text> da TitlePage.
  let title: string | undefined;
  const tp = fd.TitlePage?.Content;
  const tpParas = asArray<Record<string, any>>((Array.isArray(tp) ? tp[0] : tp)?.Paragraph);
  if (tpParas.length) {
    const t = clean(textOf(tpParas[0]?.Text));
    if (t) title = t;
  }

  return { title, scenes, paragraphCount: paras.length, characters: [...allChars], fullText: ftLines.join('\n').trim(), flags };
}
