// fdxSync — motor HEADLESS do cowork .fdx. Aplica ao corkboard as MESMAS lanes
// do auto-sync do editor de roteiro (freeform-script.tsx), tendo como fonte um
// .fdx observado no disco (Final Draft salva → o shell re-parseia → aqui):
//
//   lane 1 (texto):    card cujo texto mudou → 'save-scene-text' (HTML tipado +
//                      ledger por bloco), como o runSave faz por região suja;
//   lane 2 (extração): card cujo texto mudou → 'enqueue-scene-extraction' —
//                      o "terminei a cena" é o PRÓPRIO save do Final Draft
//                      (chokidar awaitWriteFinish já é o settle; sem grace de 8s);
//   cenas novas:       job 'extract-braindump' (o MESMO da scratch lane e do
//                      import um-shot): a IA minta os cards — eventos com spans,
//                      personagens, locais, informações — encadeados após a
//                      cena anterior (tailSceneId/spliceAnchorId); o motor faz
//                      polling até pousar e adota cada evento pelo span da cena.
//
// A IA decide os cards, não o slugline: um evento pode cobrir VÁRIAS cenas do
// arquivo (INT. X - CONTINUOUS é o caso clássico) — é o modelo do produto
// (sub_events com sluglines). Cena cujo heading cai no span de um evento que
// já tem dona é ANEXADA a ele: o texto dela entra nas páginas daquele card,
// atrás do slugline. Nunca se cria card mecânico; se a IA não produzir cards,
// as cenas esperam (aviso na UI; Sync now re-tenta).
//
// Keep-bias law (do editor): NUNCA deleta card nem texto. Cena que some do
// arquivo vira "missing" (card fica; o roteirista decide keep/trash no painel).
// Uma geração de sync por vez; um save que chega no meio espera a rodada.
//
// Identidade da cena (o problema real do .fdx, que não carrega ids): mapa
// persistido por story em localStorage — `ff-fdx-sync-${storyId}` — com um
// registro por cena do arquivo (matching tolerante a renumeração, heading
// editado e corpo editado, ver matchScenes) e o estado de save/extração por
// EVENTO (um card = a união das cenas que apontam para ele).
//
// O texto fica no servidor; o .fdx no disco É a cópia local-first — qualquer
// rodada pode ser refeita a partir do arquivo de forma idempotente (hashes).
//
// FOUNTAIN (.fountain): o mesmo motor. O arquivo chega do fdxClient já como
// cenas tipadas (lib/fountainCowork), então nada aqui depende do formato —
// menos o ritmo do modo auto: um editor de texto salva sozinho, então a rodada
// espera o arquivo sossegar (FOUNTAIN_AUTO_DEBOUNCE_MS), como o editor de
// roteiro faz com a própria lane de extração.
//
// Módulo sem React (a UI assina via subscribeFdxSync). Desktop-only na prática:
// openFdx/onFdxChanged degradam para no-op na web.
import { fetchAuthSession } from 'aws-amplify/auth';
import {
  ackSceneCleared,
  deleteCard,
  enqueueExtractionJob,
  enqueueSceneExtraction,
  listProjectEntities,
  saveSceneText,
  updateCardName,
  type ProjectEntity,
  type SceneLedgerBlock,
} from './freeformApi';
import { openFdx, closeFdx, onFdxChanged, watchFdx } from './fdxClient';
import { isFountainFile } from './fountainCowork';
import { pulseExtractionGlobal } from './storySession';

// ---- Helpers puros (exportados para teste) ---------------------------------

/** Mesmas funções do editor de roteiro (ledger §2a): hash de conteúdo normalizado. */
export const normText = (s: string): string => s.replace(/\s+/g, ' ').trim();
export const strHash = (s: string): string => {
  let h = 0;
  for (let i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
  return String(h);
};
/** Heading normalizado para matching: caixa, pontuação e espaços não contam. */
export const normHeading = (h: string): string =>
  normText(h).toUpperCase().replace(/[^A-Z0-9/ ]/g, ' ').replace(/\s+/g, ' ').trim();

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Parágrafos tipados da cena; payloads antigos (sem `paragraphs`) degradam
 *  para o snippet como ação — nunca para "sem texto". */
export function sceneParagraphs(scene: FdxScene): FdxParagraph[] {
  if (scene.paragraphs && scene.paragraphs.length) return scene.paragraphs;
  return scene.snippet ? [{ type: 'description', text: scene.snippet }] : [];
}

/** Hash do CORPO da cena (sem heading): identidade + "mudou". */
export function bodyHashOf(scene: FdxScene): string {
  return strHash(normText(sceneParagraphs(scene).map((p) => p.text).join('\n')));
}

/** Título de um card mecânico (versões antigas do motor): "N. HEADING". */
export const sceneTitleOf = (scene: FdxScene): string => `${scene.number}. ${scene.heading.trim()}`;
const MECHANICAL_TITLE = /^\d+[A-Za-z]?\.\s+/;

/** Blocos tipados de UMA cena: slugline + parágrafos. `tagged` = o slugline
 *  carrega data-scene-id (só a primeira cena de um card). */
function sceneBlocks(eventId: string, scene: FdxScene, tagged: boolean): Array<{ html: string; text: string }> {
  const heading = scene.heading.trim();
  const tag = tagged ? ` data-scene-id="${escapeHtml(eventId)}"` : '';
  return [
    { html: `<p${tag} data-line-type="scene">${escapeHtml(heading)}</p>`, text: heading },
    ...sceneParagraphs(scene).map((p) => ({ html: `<p data-line-type="${p.type}">${escapeHtml(p.text)}</p>`, text: p.text })),
  ];
}

export interface ScenePages { html: string; ledger: SceneLedgerBlock[]; text: string; hash: string; paragraphs: number }

/** Uma ou mais cenas do arquivo → páginas de UM card, no formato do editor de
 *  roteiro: o PRIMEIRO parágrafo é o slugline com data-scene-id (a tag de
 *  região); sluglines seguintes são linhas 'scene' comuns dentro da região.
 *  Ledger = um bloco por parágrafo, ids vazios (o editor minta ao abrir). */
export function scenesToPages(eventId: string, scenes: FdxScene[]): ScenePages {
  const blocks = scenes.flatMap((s, i) => sceneBlocks(eventId, s, i === 0));
  const text = blocks.map((b) => b.text).join('\n');
  return {
    html: blocks.map((b) => b.html).join(''),
    ledger: blocks.map((b) => ({ b: '', h: strHash(normText(b.text)), l: b.text.length })),
    text,
    hash: strHash(normText(text)),
    paragraphs: scenes.reduce((n, s) => n + sceneParagraphs(s).length, 0),
  };
}

/** Compat: páginas de uma cena só. */
export function sceneToHtml(eventId: string, scene: FdxScene): { html: string; ledger: SceneLedgerBlock[]; text: string } {
  const p = scenesToPages(eventId, [scene]);
  return { html: p.html, ledger: p.ledger, text: p.text };
}

// ---- Mapa persistido -------------------------------------------------------

export interface FdxSceneRecord {
  /** Id interno do registro (uma cena do arquivo). Estável entre rodadas. */
  id: string;
  /** Card que esta cena compõe (várias cenas podem apontar para o mesmo). */
  eventId: string;
  number: string;
  heading: string;
  headingNorm: string;
  bodyHash: string;
  lastSeenAt: string;
  /** Posição da cena no arquivo (entre as cenas com heading) na última rodada
   *  que a viu. É a ordem do roteiro do app enquanto a trava do cowork está
   *  ligada (scriptOrderOf). Registros antigos não têm: valem pela ordem de
   *  inserção do mapa, que já é a do arquivo. */
  idx?: number;
  /** Setado quando a cena sumiu do .fdx (keep-bias: o card fica). */
  missingSince?: string;
  /** O roteirista escolheu KEEP para a cena sumida: o texto dela sai das
   *  páginas do card (card vira slot não-escrito se era a única cena). Some da
   *  lista de decisões; se a cena voltar ao arquivo, o registro re-casa. */
  decision?: 'kept';
}

/** Estado de sync por CARD (a união das cenas que apontam para ele). */
export interface FdxEventState {
  /** Hash das páginas no último save-scene-text bem-sucedido. */
  savedHash?: string;
  /** Hash das páginas na última extração (por cena ou pelo braindump que mintou o card). */
  extractedHash?: string;
}

export interface FdxSyncStore {
  v: 2;
  filePath?: string;
  fileName?: string;
  /** O cowork estava LIGADO neste arquivo quando o app fechou ou a story saiu
   *  de cena. Só o stop explícito desliga. Com `filePath`, o motor reconecta
   *  sozinho ao vincular a story de novo (resumeFdxSync). */
  connected?: boolean;
  /** Jobs de IA de uma sincronização DESFEITA (undoFdxResync: o roteirista
   *  confirmou o arquivo errado): os cards que eles mintarem vão para o Trash
   *  quando pousarem. Ids expiram (DISOWN_TTL_MS). */
  disownedJobs?: Array<{ id: string; at: string }>;
  /** Auto-sync ligado (default) — o análogo do toggle do editor de roteiro. */
  auto: boolean;
  /** Por id de registro (uma cena do arquivo). */
  scenes: Record<string, FdxSceneRecord>;
  /** Por eventId. */
  events: Record<string, FdxEventState>;
  /** Job de IA em voo (cenas novas aguardando os cards mintados). */
  pending?: PendingJob;
  /** Último job que não pousou — o modo auto espera um cooldown para re-enfileirar. */
  lastAiFailureAt?: string;
}

export const storeKeyFor = (storyId: string): string => `ff-fdx-sync-${storyId}`;

export function emptyStore(): FdxSyncStore {
  return { v: 2, auto: true, scenes: {}, events: {} };
}

let recSeq = 0;
export const newRecordId = (): string => `rec_${Date.now().toString(36)}_${(recSeq++).toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

/** v1 (um registro por eventId, hashes no registro) → v2. */
export function migrateStore(parsed: any): FdxSyncStore | null {
  if (!parsed || typeof parsed !== 'object') return null;
  if (parsed.v === 2 && typeof parsed.scenes === 'object') {
    return { ...emptyStore(), ...parsed, scenes: parsed.scenes ?? {}, events: parsed.events ?? {} };
  }
  if (parsed.v === 1 && typeof parsed.scenes === 'object') {
    const out = emptyStore();
    out.filePath = parsed.filePath; out.fileName = parsed.fileName; out.auto = parsed.auto !== false;
    for (const [eventId, r] of Object.entries<any>(parsed.scenes)) {
      out.scenes[eventId] = {
        id: eventId, eventId, number: String(r.number ?? ''), heading: String(r.heading ?? ''),
        headingNorm: String(r.headingNorm ?? normHeading(String(r.heading ?? ''))), bodyHash: String(r.bodyHash ?? ''),
        lastSeenAt: String(r.lastSeenAt ?? ''), missingSince: r.missingSince, decision: r.decision,
      };
      out.events[eventId] = { savedHash: r.savedHash, extractedHash: r.extractedHash };
    }
    out.pending = parsed.pending; out.lastAiFailureAt = parsed.lastAiFailureAt;
    return out;
  }
  return null;
}

function loadStore(storyId: string): FdxSyncStore {
  try {
    const raw = localStorage.getItem(storeKeyFor(storyId));
    if (!raw) return emptyStore();
    return migrateStore(JSON.parse(raw)) ?? emptyStore();
  } catch {
    return emptyStore();
  }
}

function persistStore(storyId: string, store: FdxSyncStore): void {
  try {
    localStorage.setItem(storeKeyFor(storyId), JSON.stringify(store));
  } catch {
    /* quota/privado — o mapa volta a ser reconstruído por matching no próximo sync */
  }
}

/** A ordem do roteiro segundo o ARQUIVO: os cards das cenas vivas do mapa, na
 *  ordem em que as cenas aparecem no arquivo. Um card que junta várias cenas
 *  entra uma vez, na posição da primeira. Cenas que sumiram do arquivo ficam de
 *  fora (o arquivo não as tem mais). Puro, para teste. */
export function scriptOrderOf(st: FdxSyncStore): string[] {
  const live = Object.values(st.scenes).filter((r) => !r.missingSince);
  // sort é estável: registros sem idx (mapas antigos) ficam na ordem de
  // inserção, que é a do arquivo (runSync monta o mapa na ordem das cenas).
  const order = live
    .map((r, k) => ({ r, k }))
    .sort((a, b) => (a.r.idx ?? Number.MAX_SAFE_INTEGER) - (b.r.idx ?? Number.MAX_SAFE_INTEGER) || a.k - b.k);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { r } of order) {
    if (seen.has(r.eventId)) continue;
    seen.add(r.eventId);
    out.push(r.eventId);
  }
  return out;
}

// ---- Matching de identidade (puro) -----------------------------------------

export type MatchVia = 'key' | 'body' | 'heading' | 'card' | 'new';

export interface SceneMatch {
  scene: FdxScene;
  headingNorm: string;
  bodyHash: string;
  eventId: string | null;
  via: MatchVia;
  record?: FdxSceneRecord;
}

/** Headings que um card de evento "responde": título (sem prefixo "N. " de
 *  cards mecânicos antigos) e os sluglines dos seus sub_events. */
const cardHeadingNorms = (e: ProjectEntity): string[] => {
  const out = new Set<string>();
  const title = String(e.working_title ?? e.working_name ?? '').trim();
  if (title) {
    out.add(normHeading(title));
    const stripped = title.replace(MECHANICAL_TITLE, '');
    if (stripped !== title) out.add(normHeading(stripped));
  }
  for (const se of e.sub_events ?? []) if (se?.slugline) out.add(normHeading(String(se.slugline)));
  return [...out].filter(Boolean);
};

/**
 * Resolve a identidade de cada cena do .fdx contra (a) os registros do mapa e
 * (b) os cards de evento vivos no board, em passes do mais forte para o mais
 * fraco — cada passe só casa quando é ÚNICO dos dois lados:
 *   key      nº + heading iguais (cena intocada ou só corpo editado);
 *   body     mesmo corpo (renumerada e/ou heading editado);
 *   heading  mesmo heading (corpo editado E renumerada);
 *   card     card do board sem registro cujo título/slugline bate (import
 *            antigo, extração por IA) — adoção, não duplicata;
 *   new      nada casou → vai para a IA (keep-bias: nunca sobrescreve).
 * Registros sem cena correspondente voltam como `missing`.
 */
export function matchScenes(
  store: FdxSyncStore,
  scenes: FdxScene[],
  cards: ProjectEntity[],
): { matches: SceneMatch[]; missing: FdxSceneRecord[] } {
  const records = Object.values(store.scenes);
  const used = new Set<string>(); // ids de registro
  const matches: SceneMatch[] = scenes
    .filter((s) => s.heading && s.heading.trim())
    .map((s) => ({ scene: s, headingNorm: normHeading(s.heading), bodyHash: bodyHashOf(s), eventId: null, via: 'new' as MatchVia }));

  const take = (m: SceneMatch, rec: FdxSceneRecord, via: MatchVia): void => {
    m.eventId = rec.eventId;
    m.record = rec;
    m.via = via;
    used.add(rec.id);
  };
  const free = (r: FdxSceneRecord): boolean => !used.has(r.id);
  const open = (): SceneMatch[] => matches.filter((m) => !m.eventId);
  const uniqueAmong = <T,>(items: T[], key: (t: T) => string, k: string): boolean =>
    items.filter((t) => key(t) === k).length === 1;

  // A — chave (nº + heading)
  for (const m of matches) {
    const rec = records.find((r) => free(r) && r.number === m.scene.number && r.headingNorm === m.headingNorm);
    if (rec) take(m, rec, 'key');
  }
  // B — corpo (só cenas com corpo; único dos dois lados)
  for (const m of open()) {
    if (sceneParagraphs(m.scene).length === 0) continue;
    if (!uniqueAmong(open(), (x) => x.bodyHash, m.bodyHash)) continue;
    const c = records.filter((r) => free(r) && r.bodyHash === m.bodyHash);
    if (c.length === 1) take(m, c[0], 'body');
  }
  // C — heading (único dos dois lados)
  for (const m of open()) {
    if (!uniqueAmong(open(), (x) => x.headingNorm, m.headingNorm)) continue;
    const c = records.filter((r) => free(r) && r.headingNorm === m.headingNorm);
    if (c.length === 1) take(m, c[0], 'heading');
  }
  // D — adoção de card vivo sem registro (import antigo / extração por IA)
  const mapped = new Set(records.map((r) => r.eventId));
  const adoptable = cards.filter((e) => e.type === 'event' && !e.deleted_at && !mapped.has(e.id));
  const adoptedNow = new Set<string>();
  for (const m of open()) {
    if (!uniqueAmong(open(), (x) => x.headingNorm, m.headingNorm)) continue;
    const c = adoptable.filter((e) => !adoptedNow.has(e.id) && cardHeadingNorms(e).includes(m.headingNorm));
    if (c.length === 1) {
      const e = c[0];
      adoptedNow.add(e.id);
      const rec: FdxSceneRecord = {
        id: newRecordId(), eventId: e.id, number: m.scene.number, heading: m.scene.heading.trim(),
        headingNorm: m.headingNorm, bodyHash: '', lastSeenAt: '',
      };
      take(m, rec, 'card');
    }
  }

  const missing = records.filter((r) => !used.has(r.id));
  return { matches, missing };
}

// ---- Braindump por IA (puro) -----------------------------------------------
// Cenas NOVAS não viram card mecânico: vão para um job 'extract-braindump'
// (o mesmo do import um-shot e da scratch lane do editor). A IA minta os
// eventos — e personagens, locais, informações — com spans (src_start/src_end)
// sobre a prose enviada; o motor adota cada evento pela cena cujo heading cai
// no span. Cena que a IA fundiu a outra é ANEXADA ao evento que a cobre.

export interface PendingScene {
  number: string;
  heading: string;
  headingNorm: string;
  /** Offset do heading na prose enviada. */
  offset: number;
  /** Hash do corpo no momento do enqueue (a IA extraiu ESSE texto). */
  bodyHash: string;
}

export interface PendingJob {
  braindumpId: string;
  enqueuedAt: string;
  prose: string;
  scenes: PendingScene[];
  /** Cena mapeada imediatamente anterior ao bloco novo (âncora do splice). */
  tailSceneId?: string;
  /** O board recebeu `braindump_complete` deste job (notifyFdxJobComplete).
   *  A partir daqui o motor espera só uma folga curta pelos cards legíveis. */
  completedAt?: string;
  /** `counts.events` do braindump_complete, quando veio: 0 = nada vai pousar. */
  completedEvents?: number;
  /** Quantos spans legíveis a última rodada viu e desde quando esse número não
   *  muda — o import windowed pousa janela a janela (ver decidePendingJob). */
  spansSeen?: number;
  spansSeenAt?: string;
}

/** Roteiro das cenas no formato do fullText do parser (heading, ação, CUE
 *  precedido de linha em branco) + offset do heading de cada cena na prose. */
export function buildBraindumpProse(scenes: FdxScene[]): { prose: string; offsets: number[] } {
  let prose = '';
  const offsets: number[] = [];
  for (const s of scenes) {
    if (prose.length) prose += '\n\n';
    offsets.push(prose.length);
    prose += s.heading.trim();
    for (const p of sceneParagraphs(s)) {
      prose += (p.type === 'character' ? '\n\n' : '\n') + p.text;
    }
  }
  return { prose, offsets };
}

export interface MintedSpan { id: string; start: number; end: number }

/** Um `src_braindump` → id do job + índice da janela. O import WINDOWED do
 *  servidor (prose > BIG_PROSE) carimba cada janela como `<braindumpId>_w<N>`
 *  (caso real Shawshank, 17/out/2026: `fdx_…_4fxkxz_w1`…`_w4`), com
 *  `src_start`/`src_end` RELATIVOS à janela. Sem sufixo = janela 0 (um-shot). */
export function splitWindowSuffix(src: string): { jobId: string; window: number } {
  const m = /^(fdx_\d+_[a-z0-9]+)_w(\d+)$/.exec(src);
  return m ? { jobId: m[1], window: Number(m[2]) } : { jobId: src, window: 0 };
}

/** Tolerância (chars) entre o início de um span e um heading: a IA fecha o
 *  span antes das linhas em branco que separam as cenas (Δ-2 observado). */
export const WINDOW_ALIGN_TOL = 8;

/** Base GLOBAL de cada janela do import windowed. O servidor corta as janelas
 *  em heading e a IA começa cada evento num heading (Shawshank: Δ0 em todos
 *  os spans da janela 1), então a base de uma janela é o heading que melhor
 *  alinha os inícios dos seus spans aos headings das cenas enviadas — em
 *  ordem de janela, sem voltar atrás. Sem alinhamento algum (ou sem headings
 *  conhecidos), a janela começa onde a anterior acabou. Janela 0 = base 0. */
export function alignWindows(windows: Map<number, MintedSpan[]>, headingOffsets: number[]): Map<number, number> {
  const bases = new Map<number, number>();
  const sorted = [...headingOffsets].sort((a, b) => a - b);
  const hits = (base: number, spans: MintedSpan[]): number =>
    spans.filter((s) => sorted.some((h) => Math.abs(base + s.start - h) <= WINDOW_ALIGN_TOL)).length;
  let cursor = 0; // onde a janela anterior acabou
  let floor = -1; // bases não voltam atrás
  for (const w of [...windows.keys()].sort((a, b) => a - b)) {
    const spans = windows.get(w)!;
    let base = 0;
    if (w !== 0) {
      base = cursor;
      let best = -1;
      const after = floor; // cópia estável para o closure (no-loop-func)
      for (const h of [cursor, ...sorted.filter((o) => o > after)]) {
        const n = hits(h, spans);
        if (n > best || (n === best && Math.abs(h - cursor) < Math.abs(base - cursor))) { best = n; base = h; }
      }
    }
    bases.set(w, base);
    floor = base;
    cursor = base + Math.max(0, ...spans.map((s) => s.end));
  }
  return bases;
}

/** Eventos vivos mintados por um braindump, com spans válidos e GLOBAIS (as
 *  janelas do import windowed re-baseadas por alignWindows), em ordem de span.
 *  `headingOffsets` = offsets dos headings na prose enviada (PendingScene.offset). */
export function spansOf(entities: ProjectEntity[], braindumpId: string, headingOffsets: number[] = []): MintedSpan[] {
  const windows = new Map<number, MintedSpan[]>();
  for (const e of entities) {
    if (e.type !== 'event' || e.deleted_at) continue;
    const src = String((e as any).src_braindump ?? '');
    const { jobId, window } = src === braindumpId ? { jobId: src, window: 0 } : splitWindowSuffix(src);
    if (jobId !== braindumpId) continue;
    const start = parseInt(String((e as any).src_start ?? ''), 10);
    if (!Number.isFinite(start)) continue;
    const endRaw = parseInt(String((e as any).src_end ?? ''), 10);
    const span: MintedSpan = { id: e.id, start, end: Number.isFinite(endRaw) && endRaw > start ? endRaw : start + 1 };
    const list = windows.get(window);
    if (list) list.push(span); else windows.set(window, [span]);
  }
  if (!windows.size) return [];
  const bases = alignWindows(windows, headingOffsets);
  const out: MintedSpan[] = [];
  for (const [w, spans] of windows) {
    const base = bases.get(w) ?? 0;
    for (const s of spans) out.push({ id: s.id, start: base + s.start, end: base + s.end });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Fração dos spans que começam num heading do grupo (±WINDOW_ALIGN_TOL). */
export function alignmentScore(spans: MintedSpan[], headingOffsets: number[]): number {
  if (!spans.length) return 0;
  const n = spans.filter((s) => headingOffsets.some((h) => Math.abs(s.start - h) <= WINDOW_ALIGN_TOL)).length;
  return n / spans.length;
}

/** Alinhamento mínimo para adotar os cards de um job anterior (orphanFdxJobs). */
export const ORPHAN_MIN_ALIGNMENT = 0.6;

/** Jobs do cowork (`fdx_…`) com eventos vivos que ninguém adotou, do mais
 *  recente ao mais antigo (pelo created_at mais novo de cada job). */
export function orphanFdxJobs(entities: ProjectEntity[], knownEventIds: ReadonlySet<string>): string[] {
  const newest = new Map<string, string>();
  for (const e of entities) {
    if (e.type !== 'event' || e.deleted_at || knownEventIds.has(e.id)) continue;
    const { jobId } = splitWindowSuffix(String((e as any).src_braindump ?? ''));
    if (!jobId.startsWith('fdx_')) continue;
    const at = String((e as any).created_at ?? '');
    if (at > (newest.get(jobId) ?? '')) newest.set(jobId, at);
  }
  return [...newest.entries()].sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0)).map(([id]) => id);
}

export interface SpanAdoption { eventId: string; own: boolean }

/** Cena pendente → evento mintado. `own` = a cena é a dona do card (span
 *  cobre o heading ou começa dentro dela, e ninguém reivindicou antes);
 *  senão a cena é ANEXADA ao evento que a cobre (span contendo o offset), ou
 *  ao último evento que começa antes dela, ou ao primeiro. Com spans vazios
 *  devolve null (nada pousou). */
export function adoptBySpans(pending: PendingScene[], spans: MintedSpan[]): Array<SpanAdoption | null> {
  const claimed = new Set<string>();
  const out: Array<SpanAdoption | null> = [];
  for (let i = 0; i < pending.length; i++) {
    if (spans.length === 0) { out.push(null); continue; }
    const off = pending[i].offset;
    const next = i + 1 < pending.length ? pending[i + 1].offset : Number.POSITIVE_INFINITY;
    const own = spans.find((s) => !claimed.has(s.id) && ((s.start <= off && off < s.end) || (s.start >= off && s.start < next)));
    if (own) { claimed.add(own.id); out.push({ eventId: own.id, own: true }); continue; }
    const covering = spans.find((s) => s.start <= off && off < s.end);
    const preceding = [...spans].reverse().find((s) => s.start <= off);
    out.push({ eventId: (covering ?? preceding ?? spans[0]).id, own: false });
  }
  return out;
}

/** Grupos contíguos de índices (uma inserção no meio do roteiro = um grupo). */
export function contiguousGroups(indices: number[]): number[][] {
  const groups: number[][] = [];
  for (const i of indices) {
    const g = groups[groups.length - 1];
    if (g && g[g.length - 1] === i - 1) g.push(i);
    else groups.push([i]);
  }
  return groups;
}

// ---- Respostas do strip que trocam o card (puro) ---------------------------
// Uma pergunta do strip ("merge or keep both?", "scene or sequence?", o drop
// EM CIMA de um card) pode resolver o card que uma cena do .fdx compõe em OUTRO
// card: o mintado vai para o lixo e o alvo (ou o card re-mintado na outra
// altitude) sobrevive. Sem este remapeamento a rodada seguinte veria o card
// morto, trataria a cena como NOVA e a mandaria de novo para a IA — que
// levantaria a mesma pergunta outra vez, em loop.

/** Move todos os registros que apontam para `fromIds` para `toId` e descarta
 *  o estado de save/extração dos cards mortos. O sobrevivente NÃO ganha
 *  estado: as páginas dele agora incluem a(s) cena(s) movida(s), e o hash
 *  novo já obriga a rodada seguinte a re-salvar e re-extrair. Devolve quantos
 *  registros mudaram; muta o store recebido. */
export function remapStoreCard(store: FdxSyncStore, fromIds: string[], toId: string): number {
  const from = new Set(fromIds.filter((id) => id && id !== toId));
  if (!toId || from.size === 0) return 0;
  let moved = 0;
  for (const rec of Object.values(store.scenes)) {
    if (from.has(rec.eventId)) {
      rec.eventId = toId;
      moved++;
    }
  }
  if (moved > 0) for (const id of from) delete store.events[id];
  return moved;
}

// ---- Controlador (singleton) -----------------------------------------------

export type FdxSyncStatus = 'idle' | 'syncing' | 'error';

export interface FdxRunSummary {
  at: string;
  /** Cenas enviadas à IA nesta rodada. */
  enqueuedForAi: number;
  /** Cenas que viraram card próprio da IA (adotadas por span) nesta rodada. */
  adoptedFromAi: number;
  /** Cenas anexadas a um card da IA que cobre mais de um slugline. */
  attached: number;
  /** Cards existentes do board adotados por título/slugline. */
  adopted: number;
  renamed: number;
  saved: number;
  extracted: number;
  missing: number;
  errors: number;
  /** Cards apagados no board cujas cenas o arquivo ainda tem. Com a trava do
   *  cowork ligada a cena continua presa ao card (no Trash), sem ir de novo
   *  para a IA, e segue no roteiro do app. */
  trashedKept?: number;
}

export interface FdxSyncSnapshot {
  bound: boolean;
  storyId: string | null;
  active: boolean;
  filePath?: string;
  fileName?: string;
  /** A reconexão ao abrir a story não achou o arquivo (nome): o cowork está
   *  desligado à espera de o roteirista escolher o arquivo de novo ou parar. */
  fileMissing?: string;
  /** Arquivo escolhido depois de um `fileMissing`, à espera de confirmação: o
   *  relatório compara-o com o mapa do board (compareWithStore). */
  candidate?: { fileName: string; path: string; report: CandidateReport };
  /** A última confirmação de arquivo novo pode ser desfeita (undoFdxResync). */
  undo?: { fileName: string; previousFileName?: string; at: string };
  title?: string;
  auto: boolean;
  status: FdxSyncStatus;
  lastError?: string;
  lastSyncAt?: string;
  lastChangeAt?: string;
  /** O arquivo mudou desde a última rodada (só relevante com auto OFF). */
  dirty: boolean;
  sceneCount: number;
  /** Cenas do arquivo mapeadas a um card. */
  mappedCount: number;
  /** Cards distintos que essas cenas compõem. */
  cardCount: number;
  progress?: { done: number; total: number };
  /** Job de IA em voo: cenas novas aguardando os cards mintados. proseLength
   *  deixa o board decidir o meter (windowed acima de BIG_PROSE chars).
   *  completedAt = o board já viu o braindump_complete; o motor espera os
   *  cards ficarem legíveis ("Landing…" na UI). */
  pending?: { count: number; since: string; braindumpId: string; proseLength: number; completedAt?: string };
  lastRun?: FdxRunSummary;
  /** Cenas sumidas do arquivo ainda SEM decisão (keep/trash). */
  missing: Array<{ recordId: string; eventId: string; heading: string; since: string; sharedCard: boolean }>;
  /** Decisões keep/trash em andamento (UI desabilita os botões). */
  resolvingIds: string[];
  /** Todos os cards que alguma cena do arquivo compõe (vivas ou sumidas):
   *  uma pergunta do strip sobre um deles é uma pergunta DO COWORK. */
  mappedEventIds: string[];
}

type Auth = { userId: string; token: string };

/** Auto-sync de um .fdx: o save do Final Draft É o "terminei a cena". */
export const AUTO_DEBOUNCE_MS = 1500;
/** Auto-sync de um .fountain: editor de texto salva sozinho enquanto o
 *  roteirista digita, então um save não quer dizer "terminei" — e cada rodada
 *  manda cena nova ou alterada para a IA. Vale a MESMA folga da lane de
 *  extração do editor de roteiro (8 s sem mudança): cada save reinicia a
 *  contagem e a rodada só sai quando o arquivo sossega. */
export const FOUNTAIN_AUTO_DEBOUNCE_MS = 8000;
/** Quanto o modo auto espera depois do último save antes de rodar. Pura. */
export const autoDebounceFor = (payload: Pick<FdxPayload, 'format' | 'fileName'>): number =>
  (payload.format === 'fountain' || isFountainFile(payload.fileName) ? FOUNTAIN_AUTO_DEBOUNCE_MS : AUTO_DEBOUNCE_MS);
/** Polling do job de IA: como o pollCarve do editor (20s, 4×15s, depois 30s). */
const POLL_FIRST_MS = 20000;
const POLL_EARLY_MS = 15000;
const POLL_LATE_MS = 30000;
/** Sem eventos legíveis até aqui = a IA não produziu cards; libera as cenas
 *  (continuam sem card, esperando) para o Sync now / o cooldown re-tentar. */
export const PENDING_TIMEOUT_MS = 6 * 60 * 1000;
export const PENDING_TIMEOUT_BIG_MS = 16 * 60 * 1000; // roteiros windowed no servidor
/** Acima disto o servidor roda o import WINDOWED (minutos). Espelha
 *  WINDOWED_SCRIPT_CHARS do board / LARGE_SCRIPT_CHARS do backend. */
export const BIG_PROSE = 18000;
/** Depois do `braindump_complete`, quanto esperar pelos cards ficarem legíveis
 *  antes de liberar as cenas. O backend grava o blob vazio ao completar e o
 *  conteúdo real chega numa segunda escrita ~3 min depois — quando chega. */
export const LANDING_GRACE_MS = 4 * 60 * 1000;

export type PendingVerdict =
  | { action: 'adopt' }
  | { action: 'wait' }
  | { action: 'release'; reason: 'timeout' | 'completed_no_cards' | 'completed_unreadable' };

/** Import windowed ainda sem `braindump_complete`: quanto tempo o número de
 *  spans legíveis precisa ficar parado para adotar — as janelas pousam uma a
 *  uma (Shawshank: w1 15:06:45, w4 15:07:05, complete 15:07:57). */
export const WINDOW_SETTLE_MS = 90 * 1000;

/**
 * O que fazer com o job de IA pendente nesta rodada. Pura (testada sem o motor):
 * spans legíveis → adota — mas um job WINDOWED ainda sem complete só adota com
 * o conjunto de spans parado há WINDOW_SETTLE_MS (adotar só a 1ª janela
 * deixaria as cenas das seguintes "novas" → outro job → cards duplicados);
 * sem spans → espera, até o timeout OU, se o board já viu o
 * `braindump_complete`, até uma folga curta (ou na hora, se o servidor disse
 * que extraiu zero eventos). Sem isto um job terminado sem cards legíveis
 * ficava "Extracting…" por 6/16 minutos.
 */
export function decidePendingJob(
  job: Pick<PendingJob, 'enqueuedAt' | 'prose' | 'completedAt' | 'completedEvents' | 'spansSeenAt'>,
  spansFound: number,
  nowMs: number,
): PendingVerdict {
  if (spansFound > 0) {
    if (job.completedAt || job.prose.length <= BIG_PROSE) return { action: 'adopt' };
    const stableFor = nowMs - (Date.parse(job.spansSeenAt ?? '') || nowMs);
    return stableFor >= WINDOW_SETTLE_MS ? { action: 'adopt' } : { action: 'wait' };
  }
  const age = nowMs - (Date.parse(job.enqueuedAt) || nowMs);
  const timeout = job.prose.length > BIG_PROSE ? PENDING_TIMEOUT_BIG_MS : PENDING_TIMEOUT_MS;
  if (age > timeout) return { action: 'release', reason: 'timeout' };
  if (job.completedAt) {
    if (job.completedEvents === 0) return { action: 'release', reason: 'completed_no_cards' };
    const sinceDone = nowMs - (Date.parse(job.completedAt) || nowMs);
    if (sinceDone > LANDING_GRACE_MS) return { action: 'release', reason: 'completed_unreadable' };
  }
  return { action: 'wait' };
}
/** Depois de um job que não pousou, o modo auto espera antes de re-enfileirar. */
const AI_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;

let storyId: string | null = null;
let boundAuth: Auth | null = null;
let store: FdxSyncStore = emptyStore();
let active = false;
let lastPayload: FdxPayload | null = null;
/** A leitura do arquivo da última rodada CONCLUÍDA: a que o mapa descreve (o
 *  idx de cada registro aponta para ela). `lastPayload` pode ser mais nova. */
let lastRunPayload: FdxPayload | null = null;
/** Cards no Trash que o mapa ainda segura (trava ligada), pela última rodada:
 *  ficam fora das contagens "on board" e das decisões de cena sumida. */
let trashedIds = new Set<string>();
/** Remaps do strip que chegaram com uma rodada em curso: a rodada troca o mapa
 *  inteiro no fim (store.scenes = nextScenes), então são reaplicados nele. */
let remapsDuringRun: Array<{ from: string[]; toId: string }> = [];
/** Pede uma rodada logo depois da atual (remap reaplicado). */
let rerunAfter = false;
/** Nome do arquivo que a reconexão não encontrou (ver resumeFdxSync). */
let fileMissing: string | undefined;
/** Arquivo escolhido na reconexão, à espera de confirmação: o shell já o
 *  observa, o motor ainda não sincroniza (chooseFdxCandidate). */
let candidate: { payload: FdxPayload; report: CandidateReport } | null = null;
/** Ponto de desfazer da última confirmação de arquivo novo (confirmFdxCandidate). */
let undoPoint: { storeJson: string; fileName?: string; newFileName: string; at: string; jobId?: string } | null = null;
/** Story cuja reconexão já foi tentada nesta vinculação — uma tentativa só. */
let resumeTriedFor: string | null = null;
let status: FdxSyncStatus = 'idle';
let lastError: string | undefined;
let lastSyncAt: string | undefined;
let lastChangeAt: string | undefined;
let dirty = false;
let running = false;
let pendingPayload: FdxPayload | null = null;
let progress: { done: number; total: number } | undefined;
let lastRun: FdxRunSummary | undefined;
let offChanged: (() => void) | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollAttempt = 0;
const resolving = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) { try { fn(); } catch { /* UI */ } }
}

export function subscribeFdxSync(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const liveRecords = (): FdxSceneRecord[] => Object.values(store.scenes).filter((r) => !r.missingSince);

export function getFdxSyncSnapshot(): FdxSyncSnapshot {
  // Cards no Trash (trava ligada) não estão "on board" e não pedem decisão de
  // cena sumida até voltarem do Trash.
  const recs = Object.values(store.scenes).filter((r) => !trashedIds.has(r.eventId));
  const live = liveRecords().filter((r) => !trashedIds.has(r.eventId));
  return {
    bound: !!storyId,
    storyId,
    active,
    filePath: store.filePath,
    fileName: store.fileName,
    ...(fileMissing ? { fileMissing } : {}),
    ...(candidate ? { candidate: { fileName: candidate.payload.fileName, path: candidate.payload.path, report: candidate.report } } : {}),
    ...(undoPoint ? { undo: { fileName: undoPoint.newFileName, previousFileName: undoPoint.fileName, at: undoPoint.at } } : {}),
    title: lastPayload?.title,
    auto: store.auto,
    status,
    lastError,
    lastSyncAt,
    lastChangeAt,
    dirty,
    sceneCount: lastPayload?.ok ? lastPayload.scenes.filter((s) => s.heading && s.heading.trim()).length : 0,
    mappedCount: live.length,
    cardCount: new Set(live.map((r) => r.eventId)).size,
    progress,
    pending: store.pending
      ? {
        count: store.pending.scenes.length, since: store.pending.enqueuedAt, braindumpId: store.pending.braindumpId,
        proseLength: store.pending.prose.length, ...(store.pending.completedAt ? { completedAt: store.pending.completedAt } : {}),
      }
      : undefined,
    lastRun,
    missing: recs
      .filter((r) => r.missingSince && !r.decision)
      .map((r) => ({
        recordId: r.id,
        eventId: r.eventId,
        heading: `${r.number}. ${r.heading}`,
        since: r.missingSince!,
        sharedCard: live.some((o) => o.eventId === r.eventId),
      })),
    resolvingIds: [...resolving],
    mappedEventIds: [...new Set(recs.map((r) => r.eventId))],
  };
}

/** Vincula o motor à story do corkboard aberto. Trocar de story com um watch
 *  ativo encerra o watch anterior (uma fonte, um board). */
export function bindFdxSync(nextStoryId: string, auth: Auth | null): void {
  if (storyId !== nextStoryId) {
    // Trocar de story solta o watcher mas NÃO é um stop: a story que saiu
    // continua `connected` e reconecta quando voltar.
    if (active) void releaseWatcher();
    clearPoll();
    storyId = nextStoryId;
    store = loadStore(nextStoryId);
    lastPayload = null;
    lastRunPayload = null;
    trashedIds = new Set();
    remapsDuringRun = [];
    lastError = undefined;
    lastSyncAt = undefined;
    lastChangeAt = undefined;
    dirty = false;
    lastRun = undefined;
    progress = undefined;
    status = 'idle';
    fileMissing = undefined;
    resumeTriedFor = null; // story nova nesta vinculação: pode tentar reconectar
  }
  if (auth) boundAuth = auth;
  emit();
  // Reconexão: a story voltou com o cowork ligado e um caminho conhecido.
  // Uma tentativa por vinculação; espera a auth (a primeira rodada precisa).
  if (boundAuth && !active && store.connected && store.filePath && resumeTriedFor !== storyId) {
    resumeTriedFor = storyId;
    void resumeFdxSync();
  }
}

async function freshAuth(): Promise<Auth> {
  try {
    const s = await fetchAuthSession();
    const token = s.tokens?.idToken?.toString();
    const userId = String(s.tokens?.idToken?.payload?.['cognito:username'] ?? '');
    if (token && userId) return { userId, token };
  } catch {
    /* cai no token vinculado */
  }
  if (boundAuth) return boundAuth;
  throw new Error('Not authenticated');
}

function ensureSubscribed(): void {
  if (offChanged) return;
  offChanged = onFdxChanged((payload) => handleChanged(payload));
}

function clearPoll(): void {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  pollAttempt = 0;
}

/** Agenda a próxima checagem do job de IA (re-roda a rodada, que adota o que pousou). */
function schedulePoll(): void {
  if (!active || !store.pending) return;
  if (pollTimer) return;
  const delay = pollAttempt === 0 ? POLL_FIRST_MS : pollAttempt < 5 ? POLL_EARLY_MS : POLL_LATE_MS;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    pollAttempt++;
    if (lastPayload?.ok) void runSync(lastPayload);
  }, delay);
}

function handleChanged(payload: FdxPayload): void {
  if (!active) return;
  lastPayload = payload;
  lastChangeAt = payload.updatedAt;
  if (!payload.ok) {
    // mid-write / parse falhou: o próximo save do FD reenvia. Não é erro de sync.
    lastError = payload.error || 'could not read the file';
    emit();
    return;
  }
  lastError = undefined;
  dirty = true;
  if (store.auto) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runSync(payload);
    }, autoDebounceFor(payload));
  }
  emit();
}

/** Abre o seletor de .fdx, começa a observar e faz a rodada inicial (bootstrap:
 *  todas as cenas são novas → um braindump com o roteiro inteiro, como o import
 *  um-shot). Retorna false se o usuário cancelou ou não há story vinculada. */
export async function openFdxSync(): Promise<boolean> {
  if (!storyId) return false;
  const payload = await openFdx();
  if (!payload) return false;
  await activate(payload);
  return true;
}

/** Liga o motor ao snapshot inicial do watcher (open ou reconexão), grava o
 *  arquivo como o da story (`connected`) e roda a primeira rodada. */
async function activate(payload: FdxPayload): Promise<void> {
  ensureSubscribed();
  active = true;
  fileMissing = undefined;
  store.filePath = payload.path;
  store.fileName = payload.fileName;
  store.connected = true;
  if (storyId) persistStore(storyId, store);
  lastPayload = payload;
  lastChangeAt = payload.updatedAt;
  lastError = payload.ok ? undefined : (payload.error || 'could not read the file');
  emit();
  if (payload.ok) await runSync(payload, { manual: true });
}

/**
 * Reconecta o cowork ao .fdx da story vinculada SEM diálogo — "continuar
 * conectado depois de fechar o app". Dispara em bindFdxSync quando o store diz
 * `connected` e tem o caminho. O mapa cena→card persistido faz a primeira
 * rodada tratar só o que mudou enquanto o app esteve fechado, como um save
 * normal do Final Draft. Arquivo sumido (movido/apagado/outra máquina):
 * `fileMissing` no snapshot — a UI oferece escolher de novo (openFdxSync, que
 * mantém o mapa) ou parar. O shell tem UM watcher: o último start vence, por
 * isso uma resposta tardia para uma story que já saiu de cena é só ignorada.
 */
export async function resumeFdxSync(): Promise<'resumed' | 'missing' | 'none'> {
  const sid = storyId;
  if (!sid || active || !store.connected || !store.filePath) return 'none';
  const payload = await watchFdx(store.filePath);
  if (sid !== storyId || active) return 'none';
  if (!payload) {
    fileMissing = store.fileName ?? store.filePath;
    emit();
    return 'missing';
  }
  await activate(payload);
  return 'resumed';
}

/**
 * O board recebeu `braindump_complete` deste job (pelo WS, que o motor não
 * escuta). Sem isto o motor só descobria o pouso pelo poll, e um job que
 * terminou sem cards legíveis (o blob vazio do backend) ficava "Extracting…"
 * até o timeout. Agora: marca o job como completo, roda a rodada na hora
 * (adota o que pousou) e, se nada pousar na folga (decidePendingJob), libera
 * as cenas. Idempotente por job; ignora ids que não são o pendente.
 */
export function notifyFdxJobComplete(braindumpId: string, counts?: { events?: number }): void {
  const job = store.pending;
  if (!job || job.braindumpId !== braindumpId || job.completedAt) return;
  job.completedAt = new Date().toISOString();
  if (typeof counts?.events === 'number') job.completedEvents = counts.events;
  if (storyId) persistStore(storyId, store);
  emit();
  clearPoll();
  pollAttempt = 1; // cadência curta (15 s) enquanto espera o pouso
  if (active && lastPayload?.ok) void runSync(lastPayload);
  else schedulePoll();
}

/** Solta o watcher e os timers sem mexer na intenção do roteirista (`connected`
 *  fica): trocar de story, testes. */
async function releaseWatcher(): Promise<void> {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  clearPoll();
  active = false;
  pendingPayload = null;
  try { await closeFdx(); } catch { /* best-effort */ }
}

/** Stop EXPLÍCITO do roteirista: solta o watcher E desliga a reconexão. O
 *  board mantém tudo o que já sincronizou; o mapa fica para um open futuro. */
export async function stopFdxSync(): Promise<void> {
  store.connected = false;
  fileMissing = undefined;
  candidate = null;
  undoPoint = null;
  if (storyId) persistStore(storyId, store);
  await releaseWatcher();
  emit();
}

/** O cowork está LIGADO para esta story? Fonte: o motor, se vinculado a ela;
 *  senão o store persistido (`connected`) — vale em outra tela (o editor de
 *  roteiro) antes de o corkboard vincular. Devolve o nome do arquivo, ou null. */
export function fdxCoworkFileFor(sid: string): string | null {
  const st = storyId === sid ? store : loadStore(sid);
  const on = storyId === sid ? active || !!st.connected : !!st.connected;
  return on ? st.fileName ?? st.filePath ?? '.fdx' : null;
}

// ---- A trava do cowork -------------------------------------------------------
// Com o cowork ligado, o ARQUIVO é o roteiro: texto, ordem e cenas. A trava
// (FdxCoworkLockBar) deixa o editor de roteiro read-only e faz o roteiro do app
// seguir o arquivo em vez da ordem dos cards no board, que fica livre para
// rearranjar. "Enable editing…" destrava as duas coisas juntas, por story e por
// sessão do app (sessionStorage): ao reabrir, volta a travado, o padrão seguro.

const unlockKey = (sid: string): string => `ff-fdx-edit-unlock-${sid}`;

/** O roteirista destravou a edição desta story nesta sessão? */
export function fdxEditUnlocked(sid: string | undefined): boolean {
  if (!sid) return false;
  try { return sessionStorage.getItem(unlockKey(sid)) === '1'; } catch { return false; }
}

/** Destrava/trava a edição da story. Avisa os assinantes: as telas que leem a
 *  trava (editor de roteiro, Focus > Draft) se recalculam juntas. */
export function setFdxEditUnlocked(sid: string | undefined, on: boolean): void {
  if (!sid) return;
  try {
    if (on) sessionStorage.setItem(unlockKey(sid), '1');
    else sessionStorage.removeItem(unlockKey(sid));
  } catch { /* storage privado/cheio: a escolha vale só até o reload */ }
  emit();
}

/** A trava está ligada para a story: cowork ligado e edição não destravada. */
export function fdxCoworkLockedFor(sid: string): boolean {
  return !!fdxCoworkFileFor(sid) && !fdxEditUnlocked(sid);
}

/** Com a trava ligada, a ordem do roteiro do app segundo o arquivo (eventIds;
 *  ver scriptOrderOf). null = siga o board: sem cowork, edição destravada, ou
 *  mapa ainda vazio (o primeiro sync não pousou). */
export function fdxScriptOrderFor(sid: string): string[] | null {
  if (!fdxCoworkLockedFor(sid)) return null;
  const order = scriptOrderOf(storyId === sid ? store : loadStore(sid));
  return order.length ? order : null;
}

/** As páginas de um card montadas direto da leitura do arquivo que o mapa
 *  descreve (a da última rodada concluída), sem passar pelo servidor. Com a
 *  trava, o roteiro prefere estas: são o arquivo mesmo quando o servidor ficou
 *  para trás (card no Trash, que o motor não grava; card recém-restaurado).
 *  null quando o motor não está vinculado à story, não houve rodada, ou alguma
 *  cena do card não é achada (o roteiro usa então as páginas do servidor —
 *  nunca páginas com cenas faltando). */
export function fdxFilePagesFor(sid: string, eventId: string): string | null {
  if (storyId !== sid || !lastRunPayload?.ok) return null;
  const recs = Object.values(store.scenes)
    .filter((r) => r.eventId === eventId && !r.missingSince)
    .sort((a, b) => (a.idx ?? Number.MAX_SAFE_INTEGER) - (b.idx ?? Number.MAX_SAFE_INTEGER));
  if (!recs.length) return null;
  // idx conta só as cenas com heading, como o matching (matchScenes).
  const headed = lastRunPayload.scenes.filter((s) => s.heading && s.heading.trim());
  const scenes: FdxScene[] = [];
  for (const r of recs) {
    const at = r.idx !== undefined ? headed[r.idx] : undefined;
    const s = at && normHeading(at.heading) === r.headingNorm
      ? at
      : headed.find((x) => x.number === r.number && normHeading(x.heading) === r.headingNorm);
    if (!s) return null;
    scenes.push(s);
  }
  return scenesToPages(eventId, scenes).html;
}

// ---- Arquivo novo depois de um `fileMissing`: escolher → conferir → confirmar → desfazer

/** Comparação de um arquivo candidato com o mapa persistido da story. */
export interface CandidateReport {
  /** Cenas (com heading) no arquivo. */
  scenes: number;
  /** Cenas do arquivo que casam com um registro do mapa (nº+heading, corpo ou heading). */
  matched: number;
  /** Dessas, quantas têm o corpo diferente do último sync. */
  changed: number;
  /** Cenas do arquivo sem registro: iriam para a IA como cards novos. */
  added: number;
  /** Registros vivos do mapa sem cena no arquivo: virariam "missing". */
  missing: number;
  /** Registros vivos no mapa. */
  mapped: number;
  /** Parece o MESMO roteiro: pelo menos metade das cenas mapeadas está no arquivo. */
  sameScript: boolean;
}

/** Pura: o que uma sincronização com estas cenas faria ao mapa atual. Só o
 *  mapa (sem cards): a adoção por título não entra na conta. */
export function compareWithStore(st: FdxSyncStore, scenes: FdxScene[]): CandidateReport {
  const { matches, missing } = matchScenes(st, scenes, []);
  const matched = matches.filter((m) => m.record);
  const changed = matched.filter((m) => m.record!.bodyHash !== m.bodyHash).length;
  const mapped = Object.values(st.scenes).filter((r) => !r.missingSince).length;
  return {
    scenes: matches.length,
    matched: matched.length,
    changed,
    added: matches.length - matched.length,
    missing: missing.filter((r) => !r.missingSince).length,
    mapped,
    sameScript: mapped === 0 || matched.length * 2 >= mapped,
  };
}

/**
 * Passo 1 da reconexão manual: o roteirista escolhe o arquivo. O shell passa a
 * observá-lo, mas o motor NÃO sincroniza: segura o snapshot como candidato e
 * devolve o relatório (compareWithStore) para a UI pedir confirmação — um
 * arquivo errado mandaria o roteiro inteiro para a IA e marcaria o board
 * todo como "missing".
 */
export async function chooseFdxCandidate(): Promise<CandidateReport | null> {
  if (!storyId) return null;
  const payload = await openFdx();
  if (!payload) return null;
  if (!payload.ok) {
    lastError = payload.error || 'could not read the file';
    try { await closeFdx(); } catch { /* best-effort */ }
    emit();
    return null;
  }
  candidate = { payload, report: compareWithStore(store, payload.scenes) };
  lastError = undefined;
  emit();
  return candidate.report;
}

/** O roteirista desistiu do candidato: o shell para de observá-lo. */
export async function discardFdxCandidate(): Promise<void> {
  if (!candidate) return;
  candidate = null;
  try { await closeFdx(); } catch { /* best-effort */ }
  emit();
}

/**
 * Passo 2: confirmar o candidato. Guarda um ponto de desfazer (o store como
 * estava + o arquivo anterior), liga o motor nele e roda a primeira rodada;
 * se ela enfileirou um job de IA, o id fica no ponto de desfazer para o Trash
 * dos cards (undoFdxResync).
 */
export async function confirmFdxCandidate(): Promise<boolean> {
  if (!candidate || !storyId) return false;
  const { payload } = candidate;
  candidate = null;
  undoPoint = { storeJson: JSON.stringify(store), fileName: store.fileName, newFileName: payload.fileName, at: new Date().toISOString() };
  await activate(payload);
  if (undoPoint && store.pending) undoPoint.jobId = store.pending.braindumpId;
  emit();
  return true;
}

/**
 * Desfazer a confirmação: para de observar o arquivo, restaura o mapa e o
 * arquivo anteriores, descarta o job pendente que a rodada criou e marca esse
 * job como DESFEITO (os cards que ele mintar vão para o Trash ao pousar; os
 * que já pousaram vão agora). Texto que a rodada salvou em cards existentes
 * NÃO volta por aqui — mas os hashes restaurados fazem a próxima sync com o
 * arquivo certo regravá-lo. Volta ao estado "arquivo não encontrado".
 */
export async function undoFdxResync(): Promise<void> {
  const u = undoPoint;
  const sid = storyId;
  if (!u || !sid) return;
  undoPoint = null;
  await releaseWatcher();
  const restored = migrateStore(JSON.parse(u.storeJson)) ?? emptyStore();
  if (u.jobId) restored.disownedJobs = [...(restored.disownedJobs ?? []), { id: u.jobId, at: new Date().toISOString() }];
  store = restored;
  persistStore(sid, store);
  lastPayload = null; lastSyncAt = undefined; lastRun = undefined; dirty = false; status = 'idle'; lastError = undefined;
  lastRunPayload = null; trashedIds = new Set();
  fileMissing = store.fileName ?? store.filePath;
  emit();
  if (u.jobId) {
    try {
      const auth = await freshAuth();
      const graph = await listProjectEntities({ projectId: sid }, auth.token);
      await trashDisownedCards(graph.entities ?? [], auth.token, sid);
    } catch (e) {
      console.warn('[fdx-sync] undo: trash of the disowned cards failed (the next round retries)', e);
    }
  }
}

/** O roteirista ficou com o arquivo novo: o ponto de desfazer some. */
export function dismissFdxUndo(): void {
  undoPoint = null;
  emit();
}

const DISOWN_TTL_MS = 30 * 60 * 1000;

/** Trash dos cards mintados por jobs DESFEITOS (store.disownedJobs) que já
 *  pousaram; devolve os cards restantes. Ids expiram depois de DISOWN_TTL_MS. */
async function trashDisownedCards(cards: ProjectEntity[], token: string, sid: string): Promise<ProjectEntity[]> {
  const jobs = store.disownedJobs ?? [];
  if (!jobs.length) return cards;
  const nowMs = Date.now();
  const live = jobs.filter((j) => nowMs - (Date.parse(j.at) || nowMs) < DISOWN_TTL_MS);
  const ids = new Set(live.map((j) => j.id));
  const keep: ProjectEntity[] = [];
  for (const e of cards) {
    const { jobId } = splitWindowSuffix(String((e as any).src_braindump ?? ''));
    if (e.type === 'event' && !e.deleted_at && ids.has(jobId)) {
      try {
        await deleteCard({ cardId: e.id, projectId: sid }, token);
        continue;
      } catch (err) {
        console.warn('[fdx-sync] trash of a disowned card failed', e.id, err);
      }
    }
    keep.push(e);
  }
  if (live.length !== jobs.length) {
    store.disownedJobs = live.length ? live : undefined;
    if (storyId) persistStore(storyId, store);
  }
  return keep;
}

/** "Sync now": roda a rodada com o último snapshot (funciona com auto OFF e
 *  re-tenta um job de IA que falhou, ignorando o cooldown). */
export async function syncFdxNow(): Promise<void> {
  if (!lastPayload || !lastPayload.ok) return;
  await runSync(lastPayload, { manual: true });
}

export function setFdxAuto(auto: boolean): void {
  store.auto = auto;
  if (storyId) persistStore(storyId, store);
  emit();
  if (auto && dirty && lastPayload?.ok) void runSync(lastPayload);
}

/**
 * Decisão do roteirista sobre uma cena que sumiu do .fdx — o MESMO fluxo do
 * editor de roteiro para uma cena cujo texto foi apagado (resolveCleared):
 *   keep  → o texto dela sai das páginas do card. Se era a única cena do card:
 *           páginas limpas (save-scene-text vazio, como o runSave numa deleção
 *           de cena inteira) + ack-scene-cleared → slot não-escrito no spine.
 *           Se o card tem outras cenas: as páginas são re-salvas sem ela.
 *   trash → se era a única cena: delete-card (soft-delete, recuperável pelo
 *           Trash do board). Se o card tem outras cenas: só a cena sai do
 *           mapa (e das páginas); o card fica.
 * Nada disso acontece sozinho: keep-bias, o pipeline nunca decide por ele.
 */
export async function resolveMissingScene(recordId: string, choice: 'keep' | 'trash'): Promise<void> {
  if (!storyId || resolving.has(recordId)) return;
  const sid = storyId;
  const rec = store.scenes[recordId];
  if (!rec || !rec.missingSince) return;
  const siblings = liveRecords().filter((o) => o.eventId === rec.eventId);
  resolving.add(recordId);
  emit();
  try {
    const auth = await freshAuth();
    if (choice === 'keep') {
      if (siblings.length === 0) {
        await saveSceneText({ projectId: sid, eventId: rec.eventId, html: '' }, auth.token);
        await ackSceneCleared({ projectId: sid, eventId: rec.eventId }, auth.token);
        store.events[rec.eventId] = {};
      }
      store.scenes[recordId] = { ...rec, decision: 'kept' };
    } else {
      if (siblings.length === 0) {
        await deleteCard({ cardId: rec.eventId, projectId: sid }, auth.token);
        delete store.events[rec.eventId];
      }
      delete store.scenes[recordId];
    }
    persistStore(sid, store);
    lastError = undefined;
    try {
      window.dispatchEvent(new CustomEvent('ff-fdx-synced', { detail: { storyId: sid, resolved: { recordId, choice } } }));
    } catch { /* ambiente sem window */ }
    // Card compartilhado: re-salva as páginas sem a cena decidida.
    if (siblings.length > 0 && active && lastPayload?.ok) void runSync(lastPayload);
  } catch (e) {
    lastError = `${choice === 'keep' ? 'Keep' : 'Trash'} failed for "${rec.number}. ${rec.heading}": ${(e as Error)?.message || String(e)}`;
    console.warn('[fdx-sync] missing-scene decision failed', { recordId, choice, e });
  } finally {
    resolving.delete(recordId);
    emit();
  }
}

/** O board respondeu uma pergunta do strip que trocou o card de lugar (merge
 *  num alvo, conversão de altitude, drop em cima de um card): as cenas do
 *  .fdx que compunham o(s) card(s) morto(s) passam a compor o sobrevivente.
 *  No-op quando nenhuma cena mapeada é afetada (a pergunta não era do
 *  cowork). Com o watch ativo, re-roda a última leitura do arquivo para que
 *  as páginas do sobrevivente carreguem a(s) cena(s) movida(s) já — sem
 *  esperar o próximo save do Final Draft. */
export function remapFdxSyncCard(from: string | string[], toId: string): void {
  if (!storyId) return;
  const fromIds = Array.isArray(from) ? from : [from];
  const moved = remapStoreCard(store, fromIds, toId);
  if (moved === 0) return;
  if (running) remapsDuringRun.push({ from: fromIds, toId });
  persistStore(storyId, store);
  console.info('[fdx-sync] remapped scene records after a strip answer', { from, toId, moved });
  emit();
  if (active && lastPayload?.ok) void runSync(lastPayload);
}

/**
 * Uma rodada de sync. Ordem: matching → (job de IA pendente: adota o que
 * pousou, por span, dona ou anexada) → cards: rename / save / extração →
 * cenas novas: um job de IA para o primeiro grupo contíguo (os demais esperam
 * a próxima rodada) → cenas sumidas ficam marcadas. Uma rodada por vez; um
 * payload que chega no meio é guardado e roda em seguida (o mais novo vence).
 */
async function runSync(payload: FdxPayload, opts?: { manual?: boolean }): Promise<void> {
  if (!storyId) return;
  if (running) { pendingPayload = payload; return; }
  running = true;
  status = 'syncing';
  lastError = undefined;
  const sid = storyId;
  const manual = !!opts?.manual;
  const summary: FdxRunSummary = {
    at: '', enqueuedForAi: 0, adoptedFromAi: 0, attached: 0, adopted: 0, renamed: 0, saved: 0, extracted: 0, missing: 0, errors: 0,
  };
  emit();
  try {
    const auth = await freshAuth();
    const graph = await listProjectEntities({ projectId: sid }, auth.token);
    // Cards de um job DESFEITO (undoFdxResync) que pousaram desde então vão
    // para o Trash antes de qualquer matching.
    const cards = await trashDisownedCards(graph.entities ?? [], auth.token, sid);
    const titleOf = new Map(cards.map((e) => [e.id, String(e.working_title ?? e.working_name ?? '')]));
    const matched = matchScenes(store, payload.scenes, cards);
    const matches = matched.matches;
    // Card apagado no board (Trash) com a cena ainda no arquivo:
    //  - trava LIGADA (o padrão): o arquivo é o roteiro, o board só rearranja
    //    cards. A cena continua presa ao card apagado e segue no roteiro do app;
    //    o motor não grava nem extrai nele (`dead`) e NÃO manda a cena de novo
    //    para a IA — antes isso mintava um card duplicado a cada Trash. Restaurar
    //    o card do Trash devolve tudo (a próxima rodada regrava se o arquivo mudou).
    //  - trava DESLIGADA ("Enable editing…"): o board volta a mandar no roteiro;
    //    a cena perdeu o card, volta a ser nova e vai para a IA, como antes.
    // Só vale para card que EXISTE no Trash (soft-delete); registro de um card
    // que nem existe mais segue o caminho antigo.
    // Registros sumidos cujo card morreu não pedem decisão — menos os de um card
    // no Trash com a trava ligada: ficam no mapa (escondidos das decisões pelo
    // snapshot) para que restaurar o card não regrave as páginas sem a cena
    // sumida antes de o roteirista decidir (keep-bias).
    const alive = new Set(cards.filter((e) => !e.deleted_at).map((e) => e.id));
    const keepDead = fdxCoworkLockedFor(sid);
    const trashed = new Set(keepDead ? cards.filter((e) => e.deleted_at).map((e) => e.id) : []);
    const dead = new Set<string>();
    for (const m of matches) {
      if (!m.eventId || alive.has(m.eventId)) continue;
      if (m.record && trashed.has(m.eventId)) dead.add(m.eventId);
      else { m.eventId = null; m.record = undefined; m.via = 'new'; }
    }
    if (dead.size) summary.trashedKept = dead.size;
    const missing = matched.missing.filter((r) => alive.has(r.eventId) || trashed.has(r.eventId));
    const now = new Date().toISOString();
    const keyOf = (number: string, headingNorm: string): string => `${number}|${headingNorm}`;

    // ---- Job de IA pendente: pousou? -------------------------------------
    // "Pousou" = eventos mintados LEGÍVEIS. O vértice do braindump não basta:
    // no backend S3 o blob nasce vazio e é preenchido depois.
    const fromJob = new Map<number, { eventId: string; own: boolean; bodyHash: string }>(); // índice do match →
    const waitingKeys = new Set<string>(); // cenas do job ainda em voo (não re-enfileirar)
    let jobPending = false;
    if (store.pending) {
      const job = store.pending;
      const spans = spansOf(cards, job.braindumpId, job.scenes.map((ps) => ps.offset));
      if (spans.length !== (job.spansSeen ?? 0)) { job.spansSeen = spans.length; job.spansSeenAt = now; }
      const verdict = decidePendingJob(job, spans.length, Date.now());
      if (verdict.action === 'release') {
        // A IA não produziu cards legíveis (a tempo, ou depois de terminar).
        // NADA é criado mecanicamente: as cenas seguem sem card, esperando; o
        // modo auto respeita um cooldown para novos jobs, o Sync now
        // re-enfileira na hora.
        console.warn('[fdx-sync] AI job produced no readable cards; releasing', { braindumpId: job.braindumpId, reason: verdict.reason });
        store.pending = undefined;
        store.lastAiFailureAt = now;
        const n = job.scenes.length;
        lastError = verdict.reason === 'completed_no_cards'
          ? `AI extraction finished with no cards for ${n} scene(s) — they are still waiting; Sync now retries`
          : verdict.reason === 'completed_unreadable'
            ? `AI extraction finished but its cards never became readable — ${n} scene(s) still waiting; Sync now retries`
            : `AI extraction produced no cards for ${n} scene(s) in time — they are still waiting; Sync now retries`;
        clearPoll();
      } else if (verdict.action === 'wait') {
        jobPending = true;
        for (const ps of job.scenes) waitingKeys.add(keyOf(ps.number, ps.headingNorm));
      } else {
        const adoptions = adoptBySpans(job.scenes, spans);
        job.scenes.forEach((ps, i) => {
          const idx = matches.findIndex((m) => !m.eventId && keyOf(m.scene.number, m.headingNorm) === keyOf(ps.number, ps.headingNorm));
          if (idx < 0) return; // a cena saiu do arquivo enquanto a IA rodava — os cards ficam (keep-bias)
          const a = adoptions[i];
          if (a) fromJob.set(idx, { eventId: a.eventId, own: a.own, bodyHash: ps.bodyHash });
        });
        store.pending = undefined;
        clearPoll();
      }
    }

    // ---- Cards órfãos de um job NOSSO que já pousou ---------------------------
    // Um job liberado (timeout, complete sem spans legíveis — foi o caso do
    // sufixo `_wN` do import windowed — ou a segunda escrita tardia do blob)
    // deixa os cards no board sem dona. Antes de pedir OUTRO job à IA, adota-os:
    // sem isto cada retry duplicava o roteiro inteiro em cards (Shawshank,
    // 17/out: 51 + 54 cards do mesmo roteiro). Só com alinhamento forte dos
    // spans aos headings do grupo — um job de outras cenas não alinha — e só
    // as cenas que os spans cobrem; o resto segue novo.
    if (!store.pending) {
      const freeIdx = matches.map((m, i) => (m.eventId ? -1 : i)).filter((i) => i >= 0);
      const group = contiguousGroups(freeIdx)[0];
      if (group && group.length) {
        const known = new Set<string>(Object.keys(store.events));
        for (const m of matches) if (m.eventId) known.add(m.eventId);
        const { offsets } = buildBraindumpProse(group.map((i) => matches[i].scene));
        const disowned = new Set((store.disownedJobs ?? []).map((j) => j.id));
        for (const jobId of orphanFdxJobs(cards, known)) {
          if (disowned.has(jobId)) continue; // job desfeito: os cards dele vão para o Trash, não para o mapa
          const spans = spansOf(cards, jobId, offsets);
          if (!spans.length || alignmentScore(spans, offsets) < ORPHAN_MIN_ALIGNMENT) continue;
          const pend: PendingScene[] = group.map((i, j) => ({
            number: matches[i].scene.number, heading: matches[i].scene.heading.trim(), headingNorm: matches[i].headingNorm,
            offset: offsets[j], bodyHash: matches[i].bodyHash,
          }));
          const adoptions = adoptBySpans(pend, spans);
          const coveredEnd = Math.max(...spans.map((s) => s.end)) + WINDOW_ALIGN_TOL;
          let adopted = 0;
          group.forEach((i, j) => {
            const a = adoptions[j];
            if (!a || offsets[j] >= coveredEnd) return;
            // A IA leu este texto quando o job rodou; o bodyHash atual carimba a
            // extração como feita (mesma regra do job pendente).
            fromJob.set(i, { eventId: a.eventId, own: a.own, bodyHash: matches[i].bodyHash });
            adopted++;
          });
          if (adopted) {
            console.info('[fdx-sync] adopted the cards of an earlier cowork job', { braindumpId: jobId, scenes: adopted, of: group.length });
            lastError = undefined;
            break;
          }
        }
      }
    }

    // ---- Cenas, em ordem de arquivo: resolve o card de cada uma ------------
    const nextScenes: Record<string, FdxSceneRecord> = {};
    const newIdx: number[] = []; // cenas novas sem job (candidatas ao próximo braindump)
    /** Cenas por card, em ordem de arquivo; `aiHash` = hash do corpo que a IA
     *  já leu (job desta rodada), para carimbar a extração. */
    const byEvent = new Map<string, { scenes: FdxScene[]; aiHashes: Array<string | undefined>; firstIdx: number }>();

    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const rec = m.record;
      const job = fromJob.get(i);
      let eventId: string | null = m.eventId;
      let aiHash: string | undefined;
      if (!eventId && job) {
        eventId = job.eventId;
        aiHash = job.bodyHash;
        if (job.own) summary.adoptedFromAi++; else summary.attached++;
      } else if (!eventId) {
        if (waitingKeys.has(keyOf(m.scene.number, m.headingNorm))) continue; // em voo: a próxima rodada adota
        newIdx.push(i);
        continue; // vai para o job de IA desta rodada (ou espera o pendente)
      } else if (m.via === 'card') {
        summary.adopted++;
      }
      m.eventId = eventId;
      const id = rec?.id ?? newRecordId();
      nextScenes[id] = {
        id, eventId, number: m.scene.number, heading: m.scene.heading.trim(), headingNorm: m.headingNorm,
        bodyHash: m.bodyHash, lastSeenAt: now, idx: i,
      };
      // Card no Trash (trava ligada): o registro fica, as lanes não rodam nele.
      if (dead.has(eventId)) continue;
      const g = byEvent.get(eventId) ?? { scenes: [], aiHashes: [], firstIdx: i };
      g.scenes.push(m.scene);
      g.aiHashes.push(aiHash);
      byEvent.set(eventId, g);
    }

    // ---- Cards: rename / save / extração -----------------------------------
    // Um card com cena sumida AINDA sem decisão não é re-salvo: keep-bias — o
    // texto dela só sai das páginas quando o roteirista decidir (keep/trash).
    const undecided = new Set(missing.filter((r) => !r.decision).map((r) => r.eventId));
    progress = { done: 0, total: byEvent.size };
    emit();
    let done = 0;
    for (const [eventId, g] of byEvent) {
      try {
        // Título de card MECÂNICO (versões antigas do motor) acompanha renumeração/
        // heading; títulos da IA nunca são tocados.
        const title = titleOf.get(eventId) ?? '';
        if (g.scenes.length === 1 && MECHANICAL_TITLE.test(title) && title !== sceneTitleOf(g.scenes[0])) {
          try {
            await updateCardName({ cardId: eventId, projectId: sid, workingName: sceneTitleOf(g.scenes[0]) }, auth.token);
            summary.renamed++;
          } catch (e) {
            console.warn('[fdx-sync] rename failed', e);
          }
        }
        if (undecided.has(eventId)) continue;

        const pages = scenesToPages(eventId, g.scenes);
        const state: FdxEventState = { ...(store.events[eventId] ?? {}) };
        // A IA já leu exatamente este texto (todas as cenas do card vieram do
        // job desta rodada, sem edição desde o enqueue) → extração carimbada.
        const aiRead = g.aiHashes.length === g.scenes.length && g.aiHashes.every((h, k) => h !== undefined && h === bodyHashOf(g.scenes[k]));
        if (aiRead) state.extractedHash = pages.hash;

        // lane 1 — texto
        if (state.savedHash !== pages.hash) {
          await saveSceneText(
            { projectId: sid, eventId, html: pages.html, ledger: pages.ledger, ...(state.extractedHash === pages.hash ? { stampExtracted: true } : {}) },
            auth.token,
          );
          state.savedHash = pages.hash;
          summary.saved++;
        }
        // lane 2 — extração (só com corpo e só se mudou desde a última extração)
        if (pages.paragraphs > 0 && state.extractedHash !== pages.hash) {
          await enqueueSceneExtraction({ projectId: sid, eventId, userId: auth.userId, sceneText: pages.text, ledger: pages.ledger }, auth.token);
          state.extractedHash = pages.hash;
          summary.extracted++;
          pulseExtractionGlobal(sid);
        }
        store.events[eventId] = state;
      } catch (e) {
        summary.errors++;
        console.warn('[fdx-sync] card failed', eventId, e);
      } finally {
        done++;
        progress = { done, total: byEvent.size };
        emit();
      }
    }

    // ---- Cenas novas → job de IA (primeiro grupo contíguo) -----------------
    if (newIdx.length && !jobPending && !store.pending) {
      const cooldownActive = !manual && !!store.lastAiFailureAt && Date.now() - Date.parse(store.lastAiFailureAt) < AI_FAILURE_COOLDOWN_MS;
      if (cooldownActive) {
        lastError = `AI extraction failed recently — ${newIdx.length} new scene(s) waiting; Sync now retries`;
      } else {
        const group = contiguousGroups(newIdx)[0];
        const scenes = group.map((i) => matches[i].scene);
        const { prose, offsets } = buildBraindumpProse(scenes);
        // Âncora: a última cena MAPEADA antes do grupo (na ordem do arquivo).
        let tailSceneId: string | undefined;
        for (let i = group[0] - 1; i >= 0; i--) {
          const id = matches[i].eventId;
          if (id && !dead.has(id)) { tailSceneId = id; break; } // nunca encadear num card do Trash
        }
        const tailGroup = tailSceneId ? byEvent.get(tailSceneId) : undefined;
        const tailText = tailGroup ? scenesToPages(tailSceneId!, tailGroup.scenes).text.slice(-300) : '';
        const braindumpId = `fdx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const job: PendingJob = {
          braindumpId,
          enqueuedAt: now,
          prose,
          tailSceneId,
          scenes: group.map((i, j) => ({
            number: matches[i].scene.number,
            heading: matches[i].scene.heading.trim(),
            headingNorm: matches[i].headingNorm,
            offset: offsets[j],
            bodyHash: matches[i].bodyHash,
          })),
        };
        const small = prose.length <= BIG_PROSE;
        await enqueueExtractionJob(
          {
            jobType: 'extract-braindump', projectId: sid, userId: auth.userId, braindumpId,
            prose, sourceFormat: 'screenplay',
            // Card-by-card reveal no board aberto (entity_streamed), como a scratch lane.
            streaming: true,
            // Encadeamento: tailScene → cenas mintadas em ordem de span; e o
            // splice na âncora (não no fim do spine) para inserções no meio.
            ...(small && tailSceneId ? { tailSceneId, spliceAnchorId: tailSceneId } : {}),
            ...(small && tailSceneId ? { tailContext: { sceneTitle: titleOf.get(tailSceneId) ?? '', tailText } } : {}),
          },
          auth.token,
        );
        store.pending = job;
        summary.enqueuedForAi = scenes.length;
        pulseExtractionGlobal(sid);
        clearPoll();
        schedulePoll();
        if (newIdx.length > group.length) {
          console.info('[fdx-sync] more new scenes waiting for the next AI job', { waiting: newIdx.length - group.length });
        }
      }
    } else if (jobPending) {
      schedulePoll();
    }

    // Keep-bias: cenas que sumiram do arquivo ficam no mapa, marcadas.
    for (const r of missing) {
      nextScenes[r.id] = { ...r, missingSince: r.missingSince ?? now };
    }
    summary.missing = missing.filter((r) => !r.decision && !trashed.has(r.eventId)).length;
    store.scenes = nextScenes;
    // Respostas do strip que remapearam cards DURANTE esta rodada: o mapa novo
    // foi montado antes delas e as desfaria (o registro voltaria para o card
    // morto e, com a trava, ficaria preso a ele).
    const replayed = remapsDuringRun.length > 0;
    for (const r of remapsDuringRun) remapStoreCard(store, r.from, r.toId);
    remapsDuringRun = [];
    if (replayed) rerunAfter = true;
    lastRunPayload = payload;
    trashedIds = new Set(Object.values(store.scenes).map((r) => r.eventId).filter((id) => trashed.has(id)));
    // Estado de cards que nenhum registro referencia mais é lixo.
    const referenced = new Set(Object.values(nextScenes).map((r) => r.eventId));
    for (const k of Object.keys(store.events)) if (!referenced.has(k)) delete store.events[k];
    persistStore(sid, store);

    summary.at = new Date().toISOString();
    lastRun = summary;
    lastSyncAt = summary.at;
    dirty = false;
    status = summary.errors > 0 ? 'error' : 'idle';
    if (summary.errors > 0) lastError = `${summary.errors} card(s) failed — the next run retries them`;
    try {
      window.dispatchEvent(new CustomEvent('ff-fdx-synced', { detail: { storyId: sid, summary } }));
    } catch { /* ambiente sem window (teste) */ }
  } catch (e) {
    status = 'error';
    lastError = (e as Error)?.message || String(e);
    console.warn('[fdx-sync] run failed', e);
  } finally {
    progress = undefined;
    running = false;
    emit();
    const next = pendingPayload;
    pendingPayload = null;
    const forced = rerunAfter;
    rerunAfter = false;
    if (next && active && store.auto) void runSync(next);
    // Um remap reaplicado pede a rodada que ele mesmo teria rodado (as páginas
    // do sobrevivente), com auto ligado ou não.
    else if (forced && active && lastPayload?.ok) void runSync(lastPayload);
  }
}

/** Só para testes: zera o estado do módulo. */
export function __resetFdxSyncForTests(): void {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  clearPoll();
  storyId = null; boundAuth = null; store = emptyStore(); active = false; lastPayload = null;
  lastRunPayload = null; trashedIds = new Set(); remapsDuringRun = []; rerunAfter = false;
  fileMissing = undefined; resumeTriedFor = null; candidate = null; undoPoint = null;
  status = 'idle'; lastError = undefined; lastSyncAt = undefined; lastChangeAt = undefined; dirty = false;
  running = false; pendingPayload = null; progress = undefined; lastRun = undefined;
  resolving.clear();
  if (offChanged) { offChanged(); offChanged = null; }
  listeners.clear();
}
