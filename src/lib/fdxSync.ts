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
// Lane 1 em 3 vias: antes de gravar as páginas de um card, o motor compara a
// BASE (o que ele mesmo gravou por último), o ARQUIVO e o que o APP tem agora
// (o roteiro do app é editável durante o cowork). Texto do app nunca é
// sobrescrito em silêncio: mudou dos dois lados = conflito, o roteirista decide
// (decideLane1 / resolveFdxConflict); texto do app que o motor sobrescreve sem
// poder refazê-lo do arquivo vai antes para o histórico (journal).
//
// "Send to Final Draft" (fase 1): o caminho de volta. O que o app tem de
// diferente do arquivo, cena a cena, é a lista de saída (computeOutgoing); o
// roteirista revisa e manda (sendFdxChanges), o shell remenda o .fdx
// cirurgicamente (só texto, dentro de cenas que o arquivo já tem) e a releitura
// volta como ECO (origin 'self'): a base dos cards enviados anda para o texto
// enviado, sem nunca gravar o texto do arquivo por cima do app. Guardas de envio
// (sentGuards) pegam o Final Draft salvando uma cópia velha por cima do envio.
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
  getSceneText,
  listProjectEntities,
  listSceneTexts,
  saveSceneText,
  updateCardName,
  type GetSceneTextResponse,
  type ProjectEntity,
  type SceneLedgerBlock,
} from './freeformApi';
import {
  openFdx,
  closeFdx,
  onFdxChanged,
  watchFdx,
  sendFdx as shellSendFdx,
  probeFdx as shellProbeFdx,
  listFdxBackups as shellListFdxBackups,
  restoreFdxBackup as shellRestoreFdxBackup,
  revealFdxFile as shellRevealFdxFile,
} from './fdxClient';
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
/** Heading normalizado para matching: caixa, pontuação e espaços não contam.
 *  Nota (revisão da fase 0, sem mudança aqui): um heading com referência
 *  numérica de caractere (&#8217; …) muda de normHeading quando o parser do
 *  shell passa a decodificar as entidades; o registro re-casa pelos passes
 *  seguintes (corpo, heading único) do matchScenes. */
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

/**
 * O texto como ele pode ir para um .fdx: sem o que o XML 1.0 não aceita
 * (controles C0 fora tab/LF/CR, U+FFFE/U+FFFF, surrogate solto) — o mesmo
 * corte que o shell faz ao gravar (send.ts sendableText). Um controle colado
 * de um PDF ficava como diferença que o envio grava sem mudar nenhum byte: a
 * mudança voltava pronta para sempre. \v e \f ficam: o normText os faz espaço.
 */
export function xmlChars(s: string): string {
  // eslint-disable-next-line no-control-regex
  const noCtrl = s.replace(/[\u0000-\u0008\u000E-\u001F\uFFFE\uFFFF]/g, '');
  if (!/[\uD800-\uDFFF]/.test(noCtrl)) return noCtrl;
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

/** Hash das páginas que o APP tem para um card (HTML do editor de roteiro, via
 *  listSceneTexts) na MESMA família do savedHash (scenesToPages): o texto de
 *  cada bloco — elemento com data-line-type; sem nenhum, cada <p> — juntado
 *  por '\n'. Lido pelo DOMParser (entidades decodificadas), nunca por regex.
 *  A folha de rosto (blocos `title`) não conta: o arquivo nunca a tem como
 *  cena (parseFdx deixa a TitlePage fora; o Fountain pula os títulos), e o
 *  card que abre o roteiro do app a carrega no topo (titlePageHoist). O texto
 *  é lido como o .fdx o pode ter (xmlChars).
 *  null = sem páginas ou sem texto. */
export function appPagesHash(html: string | null | undefined): string | null {
  if (!html || !html.trim()) return null;
  try {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return null;
    // Só os blocos de fora: um data-line-type dentro de outro não é linha própria.
    let blocks = Array.from(root.querySelectorAll('[data-line-type]')).filter((el) => !el.parentElement?.closest('[data-line-type]'));
    if (!blocks.length) blocks = Array.from(root.querySelectorAll('p'));
    blocks = blocks.filter((el) => el.getAttribute('data-line-type') !== 'title');
    const text = normText(blocks.map((el) => xmlChars(el.textContent ?? '')).join('\n'));
    return text ? strHash(text) : null;
  } catch {
    return null;
  }
}

// ---- A folha de rosto do app ------------------------------------------------
// A folha de rosto não tem slot próprio: é a fila de parágrafos `title` no topo
// do card que abre o roteiro do app (lib/titlePageHoist). O arquivo não a tem
// como cena, então quando o motor grava as páginas do arquivo por cima de um
// card que a tem, ela vai junto — senão cada save do Final Draft apagava a
// folha de rosto do app. Mesma leitura do titlePageHoist: só HTML que é uma
// fila de <p> (com espaço entre eles, no máximo); outro HTML fica sem títulos.

const PARA_RE = /<p\b[^>]*>[\s\S]*?<\/p>/g;
const SCENE_ID_ATTR = /\sdata-scene-id="[^"]*"/;
const isTitlePara = (p: string): boolean => /^<p\b[^>]*\sdata-line-type="title"/.test(p);
const openTagOf = (p: string): string => p.slice(0, p.indexOf('>') + 1);
const untagPara = (p: string): string => openTagOf(p).replace(SCENE_ID_ATTR, '') + p.slice(p.indexOf('>') + 1);
const paraText = (p: string): string => {
  try {
    return new DOMParser().parseFromString(p, 'text/html').body.textContent ?? '';
  } catch {
    return p.replace(/<[^>]+>/g, '');
  }
};

/** Os parágrafos de folha de rosto no topo das páginas do app, já sem a tag de
 *  região (data-scene-id). [] quando não há ou o HTML não é uma fila de <p>. */
export function leadingTitleParas(html: string | null | undefined): string[] {
  if (!html) return [];
  const paras = html.match(PARA_RE);
  if (!paras || html.replace(PARA_RE, '').trim()) return [];
  const out: string[] = [];
  for (const p of paras) {
    if (!isTitlePara(p)) break;
    out.push(untagPara(p));
  }
  return out;
}

/** Os parágrafos de folha de rosto (de leadingTitleParas) como o começo das
 *  páginas de um card: a tag de região no 1º título, um bloco de ledger por
 *  título. Vazio sem títulos. */
function titlePageBlocks(eventId: string, titles: string[]): { html: string; ledger: SceneLedgerBlock[] } {
  if (!titles.length) return { html: '', ledger: [] };
  const first = `<p data-scene-id="${escapeHtml(eventId)}"${titles[0].slice(2)}`;
  const ledger = titles.map((p) => {
    const t = paraText(p);
    return { b: /\sdata-block-id="([^"]*)"/.exec(openTagOf(p))?.[1] ?? '', h: strHash(normText(t)), l: t.length };
  });
  return { html: [first, ...titles.slice(1)].join(''), ledger };
}

/** As páginas do arquivo para gravar por cima das do app, levando a folha de
 *  rosto do app (se houver): os títulos entram na frente, a tag de região
 *  passa para o 1º título (sai do slugline) e o ledger ganha um bloco por
 *  título. O hash fica o mesmo: a família da base não tem títulos. */
export function withAppTitlePage(eventId: string, pages: ScenePages, appHtml: string | null | undefined): ScenePages {
  const titles = leadingTitleParas(appHtml);
  if (!titles.length) return pages;
  const head = titlePageBlocks(eventId, titles);
  return {
    ...pages,
    html: head.html + pages.html.replace(SCENE_ID_ATTR, ''),
    ledger: [...head.ledger, ...pages.ledger],
  };
}

/** As páginas do app têm blocos de folha de rosto (em qualquer lugar)? */
function hasTitleBlocks(html: string): boolean {
  try {
    return !!new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html').querySelector('[data-line-type="title"]');
  } catch {
    return /data-line-type=["']?title\b/.test(html);
  }
}

/** As páginas do app têm algo que o arquivo não refaz a partir da base (o que
 *  o motor gravou por último)? Texto diferente da base, a folha de rosto (o
 *  arquivo nunca a tem como cena) ou texto fora dos blocos que o hash lê.
 *  true = uma cópia vai para o histórico antes de o motor limpar ou trocar. */
function appHasOwnText(html: string, base: string | undefined): boolean {
  if (!html.trim()) return false;
  const hash = appPagesHash(html);
  if (hash !== null && hash !== base) return true;
  if (hasTitleBlocks(html)) return true;
  return hash === null && !!normText(paraText(html));
}

/** O HTML que o app tem para um card (getSceneText). Texto importado ainda sem
 *  HTML também é texto daqui: vira parágrafos, para a cópia do histórico. */
function appHtmlOf(r: GetSceneTextResponse | null | undefined): string {
  if (!r) return '';
  if (r.kind === 'saved') return String(r.html ?? '');
  if (r.kind === 'imported') {
    if (r.html && r.html.trim()) return String(r.html);
    return r.text ? r.text.split('\n').map((l) => `<p>${escapeHtml(l)}</p>`).join('') : '';
  }
  return '';
}

/** O que a lane 1 faz com um card. `apply-journal` = grava, mas o texto do app
 *  (que o arquivo não refaz) vai antes para o histórico. */
export type Lane1Verdict = 'skip' | 'apply' | 'apply-journal' | 'converge' | 'conflict';

/**
 * A regra das 3 vias da lane 1, por card. Pura.
 *   base = savedHash (as páginas que o motor gravou por último; undefined =
 *          base desconhecida: outro device, store perdido, card recém-adotado);
 *   file = hash das páginas do arquivo; app = hash das páginas do app (null =
 *          sem páginas).
 *   base === file                → skip (o arquivo não mudou para este card);
 *   base desconhecida            → apply (journal antes se o app tem outro texto);
 *   app null ou app === base     → apply (mudança normal vinda do arquivo);
 *   app === file                 → converge (mesmo texto dos dois lados: sem save);
 *   senão                        → conflict (mudou aqui E no arquivo: nada é gravado).
 */
export function decideLane1(base: string | undefined, file: string, app: string | null): Lane1Verdict {
  if (base === file) return 'skip';
  if (base === undefined) return app !== null && app !== file ? 'apply-journal' : 'apply';
  if (app === null || app === base) return 'apply';
  if (app === file) return 'converge';
  return 'conflict';
}

/** Caminho comparável: barras normalizadas; caminho Windows (C:/…, \\servidor\…)
 *  sem diferença de caixa. */
export function normFdxPath(p: string | null | undefined): string {
  const s = String(p ?? '').replace(/\\/g, '/');
  return /^[a-z]:\//i.test(s) || s.startsWith('//') ? s.toLowerCase() : s;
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
   *  que a viu: a ordem do arquivo (scriptOrderOf; a lista de envio segue ela).
   *  Registros antigos não têm: valem pela ordem de inserção do mapa, que já é
   *  a do arquivo. */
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
  /** Hash das páginas de um save-scene-text que o motor MANDOU mas não viu dar
   *  certo (erro do lado do cliente; o servidor pode ter gravado). Se o app
   *  aparece com exatamente essas páginas, elas viram a base. Sai quando a
   *  base (savedHash) é gravada. */
  attemptedHash?: string;
}

/** Card que mudou no app E no arquivo desde o último save do motor (decideLane1):
 *  a lane 1 e a lane 2 ficam paradas nele até o roteirista decidir. */
export interface FdxConflict {
  /** Primeira rodada que viu o conflito (mantido enquanto ele durar). */
  since: string;
  baseHash: string;
  fileHash: string;
  appHash: string;
  /** Conflito de uma guarda de envio (sentGuards): 'reverted' = o Final Draft
   *  salvou a cópia de ANTES do envio por cima dele; 'both' = salvou outra coisa
   *  sem a prova de que tinha relido o arquivo. Ausente = o conflito da lane 1. */
  kind?: 'both' | 'reverted';
}

/** Uma cena do arquivo como uma escrita do app a deixa: heading, corpo e o id
 *  do slugline (o Final Draft o guarda; não muda com o envio nem com o número
 *  da cena). */
export interface WrittenScene { heading: string; bodyHash: string; headingId?: string }

/** Um envio ao arquivo, guardado ANTES da chamada ao shell: a releitura que
 *  vier depois (o eco) é reconhecida mesmo se o app cair entre a escrita e a
 *  resposta. `kind` 'restore' = Undo ou Backups… (a base de cada card que a
 *  cópia restaurada mudou vira o texto restaurado). */
export interface FdxExpectedEcho {
  kind?: 'send' | 'restore';
  sendId?: string;
  /** sha256 da leitura de onde o envio saiu: uma leitura com ele = a escrita não aconteceu. */
  baseSha256: string;
  /** sha256 dos bytes gravados (o shell responde; num restore já se sabe antes). */
  sha256After?: string;
  /** Por card: o hash das páginas do arquivo antes e o que elas terão depois.
   *  Numa restauração, todo card vivo do mapa com o hash de antes (o depois
   *  não se sabe antes da cópia voltar; sentHash fica ''): o eco mexe só nos
   *  que a cópia mudou. */
  cards: Record<string, { beforeHash: string; sentHash: string }>;
  /** Por registro (cena do arquivo): heading e corpo previstos depois da escrita.
   *  O eco re-casa a cena por eles — heading E corpo editados no mesmo envio
   *  fariam a cena parecer nova (e a IA mintaria um card duplicado). */
  records?: Record<string, WrittenScene>;
  at: string;
}

/** Guarda de um card enviado: até o Final Draft provar que tem o texto enviado
 *  (um save com ele), um save com outra coisa não é aplicado em silêncio. */
export interface FdxSentGuard {
  sendId: string;
  beforeHash: string;
  sentHash: string;
  at: string;
  /** A sonda detecta "aberto no Final Draft" nesta plataforma (win32) e disse
   *  fechado: um save depois disso partiu do arquivo com o envio. */
  verifiedClosed: boolean;
  /** sha256 dos bytes que o envio gravou. Uma leitura com eles (a reconexão
   *  depois de reabrir o app ou trocar de story, que o shell não marca 'self')
   *  é o arquivo que o PRÓPRIO app escreveu: não prova que o Final Draft o
   *  releu, e a guarda fica. */
  sha256After?: string;
  /** sha256 do que o app gravou DEPOIS deste envio (outro envio, um Undo ou um
   *  Backups… que não mexeram neste card): os bytes ainda têm o texto enviado e
   *  uma leitura deles também não prova nada. Os mais novos (APP_WRITES_KEPT). */
  laterShas?: string[];
}

/** O último envio (a linha "Sent N changes" e o Undo). */
export interface FdxLastSend {
  sendId: string;
  at: string;
  scenes: number;
  changes: number;
  sha256Before?: string;
  sha256After: string;
  /** A cópia "before" do shell (o Undo a restaura). */
  before?: FdxBackupEntry;
  visibleCopy?: string;
  /** Cards do envio (o Undo limpa as guardas deles). */
  cards: string[];
  /** Identidade das cenas ANTES do envio (o eco do Undo re-casa por ela). */
  records?: Record<string, WrittenScene>;
  /** false depois de uma leitura que não é do app com outros bytes. */
  canUndo: boolean;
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
  /** Conflitos em aberto, por eventId. Re-avaliados a cada rodada. */
  conflicts?: Record<string, FdxConflict>;
  /** Envio/restauração em curso ou sem eco ainda (ver FdxExpectedEcho). */
  expectedEcho?: FdxExpectedEcho;
  /** Guardas dos cards enviados, por eventId (ver FdxSentGuard). Sem TTL. */
  sentGuards?: Record<string, FdxSentGuard>;
  /** O último envio ao arquivo. */
  lastSend?: FdxLastSend;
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
    const conflicts = parsed.conflicts && typeof parsed.conflicts === 'object' ? parsed.conflicts : undefined;
    return { ...emptyStore(), ...parsed, scenes: parsed.scenes ?? {}, events: parsed.events ?? {}, conflicts };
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

// ---- Histórico do texto do app (journal) -------------------------------------
// Antes de o motor sobrescrever páginas do app que o arquivo NÃO refaz (base
// desconhecida com texto diferente do arquivo; "Use Final Draft's" num
// conflito; Keep de uma cena sumida que levava texto daqui; um Restore por cima
// do texto que o card tem agora), o HTML do app vai para
// `ff-fdx-journal-${storyId}`, o mais novo primeiro. A janela do cowork lista,
// restaura e apaga (History). Chave própria, try/catch próprio: um estouro de
// quota aqui nunca impede o mapa de ser gravado.
//
// Quem sai para dar lugar a outra: primeiro uma cópia que o roteirista já
// RESTAUROU (o texto dela voltou ao card, e o que estava lá ganhou a própria
// cópia); depois só cópias que já passaram da carência (JOURNAL_GRACE_MS) —
// nunca uma recente não restaurada, que pode ser a única cópia de um texto já
// sobrescrito. Uma automática ('unknown-base') só tira outra automática; uma
// escolha do roteirista ('use-file', 'restore') tira primeiro as automáticas.
// Cada motivo tem o seu teto de JOURNAL_MAX_ENTRIES; o total, até
// ~JOURNAL_MAX_CHARS. Sem lugar = não grava: quem chama segura o card em vez
// de sobrescrever um texto sem cópia, e o roteirista libera lugar no History
// (Restore ou Delete). A mensagem diz qual cópia libera: no teto de um motivo,
// só uma DAQUELE motivo (journalFullErrorFor, que o nomeia pelo rótulo que o
// History mostra em cada linha); no teto de tamanho, qualquer uma (JOURNAL_FULL_ERROR).

export interface FdxJournalEntry {
  id: string;
  eventId: string;
  at: string;
  /** 'unknown-base' = rodada sem base conhecida sobrescreveu texto do app que
   *  diferia do arquivo; 'use-file' = o roteirista ficou com a versão do arquivo
   *  (num conflito, ou Keep de uma cena que sumiu do arquivo); 'restore' = o
   *  texto que o card tinha quando o roteirista restaurou outra cópia por cima
   *  (restoreFdxJournalEntry). */
  reason: 'unknown-base' | 'use-file' | 'restore';
  html: string;
  /** O heading do card quando a cópia foi guardada (a lista do History). */
  heading?: string;
  /** O roteirista restaurou esta cópia (a última vez): ela é a primeira a sair
   *  quando o histórico precisa de lugar. */
  restoredAt?: string;
}

/** Uma entrada do histórico sem o HTML (o snapshot da UI). */
export type FdxJournalSummary = Pick<FdxJournalEntry, 'id' | 'eventId' | 'at' | 'reason' | 'restoredAt'> & { heading: string };

export const journalKeyFor = (storyId: string): string => `ff-fdx-journal-${storyId}`;
/** Teto de entradas POR motivo. */
export const JOURNAL_MAX_ENTRIES = 30;
export const JOURNAL_MAX_CHARS = 400 * 1000;
/** Uma cópia mais nova que isto nunca sai para dar lugar a outra (menos uma restaurada). */
export const JOURNAL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
/** O histórico não tem lugar para a cópia (nada pode sair): o que o roteirista
 *  faz. Esta é a do teto de TAMANHO (qualquer cópia libera lugar). */
export const JOURNAL_FULL_ERROR = 'History is full — restore or delete older copies in History first.';
/** O rótulo de cada motivo, como o History o mostra em cada linha: a mensagem
 *  do teto por motivo (journalFullErrorFor) aponta as cópias por ele. */
export const JOURNAL_KIND_LABEL: Record<FdxJournalEntry['reason'], string> = {
  'unknown-base': 'first sync',
  'use-file': 'file\'s version',
  restore: 'before restore',
};
/** O teto de UM motivo: só uma cópia desse motivo restaurada ou apagada abre
 *  lugar (as de outro motivo não contam para esse teto). */
export const journalFullErrorFor = (reason: FdxJournalEntry['reason']): string =>
  `History is full — restore or delete older copies in History first (the ones marked "${JOURNAL_KIND_LABEL[reason]}").`;
const JOURNAL_WRITE_ERROR = 'could not keep a copy of the text here';

/** Resultado de guardar uma cópia: 'ok' (guardada agora ou já estava),
 *  'full-reason' (o teto do motivo: nada DESSE motivo pode sair), 'full' (o
 *  tamanho ou a quota: nada pode sair) ou 'failed' (o storage recusou). */
type JournalWrite = 'ok' | 'full-reason' | 'full' | 'failed';

/** A mensagem para quem não pôde guardar a cópia (e por isso não trocou nada). */
const journalFailure = (r: Exclude<JournalWrite, 'ok'>, reason: FdxJournalEntry['reason']): string =>
  (r === 'full-reason' ? journalFullErrorFor(reason) : r === 'full' ? JOURNAL_FULL_ERROR : JOURNAL_WRITE_ERROR);

/** As entradas do histórico da story, da mais nova para a mais antiga. */
export function listFdxJournal(sid: string): FdxJournalEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(journalKeyFor(sid)) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((e) => e && typeof e.id === 'string' && typeof e.eventId === 'string' && typeof e.html === 'string')
      : [];
  } catch {
    return [];
  }
}

/** O resumo do histórico da story que o snapshot mostra, lido uma vez e
 *  refeito a cada gravação (o histórico chega a centenas de KB). */
let journalCache: { sid: string; items: FdxJournalSummary[] } | null = null;

function journalSummaryFor(sid: string): FdxJournalSummary[] {
  if (journalCache?.sid !== sid) {
    journalCache = {
      sid,
      items: listFdxJournal(sid).map((e) => ({
        id: e.id, eventId: e.eventId, at: e.at, reason: e.reason, heading: e.heading ?? e.eventId,
        ...(e.restoredAt ? { restoredAt: e.restoredAt } : {}),
      })),
    };
  }
  return journalCache.items;
}

/** Guarda o texto do app de um card antes de sobrescrevê-lo (ver a regra de
 *  quem sai acima). 'ok' = a cópia está guardada (agora ou já estava: a mesma
 *  cópia não se repete, menos uma já restaurada, que é refeita); senão o
 *  histórico que havia fica como estava.
 *  `protectId` = uma entrada que não pode sair nesta gravação (a que um
 *  Restore está devolvendo ao card). */
function journalAppText(
  sid: string, eventId: string, reason: FdxJournalEntry['reason'], html: string, heading?: string, protectId?: string,
): JournalWrite {
  try {
    const existing = listFdxJournal(sid);
    // Rodada re-tentando o mesmo card (save que falhou): a cópia já está lá.
    // Uma cópia já RESTAURADA não conta: ela é a primeira a sair quando falta
    // lugar, e o texto dela está sendo sobrescrito de novo agora. Ela dá lugar a
    // uma cópia nova (sem a marca, a carência contando de agora) — senão o
    // texto ficava só numa entrada que o próximo aperto do histórico tira.
    const newestOfCard = existing.find((e) => e.eventId === eventId);
    const sameCopy = !!newestOfCard && newestOfCard.reason === reason && newestOfCard.html === html && newestOfCard.id !== protectId;
    if (sameCopy && !newestOfCard!.restoredAt) return 'ok';
    const nowMs = Date.now();
    const entry: FdxJournalEntry = {
      id: `jr_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 8)}`, eventId, at: new Date(nowMs).toISOString(), reason, html,
      ...(heading ? { heading } : {}),
    };
    const list = [entry, ...(sameCopy ? existing.filter((e) => e !== newestOfCard) : existing)];
    const sizeOf = (e: FdxJournalEntry): number => JSON.stringify(e).length;
    let total = list.reduce((n, e) => n + sizeOf(e), 0);
    const isAuto = (r: FdxJournalEntry['reason']): boolean => r === 'unknown-base';
    /** A mais antiga que pode sair para a nova (índice), ou -1. `onlyReason` =
     *  só desse motivo (o teto por motivo). Restaurada sai primeiro; depois,
     *  fora da carência, na ordem de preferência. Data ilegível conta como antiga. */
    const victim = (onlyReason?: FdxJournalEntry['reason']): number => {
      const can = (e: FdxJournalEntry): boolean => e.id !== protectId && (!onlyReason || e.reason === onlyReason);
      for (let i = list.length - 1; i >= 1; i--) if (can(list[i]) && list[i].restoredAt) return i;
      const prefs: Array<(r: FdxJournalEntry['reason']) => boolean> = onlyReason
        ? [() => true]
        : isAuto(reason) ? [isAuto] : [isAuto, (r) => !isAuto(r)];
      for (const want of prefs) {
        for (let i = list.length - 1; i >= 1; i--) {
          const e = list[i];
          if (can(e) && want(e.reason) && nowMs - (Date.parse(e.at) || 0) >= JOURNAL_GRACE_MS) return i;
        }
      }
      return -1;
    };
    const evict = (i: number): void => {
      total -= sizeOf(list[i]);
      list.splice(i, 1);
    };
    while (list.filter((e) => e.reason === reason).length > JOURNAL_MAX_ENTRIES) {
      const i = victim(reason);
      if (i < 0) { console.warn('[fdx-sync] journal full for this kind of copy; not overwriting the text here', { eventId, reason }); return 'full-reason'; }
      evict(i);
    }
    // A nova fica, mesmo sozinha acima do teto.
    while (list.length > 1 && total > JOURNAL_MAX_CHARS) {
      const i = victim();
      if (i < 0) { console.warn('[fdx-sync] journal full; not overwriting the text here', { eventId, reason }); return 'full'; }
      evict(i);
    }
    // Quota do localStorage: tira UMA que pode sair por vez e tenta de novo.
    // Nunca troca a lista inteira; sem mais nada que possa sair, nada é gravado
    // — e, com outras cópias no histórico, liberar lugar nele é o que resolve.
    for (;;) {
      try {
        localStorage.setItem(journalKeyFor(sid), JSON.stringify(list));
        break;
      } catch (e) {
        const i = victim();
        if (i < 0) {
          console.warn('[fdx-sync] journal write failed', { eventId, reason, e });
          return list.length > 1 ? 'full' : 'failed';
        }
        evict(i);
      }
    }
    journalCache = null;
    return 'ok';
  } catch (e) {
    console.warn('[fdx-sync] journal write failed', { eventId, reason, e });
    return 'failed';
  }
}

/** Regrava o histórico da story com `edit` aplicado. false = nada mudou ou o
 *  storage recusou (o histórico fica como estava). */
function rewriteJournal(sid: string, edit: (list: FdxJournalEntry[]) => FdxJournalEntry[] | null): boolean {
  try {
    const next = edit(listFdxJournal(sid));
    if (!next) return false;
    localStorage.setItem(journalKeyFor(sid), JSON.stringify(next));
  } catch (e) {
    console.warn('[fdx-sync] journal rewrite failed', e);
    return false;
  }
  journalCache = null;
  return true;
}

/** Marca a cópia como restaurada (vira a primeira a sair quando faltar lugar). */
function markJournalRestored(sid: string, entryId: string): void {
  const at = new Date().toISOString();
  rewriteJournal(sid, (list) => (list.some((e) => e.id === entryId) ? list.map((e) => (e.id === entryId ? { ...e, restoredAt: at } : e)) : null));
}

/** Delete do History: o roteirista tira uma cópia do histórico (a UI pede
 *  confirmação antes — é uma cópia do texto dele). true = saiu. */
export function deleteFdxJournalEntry(sid: string, entryId: string): boolean {
  const ok = rewriteJournal(sid, (list) => (list.some((e) => e.id === entryId) ? list.filter((e) => e.id !== entryId) : null));
  if (ok && storyId === sid) emit();
  return ok;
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
 *  registros mudaram; muta o store recebido.
 *  Nota (revisão da fase 0, sem mudança aqui): o sobrevivente mantém o
 *  savedHash dele de propósito — a base segue sendo o que o motor gravou NELE;
 *  a lane 1 decide em 3 vias com as páginas novas (app === base → aplica). */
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
  if (moved > 0) {
    for (const id of from) {
      delete store.events[id];
      if (store.conflicts) delete store.conflicts[id]; // o card morto não tem mais o que resolver
    }
  }
  return moved;
}

// ---- A lista de saída: o que o app tem e o arquivo não (puro) ----------------
// Por card mapeado, as páginas do APP (HTML do editor) contra as cenas do
// ARQUIVO da última rodada concluída (lastRunPayload): cada cena do card com
// alguma diferença vira uma linha da lista, pronta para mandar ('ready') ou
// parada com o motivo ('blocked' / 'conflict'). Fase 1 = só texto, dentro de
// cenas que o arquivo já tem: editar, retipar, inserir e apagar linhas. Uma
// cena a mais ou a menos no card, linhas antes do slugline, cena com fala dupla
// (opaque) ou sem ids do Final Draft ficam paradas.
//
// Limite conhecido (a família de hash fica a mesma: normText, como o savedHash
// e o appPagesHash): uma mudança que SÓ troca quebras de linha ou tipos (ação →
// fala, uma linha partida em duas com o mesmo texto) dá o mesmo hash. A lista
// de saída a vê (compara linha a linha); mas, se o Final Draft salvar ESSE card
// antes do envio, a lane 1 aplica o arquivo por cima (o texto é igual, então só
// o tipo/a quebra se perde).

export interface FdxOutgoingLine {
  kind: 'edit' | 'retype' | 'insert' | 'delete';
  /** O tipo da linha (o novo, num retype; o do arquivo, num delete). */
  type: FdxParaType;
  /** Num retype: o tipo que o arquivo tem. */
  beforeType?: FdxParaType;
  /** O texto no arquivo (edit/retype/delete). */
  before?: string;
  /** O texto aqui (edit/retype/insert). */
  after?: string;
}

export interface FdxOutgoingScene {
  /** `<eventId>#<índice da cena no card>` (o mesmo de FdxSendScene.key);
   *  `<eventId>#card` = o card inteiro parado (sem como alinhar as cenas). */
  key: string;
  eventId: string;
  /** Índice da cena no card; -1 na linha do card inteiro. */
  sceneIndex: number;
  /** O heading da cena no arquivo ("N. INT. …"). */
  heading: string;
  cardTitle: string;
  status: 'ready' | 'blocked' | 'conflict';
  reason?: string;
  lines: FdxOutgoingLine[];
}

export interface FdxOutgoing {
  scenes: FdxOutgoingScene[];
  ready: number;
  blocked: number;
  conflicts: number;
  computedAt: string;
  /** sha256 da leitura do arquivo contra a qual a lista foi feita. */
  baseSha256?: string;
  /** O arquivo inteiro não recebe envio agora (nenhuma cena fica 'ready'). */
  blockedReason?: string;
  /** Cenas daqui que o envio da fase 1 não cobre e que por isso nem entram na
   *  lista: criadas aqui (sem cena no arquivo), esvaziadas aqui, no Trash daqui.
   *  Com elas, "a tela e o arquivo batem" seria mentira. (Mudar a ORDEM das
   *  cenas no board também não vai, e não é contado.) */
  unsent?: number;
}

/** O plano de UMA cena pronta: o que vai ao shell + a cena como o arquivo a
 *  terá depois (o eco e as guardas são conferidos por ela). */
export interface FdxPlannedScene {
  send: FdxSendScene;
  eventId: string;
  sceneIndex: number;
  after: { heading: string; paragraphs: FdxParagraph[] };
}

export interface FdxOutgoingCardInput {
  eventId: string;
  title: string;
  /** As páginas do app (HTML do editor de roteiro). null = sem páginas. */
  html: string | null;
  /** As cenas do arquivo que compõem o card, na ordem do arquivo. null = alguma
   *  não foi achada na leitura (o card fica fora da lista até a próxima rodada). */
  fileScenes: FdxScene[] | null;
  /** A base do card (savedHash: as páginas do arquivo que o motor já gravou
   *  aqui). Diferente do hash das páginas destas cenas = o Final Draft salvou
   *  algo que a rodada não trouxe ao card (save que falhou, card segurado): o
   *  texto daqui é o de ANTES, e mandá-lo desfaria a edição do Final Draft — a
   *  cena fica parada ("Sync now first"). null = base desconhecida (também
   *  parada); ausente = não conferir (chamadas puras antigas). */
  base?: string | null;
}

export interface FdxOutgoingInput {
  /** Os cards mapeados, na ordem do arquivo. */
  cards: FdxOutgoingCardInput[];
  conflicts?: Record<string, Pick<FdxConflict, 'kind'>>;
  /** Cards com uma cena sumida do arquivo ainda sem decisão. */
  missing?: Iterable<string>;
  /** Cards no Trash (fora da lista: a remoção é da fase 2). */
  trashed?: Iterable<string>;
  /** Cards vivos daqui que NÃO estão no arquivo (cenas novas aqui), com as
   *  páginas: o envio da fase 1 não os cobre; só contam (FdxOutgoing.unsent). */
  unmapped?: Array<{ eventId: string; html: string | null }>;
  file: {
    fileName?: string;
    /** A leitura da última rodada concluída é ok. */
    ok: boolean;
    format?: 'fdx' | 'fountain';
    flags?: FdxFileFlags;
    encodingOk?: boolean;
    sha256?: string;
    /** O arquivo tem uma leitura mais nova que a da última rodada. */
    dirty?: boolean;
  };
  /** Gerador do id dos parágrafos inseridos (testes); padrão newParagraphId. */
  newId?: () => string;
  now?: string;
}

/** Os motivos que a lista de saída mostra (inglês: vão para a UI). */
export const OUTGOING_REASON = {
  sceneCount: 'Adds or removes a scene heading here — sending that comes later',
  leadLines: 'Has lines above its scene heading — sending those comes later',
  opaque: 'Has dual dialogue the app doesn\'t show — edit this scene in Final Draft',
  noIds: 'This file has no line ids (older Final Draft) — open it in Final Draft 13 and save once',
  conflict: 'Changed here and in Final Draft — resolve it first',
  reverted: 'Final Draft saved an older copy over the text you sent. Your text is still here.',
  missingScene: 'A scene of this card is missing from the file — decide Keep or Trash in the cowork window on the board first',
  fountain: 'Sending to .fountain files comes later — make this change in your Fountain editor.',
  dirty: 'Final Draft saved changes that aren\'t on the board yet — Sync now first',
  changedWhileReviewing: 'Something changed while you were reviewing — review again.',
  sceneChanged: 'This scene changed in Final Draft since the last sync — Sync now first',
  mixedFormatting: 'A line here mixes formatting (bold, italics, revision colors…) — make this change in Final Draft',
  typeNotEditable: 'Changes a line type the app doesn\'t edit (like a Shot or New Act) — make this change in Final Draft',
  duplicateId: 'This file repeats line ids — open it in Final Draft 13 and save once',
  notes: 'This file has revision marks or notes after this change that the app can\'t move along with the text — make this change in Final Draft',
  revisionMode: (name: string): string =>
    `Final Draft is in revision mode for ${name} — sending would mix with your revisions, so it's off until revision mode is off`,
  lockedPages: (name: string): string => `${name} has locked pages — sending is off for locked drafts`,
  encoding: (name: string): string => `${name} isn't UTF-8 text, so the app won't write to it — make this change in Final Draft`,
  notRead: (name: string): string => `${name} hasn't been read yet — wait for the first sync`,
  noFingerprint: (name: string): string => `This read of ${name} can't be checked before writing — Sync now first`,
  readFailed: 'Couldn\'t read the screenplay here to compare — try again',
} as const;

/** Algo parado na lista espera só uma rodada (o Final Draft salvou e o board
 *  ainda não tem): a UI oferece o Sync now. */
export function outgoingNeedsSync(o: Pick<FdxOutgoing, 'blockedReason' | 'scenes'>): boolean {
  const r = o.blockedReason;
  if (r && (r === OUTGOING_REASON.dirty || /Sync now first$/.test(r))) return true;
  return o.scenes.some((s) => s.status === 'blocked' && s.reason === OUTGOING_REASON.sceneChanged);
}

/** O motivo (para a UI) de uma cena que o shell recusou. */
export function sceneRefusalReason(r: FdxSceneRefusal | undefined): string {
  switch (r) {
    case 'opaque': return OUTGOING_REASON.opaque;
    case 'mixed-formatting': return OUTGOING_REASON.mixedFormatting;
    case 'type-not-editable': return OUTGOING_REASON.typeNotEditable;
    case 'duplicate-id': return OUTGOING_REASON.duplicateId;
    case 'notes': return OUTGOING_REASON.notes;
    default: return OUTGOING_REASON.sceneChanged;
  }
}

/** Id novo de parágrafo do Final Draft: UUID v4 minúsculo. */
export function newParagraphId(): string {
  const c = (globalThis as any).crypto;
  if (c && typeof c.randomUUID === 'function') return String(c.randomUUID()).toLowerCase();
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const LINE_TYPES: ReadonlySet<string> = new Set(['scene', 'description', 'character', 'parenthetical', 'dialogue', 'transition']);

/** Os blocos das páginas do app, lidos EXATAMENTE como o appPagesHash os lê
 *  (os de fora com data-line-type; sem nenhum, cada <p>; sem a folha de rosto),
 *  com o texto limpo como o parse.ts limpa o do arquivo. Blocos vazios saem (o
 *  arquivo também não os tem como parágrafo). Tipo desconhecido = ação.
 *  null = sem páginas ou HTML ilegível. */
export function appBlocksOf(html: string | null | undefined): FdxParagraph[] | null {
  if (!html || !html.trim()) return null;
  try {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return null;
    let blocks = Array.from(root.querySelectorAll('[data-line-type]')).filter((el) => !el.parentElement?.closest('[data-line-type]'));
    if (!blocks.length) blocks = Array.from(root.querySelectorAll('p'));
    const out: FdxParagraph[] = [];
    for (const el of blocks) {
      const t = el.getAttribute('data-line-type') ?? '';
      if (t === 'title') continue;
      const text = normText(xmlChars(el.textContent ?? ''));
      if (text) out.push({ type: LINE_TYPES.has(t) ? (t as FdxParaType) : 'description', text });
    }
    return out;
  } catch {
    return null;
  }
}

const sceneLabel = (s: FdxScene): string => (s.number ? `${s.number}. ${s.heading.trim()}` : s.heading.trim());

/** Uma cena do arquivo contra a mesma cena no app: as linhas da lista e as
 *  operações do envio. Heading diferente = edit no slugline. Corpo: LCS exata
 *  por (tipo, texto); dentro de cada vão, pares por posição (mesmo tipo = edit,
 *  tipo diferente = retype), sobra do arquivo = delete, sobra do app = insert
 *  depois do parágrafo do arquivo anterior (ou do slugline). `ids` = os ids do
 *  arquivo de que as operações dependem (undefined = falta). */
function diffScene(
  file: FdxScene, app: { heading: string; body: FdxParagraph[] }, newId: () => string,
): { lines: FdxOutgoingLine[]; ops: FdxSendOp[]; ids: Array<string | undefined> } {
  const lines: FdxOutgoingLine[] = [];
  const ops: FdxSendOp[] = [];
  const ids: Array<string | undefined> = [];
  const fileHeading = normText(file.heading);
  if (app.heading !== fileHeading) {
    lines.push({ kind: 'edit', type: 'scene', before: fileHeading, after: app.heading });
    ops.push({ op: 'edit', id: file.headingId ?? '', expect: fileHeading, text: app.heading });
    ids.push(file.headingId);
  }
  const fps = sceneParagraphs(file).map((p) => ({ ...p, text: normText(p.text) }));
  const aps = app.body;
  const n = fps.length;
  const m = aps.length;
  const eq = (x: FdxParagraph, y: FdxParagraph): boolean => x.type === y.type && x.text === y.text;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i][j] = eq(fps[i], aps[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  let prevId: string | undefined = file.headingId;
  let gapF: FdxParagraph[] = [];
  let gapA: FdxParagraph[] = [];
  const flushGap = (): void => {
    const k = Math.min(gapF.length, gapA.length);
    for (let x = 0; x < k; x++) {
      const f = gapF[x];
      const a = gapA[x];
      if (f.type === a.type) {
        lines.push({ kind: 'edit', type: a.type, before: f.text, after: a.text });
        ops.push({ op: 'edit', id: f.id ?? '', expect: f.text, text: a.text });
      } else {
        lines.push({ kind: 'retype', type: a.type, beforeType: f.type, before: f.text, after: a.text });
        ops.push({ op: 'edit', id: f.id ?? '', expect: f.text, text: a.text, type: a.type });
      }
      ids.push(f.id);
      prevId = f.id;
    }
    for (let x = k; x < gapF.length; x++) {
      const f = gapF[x];
      lines.push({ kind: 'delete', type: f.type, before: f.text });
      ops.push({ op: 'delete', id: f.id ?? '', expect: f.text });
      ids.push(f.id);
    }
    for (let x = k; x < gapA.length; x++) {
      const a = gapA[x];
      lines.push({ kind: 'insert', type: a.type, after: a.text });
      ops.push({ op: 'insert', afterId: prevId ?? '', newId: newId(), type: a.type, text: a.text });
      ids.push(prevId);
    }
    gapF = [];
    gapA = [];
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && eq(fps[i], aps[j]) && dp[i][j] === dp[i + 1][j + 1] + 1) {
      flushGap();
      prevId = fps[i].id;
      i++;
      j++;
    } else if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) {
      gapF.push(fps[i]);
      i++;
    } else {
      gapA.push(aps[j]);
      j++;
    }
  }
  flushGap();
  return { lines, ops, ids };
}

/**
 * A lista de saída (pura): o que o app tem de diferente do arquivo, cena a
 * cena, e o plano de cada cena pronta. Ver o comentário da seção. Card sem
 * páginas no app não entra (nunca vira "apagar tudo"); card no Trash também
 * não (a remoção é da fase 2). Cena sem diferença não entra.
 */
export function computeOutgoing(input: FdxOutgoingInput): { outgoing: FdxOutgoing; plans: Record<string, FdxPlannedScene> } {
  const f = input.file;
  const name = f.fileName || 'the file';
  const newId = input.newId ?? newParagraphId;
  const fountain = f.format === 'fountain' || isFountainFile(f.fileName);
  const fileBlock = fountain ? OUTGOING_REASON.fountain
    : !f.ok ? OUTGOING_REASON.notRead(name)
      : f.encodingOk === false ? OUTGOING_REASON.encoding(name)
        : f.flags?.revisionMode ? OUTGOING_REASON.revisionMode(name)
          : f.flags?.lockedPages ? OUTGOING_REASON.lockedPages(name)
            : f.dirty ? OUTGOING_REASON.dirty
              : !f.sha256 ? OUTGOING_REASON.noFingerprint(name)
                : undefined;
  const conflicts = input.conflicts ?? {};
  const missing = new Set(input.missing ?? []);
  const trashed = new Set(input.trashed ?? []);
  const scenes: FdxOutgoingScene[] = [];
  const plans: Record<string, FdxPlannedScene> = {};
  /** Cenas daqui fora do alcance do envio (ver FdxOutgoing.unsent). */
  let unsent = 0;
  for (const card of f.ok ? input.cards : []) {
    const { eventId } = card;
    if (trashed.has(eventId)) { unsent++; continue; }
    const files = card.fileScenes;
    if (!files || !files.length) continue;
    const blocks = appBlocksOf(card.html);
    if (!blocks || !blocks.length) { unsent++; continue; } // esvaziada aqui (nunca vira "apagar tudo")
    const cardTitle = card.title || sceneLabel(files[0]);
    const c = conflicts[eventId];
    const hold: { status: 'conflict' | 'blocked'; reason: string } | undefined = c
      ? { status: 'conflict', reason: c.kind === 'reverted' ? OUTGOING_REASON.reverted : OUTGOING_REASON.conflict }
      : missing.has(eventId) ? { status: 'blocked', reason: OUTGOING_REASON.missingScene } : undefined;
    // O arquivo andou e o card não (save do texto do arquivo que falhou, card
    // segurado pela rodada): o texto daqui é o de ANTES do Final Draft.
    const behind = card.base !== undefined && card.base !== scenesToPages(eventId, files).hash;
    // As cenas do app: cada bloco 'scene' abre uma.
    const lead: FdxParagraph[] = [];
    const appScenes: Array<{ heading: string; body: FdxParagraph[] }> = [];
    for (const b of blocks) {
      if (b.type === 'scene') appScenes.push({ heading: b.text, body: [] });
      else if (appScenes.length) appScenes[appScenes.length - 1].body.push(b);
      else lead.push(b);
    }
    if (lead.length || appScenes.length !== files.length) {
      // Sem como alinhar as cenas do app às do arquivo: o card inteiro fica parado.
      scenes.push({
        key: `${eventId}#card`, eventId, sceneIndex: -1, heading: sceneLabel(files[0]), cardTitle,
        status: hold?.status ?? 'blocked',
        reason: hold?.reason ?? (lead.length ? OUTGOING_REASON.leadLines : OUTGOING_REASON.sceneCount),
        lines: [],
      });
      continue;
    }
    files.forEach((fs, i) => {
      const app = appScenes[i];
      const d = diffScene(fs, app, newId);
      if (!d.lines.length) return;
      const key = `${eventId}#${i}`;
      let status: FdxOutgoingScene['status'] = 'ready';
      let reason: string | undefined;
      if (hold) ({ status, reason } = hold);
      else if (fileBlock) { status = 'blocked'; reason = fileBlock; }
      else if (behind) { status = 'blocked'; reason = OUTGOING_REASON.sceneChanged; }
      else if (fs.opaque) { status = 'blocked'; reason = OUTGOING_REASON.opaque; }
      else if (!fs.headingId || d.ids.some((id) => !id)) { status = 'blocked'; reason = OUTGOING_REASON.noIds; }
      scenes.push({ key, eventId, sceneIndex: i, heading: sceneLabel(fs), cardTitle, status, ...(reason ? { reason } : {}), lines: d.lines });
      if (status === 'ready') {
        plans[key] = {
          send: { key, headingId: fs.headingId!, expectHeading: normText(fs.heading), ops: d.ops },
          eventId, sceneIndex: i, after: { heading: app.heading, paragraphs: app.body },
        };
      }
    });
  }
  // Cenas criadas aqui (cards sem cena no arquivo) com texto.
  if (f.ok) for (const u of input.unmapped ?? []) if (!trashed.has(u.eventId) && appBlocksOf(u.html)?.length) unsent++;
  // O motivo do arquivo inteiro só aparece quando há o que ele segura (ou
  // quando nem deu para comparar): um .fountain sem mudança aqui "bate".
  const compared = f.ok && (!!f.sha256 || fountain);
  const blockedReason = fileBlock && (!compared || scenes.length > 0) ? fileBlock : undefined;
  return {
    outgoing: {
      scenes,
      ready: scenes.filter((s) => s.status === 'ready').length,
      blocked: scenes.filter((s) => s.status === 'blocked').length,
      conflicts: scenes.filter((s) => s.status === 'conflict').length,
      computedAt: input.now ?? new Date().toISOString(),
      ...(f.sha256 ? { baseSha256: f.sha256 } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      ...(unsent ? { unsent } : {}),
    },
    plans,
  };
}

/** As cenas de um card como o arquivo as terá depois de um envio com estes
 *  planos (as cenas sem plano ficam como estão). */
export function scenesAfterSend(fileScenes: FdxScene[], planned: Array<Pick<FdxPlannedScene, 'sceneIndex' | 'after'>>): FdxScene[] {
  return fileScenes.map((s, i) => {
    const p = planned.find((x) => x.sceneIndex === i);
    return p ? { ...s, heading: p.after.heading, paragraphs: p.after.paragraphs.map((q) => ({ type: q.type, text: q.text })) } : s;
  });
}

/** Mesmo plano, ignorando os ids novos dos inserts (cada cálculo gera os seus). */
export function samePlan(a: FdxSendScene | undefined, b: FdxSendScene | undefined): boolean {
  return !!a && !!b && planKey(a) === planKey(b);
}

/** O plano como texto comparável, sem os ids novos dos inserts. */
function planKey(s: FdxSendScene): string {
  return JSON.stringify({ k: s.key, h: s.headingId, e: s.expectHeading, o: s.ops.map((o) => (o.op === 'insert' ? { ...o, newId: '' } : o)) });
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
  /** Cards apagados no board cujas cenas o arquivo ainda tem. A cena continua
   *  presa ao card (no Trash), sem ir de novo para a IA. */
  trashedKept?: number;
  /** Cards cuja lane 1 ficou parada nesta rodada: conflito (mudou aqui e no
   *  arquivo) ou a leitura das páginas do app falhou. */
  held?: number;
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
  /** Cards que mudaram aqui E no arquivo: nada foi gravado neles; o roteirista
   *  escolhe (resolveFdxConflict). `heading` = o da primeira cena do card.
   *  `fileUnavailable` = a versão do arquivo que o conflito registrou não está
   *  à mão, e "Use Final Draft's" fica desabilitado (ver FdxFileUnavailable);
   *  "Keep mine" funciona sempre. */
  conflicts: Array<{ eventId: string; heading: string; since: string; fileUnavailable?: FdxFileUnavailable; kind?: 'both' | 'reverted' }>;
  /** Conflitos com a decisão em andamento (UI desabilita os botões). */
  resolvingConflictIds: string[];
  /** O arquivo escolhido já está no cowork de OUTRA story: recusado
   *  (moveFdxCoworkHere o traz para cá). */
  sharedWith?: { storyId: string; fileName: string };
  /** O histórico do texto do app (journal), do mais novo ao mais antigo, sem
   *  o HTML: o que o motor sobrescreveu e dá para restaurar (restoreFdxJournalEntry). */
  journal: FdxJournalSummary[];
  /** A lista de saída (refreshFdxOutgoing) em números; ausente antes do 1º cálculo.
   *  `unsent` = cenas daqui fora do alcance do envio (FdxOutgoing.unsent);
   *  `needsSync` = algo parado espera uma rodada ("Sync now first"). */
  outgoing?: { ready: number; blocked: number; conflicts: number; blockedReason?: string; unsent?: number; needsSync?: boolean };
  /** O último envio ao arquivo (a linha "Sent N changes" e o Undo). */
  lastSend?: { sendId: string; at: string; scenes: number; sha256After: string; canUndo: boolean; visibleCopy?: string };
  /** Um envio, Undo ou restauração está em curso. */
  sending: boolean;
}

/** Por que a versão do arquivo de um conflito não está à mão: 'not-found' = o
 *  arquivo sumiu (reconexão sem ele, Undo); 'waiting' = ainda não houve uma
 *  leitura concluída nesta vinculação (a primeira rodada está rodando);
 *  'missing-scene' = uma cena do card sumiu do arquivo e espera Keep/Trash (a
 *  lane 1 não mexe no card até a decisão; com ela, a rodada seguinte atualiza
 *  o conflito); 'changed' = a leitura que o mapa descreve não é a que o
 *  conflito registrou (o arquivo mudou e a rodada dele não terminou) — a
 *  próxima rodada atualiza. */
export type FdxFileUnavailable = 'not-found' | 'waiting' | 'missing-scene' | 'changed';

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
/** A leitura das páginas do app (lane 1 em 3 vias) falhou: nada foi sobrescrito. */
export const COMPARE_FAILED_ERROR = 'Could not read the board\'s screenplay to compare; nothing was overwritten. Retrying shortly.';
/** Rodada que terminou com cards parados por falha (leitura das páginas do app,
 *  card que deu erro, a rodada inteira): re-roda a MESMA leitura nestes
 *  intervalos (o último se repete). Uma rodada limpa zera a contagem. */
export const RETRY_DELAYS_MS = [15 * 1000, 60 * 1000, 5 * 60 * 1000];
/** Uma série de re-tentativas que dura isto para de se re-agendar (um erro que
 *  se repete sempre, como extração sem créditos): o status e o erro ficam à
 *  vista; o próximo save do arquivo ou o Sync now começa uma série nova. */
export const RETRY_GIVE_UP_MS = 60 * 60 * 1000;
/** A re-tentativa venceu com a vez ocupada: espera isto e confere de novo. */
const RETRY_BUSY_MS = 2000;
/** Base de um card restaurado do histórico sem base conhecida e sem a versão
 *  do arquivo à mão: nunca é o hash de páginas, então a próxima rodada com
 *  texto do arquivo diferente do restaurado vira conflito (nunca sobrescreve). */
const RESTORED_BASE = 'restored';

let storyId: string | null = null;
let boundAuth: Auth | null = null;
let store: FdxSyncStore = emptyStore();
let active = false;
let lastPayload: FdxPayload | null = null;
/** A leitura do arquivo da última rodada CONCLUÍDA: a que o mapa descreve (o
 *  idx de cada registro aponta para ela). `lastPayload` pode ser mais nova. */
let lastRunPayload: FdxPayload | null = null;
/** A leitura da última rodada que COMEÇOU (concluída ou não). Com auto OFF,
 *  toda rodada roda uma leitura que o roteirista pediu, ou re-roda uma delas
 *  (ver followUpPayload). */
let lastRoundPayload: FdxPayload | null = null;
/** Cards no Trash que o mapa ainda segura, pela última rodada: ficam fora das
 *  contagens "on board", das decisões de cena sumida e dos conflitos. */
let trashedIds = new Set<string>();
/** O watch do shell que o motor ligou (FdxPayload.watchId da leitura inicial) e
 *  a última leitura aceita dele (seq). undefined = shell antigo, sem os campos. */
let watchId: number | undefined;
let lastSeq: number | undefined;
/** Geração das chamadas do motor que (re)ligam um watch no shell (open, watch,
 *  candidato, mover para cá). Uma resposta que volta com outra geração já foi
 *  trocada no shell (o último start vence) e é ignorada. */
let watchGen = 0;
/** Geração dos cliques que DESLIGAM o motor (stop, Undo). Uma reconexão
 *  (resumeFdxSync) ou um "Move it here" que ainda espera o shell ler o arquivo
 *  quando o roteirista clica fica velha: ao voltar, não liga o motor (o clique
 *  vence) e fecha o watch que o shell ligou depois do close do clique
 *  (closeStaleWatch). O diálogo de abrir não entra: o arquivo que o
 *  roteirista escolhe nele é o pedido mais novo. */
let releaseGen = 0;
/** O push mais novo que o motor ainda não pôde aceitar (inativo, ou de um watch
 *  que ele ainda não ligou: o diálogo do candidato aberto, um save durante a
 *  cópia fixa). activate o usa se for do MESMO watch da leitura inicial e mais
 *  novo que ela; o resto é descartado ali. */
let latestPush: FdxPayload | null = null;
/** Re-tentativa de uma rodada que ficou com cards parados (ver RETRY_DELAYS_MS). */
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
/** Quando a série de re-tentativas atual começou (ver RETRY_GIVE_UP_MS). */
let retrySince: number | undefined;
/** Geração do mapa de cada story. O Undo (undoFdxResync) a avança: uma rodada
 *  ou decisão que começou antes para antes da próxima escrita (card, job de
 *  IA, mapa) e nunca grava nem mescla no mapa restaurado. Trocar de story e
 *  voltar (A → B → A) não avança: a rodada da ida continua valendo. */
const storeEpochs = new Map<string, number>();
const epochOf = (sid: string): number => storeEpochs.get(sid) ?? 0;
/** Recusa do "um arquivo, uma story" (E5): o arquivo escolhido já está no
 *  cowork ligado de outra story. `via` = de onde veio a escolha (open ou o
 *  candidato da reconexão), para moveFdxCoworkHere seguir o mesmo caminho. */
let sharedWith: { storyId: string; fileName: string; payload: FdxPayload; via: 'open' | 'candidate' } | null = null;
/** Remaps do strip que chegaram com uma rodada em curso: a rodada troca o mapa
 *  inteiro no fim (store.scenes = nextScenes), então são reaplicados nele. */
let remapsDuringRun: Array<{ from: string[]; toId: string }> = [];
/** Pede uma rodada logo depois da atual (remap reaplicado). */
let rerunAfter = false;
/** Nome do arquivo que a reconexão não encontrou (ver resumeFdxSync). */
let fileMissing: string | undefined;
/** Arquivo escolhido na reconexão, à espera de confirmação: o shell já o
 *  observa, o motor ainda não sincroniza (chooseFdxCandidate). É da story em
 *  que foi escolhido: vincular outra o descarta. */
let candidate: { storyId: string; payload: FdxPayload; report: CandidateReport } | null = null;
/** Ponto de desfazer da última confirmação de arquivo novo (confirmFdxCandidate). */
interface UndoPoint {
  storyId: string;
  storeJson: string;
  fileName?: string;
  newFileName: string;
  at: string;
  /** Jobs de IA que rodadas desta story enfileiraram com o ponto vivo: são da
   *  sincronização que o Undo desfaz (a primeira rodada, a re-tentativa dela,
   *  o job do grupo seguinte de cenas novas…), pousados ou não. */
  jobIds: string[];
}
/** Um ponto por story, o da story em que nasceu: a janela de outra story não o
 *  mostra nem o usa, e ele continua lá quando o roteirista volta (ir a outra
 *  story e voltar não tira o Undo de um arquivo errado). */
const undoPoints = new Map<string, UndoPoint>();
/** Story cuja reconexão já foi tentada nesta vinculação — uma tentativa só. */
let resumeTriedFor: string | null = null;
let status: FdxSyncStatus = 'idle';
let lastError: string | undefined;
let lastSyncAt: string | undefined;
let lastChangeAt: string | undefined;
let dirty = false;
let running = false;
let pendingPayload: FdxPayload | null = null;
/** O payload guardado veio de um pedido MANUAL (Sync now, a rodada inicial de
 *  um arquivo): roda mesmo com auto OFF. */
let pendingManual = false;
let progress: { done: number; total: number } | undefined;
let lastRun: FdxRunSummary | undefined;
let offChanged: (() => void) | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let pollAttempt = 0;
const resolving = new Set<string>();
/** Conflitos (eventId) com a decisão do roteirista em andamento. */
const resolvingConflicts = new Set<string>();
/** Quem espera a vez do motor (ver takeTurn). */
const turnWaiters: Array<() => void> = [];
const listeners = new Set<() => void>();
/** A leitura que o debounce do modo auto vai rodar (para o eco de um envio
 *  poder soltá-lo quando é a MESMA leitura). */
let debouncePayload: FdxPayload | null = null;
/** A lista de saída da story vinculada (refreshFdxOutgoing) e os planos das
 *  cenas prontas — o que o roteirista revisou e o envio confere. */
let outgoingCache: { sid: string; outgoing: FdxOutgoing; plans: Record<string, FdxPlannedScene> } | null = null;
/** Geração dos cálculos da lista: um cálculo mais velho que volta depois não vence. */
let outgoingGen = 0;
/** Cenas que o dry run do shell recusou, por chave: ficam paradas com o motivo
 *  enquanto o plano (e a leitura de base) for o mesmo. */
const previewRefusals = new Map<string, { sig: string; reason: string }>();
/** Os planos que o roteirista revisou (o dry run da revisão, previewFdxSend):
 *  um recálculo da lista depois disso (um save do editor de roteiro) não os
 *  troca, e o envio confere contra ESTES — o que ele não viu não vai. */
let reviewedPlans: { sid: string; base: string; plans: Record<string, FdxPlannedScene> } | null = null;
/** Um envio, Undo ou restauração em curso. */
let sending = false;
/** Os títulos dos cards (da última rodada: listSceneTexts não os traz). */
let cardTitles = new Map<string, string>();
/** Os cards de evento vivos (fora do Trash) da última rodada: as cenas criadas
 *  aqui, sem cena no arquivo, saem deles (FdxOutgoing.unsent). */
let aliveEventIds = new Set<string>();
/** Uma página de roteiro aberta (uma por montagem): quem segura as escritas de
 *  página da story enquanto tem texto a gravar. `flush` = grava já o que ela
 *  segura (o save armado, um que falhou): o Sync now pede antes de rodar. */
export interface FdxScriptHolder { flush?: () => Promise<unknown> | void }
/** Stories cujo editor de roteiro tem texto digitado ainda não gravado (ou um
 *  save em voo), e as páginas que o têm: a rodada não grava páginas por cima
 *  (setFdxScriptPending). */
const scriptPending = new Map<string, Set<FdxScriptHolder>>();
const ANY_HOLDER: FdxScriptHolder = {};
/** Uma rodada segurou um card esperando o editor gravar: roda de novo quando ele gravar. */
let heldForScript = false;
/** Quando (ms) o motor gravou por último as páginas de cada card, por story
 *  (lane 1, "Use Final Draft's"): o editor de roteiro sabe se a região dele é
 *  de antes dessa escrita (fdxCoworkWroteSince). */
const coworkWrites = new Map<string, Map<string, number>>();
/** `ff-script-saved`: o editor de roteiro salvou páginas desta story. */
let scriptSavedTimer: ReturnType<typeof setTimeout> | null = null;
let scriptSavedListener: ((e: Event) => void) | null = null;
/** Quanto o motor espera depois de um `ff-script-saved` para recalcular a lista
 *  (os saves de uma digitação longa viram UM recálculo). */
export const SCRIPT_SAVED_THROTTLE_MS = 2500;

function emit(): void {
  for (const fn of listeners) { try { fn(); } catch { /* UI */ } }
}

// ---- A vez do motor ----------------------------------------------------------
// Uma rodada (runSync) e uma decisão de conflito (resolveFdxConflict) mexem no
// mesmo store e nas mesmas páginas: uma de cada vez. `running` é a vez; a
// decisão que chega com uma rodada em curso espera ela acabar e recebe a vez
// direto (sem uma rodada nova passar na frente). Um payload que chega no meio
// fica em pendingPayload e roda quando a vez fica livre, como sempre. O poll
// do job de IA não passa por aí: com a vez ocupada ele confere de novo daqui a
// pouco (schedulePoll) — guardado, com auto OFF, ele cairia fora.

/** Pega a vez: na hora se está livre, senão quando o dono atual a passar. */
function takeTurn(): Promise<void> {
  if (!running) { running = true; return Promise.resolve(); }
  return new Promise<void>((resolve) => { turnWaiters.push(resolve); });
}

/** Passa a vez: a quem espera (running segue true) ou libera e roda a rodada
 *  que ficou guardada (payload novo, ou o remap reaplicado). */
function endTurn(): void {
  const waiter = turnWaiters.shift();
  if (waiter) { waiter(); return; }
  running = false;
  const next = pendingPayload;
  const manual = pendingManual;
  pendingPayload = null;
  pendingManual = false;
  const forced = rerunAfter;
  rerunAfter = false;
  if (next && active && (store.auto || manual)) void runSync(next, manual ? { manual } : undefined);
  // Um remap reaplicado pede a rodada que ele mesmo teria rodado (as páginas
  // do sobrevivente), com auto ligado ou não.
  else if (forced && active) {
    const p = followUpPayload();
    if (p) void runSync(p);
  }
}

/**
 * A leitura de uma rodada que o roteirista não pediu agora (o poll do job de
 * IA, o pouso avisado pelo board, o remap reaplicado, a cena sumida decidida
 * num card com outras cenas). Com auto ligado, a mais nova. Com auto OFF, a da
 * última rodada que COMEÇOU (senão a da última concluída): nada do arquivo que
 * ele ainda não pediu — o save novo espera o Sync now ("File changed"). Nunca
 * uma leitura mais velha que a do último Sync now: um Sync now que gravou
 * cards e falhou depois (o job de IA recusado) deixa a base deles na leitura
 * dele, e re-rodar a de antes os regravaria com o texto velho. É a mesma
 * leitura que a re-tentativa dele roda. Só do arquivo da story (um re-apontar
 * no meio não roda a leitura do anterior).
 */
function followUpPayload(): FdxPayload | null {
  const p = store.auto ? lastPayload : lastRoundPayload ?? lastRunPayload;
  return p?.ok && normFdxPath(p.path) === normFdxPath(store.filePath) ? p : null;
}

export function subscribeFdxSync(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

const liveRecords = (): FdxSceneRecord[] => Object.values(store.scenes).filter((r) => !r.missingSince);

/** O heading da primeira cena (no arquivo) de um card, para a UI. */
function cardHeadingOf(eventId: string, st: FdxSyncStore = store): string {
  const recs = Object.values(st.scenes).filter((r) => r.eventId === eventId);
  const first = (recs.filter((r) => !r.missingSince).length ? recs.filter((r) => !r.missingSince) : recs)
    .sort((a, b) => (a.idx ?? Number.MAX_SAFE_INTEGER) - (b.idx ?? Number.MAX_SAFE_INTEGER))[0];
  if (!first) return eventId;
  return first.number ? `${first.number}. ${first.heading}` : first.heading;
}

export function getFdxSyncSnapshot(): FdxSyncSnapshot {
  // Cards no Trash não estão "on board" e não pedem decisão de cena sumida
  // (nem de conflito) até voltarem do Trash.
  const recs = Object.values(store.scenes).filter((r) => !trashedIds.has(r.eventId));
  const live = liveRecords().filter((r) => !trashedIds.has(r.eventId));
  const undoPoint = storyId ? undoPoints.get(storyId) : undefined;
  return {
    bound: !!storyId,
    storyId,
    active,
    filePath: store.filePath,
    fileName: store.fileName,
    ...(fileMissing ? { fileMissing } : {}),
    ...(candidate && candidate.storyId === storyId
      ? { candidate: { fileName: candidate.payload.fileName, path: candidate.payload.path, report: candidate.report } }
      : {}),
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
    conflicts: Object.entries(store.conflicts ?? {})
      .filter(([eventId]) => !trashedIds.has(eventId))
      .map(([eventId, c]) => {
        const why = conflictFileVersion(eventId, c).unavailable;
        return {
          eventId, heading: cardHeadingOf(eventId), since: c.since, ...(why ? { fileUnavailable: why } : {}), ...(c.kind ? { kind: c.kind } : {}),
        };
      }),
    resolvingConflictIds: [...resolvingConflicts],
    ...(sharedWith ? { sharedWith: { storyId: sharedWith.storyId, fileName: sharedWith.fileName } } : {}),
    journal: storyId ? journalSummaryFor(storyId) : [],
    ...(outgoingCache && outgoingCache.sid === storyId
      ? {
        outgoing: {
          ready: outgoingCache.outgoing.ready, blocked: outgoingCache.outgoing.blocked, conflicts: outgoingCache.outgoing.conflicts,
          ...(outgoingCache.outgoing.blockedReason ? { blockedReason: outgoingCache.outgoing.blockedReason } : {}),
          ...(outgoingCache.outgoing.unsent ? { unsent: outgoingCache.outgoing.unsent } : {}),
          ...(outgoingNeedsSync(outgoingCache.outgoing) ? { needsSync: true } : {}),
        },
      }
      : {}),
    ...(store.lastSend
      ? {
        lastSend: {
          sendId: store.lastSend.sendId, at: store.lastSend.at, scenes: store.lastSend.scenes, sha256After: store.lastSend.sha256After,
          canUndo: canUndoLastSend(),
          ...(store.lastSend.visibleCopy ? { visibleCopy: store.lastSend.visibleCopy } : {}),
        },
      }
      : {}),
    sending,
  };
}

/** Vincula o motor à story do corkboard aberto. Trocar de story com um watch
 *  ativo encerra o watch anterior (uma fonte, um board). */
export function bindFdxSync(nextStoryId: string, auth: Auth | null): void {
  if (storyId !== nextStoryId) {
    // Trocar de story solta o watcher mas NÃO é um stop: a story que saiu
    // continua `connected` e reconecta quando voltar. O candidato é da story
    // que saiu e some com ela (o shell observa o arquivo dele). O ponto de
    // desfazer fica, guardado por story (undoPoints): a janela da outra não o
    // mostra nem o usa, e ao voltar o Undo do arquivo errado ainda está lá.
    if (active || candidate) void releaseWatcher();
    candidate = null;
    clearPoll();
    clearRetry();
    resetRetrySeries();
    latestPush = null;
    storyId = nextStoryId;
    store = loadStore(nextStoryId);
    lastPayload = null;
    lastRunPayload = null;
    lastRoundPayload = null;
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
    sharedWith = null;
    watchId = undefined;
    lastSeq = undefined;
    resumeTriedFor = null; // story nova nesta vinculação: pode tentar reconectar
    clearOutgoing();
    cardTitles = new Map();
    aliveEventIds = new Set();
    heldForScript = false;
  }
  if (auth) boundAuth = auth;
  ensureScriptSavedListener();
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

/** Escuta o `ff-script-saved` do editor de roteiro: um save de páginas da story
 *  vinculada recalcula a lista de saída, no máximo um recálculo a cada
 *  SCRIPT_SAVED_THROTTLE_MS (os saves seguintes no intervalo entram nele). */
function ensureScriptSavedListener(): void {
  if (scriptSavedListener) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  scriptSavedListener = (e: Event): void => {
    const sid = (e as CustomEvent<{ storyId?: string }>).detail?.storyId;
    if (!sid || sid !== storyId || !active) return;
    if (scriptSavedTimer) return;
    scriptSavedTimer = setTimeout(() => {
      scriptSavedTimer = null;
      if (storyId === sid && active) void refreshFdxOutgoing();
    }, SCRIPT_SAVED_THROTTLE_MS);
  };
  window.addEventListener('ff-script-saved', scriptSavedListener);
}

// ---- O editor de roteiro e as páginas que o motor escreve ------------------------
// Sem a trava, o editor de roteiro e o motor escrevem as mesmas páginas, e
// nenhum dos dois saves confere versão no servidor. Duas regras: (1) com texto
// digitado ainda sem gravar no editor, a rodada não grava páginas por cima
// (segura o card; roda de novo quando o editor grava) — o texto dele chega
// primeiro e a 3 vias decide com ele; (2) se o editor gravar uma região que é
// de ANTES de uma escrita do motor (a rodada gravou enquanto ele estava
// parado e ele voltou a digitar antes de a página recarregar), a base do card
// volta à da região dele: a próxima rodada vê "mudou aqui E no arquivo" e
// vira conflito — nem o texto dele nem o do Final Draft some em silêncio.

/** Registra que o motor acabou de gravar as páginas de um card. */
function noteCoworkWrite(sid: string, eventId: string): void {
  let m = coworkWrites.get(sid);
  if (!m) { m = new Map(); coworkWrites.set(sid, m); }
  m.set(eventId, Date.now());
}

/** O motor gravou as páginas deste card a partir de `sinceMs` (o instante em que
 *  a região do editor foi lida ou gravada por último)? */
export function fdxCoworkWroteSince(sid: string, eventId: string, sinceMs: number): boolean {
  const at = coworkWrites.get(sid)?.get(eventId);
  return at !== undefined && at >= sinceMs;
}

/**
 * O editor de roteiro da story diz se tem texto digitado ainda não gravado (ou
 * um save em voo). Com ele, a rodada segura as escritas de página; quando ele
 * grava (false), a rodada que segurou roda de novo sobre a mesma leitura.
 * `holder` = a página que diz: cada uma solta só a própria espera (a que saiu e
 * ainda grava o último save não solta a da que abriu depois, nem o contrário).
 */
export function setFdxScriptPending(sid: string, pending: boolean, holder: FdxScriptHolder = ANY_HOLDER): void {
  const holders = scriptPending.get(sid);
  if (pending) {
    if (holders) holders.add(holder);
    else scriptPending.set(sid, new Set([holder]));
    return;
  }
  if (!holders?.delete(holder) || holders.size) return;
  scriptPending.delete(sid);
  if (!heldForScript || storyId !== sid || !active) return;
  heldForScript = false;
  const p = followUpPayload();
  if (p) void runSync(p, { manual: true });
}

/** A base de um card cujas páginas estavam VAZIAS quando o editor de roteiro as
 *  leu (cena esvaziada aqui, cena ainda não escrita). Nenhum hash de páginas é
 *  igual a ela: o editor gravando por cima de uma escrita do motor nessa região
 *  vira conflito (app ≠ base ≠ arquivo) em vez de um 'skip' silencioso. */
const EMPTY_PAGES_BASE = 'empty';

/**
 * O editor de roteiro gravou por cima de páginas que o motor escreveu depois
 * de a região dele ser lida (fdxCoworkWroteSince): `baseHtml` = a região como
 * o editor a tinha lido ('' = vazia: EMPTY_PAGES_BASE). A base do card volta a
 * ela (é dela que o texto gravado saiu) e a mesma leitura roda de novo: o
 * arquivo mudou e o app também → conflito, com as duas versões à mão.
 */
export async function rebaseFdxCardToScript(sid: string, eventId: string, baseHtml: string): Promise<void> {
  const hash = appPagesHash(baseHtml) ?? EMPTY_PAGES_BASE;
  if (storyId !== sid || !active) return;
  const st = store;
  await takeTurn();
  let rerun = false;
  try {
    const state = st.events[eventId];
    if (storyId !== sid || store !== st || !active || !state || state.savedHash === hash) return;
    if (!Object.values(st.scenes).some((r) => r.eventId === eventId && !r.missingSince)) return;
    const next: FdxEventState = { ...state, savedHash: hash };
    delete next.attemptedHash;
    st.events[eventId] = next;
    persistStore(sid, st);
    rerun = true;
  } finally {
    endTurn();
  }
  if (rerun && storyId === sid && active) {
    const p = followUpPayload();
    if (p) await runSync(p, { manual: true });
  }
}

/** A lista de saída sai de cena (parar, Undo do arquivo, trocar de story). */
function clearOutgoing(): void {
  outgoingCache = null;
  outgoingGen++;
  previewRefusals.clear();
  reviewedPlans = null;
  if (scriptSavedTimer) { clearTimeout(scriptSavedTimer); scriptSavedTimer = null; }
}

function clearPoll(): void {
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  pollAttempt = 0;
}

/** Agenda a próxima checagem do job de IA (re-roda a rodada, que adota o que
 *  pousou), na leitura de followUpPayload. Vez ocupada (uma decisão de
 *  conflito, um Restore, outra rodada): confere de novo daqui a pouco — virar
 *  um payload guardado o perderia com auto OFF. Só uma rodada que chega ao job
 *  re-arma o poll: uma que falha antes (servidor fora) fica com a série de
 *  re-tentativas, que desiste depois de RETRY_GIVE_UP_MS. */
function schedulePoll(): void {
  if (!active || !store.pending) return;
  if (pollTimer) return;
  const delay = pollAttempt === 0 ? POLL_FIRST_MS : pollAttempt < 5 ? POLL_EARLY_MS : POLL_LATE_MS;
  const fire = (): void => {
    pollTimer = null;
    if (!active || !store.pending) return;
    if (running) { pollTimer = setTimeout(fire, RETRY_BUSY_MS); return; }
    pollAttempt++;
    const p = followUpPayload();
    if (p) void runSync(p);
  };
  pollTimer = setTimeout(fire, delay);
}

function clearRetry(): void {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
}

/** Zera a série de re-tentativas: a próxima falha começa do primeiro intervalo
 *  e tem a sua hora inteira (RETRY_GIVE_UP_MS). */
function resetRetrySeries(): void {
  retryAttempt = 0;
  retrySince = undefined;
}

/** Agenda a re-tentativa de uma rodada que deixou cards parados: re-roda a
 *  MESMA leitura (nunca uma mais nova — com auto OFF, nada do arquivo que o
 *  roteirista ainda não pediu), com auto ligado ou não: é o fim de uma rodada
 *  que já rodou. Vez ocupada: espera; a rodada em curso re-agenda (ou limpa)
 *  no fim dela. Uma série que já dura RETRY_GIVE_UP_MS não se re-agenda mais:
 *  o erro fica à vista até o próximo save do arquivo ou o Sync now. */
function scheduleRetry(payload: FdxPayload): void {
  clearRetry();
  const nowMs = Date.now();
  if (retrySince === undefined) retrySince = nowMs;
  else if (nowMs - retrySince >= RETRY_GIVE_UP_MS) {
    console.warn('[fdx-sync] automatic retries stopped after an hour; the next file save or Sync now tries again');
    return;
  }
  const sid = storyId;
  const delay = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
  retryAttempt++;
  const fire = (): void => {
    retryTimer = null;
    if (!active || storyId !== sid || !payload.ok) return;
    if (running) { retryTimer = setTimeout(fire, RETRY_BUSY_MS); return; }
    void runSync(payload);
  };
  retryTimer = setTimeout(fire, delay);
}

/** Um push do shell é DESTE cowork? O arquivo tem de ser o da story (barras e
 *  caixa de caminho Windows não contam), do watch que o motor ligou e mais
 *  novo que a última leitura aceita dele. watchId/seq só contam quando os dois
 *  lados os têm (shells antigos não mandam). Sem isto um push atrasado do
 *  arquivo anterior (ou de um watch já trocado) rodava contra o mapa desta story.
 *  O shell tem UM watch e os ids só sobem: um id MAIOR do mesmo arquivo é o
 *  watch vivo (o motor ligou numa leitura de um watch que já tinha sido
 *  trocado) e passa a ser o do motor — rejeitar seria ficar surdo até reabrir. */
function acceptsPayload(payload: FdxPayload): boolean {
  if (normFdxPath(payload.path) !== normFdxPath(store.filePath)) return false;
  if (watchId !== undefined && payload.watchId !== undefined) {
    if (payload.watchId < watchId) return false;
    if (payload.watchId > watchId) {
      console.info('[fdx-sync] following the shell\'s newer watch of this file', { from: watchId, to: payload.watchId });
      watchId = payload.watchId;
      lastSeq = undefined;
    }
  }
  if (lastSeq !== undefined && payload.seq !== undefined && payload.seq <= lastSeq) return false;
  return true;
}

/** `a` é um push mais novo que `b` (watch maior; no mesmo watch, seq maior)? */
const newerPush = (a: FdxPayload, b: FdxPayload | null): boolean =>
  !b || (a.watchId ?? -1) > (b.watchId ?? -1) || ((a.watchId ?? -1) === (b.watchId ?? -1) && (a.seq ?? -1) > (b.seq ?? -1));

function handleChanged(payload: FdxPayload): void {
  if (!active || !acceptsPayload(payload)) {
    // Não descarta de vez: pode ser um save do watch que o motor está prestes a
    // ligar (activate confere). O mais novo fica.
    if (newerPush(payload, latestPush)) latestPush = payload;
    if (active) console.info('[fdx-sync] ignored a file read that is not this cowork\'s', { path: payload.path, watchId: payload.watchId, seq: payload.seq });
    return;
  }
  if (payload.seq !== undefined) lastSeq = payload.seq;
  lastPayload = payload;
  lastChangeAt = payload.updatedAt;
  if (!payload.ok) {
    // mid-write / parse falhou: o próximo save do FD reenvia. Não é erro de sync.
    lastError = payload.error || 'could not read the file';
    emit();
    return;
  }
  lastError = undefined;
  const self = isSelfRead(payload);
  // Uma leitura que não é do próprio app, com outros bytes que os do último
  // envio: o Undo dele sai (o Final Draft, ou outro programa, mexeu no arquivo).
  noteForeignRead(payload);
  // A releitura de uma escrita do app com os MESMOS bytes que a última rodada já
  // rodou (o eco já foi processado): nada mudou, nada a rodar.
  if (payload.origin === 'self' && !store.expectedEcho && !dirty && !!payload.meta?.sha256
    && payload.meta.sha256 === lastRunPayload?.meta?.sha256) {
    emit();
    return;
  }
  dirty = true;
  resetRetrySeries(); // um save novo do arquivo começa uma série nova de re-tentativas
  if (self && store.expectedEcho) {
    // O eco de um envio/restauração roda na hora, com auto ligado ou não (se a
    // vez estiver ocupada — o próprio envio —, fica guardado como manual).
    clearDebounce();
    void runSync(payload, { manual: true });
  } else if (store.auto) {
    clearDebounce();
    debouncePayload = payload;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      debouncePayload = null;
      void runSync(payload);
    }, autoDebounceFor(payload));
  }
  emit();
}

function clearDebounce(): void {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  debouncePayload = null;
}

/** A leitura é a releitura de uma escrita do próprio app (envio, Undo,
 *  restauração): marcada pelo shell, ou com os bytes que o envio em aberto gravou. */
function isSelfRead(p: FdxPayload): boolean {
  if (p.origin === 'self') return true;
  const after = store.expectedEcho?.sha256After;
  return !!after && p.meta?.sha256 === after;
}

/**
 * Uma releitura marcada 'self' SEM eco em aberto e com bytes que a última
 * rodada concluída não leu. O shell marca 'self' os bytes que o app gravou; o
 * eco esperado sai quando a escrita é processada (o eco roda) ou recusada. Uma
 * escrita que o shell desfez (verify-failed: gravou, a releitura não conferiu,
 * os bytes de antes voltaram) deixa para trás, na fila do watcher, a leitura dos
 * bytes gravados — que nunca foram o arquivo de verdade.
 */
function isUndoneAppWrite(p: FdxPayload): boolean {
  if (p.origin !== 'self' || store.expectedEcho) return false;
  const sha = p.meta?.sha256;
  return !!sha && sha !== lastRunPayload?.meta?.sha256;
}

/** As duas são a MESMA leitura do shell (mesmo watch e seq; sem eles, mesmos bytes). */
function sameRead(a: FdxPayload | null | undefined, b: FdxPayload | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.watchId !== undefined && b.watchId !== undefined && a.seq !== undefined && b.seq !== undefined) {
    return a.watchId === b.watchId && a.seq === b.seq;
  }
  return !!a.meta?.sha256 && a.meta.sha256 === b.meta?.sha256 && normFdxPath(a.path) === normFdxPath(b.path);
}

/** Abre o seletor de .fdx, começa a observar e faz a rodada inicial (bootstrap:
 *  todas as cenas são novas → um braindump com o roteiro inteiro, como o import
 *  um-shot). Retorna false se o usuário cancelou, não há story vinculada ou o
 *  arquivo já está no cowork de outra story (sharedWith). */
export async function openFdxSync(): Promise<boolean> {
  if (!storyId) return false;
  const sid = storyId;
  sharedWith = null;
  const gen = ++watchGen;
  ensureSubscribed(); // um save logo depois do open já chega (latestPush)
  const payload = await openFdx();
  if (!payload) return false;
  if (gen !== watchGen || sid !== storyId) return false; // outro watch passou na frente
  if (await refuseIfShared(payload, 'open')) return false;
  await activate(payload);
  return true;
}

// ---- Um arquivo, uma story -----------------------------------------------------
// Duas stories com o cowork ligado no MESMO arquivo brigariam por ele: cada uma
// com o seu mapa, a sua base e (com o "Send to Final Draft") a sua escrita. Começar
// o cowork com um arquivo que outra story tem como o dela (store `connected`) é
// recusado; moveFdxCoworkHere desliga o de lá e liga aqui.

export const SHARED_FILE_ERROR = 'This file is already coworking with another story. Stop it there, or move it here.';

/** Stories (menos `exceptStoryId`) cujo store tem o cowork ligado neste arquivo. */
function storiesCoworkingWith(path: string, exceptStoryId: string): Array<{ storyId: string; fileName: string }> {
  const want = normFdxPath(path);
  const out: Array<{ storyId: string; fileName: string }> = [];
  if (!want) return out;
  try {
    const prefix = storeKeyFor('');
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix)) keys.push(k);
    }
    for (const k of keys) {
      const sid = k.slice(prefix.length);
      if (!sid || sid === exceptStoryId) continue;
      const st = loadStore(sid);
      if (st.connected && st.filePath && normFdxPath(st.filePath) === want) {
        out.push({ storyId: sid, fileName: st.fileName ?? st.filePath.split(/[\\/]/).pop() ?? st.filePath });
      }
    }
  } catch { /* storage indisponível: sem como saber, segue */ }
  return out;
}

/** O arquivo escolhido já está no cowork de outra story? Recusa: solta o
 *  watcher (o shell passou a observá-lo no open), não roda rodada e expõe
 *  `sharedWith`. Se esta story estava sincronizando, o open trocou o watch do
 *  shell: o motor volta a observar o arquivo DELA (resumeFdxSync) — outro
 *  arquivo ou o mesmo (duas stories ligadas nele desde antes desta versão):
 *  a recusa nunca desliga o cowork que já estava rodando aqui. */
async function refuseIfShared(payload: FdxPayload, via: 'open' | 'candidate'): Promise<boolean> {
  const sid = storyId;
  if (!sid) return false;
  const other = storiesCoworkingWith(payload.path, sid)[0];
  if (!other) return false;
  const wasActive = active;
  await releaseWatcher();
  sharedWith = { ...other, payload, via };
  lastError = SHARED_FILE_ERROR;
  console.info('[fdx-sync] refused a file that another story is coworking with', { storyId: other.storyId, path: payload.path });
  emit();
  if (wasActive && store.connected && store.filePath) {
    resumeTriedFor = sid;
    void resumeFdxSync(false); // a recusa já está no ar: a reconexão não pergunta de novo
  }
  return true;
}

/** O roteirista desistiu de trazer o arquivo (a recusa some). */
export function dismissFdxSharedWith(): void {
  if (!sharedWith) return;
  sharedWith = null;
  if (lastError === SHARED_FILE_ERROR) lastError = undefined;
  emit();
}

/**
 * "Move it here": o cowork da(s) outra(s) story(s) neste arquivo desliga (como
 * um stop lá: `connected` false; o board de lá mantém tudo o que já
 * sincronizou) e o daqui começa com o MESMO arquivo, sem segundo diálogo. O
 * watcher foi solto na recusa, então o shell volta a observar o caminho já
 * escolhido (watchFdx) e a rodada usa essa leitura — é dela o watchId dos
 * pushes que vão chegar. Vindo do candidato da reconexão, guarda o ponto de
 * desfazer como confirmFdxCandidate.
 */
export async function moveFdxCoworkHere(): Promise<boolean> {
  const s = sharedWith;
  const sid = storyId;
  if (!s || !sid) return false;
  sharedWith = null;
  for (const o of storiesCoworkingWith(s.payload.path, sid)) {
    const st = loadStore(o.storyId);
    st.connected = false;
    persistStore(o.storyId, st);
  }
  lastError = undefined;
  emit();
  const gen = ++watchGen;
  const rel = releaseGen;
  ensureSubscribed();
  const payload = await watchFdx(s.payload.path);
  if (rel !== releaseGen) { await closeStaleWatch(gen); return false; } // stop/Undo no meio: o clique vence
  if (gen !== watchGen || sid !== storyId) return false;
  if (!payload) {
    lastError = `${s.payload.fileName} isn't where it was anymore. Choose it again.`;
    emit();
    return false;
  }
  if (s.via === 'candidate') await startConfirmed(payload);
  else await activate(payload);
  return true;
}

/** Liga o motor ao snapshot inicial do watcher (open ou reconexão), grava o
 *  arquivo como o da story (`connected`) e roda a primeira rodada. */
async function activate(initial: FdxPayload): Promise<void> {
  ensureSubscribed();
  // Re-apontar: um debounce ou um payload guardado do arquivo anterior não
  // roda contra este. O watch novo é o desta leitura (watchId/seq).
  clearDebounce();
  pendingPayload = null;
  pendingManual = false;
  clearRetry();
  resetRetrySeries();
  // Um save que o shell mandou ANTES de o motor ligar neste watch (o diálogo
  // do candidato aberto, a cópia fixa): a rodada inicial já roda nele.
  const early = latestPush;
  latestPush = null;
  const payload = early && early.ok && early.watchId !== undefined && early.watchId === initial.watchId
    && (early.seq ?? -1) > (initial.seq ?? -1) && normFdxPath(early.path) === normFdxPath(initial.path)
    ? early
    : initial;
  watchId = payload.watchId;
  lastSeq = payload.seq;
  active = true;
  fileMissing = undefined;
  store.filePath = payload.path;
  store.fileName = payload.fileName;
  store.connected = true;
  if (storyId) persistStore(storyId, store);
  lastPayload = payload;
  lastChangeAt = payload.updatedAt;
  lastError = payload.ok ? undefined : (payload.error || 'could not read the file');
  noteForeignRead(payload); // reaberto com outros bytes que os do último envio: sem Undo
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
 * isso uma resposta tardia (de uma story que já saiu de cena, ou de um watch
 * que outra chamada do motor já trocou: watchGen) é só ignorada.
 * `checkShared`: outra story também ligada neste arquivo (de antes desta
 * versão, que não recusava) — reconecta, mas expõe `sharedWith` para o
 * roteirista escolher (Move it here / Cancel) em vez de seguir em silêncio.
 * Um stop ou Undo clicado enquanto o shell ainda lê o arquivo (o Undo de um
 * arquivo errado fica na tela durante a reconexão) vence: a leitura que volta
 * depois não liga o motor (releaseGen).
 */
export async function resumeFdxSync(checkShared = true): Promise<'resumed' | 'missing' | 'none'> {
  const sid = storyId;
  if (!sid || active || !store.connected || !store.filePath) return 'none';
  const gen = ++watchGen;
  const rel = releaseGen;
  ensureSubscribed();
  const payload = await watchFdx(store.filePath);
  if (rel !== releaseGen) { await closeStaleWatch(gen); return 'none'; }
  if (gen !== watchGen || sid !== storyId || active) return 'none';
  if (!payload) {
    fileMissing = store.fileName ?? store.filePath;
    emit();
    return 'missing';
  }
  if (checkShared && !sharedWith) {
    const other = storiesCoworkingWith(payload.path, sid)[0];
    if (other) {
      console.info('[fdx-sync] reconnected a file that another story is also coworking with', { storyId: other.storyId, path: payload.path });
      sharedWith = { ...other, payload, via: 'open' };
    }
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
  // Vez ocupada: o poll (que espera a vez) faz a rodada — guardada, com auto
  // OFF, ela cairia fora.
  const p = active && !running ? followUpPayload() : null;
  if (p) void runSync(p);
  else schedulePoll();
}

/** Solta o watcher e os timers sem mexer na intenção do roteirista (`connected`
 *  fica): trocar de story, testes. */
async function releaseWatcher(): Promise<void> {
  clearDebounce();
  clearPoll();
  clearRetry();
  active = false;
  pendingPayload = null;
  pendingManual = false;
  watchId = undefined;
  lastSeq = undefined;
  latestPush = null;
  try { await closeFdx(); } catch { /* best-effort */ }
}

/** Uma reconexão ou um "Move it here" voltou do shell depois de um stop/Undo
 *  (releaseGen): o FDX_WATCH espera o stat antes de ligar o watch, então o
 *  close do clique pode ter chegado ANTES e o watch ligado depois ficaria
 *  órfão. Fecha — a menos que uma chamada mais nova (watchGen) já tenha ligado
 *  outro watch, que é o que vale no shell agora. */
async function closeStaleWatch(gen: number): Promise<void> {
  if (gen !== watchGen) return;
  latestPush = null;
  try { await closeFdx(); } catch { /* best-effort */ }
}

/** Stop EXPLÍCITO do roteirista: solta o watcher E desliga a reconexão. O
 *  board mantém tudo o que já sincronizou; o mapa fica para um open futuro.
 *  Vence uma reconexão ou um "Move it here" ainda em voo (releaseGen). */
export async function stopFdxSync(): Promise<void> {
  releaseGen++;
  store.connected = false;
  fileMissing = undefined;
  candidate = null;
  if (storyId) undoPoints.delete(storyId); // o de outra story fica com ela
  sharedWith = null;
  if (storyId) persistStore(storyId, store);
  clearOutgoing();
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

// ---- O roteiro do app durante o cowork ---------------------------------------
// Fase 1 do "Send to Final Draft": não há mais trava. O roteiro do app é
// editável e segue o board (a ordem dos cards); o que ele tem de diferente do
// arquivo vira a lista de saída (computeOutgoing) e vai ao arquivo pelo envio.

/** As páginas de um card montadas direto da leitura do arquivo que o mapa
 *  descreve (a da última rodada concluída), sem passar pelo servidor: o arquivo
 *  mesmo quando o servidor ficou para trás (card no Trash, que o motor não
 *  grava; card recém-restaurado). null quando o motor não está vinculado à
 *  story, não houve rodada, ou alguma cena do card não é achada (nunca páginas
 *  com cenas faltando). */
export function fdxFilePagesFor(sid: string, eventId: string): string | null {
  if (storyId !== sid) return null;
  return filePagesOf(eventId)?.html ?? null;
}

/** A versão do arquivo de um conflito: as páginas da leitura que o mapa
 *  descreve, quando são as que o conflito registrou (fileHash); senão o motivo
 *  (FdxFileUnavailable) e nenhuma página. */
function conflictFileVersion(eventId: string, c: FdxConflict): { pages: ScenePages | null; unavailable?: FdxFileUnavailable } {
  const pages = filePagesOf(eventId);
  if (pages && pages.hash === c.fileHash) return { pages };
  if (fileMissing) return { pages: null, unavailable: 'not-found' };
  if (!lastRunPayload?.ok) return { pages: null, unavailable: 'waiting' };
  // Cena do card sumida sem decisão: a lane 1 não toca no card (nem no
  // conflito) até o Keep/Trash — "a próxima sync atualiza" seria falso.
  if (Object.values(store.scenes).some((r) => r.eventId === eventId && r.missingSince && !r.decision)) {
    return { pages: null, unavailable: 'missing-scene' };
  }
  return { pages: null, unavailable: 'changed' };
}

const FILE_UNAVAILABLE_ERROR: Record<FdxFileUnavailable, string> = {
  'not-found': 'the file was not found, so its version of this scene is not available. Choose the file again, or keep yours',
  waiting: 'the file has not been read yet. Try again when the first sync finishes',
  'missing-scene': 'a scene of this card is missing from the file. Decide Keep or Trash for it first; then the file\'s version is available',
  changed: 'the file changed since this was flagged. The next sync refreshes it',
};

/** As cenas do arquivo que compõem um card segundo a leitura da última rodada
 *  concluída (a que o mapa descreve), na ordem do arquivo, com os registros
 *  delas. null sem leitura, sem cena viva ou com alguma cena não achada. */
function cardFileScenes(eventId: string): { recs: FdxSceneRecord[]; scenes: FdxScene[] } | null {
  if (!lastRunPayload?.ok) return null;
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
  return { recs, scenes };
}

/** As páginas de um card segundo a leitura da última rodada concluída (ver
 *  fdxFilePagesFor): o "arquivo" de uma decisão de conflito. */
function filePagesOf(eventId: string): ScenePages | null {
  const c = cardFileScenes(eventId);
  return c ? scenesToPages(eventId, c.scenes) : null;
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
  const sid = storyId;
  const gen = ++watchGen;
  // Os saves do arquivo enquanto o relatório está na tela já chegam (latestPush):
  // a confirmação roda no mais novo, não no texto de quando foi escolhido.
  ensureSubscribed();
  const payload = await openFdx();
  if (!payload) return null;
  if (gen !== watchGen || sid !== storyId) return null;
  if (!payload.ok) {
    lastError = payload.error || 'could not read the file';
    try { await closeFdx(); } catch { /* best-effort */ }
    emit();
    return null;
  }
  candidate = { storyId: sid, payload, report: compareWithStore(store, payload.scenes) };
  lastError = undefined;
  emit();
  return candidate.report;
}

/** O roteirista desistiu do candidato: o shell para de observá-lo. */
export async function discardFdxCandidate(): Promise<void> {
  if (!candidate) return;
  candidate = null;
  latestPush = null;
  try { await closeFdx(); } catch { /* best-effort */ }
  emit();
}

/**
 * Passo 2: confirmar o candidato. Guarda um ponto de desfazer (o store como
 * estava + o arquivo anterior), liga o motor nele e roda a primeira rodada;
 * todo job de IA que uma rodada desta story enfileirar com o ponto vivo fica
 * nele para o Trash dos cards (undoFdxResync).
 */
export async function confirmFdxCandidate(): Promise<boolean> {
  if (!candidate || !storyId || candidate.storyId !== storyId) return false;
  const { payload } = candidate;
  candidate = null;
  sharedWith = null;
  if (await refuseIfShared(payload, 'candidate')) return false;
  await startConfirmed(payload);
  return true;
}

/** Liga o motor no arquivo confirmado guardando o ponto de desfazer. Os jobs de
 *  IA que as rodadas desta story enfileirarem daqui em diante entram no ponto
 *  (runSync); um job que já estava pendente antes da confirmação não é desta
 *  sincronização e fica de fora. */
async function startConfirmed(payload: FdxPayload): Promise<void> {
  const sid = storyId;
  if (!sid) return;
  undoPoints.set(sid, {
    storyId: sid, storeJson: JSON.stringify(store), fileName: store.fileName, newFileName: payload.fileName, at: new Date().toISOString(), jobIds: [],
  });
  await activate(payload);
  emit();
}

/**
 * Desfazer a confirmação: para de observar o arquivo, restaura o mapa e o
 * arquivo anteriores, descarta o job pendente que a rodada criou e marca esse
 * job como DESFEITO (os cards que ele mintar vão para o Trash ao pousar; os
 * que já pousaram vão agora). Texto que a rodada salvou em cards existentes
 * NÃO volta por aqui: ele continua no servidor, então a base (savedHash) de
 * cada card que a rodada regravou passa a ser o que ela gravou — a próxima
 * sync com o arquivo certo vê app === base e aplica o arquivo normalmente
 * (com a base antiga, cada card desses virava um falso "mudou aqui e no
 * arquivo"). Volta ao estado "arquivo não encontrado".
 *
 * O Undo VENCE a rodada em curso (a primeira rodada do arquivo errado pode
 * levar minutos): ele não a espera — avança a geração do mapa (storeEpochs), e
 * a rodada para antes da próxima escrita, sem gravar nem mesclar no mapa
 * restaurado. Um save dela em voo fica como tentativa (attemptedHash: o
 * servidor pode ter gravado); um job de IA que ela enfileirou entra nos
 * disownedJobs (aqui, se já está no mapa desfeito; senão a própria rodada o
 * marca quando o enqueue volta). Vence também a reconexão que ainda lê o
 * arquivo desfeito (ida a outra story e volta, com o Undo na tela): ela não
 * liga o motor quando a leitura voltar (releaseGen).
 *
 * Jobs descartados: TODO job que uma rodada desta story enfileirou com o ponto
 * vivo (UndoPoint.jobIds — a primeira rodada, a re-tentativa dela, o grupo
 * seguinte de cenas novas, uma rodada que esperou a vez), o pendente do mapa
 * desfeito, e os que um Undo anterior já tinha descartado (o ponto deste foi
 * guardado antes de eles entrarem no mapa). Os cards que já pousaram vão para
 * o Trash agora, mesmo os adotados.
 *
 * Keep de uma cena que só faltava no arquivo desfeito limpou as páginas do
 * card no servidor: a base antiga não vale mais (o servidor não a tem), então
 * o card volta SEM base e a próxima rodada com o arquivo certo grava as páginas
 * dele de novo (sem base: texto daqui no card vai antes para o histórico).
 */
export async function undoFdxResync(): Promise<void> {
  const sid = storyId;
  const u = sid ? undoPoints.get(sid) : undefined;
  if (!u || !sid) return;
  undoPoints.delete(sid);
  storeEpochs.set(sid, epochOf(sid) + 1); // a rodada/decisão em curso no mapa desfeito para aqui
  releaseGen++; // a reconexão em voo (ida a outra story e volta) não religa o arquivo desfeito
  const undone = store; // o mapa com o que a rodada desfeita deixou
  const released = releaseWatcher(); // a parte síncrona já desliga o motor e os timers
  const restored = migrateStore(JSON.parse(u.storeJson)) ?? emptyStore();
  const at = new Date().toISOString();
  const disown = (id: string, when: string): void => {
    if (!(restored.disownedJobs ?? []).some((j) => j.id === id)) restored.disownedJobs = [...(restored.disownedJobs ?? []), { id, at: when }];
  };
  for (const id of u.jobIds) disown(id, at);
  if (undone.pending && undone.pending.braindumpId !== restored.pending?.braindumpId) disown(undone.pending.braindumpId, at);
  for (const j of undone.disownedJobs ?? []) disown(j.id, j.at);
  const ids = new Set([...Object.keys(restored.events), ...Object.values(restored.scenes).map((r) => r.eventId)]);
  for (const id of ids) {
    const cur = undone.events[id];
    if (!cur) continue;
    const ev = restored.events[id] ?? {};
    if (!cur.savedHash && ev.savedHash) {
      // Keep limpou o card (events = {}): sem base, a próxima rodada regrava.
      restored.events[id] = cur.attemptedHash ? { attemptedHash: cur.attemptedHash } : {};
      continue;
    }
    const next: FdxEventState = { ...ev };
    if (cur.savedHash && cur.savedHash !== ev.savedHash) {
      next.savedHash = cur.savedHash;
      if (cur.extractedHash) next.extractedHash = cur.extractedHash; else delete next.extractedHash;
      if (cur.attemptedHash) next.attemptedHash = cur.attemptedHash; else delete next.attemptedHash;
    } else if (cur.attemptedHash && cur.attemptedHash !== ev.savedHash && cur.attemptedHash !== ev.attemptedHash) {
      next.attemptedHash = cur.attemptedHash; // save em voo quando o Undo chegou
    } else {
      continue;
    }
    restored.events[id] = next;
  }
  store = restored;
  persistStore(sid, store);
  lastPayload = null; lastSyncAt = undefined; lastRun = undefined; dirty = false; status = 'idle'; lastError = undefined;
  lastRunPayload = null; lastRoundPayload = null; trashedIds = new Set(); progress = undefined;
  fileMissing = store.fileName ?? store.filePath;
  clearOutgoing();
  emit();
  await released;
  if (restored.disownedJobs?.length) {
    try {
      const auth = await freshAuth();
      const graph = await listProjectEntities({ projectId: sid }, auth.token);
      // O mapa restaurado, mesmo se a story saiu de cena no meio; só é regravado
      // se ainda for o desta story.
      await trashDisownedCards(graph.entities ?? [], auth.token, sid, restored, () => storyId !== sid || store === restored);
    } catch (e) {
      console.warn('[fdx-sync] undo: trash of the disowned cards failed (the next round retries)', e);
    }
  }
}

/** Uma rodada desfeita (undoFdxResync) enfileirou este job de IA: ele entra nos
 *  disownedJobs do mapa ATUAL da story (o restaurado), e os cards dele vão para
 *  o Trash quando pousarem (trashDisownedCards). */
function disownJobAfterUndo(sid: string, jobId: string): void {
  const target = storyId === sid ? store : loadStore(sid);
  if (!(target.disownedJobs ?? []).some((j) => j.id === jobId)) {
    target.disownedJobs = [...(target.disownedJobs ?? []), { id: jobId, at: new Date().toISOString() }];
  }
  persistStore(sid, target);
  console.info('[fdx-sync] an undone round had queued an AI job; its cards go to the Trash when they land', { braindumpId: jobId });
}

/** O roteirista ficou com o arquivo novo: o ponto de desfazer (desta story) some. */
export function dismissFdxUndo(): void {
  if (storyId) undoPoints.delete(storyId);
  emit();
}

const DISOWN_TTL_MS = 30 * 60 * 1000;

/** Trash dos cards mintados por jobs DESFEITOS (store.disownedJobs) que já
 *  pousaram; devolve os cards restantes. Ids expiram depois de DISOWN_TTL_MS.
 *  `canPersist` = o mapa `st` ainda pode ser gravado (uma rodada desfeita no
 *  meio do Trash não regrava o mapa dela por cima do restaurado). */
async function trashDisownedCards(
  cards: ProjectEntity[], token: string, sid: string, st: FdxSyncStore = store, canPersist: () => boolean = () => true,
): Promise<ProjectEntity[]> {
  const jobs = st.disownedJobs ?? [];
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
    st.disownedJobs = live.length ? live : undefined;
    if (canPersist()) persistStore(sid, st);
  }
  return keep;
}

/** "Sync now": roda a rodada com o último snapshot (funciona com auto OFF e
 *  re-tenta um job de IA que falhou, ignorando o cooldown). O editor de roteiro
 *  da story grava antes o que segura: um save que falhou (nada o tentava de
 *  novo) fazia toda rodada segurar outra vez, de qualquer botão. O save pode
 *  demorar: se a story trocou nesse meio, a de agora não pediu nada. */
export async function syncFdxNow(): Promise<void> {
  if (!lastPayload || !lastPayload.ok) return;
  const sid = storyId;
  const flushes = [...(sid ? scriptPending.get(sid) ?? [] : [])].filter((h) => h.flush);
  if (flushes.length) {
    await Promise.all(flushes.map(async (h) => {
      try { await h.flush!(); } catch { /* a página mostra o erro do save; a rodada roda e segura */ }
    }));
    if (storyId !== sid || !active || !lastPayload?.ok) return;
  }
  resetRetrySeries(); // um pedido do roteirista começa uma série nova de re-tentativas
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
 * Keep da única cena: se as páginas têm algo daqui que o arquivo não refaz
 * (texto editado aqui, a folha de rosto, texto fora dos
 * blocos: appHasOwnText), o HTML vai antes para o histórico; sem cópia, nada é
 * limpo. A folha de rosto do card fica nas páginas (o arquivo nunca a tem como
 * cena: limpar o card a apagaria). Um conflito do card some com a decisão: não
 * há mais versão do arquivo para comparar. Um Undo no meio (undoFdxResync)
 * vence: a decisão para antes de gravar o mapa desfeito.
 */
export async function resolveMissingScene(recordId: string, choice: 'keep' | 'trash'): Promise<void> {
  if (!storyId || resolving.has(recordId)) return;
  const sid = storyId;
  const st = store; // o mapa DESTA story, mesmo se o roteirista trocar de story no meio
  const epoch = epochOf(sid);
  const undone = (): boolean => epochOf(sid) !== epoch;
  const rec = st.scenes[recordId];
  if (!rec || !rec.missingSince) return;
  const siblings = liveRecords().filter((o) => o.eventId === rec.eventId);
  resolving.add(recordId);
  emit();
  const current = (): boolean => storyId === sid && store === st;
  try {
    const auth = await freshAuth();
    if (undone()) return;
    if (choice === 'keep') {
      if (siblings.length === 0) {
        const now = await getSceneText({ projectId: sid, eventId: rec.eventId }, auth.token);
        const html = appHtmlOf(now);
        if (appHasOwnText(html, st.events[rec.eventId]?.savedHash)) {
          const kept = journalAppText(sid, rec.eventId, 'use-file', html, cardHeadingOf(rec.eventId, st));
          if (kept !== 'ok') throw new Error(journalFailure(kept, 'use-file'));
        }
        if (undone()) return;
        const titlePage = titlePageBlocks(rec.eventId, leadingTitleParas(html));
        await saveSceneText(
          { projectId: sid, eventId: rec.eventId, html: titlePage.html, ...(titlePage.ledger.length ? { ledger: titlePage.ledger } : {}) },
          auth.token,
        );
        await ackSceneCleared({ projectId: sid, eventId: rec.eventId }, auth.token);
        st.events[rec.eventId] = {};
      }
      st.scenes[recordId] = { ...rec, decision: 'kept' };
    } else {
      if (siblings.length === 0) {
        await deleteCard({ cardId: rec.eventId, projectId: sid }, auth.token);
        delete st.events[rec.eventId];
      }
      delete st.scenes[recordId];
    }
    if (siblings.length === 0 && st.conflicts?.[rec.eventId]) {
      delete st.conflicts[rec.eventId];
      if (!Object.keys(st.conflicts).length) st.conflicts = undefined;
    }
    if (undone()) return;
    persistStore(sid, st);
    if (current()) lastError = undefined;
    try {
      window.dispatchEvent(new CustomEvent('ff-fdx-synced', { detail: { storyId: sid, resolved: { recordId, choice } } }));
    } catch { /* ambiente sem window */ }
    // Card compartilhado: re-salva as páginas sem a cena decidida.
    if (siblings.length > 0 && current() && active) {
      const p = followUpPayload();
      if (p) void runSync(p);
    }
  } catch (e) {
    if (current()) lastError = `${choice === 'keep' ? 'Keep' : 'Trash'} failed for "${rec.number}. ${rec.heading}": ${(e as Error)?.message || String(e)}`;
    console.warn('[fdx-sync] missing-scene decision failed', { recordId, choice, e });
  } finally {
    resolving.delete(recordId);
    emit();
  }
}

/**
 * Decisão do roteirista sobre um card que mudou aqui E no arquivo (conflito
 * da lane 1 em 3 vias):
 *   file → o texto daqui vai para o histórico (journal) e as páginas viram as
 *          do arquivo (as da última rodada concluída); extração como a lane 2,
 *          se o texto mudou desde a última;
 *   mine → o texto daqui fica. A base passa a ser a versão do arquivo que o
 *          conflito registrou (fileHash; funciona sem leitura do arquivo): esta
 *          mudança do Final Draft não é aplicada (e não é extraída — o texto
 *          dela não está nas páginas), e a próxima rodada com o mesmo arquivo
 *          não grava nada. O texto daqui vira uma mudança de saída (a lista
 *          de envio). Num conflito de guarda de envio ('reverted'/'both') a
 *          guarda sai com a decisão, nos dois sentidos.
 * "file" só aplica as páginas cujo hash é o fileHash do conflito; sem elas
 * (arquivo não encontrado, primeira leitura ainda rodando, leitura mais velha
 * que a do conflito) recusa dizendo por quê — a UI desabilita o botão antes.
 * Nunca junto de uma rodada: espera a vez (takeTurn). Se a rodada em curso já
 * resolveu o conflito (o app alcançou o arquivo, o card saiu), não faz nada.
 * A decisão é DESTA story: se o roteirista trocar de story no meio (o módulo
 * passa a ter o store de outra), ela para sem gravar nada — o que já chegou ao
 * servidor a próxima rodada desta story reconcilia ('converge').
 */
export async function resolveFdxConflict(eventId: string, choice: 'file' | 'mine'): Promise<void> {
  if (!storyId || resolvingConflicts.has(eventId) || !store.conflicts?.[eventId]) return;
  const sid = storyId;
  const st = store;
  const stale = (): boolean => storyId !== sid || store !== st;
  const heading = cardHeadingOf(eventId);
  resolvingConflicts.add(eventId);
  emit();
  await takeTurn();
  try {
    const conflict = st.conflicts?.[eventId];
    if (stale() || !conflict) return;
    const state: FdxEventState = { ...(st.events[eventId] ?? {}) };
    if (choice === 'mine') {
      // Não precisa da leitura do arquivo (reaberto sem ele, depois de um
      // Undo): o texto daqui vence a versão do arquivo que o conflito
      // registrou, que passa a ser a base.
      state.savedHash = conflict.fileHash;
      state.extractedHash = conflict.fileHash;
      delete state.attemptedHash;
    } else {
      // Só a versão do arquivo que o conflito registrou: uma leitura mais velha
      // (a rodada que registrou o conflito falhou depois) nunca é aplicada.
      const { pages, unavailable } = conflictFileVersion(eventId, conflict);
      if (!pages) throw new Error(FILE_UNAVAILABLE_ERROR[unavailable ?? 'changed']);
      const auth = await freshAuth();
      if (stale()) return;
      const res = await listSceneTexts({ projectId: sid }, auth.token);
      if (stale()) return;
      if (!res || !Array.isArray(res.sceneTexts)) throw new Error('could not read the text here');
      const html = String(res.sceneTexts.find((t) => t.eventId === eventId)?.html ?? '');
      // Sem cópia no histórico, nada é trocado.
      if (html.trim()) {
        const kept = journalAppText(sid, eventId, 'use-file', html, heading);
        if (kept !== 'ok') throw new Error(journalFailure(kept, 'use-file'));
      }
      const out = withAppTitlePage(eventId, pages, html); // a folha de rosto daqui fica
      await saveSceneText(
        { projectId: sid, eventId, html: out.html, ledger: out.ledger, ...(state.extractedHash === pages.hash ? { stampExtracted: true } : {}) },
        auth.token,
      );
      noteCoworkWrite(sid, eventId);
      if (stale()) return;
      state.savedHash = pages.hash;
      delete state.attemptedHash;
      if (pages.paragraphs > 0 && state.extractedHash !== pages.hash) {
        await enqueueSceneExtraction({ projectId: sid, eventId, userId: auth.userId, sceneText: pages.text, ledger: out.ledger }, auth.token);
        if (stale()) return;
        state.extractedHash = pages.hash;
        pulseExtractionGlobal(sid);
      }
    }
    st.events[eventId] = state;
    if (st.conflicts) {
      delete st.conflicts[eventId];
      if (!Object.keys(st.conflicts).length) st.conflicts = undefined;
    }
    dropSentGuard(st, eventId); // decidido: a guarda do envio cumpriu o papel
    persistStore(sid, st);
    if (status !== 'error') lastError = undefined; // o erro de uma rodada fica até a próxima
    try {
      window.dispatchEvent(new CustomEvent('ff-fdx-synced', { detail: { storyId: sid, resolvedConflict: { eventId, choice } } }));
    } catch { /* ambiente sem window */ }
  } catch (e) {
    if (!stale()) lastError = `${choice === 'file' ? 'Use the file\'s version' : 'Keep mine'} failed for "${heading}": ${(e as Error)?.message || String(e)}`;
    console.warn('[fdx-sync] conflict decision failed', { eventId, choice, e });
  } finally {
    resolvingConflicts.delete(eventId);
    emit();
    endTurn();
    // "Keep mine" faz do texto daqui uma mudança de saída; "Use Final Draft's" a tira.
    if (!stale() && active) void refreshFdxOutgoing();
  }
}

/**
 * Devolve às páginas de um card o texto guardado numa entrada do histórico.
 * Restore também sobrescreve: com a vez do motor (nunca junto de uma rodada ou
 * de uma decisão), o que o card tem AGORA vai antes para o histórico (motivo
 * 'restore'); sem lugar para essa cópia, recusa (o histórico cheio) e nada é
 * gravado. A entrada restaurada fica marcada (restoredAt): é a primeira a sair
 * quando faltar lugar.
 * A base: o texto restaurado passa a diferir do arquivo, como uma edição feita
 * aqui, então o próximo save do Final Draft nesse card vira conflito. Com base
 * conhecida, ela não muda (app ≠ base ≠ arquivo = conflito). Sem base (estado
 * perdido, card retido), a base passa a ser a versão do arquivo de agora — ou
 * RESTORED_BASE sem leitura — porque base desconhecida aplicaria o arquivo
 * por cima do texto restaurado. A tentativa em aberto sai: o app tem agora o
 * texto restaurado, não as páginas tentadas.
 */
export async function restoreFdxJournalEntry(sid: string, entryId: string): Promise<boolean> {
  if (!listFdxJournal(sid).some((e) => e.id === entryId)) return false;
  await takeTurn();
  try {
    // Relida com a vez: a entrada pode ter saído (Delete) enquanto esperava.
    const entry = listFdxJournal(sid).find((e) => e.id === entryId);
    if (!entry) return false;
    const auth = await freshAuth();
    const now = appHtmlOf(await getSceneText({ projectId: sid, eventId: entry.eventId }, auth.token));
    if (now.trim() && now !== entry.html) {
      // O heading do mapa (cardHeadingOf devolve o id quando o card não está nele); senão o da entrada.
      const fromMap = storyId === sid ? cardHeadingOf(entry.eventId) : entry.eventId;
      const heading = fromMap !== entry.eventId ? fromMap : entry.heading;
      const kept = journalAppText(sid, entry.eventId, 'restore', now, heading, entry.id);
      if (kept !== 'ok') throw new Error(journalFailure(kept, 'restore'));
    }
    await saveSceneText({ projectId: sid, eventId: entry.eventId, html: entry.html }, auth.token);
    markJournalRestored(sid, entry.id);
    const st = storyId === sid ? store : loadStore(sid);
    if (Object.values(st.scenes).some((r) => r.eventId === entry.eventId)) {
      const state: FdxEventState = { ...(st.events[entry.eventId] ?? {}) };
      delete state.attemptedHash;
      if (state.savedHash === undefined) state.savedHash = (storyId === sid ? filePagesOf(entry.eventId)?.hash : undefined) ?? RESTORED_BASE;
      st.events[entry.eventId] = state;
      persistStore(sid, st);
    }
    if (storyId === sid) emit();
    return true;
  } catch (e) {
    if (storyId === sid) {
      lastError = `Restore failed: ${(e as Error)?.message || String(e)}`;
      emit();
    }
    console.warn('[fdx-sync] journal restore failed', { entryId, e });
    return false;
  } finally {
    endTurn();
  }
}

/** O board respondeu uma pergunta do strip que trocou o card de lugar (merge
 *  num alvo, conversão de altitude, drop em cima de um card): as cenas do
 *  .fdx que compunham o(s) card(s) morto(s) passam a compor o sobrevivente.
 *  No-op quando nenhuma cena mapeada é afetada (a pergunta não era do
 *  cowork). Com o watch ativo, re-roda uma leitura do arquivo (followUpPayload:
 *  com auto OFF, a da última rodada) para que as páginas do sobrevivente
 *  carreguem a(s) cena(s) movida(s) já — sem esperar o próximo save do Final Draft. */
export function remapFdxSyncCard(from: string | string[], toId: string): void {
  if (!storyId) return;
  const fromIds = Array.isArray(from) ? from : [from];
  const moved = remapStoreCard(store, fromIds, toId);
  if (moved === 0) return;
  if (running) remapsDuringRun.push({ from: fromIds, toId });
  persistStore(storyId, store);
  console.info('[fdx-sync] remapped scene records after a strip answer', { from, toId, moved });
  emit();
  const p = active ? followUpPayload() : null;
  if (p) void runSync(p);
}

// ---- Send to Final Draft: a lista de saída, o envio, o Undo e as cópias --------
// Tudo que grava no arquivo passa pelo shell (sendFdx/restoreFdxBackup), com a
// vez do motor (nunca junto de uma rodada), e o eco roda dentro da mesma vez.

const NOT_ACTIVE_MESSAGE = 'The cowork isn\'t running for this story.';
const BUSY_MESSAGE = 'Another send or restore is still running — wait for it to finish.';

const refused = (refusal: FdxSendRefusal, message: string, scenes: FdxSendSceneResult[] = []): FdxSendResult =>
  ({ ok: false, refusal, message, scenes });

/** A lista de saída calculada por último para a story vinculada (null antes do 1º cálculo). */
export function getFdxOutgoing(): FdxOutgoing | null {
  return outgoingCache && outgoingCache.sid === storyId ? outgoingCache.outgoing : null;
}

/** O arquivo tem uma leitura mais nova que a da última rodada (ou uma rodada a caminho). */
function isBehind(): boolean {
  return dirty || !!pendingPayload || !!debounceTimer;
}

/** O arquivo da lista de saída: a leitura da última rodada concluída. */
function outgoingFile(): FdxOutgoingInput['file'] {
  const p = lastRunPayload;
  return {
    fileName: store.fileName ?? p?.fileName,
    ok: !!p?.ok,
    ...(p?.format ? { format: p.format } : {}),
    ...(p?.flags ? { flags: p.flags } : {}),
    ...(p?.meta ? { encodingOk: p.meta.encodingOk, sha256: p.meta.sha256 } : {}),
    dirty: isBehind(),
  };
}

/** Assinatura de um plano para as recusas do dry run (ids novos não contam). */
const planSig = (base: string | undefined, s: FdxSendScene): string => `${base ?? ''}|${planKey(s)}`;

function recount(o: FdxOutgoing): void {
  o.ready = o.scenes.filter((s) => s.status === 'ready').length;
  o.blocked = o.scenes.filter((s) => s.status === 'blocked').length;
  o.conflicts = o.scenes.filter((s) => s.status === 'conflict').length;
}

/** Marca como paradas as cenas que o shell recusou (dry run ou envio), com o
 *  motivo para o roteirista; a recusa fica lembrada enquanto o plano for o mesmo. */
function applySceneRefusals(cache: NonNullable<typeof outgoingCache>, results: FdxSendSceneResult[]): void {
  let changed = false;
  for (const r of results) {
    if (r.ok) continue;
    const s = cache.outgoing.scenes.find((x) => x.key === r.key);
    const plan = cache.plans[r.key];
    if (!s || s.status !== 'ready' || !plan) continue;
    const reason = sceneRefusalReason(r.refusal);
    s.status = 'blocked';
    s.reason = reason;
    previewRefusals.set(r.key, { sig: planSig(cache.outgoing.baseSha256, plan.send), reason });
    delete cache.plans[r.key];
    changed = true;
  }
  if (changed) {
    recount(cache.outgoing);
    emit();
  }
}

/** Lê as páginas do app (listSceneTexts) e calcula a lista de saída da story
 *  vinculada contra a leitura da última rodada concluída. Sem leitura ok com
 *  impressão digital (meta.sha256), nada é comparado (nem lido). */
async function buildOutgoing(sid: string): Promise<{ outgoing: FdxOutgoing; plans: Record<string, FdxPlannedScene> }> {
  const before = outgoingFile();
  let html: Map<string, string> | null = null;
  let readFailed = false;
  if (before.ok && before.sha256) {
    try {
      const auth = await freshAuth();
      const res = await listSceneTexts({ projectId: sid }, auth.token);
      if (!res || !Array.isArray(res.sceneTexts)) throw new Error('list-scene-texts returned no pages');
      html = new Map(res.sceneTexts.map((t) => [t.eventId, String(t.html ?? '')]));
    } catch (e) {
      readFailed = true;
      console.warn('[fdx-sync] could not read the pages here to compute the changes to send', e);
    }
  }
  const order = scriptOrderOf(store);
  const cards: FdxOutgoingCardInput[] = order.map((eventId) => {
    const c = cardFileScenes(eventId);
    return {
      eventId, title: cardTitles.get(eventId) ?? '', html: html?.get(eventId) ?? null, fileScenes: c ? c.scenes : null,
      base: store.events[eventId]?.savedHash ?? null,
    };
  });
  // Cards vivos daqui sem nenhuma cena no arquivo (nem sumida): criados aqui.
  const inFile = new Set(Object.values(store.scenes).map((r) => r.eventId));
  const unmapped = html
    ? [...html].filter(([id]) => aliveEventIds.has(id) && !inFile.has(id)).map(([eventId, h]) => ({ eventId, html: h }))
    : [];
  const built = computeOutgoing({
    cards,
    conflicts: store.conflicts,
    missing: Object.values(store.scenes).filter((r) => r.missingSince && !r.decision).map((r) => r.eventId),
    trashed: trashedIds,
    unmapped,
    file: outgoingFile(),
  });
  if (readFailed) {
    built.outgoing.blockedReason = OUTGOING_REASON.readFailed;
    delete built.outgoing.unsent; // sem as páginas daqui, nada a contar
  }
  // Recusas do dry run para o MESMO plano na mesma leitura: continuam paradas.
  for (const s of built.outgoing.scenes) {
    const plan = built.plans[s.key];
    const r = previewRefusals.get(s.key);
    if (!plan || !r || r.sig !== planSig(built.outgoing.baseSha256, plan.send)) continue;
    s.status = 'blocked';
    s.reason = r.reason;
    delete built.plans[s.key];
  }
  recount(built.outgoing);
  return built;
}

/**
 * Recalcula a lista de saída da story vinculada (as páginas do app via
 * listSceneTexts contra a leitura da última rodada concluída), guarda e avisa.
 * null quando o cowork não está ligado nesta story. Roda sozinho depois de cada
 * rodada concluída, de envio/Undo/restauração e de um `ff-script-saved` (com
 * folga); a UI chama ao abrir a revisão.
 */
export async function refreshFdxOutgoing(): Promise<FdxOutgoing | null> {
  if (!storyId || !active) {
    if (outgoingCache) { outgoingCache = null; emit(); }
    return null;
  }
  const sid = storyId;
  const st = store;
  const gen = ++outgoingGen;
  const built = await buildOutgoing(sid);
  if (gen !== outgoingGen || storyId !== sid || store !== st || !active) return getFdxOutgoing();
  outgoingCache = { sid, ...built };
  emit();
  return built.outgoing;
}

/** Por que o arquivo não recebe envio agora (null = pode). */
function sendBlocker(): { refusal: FdxSendRefusal; message: string } | null {
  if (!storyId || !active || !store.filePath) return { refusal: 'not-watched', message: NOT_ACTIVE_MESSAGE };
  const name = store.fileName ?? 'the file';
  const p = lastRunPayload;
  if (p?.format === 'fountain' || isFountainFile(store.fileName) || isFountainFile(store.filePath)) {
    return { refusal: 'not-fdx', message: OUTGOING_REASON.fountain };
  }
  if (!p?.ok || normFdxPath(p.path) !== normFdxPath(store.filePath)) return { refusal: 'base-changed', message: OUTGOING_REASON.notRead(name) };
  if (p.meta?.encodingOk === false) return { refusal: 'encoding', message: OUTGOING_REASON.encoding(name) };
  if (p.flags?.revisionMode) return { refusal: 'revision-mode', message: OUTGOING_REASON.revisionMode(name) };
  if (p.flags?.lockedPages) return { refusal: 'locked-pages', message: OUTGOING_REASON.lockedPages(name) };
  if (isBehind()) return { refusal: 'base-changed', message: OUTGOING_REASON.dirty };
  if (!p.meta?.sha256) return { refusal: 'base-changed', message: OUTGOING_REASON.noFingerprint(name) };
  return null;
}

/**
 * Confere no shell, sem gravar (dryRun), as cenas prontas pedidas, com os
 * planos que o roteirista está revisando (a lista em cache). As cenas que o
 * shell recusa ficam paradas na lista, com o motivo; as que passam viram os
 * planos REVISADOS (reviewedPlans), contra os quais o envio confere.
 * "Fechado no Final Draft" não entra no dry run (o shell só sonda no envio de
 * verdade).
 */
export async function previewFdxSend(keys: string[]): Promise<FdxSendResult> {
  const cache = outgoingCache && outgoingCache.sid === storyId ? outgoingCache : null;
  if (!storyId || !active || !store.filePath) return refused('not-watched', NOT_ACTIVE_MESSAGE);
  if (!cache || !cache.outgoing.baseSha256) return refused('base-changed', OUTGOING_REASON.changedWhileReviewing);
  const sid = storyId;
  const base = cache.outgoing.baseSha256;
  const plans = [...new Set(keys)].map((k) => cache.plans[k]).filter((p): p is FdxPlannedScene => !!p);
  if (!plans.length) return refused('scenes', cache.outgoing.blockedReason ?? 'Nothing here is ready to send.');
  let res: FdxSendResult;
  try {
    res = await shellSendFdx({ path: store.filePath, baseSha256: base, scenes: plans.map((p) => p.send), dryRun: true });
  } catch (e) {
    return refused('io', `Could not check the changes: ${(e as Error)?.message || String(e)}`);
  }
  const results = Array.isArray(res?.scenes) ? res.scenes : [];
  if (outgoingCache === cache) applySceneRefusals(cache, results);
  if (storyId === sid) {
    const bad = new Set(results.filter((r) => !r.ok).map((r) => r.key));
    reviewedPlans = res?.ok || res?.refusal === 'scenes'
      ? { sid, base, plans: Object.fromEntries(plans.filter((p) => !bad.has(p.send.key)).map((p) => [p.send.key, p])) }
      : null;
  }
  return res;
}

/** A leitura de uma escrita do app (o `payload` da resposta do shell) vira a
 *  rodada de eco AGORA, dentro da vez de quem escreveu. Se o push da mesma
 *  leitura já chegou, usa ele (o 'mudou' sai na rodada) e solta o que ele
 *  armou (debounce, rodada guardada). */
async function processEcho(p: FdxPayload): Promise<void> {
  if (!p || normFdxPath(p.path) !== normFdxPath(store.filePath)) return;
  let payload = p;
  if (sameRead(p, lastPayload)) {
    payload = lastPayload!;
  } else if (acceptsPayload(p)) {
    if (p.seq !== undefined) lastSeq = p.seq;
    lastPayload = p;
    lastChangeAt = p.updatedAt;
  }
  if (!payload.ok) return;
  if (sameRead(pendingPayload, payload)) { pendingPayload = null; pendingManual = false; }
  if (sameRead(debouncePayload, payload)) clearDebounce();
  await runRound(payload, { manual: true });
}

/** O Undo do último envio está à mão: o arquivo ainda tem os bytes que o
 *  envio gravou e nenhuma leitura de fora mudou isso desde então. */
function canUndoLastSend(): boolean {
  const ls = store.lastSend;
  return !!ls && ls.canUndo && !!ls.sha256After && active && lastPayload?.meta?.sha256 === ls.sha256After;
}

/** Uma leitura que não é do app (push do Final Draft, a leitura de uma
 *  reconexão) com outros bytes que os do último envio: o Undo dele sai. */
function noteForeignRead(p: FdxPayload): void {
  const ls = store.lastSend;
  if (!ls?.canUndo || !p.ok || isSelfRead(p) || p.meta?.sha256 === ls.sha256After) return;
  ls.canUndo = false;
  if (storyId) persistStore(storyId, store);
}

/**
 * Manda ao arquivo as cenas prontas pedidas (chaves da lista de saída). Com a
 * vez do motor (espera a rodada em curso). Confere tudo de novo antes: o
 * arquivo ainda é o da última rodada (sem save novo esperando), as páginas
 * daqui relidas dão EXATAMENTE os planos que o roteirista revisou — senão
 * recusa ("review again") sem chamar o shell. Grava o eco esperado no mapa
 * ANTES da chamada (o eco é reconhecido mesmo se o app cair no meio); recusa
 * do shell = o eco sai e nada mudou. Gravado: o último envio (Undo), as guardas
 * dos cards enviados e a rodada de eco na hora (auto ligado ou não).
 * `confirmedClosed`: o roteirista marcou "X is closed in Final Draft" (onde a
 * sonda não detecta). As guardas contam o arquivo como relido pelo Final Draft
 * (verifiedClosed) só quando a sonda do shell é quem conferiu (sem a marca).
 */
export async function sendFdxChanges(keys: string[], opts?: { confirmedClosed?: boolean }): Promise<FdxSendResult> {
  if (!storyId || !active) return refused('not-watched', NOT_ACTIVE_MESSAGE);
  if (sending) return refused('busy', BUSY_MESSAGE);
  const sid = storyId;
  let st = store;
  const epoch = epochOf(sid);
  const stale = (): boolean => storyId !== sid || store !== st || !active;
  sending = true;
  emit();
  await takeTurn();
  try {
    if (stale()) return refused('not-watched', NOT_ACTIVE_MESSAGE);
    const block = sendBlocker();
    if (block) return refused(block.refusal, block.message);
    const base = lastRunPayload!.meta!.sha256;
    const reviewed = outgoingCache && outgoingCache.sid === sid ? outgoingCache : null;
    const rp = reviewedPlans && reviewedPlans.sid === sid ? reviewedPlans : null;
    /** O plano que o roteirista revisou para a chave: o do dry run da revisão
     *  (mesmo que a lista tenha sido recalculada depois); sem ele, o da lista. */
    const reviewedPlan = (k: string): FdxPlannedScene | undefined => {
      if (rp && rp.plans[k]) return rp.base === base ? rp.plans[k] : undefined;
      return reviewed && reviewed.outgoing.baseSha256 === base ? reviewed.plans[k] : undefined;
    };
    const order = new Map((reviewed?.outgoing.scenes ?? []).map((s, i) => [s.key, i]));
    const want = [...new Set(keys)].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    if (!want.length) return refused('scenes', 'Choose at least one change to send.');
    const fresh = await buildOutgoing(sid);
    if (stale()) return refused('not-watched', NOT_ACTIVE_MESSAGE);
    const changed = fresh.outgoing.baseSha256 !== base
      || want.some((k) => !reviewedPlan(k) || !fresh.plans[k] || planKey(reviewedPlan(k)!.send) !== planKey(fresh.plans[k].send));
    if (changed) {
      outgoingGen++;
      outgoingCache = { sid, ...fresh };
      reviewedPlans = null;
      return refused('base-changed', OUTGOING_REASON.changedWhileReviewing);
    }
    // O que o arquivo terá depois: por card, o hash das páginas antes e depois
    // (eco e guardas) e a identidade das cenas (o eco re-casa; o Undo volta).
    const planned = want.map((k) => reviewedPlan(k)!);
    const cards: FdxExpectedEcho['cards'] = {};
    const records: Record<string, WrittenScene> = {};
    const previous: Record<string, WrittenScene> = {};
    for (const eventId of [...new Set(planned.map((p) => p.eventId))]) {
      const c = cardFileScenes(eventId);
      if (!c) return refused('base-changed', OUTGOING_REASON.changedWhileReviewing);
      const mine = planned.filter((p) => p.eventId === eventId);
      const after = scenesAfterSend(c.scenes, mine);
      cards[eventId] = { beforeHash: scenesToPages(eventId, c.scenes).hash, sentHash: scenesToPages(eventId, after).hash };
      for (const p of mine) {
        const rec = c.recs[p.sceneIndex];
        if (!rec) continue;
        const headingId = c.scenes[p.sceneIndex].headingId;
        const id = headingId ? { headingId } : {};
        records[rec.id] = { heading: p.after.heading, bodyHash: bodyHashOf(after[p.sceneIndex]), ...id };
        previous[rec.id] = { heading: c.scenes[p.sceneIndex].heading.trim(), bodyHash: bodyHashOf(c.scenes[p.sceneIndex]), ...id };
      }
    }
    const changes = planned.reduce((n, p) => n + p.send.ops.length, 0);
    // O rótulo da cópia conta CENAS, como a faixa e o diálogo ("Send 1 change"):
    // três linhas mudadas numa cena são "1 change" nos três lugares.
    const sceneCount = planned.length;
    st.expectedEcho = { kind: 'send', baseSha256: base, cards, records, at: new Date().toISOString() };
    persistStore(sid, st);
    let result: FdxSendResult;
    let threw = false;
    try {
      result = await shellSendFdx({
        path: lastRunPayload!.path, baseSha256: base, scenes: planned.map((p) => p.send),
        ...(opts?.confirmedClosed ? { confirmedClosed: true } : {}),
        label: `Sent ${sceneCount} change${sceneCount === 1 ? '' : 's'}`,
      });
    } catch (e) {
      // Sem resposta não se sabe se o shell gravou: o eco esperado fica (a
      // próxima leitura decide: bytes de antes = não gravou).
      threw = true;
      result = refused('io', `Sending failed: ${(e as Error)?.message || String(e)}`);
    }
    // O mapa pode ter mudado durante a escrita (ver storeAfterWrite).
    const target = storeAfterWrite(sid, st, epoch);
    if (!target) {
      reviewedPlans = null;
      return result ?? refused('io', 'Sending failed.');
    }
    st = target;
    // `unverified`: o shell gravou e não conseguiu reler (outro programa segura o
    // arquivo). Vale como um envio sem a releitura na resposta: o eco esperado, o
    // último envio e as guardas ficam, e a próxima leitura decide (o texto
    // enviado = o eco; os bytes de antes = não ficou lá).
    if (!result || (!result.ok && !result.unverified)) {
      if (!threw && st.expectedEcho?.baseSha256 === base) { st.expectedEcho = undefined; persistStore(sid, st); }
      if (result?.refusal === 'scenes' && outgoingCache === reviewed && reviewed) applySceneRefusals(reviewed, result.scenes ?? []);
      // O conteúdo não passou: uma revisão nova (as recusas de "feche o arquivo"
      // e afins mantêm a revisão para o "Check again").
      if (result?.refusal === 'scenes' || result?.refusal === 'base-changed' || result?.refusal === 'verify-failed') reviewedPlans = null;
      return result ?? refused('io', 'Sending failed.');
    }
    reviewedPlans = null;
    if (result.sha256After === base) {
      // O plano não mudou nenhum byte (o shell não gravou): sem último envio nem
      // guardas; a releitura roda como uma rodada comum.
      st.expectedEcho = undefined;
      persistStore(sid, st);
      if (result.payload) await processEcho(result.payload);
      return result;
    }
    const at = new Date().toISOString();
    const sendId = result.sendId ?? `send_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    st.expectedEcho = {
      ...(st.expectedEcho ?? { kind: 'send', baseSha256: base, cards, records, at }), sendId,
      ...(result.sha256After ? { sha256After: result.sha256After } : {}),
    };
    st.lastSend = {
      sendId, at, scenes: planned.length, changes,
      sha256Before: result.sha256Before ?? base, sha256After: result.sha256After ?? '',
      ...(result.backups?.before ? { before: result.backups.before } : {}),
      ...(result.backups?.visibleCopy ? { visibleCopy: result.backups.visibleCopy } : {}),
      cards: Object.keys(cards), records: previous, canUndo: !!result.sha256After,
    };
    const verifiedClosed = !opts?.confirmedClosed;
    st.sentGuards = { ...(st.sentGuards ?? {}) };
    // As guardas de envios anteriores (cards fora deste): os bytes novos ainda
    // têm o texto que elas protegem e são do app, não do Final Draft.
    noteAppWriteOnGuards(st, result.sha256After, new Set(Object.keys(cards)));
    for (const [eventId, c] of Object.entries(cards)) {
      st.sentGuards[eventId] = {
        sendId, beforeHash: c.beforeHash, sentHash: c.sentHash, at, verifiedClosed,
        ...(result.sha256After ? { sha256After: result.sha256After } : {}),
      };
    }
    persistStore(sid, st);
    emit();
    // A releitura do arquivo gravado (eco): a base dos cards enviados anda
    // agora. Sem ela na resposta, o push do shell (origin 'self') faz o mesmo.
    if (result.payload) await processEcho(result.payload);
    return result;
  } finally {
    sending = false;
    endTurn();
    emit();
    if (storyId === sid && active) void refreshFdxOutgoing();
  }
}

/**
 * O mapa em que o resultado de uma escrita no arquivo (envio, restauração) é
 * gravado, depois da resposta do shell. A escrita leva um ou dois segundos e o
 * roteirista pode mexer no meio: trocar de story e voltar (A → B → A relê o
 * mapa do disco, que já tem o eco esperado) — o resultado vai para o mapa de
 * agora, não para a cópia velha `st`, que depois seria gravada por cima; o
 * "Wrong file? Undo" do arquivo errado (undoFdxResync troca o mapa e a época)
 * — null: o resultado é do arquivo desfeito e não entra no mapa restaurado.
 */
function storeAfterWrite(sid: string, st: FdxSyncStore, epoch: number): FdxSyncStore | null {
  if (epochOf(sid) !== epoch) return null;
  return storyId === sid ? store : st;
}

/** A identidade prevista das cenas depois de uma restauração sem ela (Backups…):
 *  pelos ids de linha que o Final Draft grava em cada slugline, a cena que o
 *  registro descreve na leitura de antes (`before`) é a de mesmo headingId na
 *  restaurada (`after`). Sem isto, uma cópia de antes de um envio que mudou
 *  heading E corpo deixava a cena "sumida" e a restaurada "nova" (card
 *  duplicado pela IA). Ids repetidos ou ausentes ficam de fora. */
function predictRestoredScenes(st: FdxSyncStore, before: FdxScene[], after: FdxScene[]): Record<string, WrittenScene> {
  const headed = (xs: FdxScene[]): FdxScene[] => xs.filter((s) => s.heading && s.heading.trim());
  const unique = (xs: FdxScene[]): Map<string, FdxScene> => {
    const seen = new Map<string, FdxScene | null>();
    for (const s of headed(xs)) if (s.headingId) seen.set(s.headingId, seen.has(s.headingId) ? null : s);
    return new Map([...seen].filter((e): e is [string, FdxScene] => !!e[1]));
  };
  const was = headed(before);
  const now = unique(after);
  const ids = unique(before);
  const out: Record<string, WrittenScene> = {};
  for (const rec of Object.values(st.scenes)) {
    if (rec.missingSince) continue;
    const at = rec.idx !== undefined ? was[rec.idx] : undefined;
    const s = at && normHeading(at.heading) === rec.headingNorm
      ? at
      : was.find((x) => x.number === rec.number && normHeading(x.heading) === rec.headingNorm);
    if (!s?.headingId || ids.get(s.headingId) !== s) continue;
    const r = now.get(s.headingId);
    if (r) out[rec.id] = { heading: r.heading.trim(), bodyHash: bodyHashOf(r), headingId: s.headingId };
  }
  return out;
}

/** As páginas do arquivo de cada card vivo do mapa ANTES de uma restauração
 *  (a leitura da última rodada concluída; sem ela, a base do card): o eco da
 *  restauração mexe só nos cards cujas páginas a cópia restaurada mudou. Um
 *  conflito ou um card atrás do arquivo (o save do texto do Final Draft falhou)
 *  em outro card seguem a 3 vias de sempre, e um card adotado no meio (não
 *  está aqui) recebe as páginas como qualquer adoção. */
function cardsBeforeRestore(st: FdxSyncStore): FdxExpectedEcho['cards'] {
  const out: FdxExpectedEcho['cards'] = {};
  const live = new Set(Object.values(st.scenes).filter((r) => !r.missingSince).map((r) => r.eventId));
  for (const eventId of live) {
    const before = (store === st ? filePagesOf(eventId)?.hash : undefined) ?? st.events[eventId]?.savedHash;
    if (before !== undefined) out[eventId] = { beforeHash: before, sentHash: '' };
  }
  return out;
}

/** Restaura `entry` por cima do arquivo, com a vez já tomada: o eco esperado
 *  (kind 'restore', com os bytes da cópia) vai ao mapa antes da chamada; o eco
 *  roda na hora. `records` = a identidade prevista das cenas (o Undo a sabe;
 *  sem ela, predictRestoredScenes a acha pelos ids do Final Draft). O resultado
 *  vai para o mapa de agora (storeAfterWrite). */
async function restoreWithEcho(
  sid: string, stIn: FdxSyncStore, entry: FdxBackupEntry, expectSha256: string,
  records: Record<string, WrittenScene> | undefined, confirmedClosed: boolean | undefined,
): Promise<{ res: FdxSendResult; st: FdxSyncStore | null }> {
  let st = stIn;
  const epoch = epochOf(sid);
  const before = lastRunPayload?.ok && normFdxPath(lastRunPayload.path) === normFdxPath(st.filePath) ? lastRunPayload.scenes : null;
  st.expectedEcho = {
    kind: 'restore', baseSha256: expectSha256, sha256After: entry.sha256, cards: cardsBeforeRestore(st),
    ...(records ? { records } : {}), at: new Date().toISOString(),
  };
  persistStore(sid, st);
  let res: FdxSendResult;
  let threw = false;
  try {
    res = await shellRestoreFdxBackup({
      path: store.filePath!, backupPath: entry.path, expectSha256, ...(confirmedClosed ? { confirmedClosed: true } : {}),
    });
  } catch (e) {
    threw = true;
    res = refused('io', `Restore failed: ${(e as Error)?.message || String(e)}`);
  }
  const target = storeAfterWrite(sid, st, epoch);
  if (!target) return { res: res ?? refused('io', 'Restore failed.'), st: null };
  st = target;
  if (!res || (!res.ok && !res.unverified)) { // unverified: gravada e não relida, a próxima leitura é o eco
    if (!threw && st.expectedEcho?.kind === 'restore') { st.expectedEcho = undefined; persistStore(sid, st); }
    return { res: res ?? refused('io', 'Restore failed.'), st };
  }
  let changed = false;
  if (st.expectedEcho?.kind === 'restore' && !st.expectedEcho.records && before && res.payload?.ok) {
    const predicted = predictRestoredScenes(st, before, res.payload.scenes);
    if (Object.keys(predicted).length) { st.expectedEcho = { ...st.expectedEcho, records: predicted }; changed = true; }
  }
  if (res.sha256After && st.expectedEcho && res.sha256After !== st.expectedEcho.sha256After) {
    st.expectedEcho = { ...st.expectedEcho, sha256After: res.sha256After };
    changed = true;
  }
  // Os bytes restaurados são do app: as guardas dos cards que a cópia não mudou
  // (o eco tira as dos que ela mudou) não caem por uma releitura deles.
  if (res.sha256After && st.sentGuards) { noteAppWriteOnGuards(st, res.sha256After); changed = true; }
  if (changed) persistStore(sid, st);
  if (res.payload) await processEcho(res.payload);
  return { res, st };
}

/**
 * Restaura uma cópia (Backups…) por cima do arquivo. O shell guarda os bytes
 * de agora antes (before-restore). O eco é uma escrita do app: a base de todo
 * card que a cópia mudou passa a ser o texto restaurado, SEM mexer nas páginas
 * daqui (o board fica com o texto dele; a diferença aparece como mudança a
 * mandar). As guardas de envio desses cards saem. Confere contra a leitura
 * mais nova que o motor tem do arquivo (mudou desde então = recusa).
 */
export async function restoreFdxBackup(entry: FdxBackupEntry, opts?: { confirmedClosed?: boolean }): Promise<FdxSendResult> {
  if (!storyId || !active || !store.filePath) return refused('not-watched', NOT_ACTIVE_MESSAGE);
  if (sending) return refused('busy', BUSY_MESSAGE);
  const sid = storyId;
  const st = store;
  sending = true;
  emit();
  await takeTurn();
  try {
    if (storyId !== sid || store !== st || !active) return refused('not-watched', NOT_ACTIVE_MESSAGE);
    if (isFountainFile(store.fileName) || isFountainFile(store.filePath) || lastPayload?.format === 'fountain') {
      return refused('not-fdx', OUTGOING_REASON.fountain);
    }
    const expect = lastPayload?.ok ? lastPayload.meta?.sha256 : undefined;
    if (!expect) return refused('base-changed', OUTGOING_REASON.notRead(store.fileName ?? 'the file'));
    const { res, st: cur } = await restoreWithEcho(sid, st, entry, expect, undefined, opts?.confirmedClosed);
    if (res.ok && cur?.lastSend?.canUndo) { cur.lastSend.canUndo = false; persistStore(sid, cur); }
    return res;
  } finally {
    sending = false;
    endTurn();
    emit();
    if (storyId === sid && active) void refreshFdxOutgoing();
  }
}

/**
 * Desfaz o último envio: restaura a cópia "before" dele — só enquanto o
 * arquivo ainda tem os bytes que o envio gravou (a sonda confere) e nenhuma
 * leitura de fora mudou isso. Como toda restauração, o board fica com o texto
 * dele (o que foi enviado volta a ser mudança a mandar). As guardas dos cards
 * do envio saem e o último envio some.
 */
export async function undoLastFdxSend(opts?: { confirmedClosed?: boolean }): Promise<FdxSendResult> {
  if (!storyId || !active || !store.filePath) return refused('not-watched', NOT_ACTIVE_MESSAGE);
  const name = store.fileName ?? 'the file';
  const gone = `${name} changed since the send, so it can't be undone here — use Backups… to restore an older copy.`;
  if (!store.lastSend || !canUndoLastSend()) return refused('base-changed', gone);
  if (sending) return refused('busy', BUSY_MESSAGE);
  const sid = storyId;
  const st = store;
  sending = true;
  emit();
  await takeTurn();
  try {
    const ls = st.lastSend;
    if (storyId !== sid || store !== st || !active || !ls) return refused('not-watched', NOT_ACTIVE_MESSAGE);
    let probe: FdxProbeResult | null = null;
    try { probe = await shellProbeFdx(store.filePath!); } catch { probe = null; }
    if (!probe || !probe.exists || probe.sha256 !== ls.sha256After) {
      ls.canUndo = false;
      persistStore(sid, st);
      return refused('base-changed', gone);
    }
    let before = ls.before;
    if (!before) {
      try {
        before = (await shellListFdxBackups(store.filePath!)).find((e) => e.kind === 'before' && e.sendId === ls.sendId);
      } catch { before = undefined; }
    }
    if (!before) return refused('no-backup', 'The copy from before this send isn\'t there anymore — use Backups… to restore another copy.');
    const { res, st: cur } = await restoreWithEcho(sid, st, before, ls.sha256After, ls.records, opts?.confirmedClosed);
    if ((res.ok || res.unverified) && cur) {
      for (const id of ls.cards) dropSentGuard(cur, id);
      if (cur.lastSend?.sendId === ls.sendId) cur.lastSend = undefined;
      persistStore(sid, cur);
    }
    return res;
  } finally {
    sending = false;
    endTurn();
    emit();
    if (storyId === sid && active) void refreshFdxOutgoing();
  }
}

/** A sonda do shell para o arquivo do cowork (aberto no Final Draft?). null sem cowork. */
export async function probeFdxFile(): Promise<FdxProbeResult | null> {
  if (!storyId || !active || !store.filePath) return null;
  try {
    return await shellProbeFdx(store.filePath);
  } catch (e) {
    console.warn('[fdx-sync] probe failed', e);
    return null;
  }
}

/** As cópias que o shell guardou do arquivo do cowork, da mais nova à mais antiga. */
export async function listFdxBackups(): Promise<FdxBackupEntry[]> {
  if (!storyId || !store.filePath) return [];
  try {
    const list = await shellListFdxBackups(store.filePath);
    return Array.isArray(list) ? list : [];
  } catch (e) {
    console.warn('[fdx-sync] could not list the copies of the file', e);
    return [];
  }
}

/** Mostra na pasta o arquivo, a cópia visível dele ou uma cópia (o shell confere). */
export async function revealFdxFile(path: string): Promise<boolean> {
  try {
    return !!(await shellRevealFdxFile(path));
  } catch {
    return false;
  }
}

/** Lançado pela rodada cujo mapa um Undo desfez (ver runSync). */
const ROUND_UNDONE = new Error('fdx-sync: the round was undone');

/**
 * Uma rodada de sync. Ordem: matching → (job de IA pendente: adota o que
 * pousou, por span, dona ou anexada) → cards: rename / save / extração →
 * cenas novas: um job de IA para o primeiro grupo contíguo (os demais esperam
 * a próxima rodada) → cenas sumidas ficam marcadas. Uma rodada por vez (e
 * nunca junto de uma decisão de conflito: ver takeTurn); um payload que chega
 * no meio é guardado e roda em seguida (o mais novo vence).
 * A rodada é da story em que começou: trocar de story no meio troca o store do
 * módulo (bindFdxSync), então ela só mexe no mapa DELA (`st`) e o grava sob a
 * chave dela; status, lastRun, timers e o resto do estado do módulo só mudam
 * se a story ainda for a mesma (`current`).
 * Um Undo (undoFdxResync) no meio VENCE: a geração do mapa avança e a rodada
 * para antes da próxima escrita (rename, save, extração, job de IA, o mapa) —
 * nunca grava nem mescla no mapa restaurado; um job que ela já enfileirou vai
 * para os disownedJobs dele. Diferente do A → B → A (a geração não muda), em
 * que o resultado da rodada vale para o store relido.
 * Uma rodada concluída recalcula a lista de saída (refreshFdxOutgoing).
 */
async function runSync(payload: FdxPayload, opts?: { manual?: boolean }): Promise<void> {
  if (!storyId) return;
  if (running) { pendingPayload = payload; if (opts?.manual) pendingManual = true; return; }
  running = true; // a vez é da rodada (endTurn no fim)
  const sid = storyId;
  let completed = false;
  try {
    completed = await runRound(payload, opts);
  } finally {
    endTurn();
  }
  if (completed && storyId === sid && active) void refreshFdxOutgoing();
}

/** Re-casa os registros das cenas que uma escrita do app mudou (heading e
 *  corpo previstos em FdxExpectedEcho.records / FdxLastSend.records) com a
 *  leitura, quando a cena prevista está nela tal e qual (heading e corpo; pelo
 *  id do slugline quando a previsão o tem e ele é único na leitura — o número
 *  da cena muda quando o Final Draft acrescenta ou tira uma antes dela —,
 *  senão pelo mesmo nº). Sem isto, heading E corpo editados no mesmo envio
 *  deixavam a cena "nova" no matching. Muta os registros do mapa. */
function rematchWrittenScenes(st: FdxSyncStore, scenes: FdxScene[], predicted: Record<string, WrittenScene>): void {
  const headed = scenes.filter((x) => x.heading && x.heading.trim());
  for (const [recId, pred] of Object.entries(predicted)) {
    const rec = st.scenes[recId];
    if (!rec || rec.missingSince) continue;
    const want = normHeading(pred.heading);
    const byId = pred.headingId ? headed.filter((x) => x.headingId === pred.headingId) : [];
    const pool = byId.length === 1 ? byId : headed.filter((x) => x.number === rec.number);
    const s = pool.find((x) => normHeading(x.heading) === want && bodyHashOf(x) === pred.bodyHash);
    if (!s) continue;
    rec.number = s.number;
    rec.heading = s.heading.trim();
    rec.headingNorm = want;
    rec.bodyHash = pred.bodyHash;
  }
}

function dropSentGuard(st: FdxSyncStore, eventId: string): void {
  if (!st.sentGuards?.[eventId]) return;
  delete st.sentGuards[eventId];
  if (!Object.keys(st.sentGuards).length) st.sentGuards = undefined;
}

/** Quantos sha256 de escritas seguintes do app cada guarda lembra. */
const APP_WRITES_KEPT = 20;

/** O app gravou `sha256` no arquivo (outro envio, Undo, Backups…): as guardas que
 *  já existiam passam a contar esses bytes como do app (ver FdxSentGuard.laterShas). */
function noteAppWriteOnGuards(st: FdxSyncStore, sha256: string | undefined, except: ReadonlySet<string> = new Set()): void {
  if (!sha256 || !st.sentGuards) return;
  for (const [eventId, g] of Object.entries(st.sentGuards)) {
    if (except.has(eventId) || g.sha256After === sha256 || g.laterShas?.includes(sha256)) continue;
    st.sentGuards[eventId] = { ...g, laterShas: [...(g.laterShas ?? []), sha256].slice(-APP_WRITES_KEPT) };
  }
}

/** O corpo de uma rodada (runSync), com a vez JÁ tomada e sem passá-la: o envio
 *  e a restauração rodam o eco deles dentro da própria vez. true = concluída
 *  (o mapa descreve esta leitura). */
async function runRound(payload: FdxPayload, opts?: { manual?: boolean }): Promise<boolean> {
  if (!storyId) return false;
  if (isUndoneAppWrite(payload)) {
    // Bytes que o app gravou e o shell DESFEZ (verify-failed: a releitura não
    // conferiu e os bytes de antes voltaram ao disco). Não é um save do Final
    // Draft: rodar em cima dela levaria a base do card ao texto enviado, e a
    // leitura seguinte (os bytes de antes) aplicaria o texto velho por cima do
    // daqui, sem cópia. Nada a sincronizar; a próxima leitura do arquivo decide.
    console.warn('[fdx-sync] skipped a read of bytes the app wrote and the shell put back', { sha256: payload.meta?.sha256 });
    return false;
  }
  let completed = false;
  clearRetry(); // esta rodada faz o que a re-tentativa faria
  lastRoundPayload = payload;
  status = 'syncing';
  lastError = undefined;
  const sid = storyId;
  const st = store;
  const current = (): boolean => storyId === sid && store === st;
  const epoch = epochOf(sid);
  const revoked = (): boolean => epochOf(sid) !== epoch;
  /** Antes de cada escrita: a rodada desfeita para aqui (ver o catch). */
  const guard = (): void => { if (revoked()) throw ROUND_UNDONE; };
  /** Aviso não-fatal da rodada: só na story que ainda é esta. */
  const note = (msg: string | undefined): void => { if (current()) lastError = msg; };
  const manual = !!opts?.manual;
  const summary: FdxRunSummary = {
    at: '', enqueuedForAi: 0, adoptedFromAi: 0, attached: 0, adopted: 0, renamed: 0, saved: 0, extracted: 0, missing: 0, errors: 0,
  };
  /** O ff-fdx-synced desta rodada já saiu (ver o finally). */
  let announced = false;
  // ---- O eco de uma escrita do app (envio, Undo, restauração) -------------
  // `echo` foi gravado ANTES da chamada ao shell: reconhece a releitura mesmo
  // depois de o app cair no meio. Uma leitura com os bytes de antes = a escrita
  // não aconteceu (o eco só sai do mapa). `selfRound` = a releitura da escrita
  // (marcada pelo shell, ou com os bytes que ele respondeu ter gravado) ENQUANTO
  // o eco está em aberto: nela, nenhum card é mintado e os cards do eco não
  // passam pelas guardas de envio (os outros passam: os bytes são do app,
  // appWrote, e um conflito de guarda deles segue aberto). Processado o eco, a mesma leitura (Sync now, poll, re-tentativa
  // sobre o lastPayload marcado 'self') é uma rodada comum: senão as cenas novas
  // nunca iam para a IA até o próximo save do Final Draft.
  const echo = st.expectedEcho;
  const readSha = payload.meta?.sha256;
  const echoNoWrite = !!echo && !!readSha && readSha === echo.baseSha256;
  const echoLive = !!echo && !echoNoWrite;
  const selfRound = echoLive && (payload.origin === 'self' || (!!echo!.sha256After && readSha === echo!.sha256After));
  /** A leitura tem bytes que o app gravou desde o envio desta guarda (o dele ou
   *  um seguinte): é o arquivo do próprio app (a reconexão não vem marcada
   *  'self'), não um save do Final Draft. */
  const appWrote = (g: FdxSentGuard): boolean => !!readSha && (readSha === g.sha256After || !!g.laterShas?.includes(readSha));
  const restoreEcho = echoLive && echo!.kind === 'restore' && selfRound;
  emit();
  try {
    const auth = await freshAuth();
    const graph = await listProjectEntities({ projectId: sid }, auth.token);
    guard();
    // Cards de um job DESFEITO (undoFdxResync) que pousaram desde então vão
    // para o Trash antes de qualquer matching.
    const cards = await trashDisownedCards(graph.entities ?? [], auth.token, sid, st, () => !revoked());
    guard();
    const titleOf = new Map(cards.map((e) => [e.id, String(e.working_title ?? e.working_name ?? '')]));
    if (current()) cardTitles = titleOf;
    if (echoLive && echo!.records) rematchWrittenScenes(st, payload.scenes, echo!.records);
    const matched = matchScenes(st, payload.scenes, cards);
    const matches = matched.matches;
    // Card apagado no board (Trash) com a cena ainda no arquivo: a cena continua
    // presa ao card apagado. O motor não grava nem extrai nele (`dead`) e NÃO
    // manda a cena de novo para a IA: antes isso mintava um card duplicado a
    // cada Trash. Restaurar o card do Trash devolve tudo (a próxima rodada
    // regrava se o arquivo mudou).
    // Só vale para card que EXISTE no Trash (soft-delete); registro de um card
    // que nem existe mais segue o caminho antigo (a cena volta a ser nova).
    // Registros sumidos cujo card morreu não pedem decisão — menos os de um card
    // no Trash: ficam no mapa (escondidos das decisões pelo snapshot) para que
    // restaurar o card não regrave as páginas sem a cena sumida antes de o
    // roteirista decidir (keep-bias).
    const alive = new Set(cards.filter((e) => !e.deleted_at).map((e) => e.id));
    const trashed = new Set(cards.filter((e) => e.deleted_at).map((e) => e.id));
    if (current()) aliveEventIds = new Set(cards.filter((e) => !e.deleted_at && e.type === 'event').map((e) => e.id));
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
    if (st.pending) {
      const job = st.pending;
      const spans = spansOf(cards, job.braindumpId, job.scenes.map((ps) => ps.offset));
      if (spans.length !== (job.spansSeen ?? 0)) { job.spansSeen = spans.length; job.spansSeenAt = now; }
      const verdict = decidePendingJob(job, spans.length, Date.now());
      if (verdict.action === 'release') {
        // A IA não produziu cards legíveis (a tempo, ou depois de terminar).
        // NADA é criado mecanicamente: as cenas seguem sem card, esperando; o
        // modo auto respeita um cooldown para novos jobs, o Sync now
        // re-enfileira na hora.
        console.warn('[fdx-sync] AI job produced no readable cards; releasing', { braindumpId: job.braindumpId, reason: verdict.reason });
        st.pending = undefined;
        st.lastAiFailureAt = now;
        const n = job.scenes.length;
        note(verdict.reason === 'completed_no_cards'
          ? `AI extraction finished with no cards for ${n} scene(s) — they are still waiting; Sync now retries`
          : verdict.reason === 'completed_unreadable'
            ? `AI extraction finished but its cards never became readable — ${n} scene(s) still waiting; Sync now retries`
            : `AI extraction produced no cards for ${n} scene(s) in time — they are still waiting; Sync now retries`);
        if (current()) clearPoll();
      } else if (verdict.action === 'wait') {
        jobPending = true;
        // Esta rodada fez o que o poll faria: um poll que esperava a vez (ou
        // armado para logo) é refeito no fim dela, na cadência normal.
        if (current() && pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
        for (const ps of job.scenes) waitingKeys.add(keyOf(ps.number, ps.headingNorm));
      } else {
        const adoptions = adoptBySpans(job.scenes, spans);
        job.scenes.forEach((ps, i) => {
          const idx = matches.findIndex((m) => !m.eventId && keyOf(m.scene.number, m.headingNorm) === keyOf(ps.number, ps.headingNorm));
          if (idx < 0) return; // a cena saiu do arquivo enquanto a IA rodava — os cards ficam (keep-bias)
          const a = adoptions[i];
          if (a) fromJob.set(idx, { eventId: a.eventId, own: a.own, bodyHash: ps.bodyHash });
        });
        st.pending = undefined;
        if (current()) clearPoll();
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
    if (!st.pending) {
      const freeIdx = matches.map((m, i) => (m.eventId ? -1 : i)).filter((i) => i >= 0);
      const group = contiguousGroups(freeIdx)[0];
      if (group && group.length) {
        const known = new Set<string>(Object.keys(st.events));
        for (const m of matches) if (m.eventId) known.add(m.eventId);
        const { offsets } = buildBraindumpProse(group.map((i) => matches[i].scene));
        const disowned = new Set((st.disownedJobs ?? []).map((j) => j.id));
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
            note(undefined);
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
      // Card no Trash: o registro fica, as lanes não rodam nele.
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
    // Lane 1 em 3 vias (decideLane1): as páginas que o APP tem agora, numa
    // leitura em lote por rodada — e só se algum card vai cair na lane 1 (base
    // diferente do arquivo). Leitura falhou: NENHUM card desta rodada é
    // sobrescrito (sem save e sem extração neles); o resto da rodada segue e a
    // re-tentativa (scheduleRetry) roda a mesma leitura de novo daqui a pouco.
    const pagesOf = new Map<string, ScenePages>();
    for (const [eventId, g] of byEvent) if (!undecided.has(eventId)) pagesOf.set(eventId, scenesToPages(eventId, g.scenes));
    /** O card é ECO de uma escrita do app nesta leitura: a base anda para as
     *  páginas do arquivo sem nada gravado nas do app (nunca 'apply', nunca
     *  journal; a extração do texto daqui é da lane do editor de roteiro).
     *  Envio: os cards do envio cujas páginas são as enviadas (ou qualquer uma,
     *  na releitura marcada: o shell gravou o que gravou). Restauração: os cards
     *  cujas páginas a cópia restaurada MUDOU (as de antes estão no eco) — não
     *  todo card com a base diferente do arquivo: um conflito ou um card atrás
     *  do arquivo em outro card seguem a 3 vias, e um card adotado agora (fora
     *  do eco) recebe as páginas. */
    const isEchoCard = (eventId: string, hash: string): boolean => {
      if (!echoLive) return false;
      if (restoreEcho) {
        const c = echo!.cards[eventId];
        return !!c && c.beforeHash !== hash;
      }
      if (echo!.kind === 'restore') return false;
      const c = echo!.cards[eventId];
      return !!c && (hash === c.sentHash || selfRound);
    };
    let appHtml: Map<string, string> | null = null;
    /** updatedAt de cada card na leitura em lote (para saber se ficou velha). */
    const appUpdatedAt = new Map<string, string | undefined>();
    let compareFailed = false;
    if ([...pagesOf].some(([id, p]) => st.events[id]?.savedHash !== p.hash && !isEchoCard(id, p.hash))) {
      try {
        const res = await listSceneTexts({ projectId: sid }, auth.token);
        if (!res || !Array.isArray(res.sceneTexts)) throw new Error('list-scene-texts returned no pages');
        appHtml = new Map(res.sceneTexts.map((t) => [t.eventId, String(t.html ?? '')]));
        for (const t of res.sceneTexts) appUpdatedAt.set(t.eventId, t.updatedAt);
      } catch (e) {
        compareFailed = true;
        console.warn('[fdx-sync] could not read the board pages to compare; holding every overwrite this round', e);
      }
    }
    let held = 0;
    const clearConflict = (eventId: string): void => {
      if (st.conflicts?.[eventId]) delete st.conflicts[eventId];
    };
    /** A base passa a ser `hash`: o que o servidor tem do motor para o card. */
    const setBase = (s: FdxEventState, hash: string): void => {
      s.savedHash = hash;
      delete s.attemptedHash;
    };
    if (current()) progress = { done: 0, total: byEvent.size };
    emit();
    let done = 0;
    /** A mensagem do histórico cheio (a cópia sem base de algum card não coube). */
    let historyFull: string | undefined;
    for (const [eventId, g] of byEvent) {
      try {
        guard();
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

        const pages = pagesOf.get(eventId) ?? scenesToPages(eventId, g.scenes);
        const state: FdxEventState = { ...(st.events[eventId] ?? {}) };
        // A IA já leu exatamente este texto (todas as cenas do card vieram do
        // job desta rodada, sem edição desde o enqueue) → extração carimbada.
        const aiRead = g.aiHashes.length === g.scenes.length && g.aiHashes.every((h, k) => h !== undefined && h === bodyHashOf(g.scenes[k]));
        if (aiRead) state.extractedHash = pages.hash;
        /** O ledger das páginas que o servidor tem (o da extração casa com o do save). */
        let extractLedger = pages.ledger;

        // O eco de uma escrita do app: a base anda, as páginas do app ficam.
        if (isEchoCard(eventId, pages.hash)) {
          // Restauração: nada foi "enviado" (sentHash vazio) — o aviso é só do envio.
          const sent = restoreEcho ? undefined : echo!.cards[eventId]?.sentHash;
          if (sent !== undefined && sent !== pages.hash) {
            console.warn('[fdx-sync] the written file does not match what was sent for this card; taking it as the base', { eventId });
          }
          setBase(state, pages.hash);
          state.extractedHash = pages.hash;
          clearConflict(eventId);
          if (restoreEcho) dropSentGuard(st, eventId);
          st.events[eventId] = state;
          continue;
        }
        // Guarda de envio: o Final Draft salvou o card COM o texto enviado — a
        // prova de que ele relê o arquivo; a guarda sai. Os bytes que o próprio
        // app gravou (a reconexão depois de reabrir o app ou trocar de story, o
        // eco de outro envio ou de uma restauração) não provam nada: a guarda
        // fica (appWrote). Vale também na rodada do eco, para os cards que ela
        // NÃO escreveu (os do eco já saíram acima): pular a guarda deixava a
        // 3 vias aplicar a cópia velha do Final Draft por cima do texto enviado.
        const sentGuard = st.sentGuards?.[eventId];
        if (sentGuard && pages.hash === sentGuard.sentHash && !appWrote(sentGuard)) dropSentGuard(st, eventId);

        // lane 1 — texto, em 3 vias (base = savedHash, arquivo, app)
        if (state.savedHash !== pages.hash) {
          if (!appHtml) {
            // Sem as páginas do app não há como saber se o roteirista editou
            // aqui: segura. O conflito que já houver fica, mas com a versão do
            // arquivo DESTA leitura (o arquivo segue diferente da base): é ela
            // que 'Use Final Draft's' aplica e que 'Keep mine' vira base —
            // com a versão velha, o conflito voltava logo depois do 'Keep mine'.
            const open = st.conflicts?.[eventId];
            if (open && open.fileHash !== pages.hash) st.conflicts = { ...st.conflicts, [eventId]: { ...open, fileHash: pages.hash } };
            held++;
            st.events[eventId] = state;
            continue;
          }
          let app = appHtml.get(eventId);
          let appHash = appPagesHash(app);
          // Um save do motor que o servidor gravou sem a resposta chegar: o app
          // tem exatamente as páginas que ele mandou, então elas são a base.
          if (state.attemptedHash !== undefined && appHash === state.attemptedHash) setBase(state, state.attemptedHash);
          // Guarda de envio: o Final Draft salvou OUTRA coisa no card enviado.
          // Com as páginas de antes do envio ('reverted': ele tinha a cópia velha
          // aberta) ou sem a prova de que releu o arquivo ('both'), vira
          // conflito — a 3 vias aplicaria o arquivo por cima do texto enviado. O
          // app já com o texto do arquivo converge; com a sonda dizendo fechado
          // (verifiedClosed), o save partiu do arquivo com o envio: 3 vias normal.
          const g = st.sentGuards?.[eventId];
          if (g) {
            if (appHash !== pages.hash && (pages.hash === g.beforeHash || !g.verifiedClosed)) {
              const since = st.conflicts?.[eventId]?.since ?? now;
              st.conflicts = {
                ...(st.conflicts ?? {}),
                [eventId]: {
                  since, baseHash: state.savedHash ?? '', fileHash: pages.hash, appHash: appHash ?? '',
                  kind: pages.hash === g.beforeHash ? 'reverted' : 'both',
                },
              };
              held++;
              st.events[eventId] = state;
              continue;
            }
            if (!appWrote(g)) dropSentGuard(st, eventId);
          }
          let verdict = decideLane1(state.savedHash, pages.hash, appHash);
          if (verdict === 'apply' || verdict === 'apply-journal') {
            // Numa rodada longa a leitura em lote envelhece: o roteirista pode
            // ter salvo este card aqui depois dela. Relê o card logo antes de
            // gravar por cima e decide de novo com o que ele tem agora.
            const fresh = await getSceneText({ projectId: sid, eventId }, auth.token);
            if (fresh?.updatedAt !== appUpdatedAt.get(eventId)) {
              app = fresh?.kind === 'saved' ? String(fresh.html ?? '') : undefined;
              appHash = appPagesHash(app);
              verdict = decideLane1(state.savedHash, pages.hash, appHash);
            }
          }
          if (verdict === 'conflict') {
            // Mudou aqui E no arquivo: nem lane 1 nem lane 2 até o roteirista decidir.
            const since = st.conflicts?.[eventId]?.since ?? now;
            st.conflicts = { ...(st.conflicts ?? {}), [eventId]: { since, baseHash: state.savedHash!, fileHash: pages.hash, appHash: appHash! } };
            held++;
            st.events[eventId] = state;
            continue;
          }
          // O editor de roteiro desta story tem texto digitado ainda sem gravar:
          // a região dele é a de antes, e o save dele (3 s depois) gravaria o
          // texto velho + o digitado por cima do arquivo. Segura: o texto dele
          // chega primeiro e a rodada que vem depois (setFdxScriptPending)
          // decide com ele (conflito, se ele mexeu neste card).
          if ((verdict === 'apply' || verdict === 'apply-journal') && scriptPending.has(sid)) {
            held++;
            if (current()) heldForScript = true;
            st.events[eventId] = state;
            continue;
          }
          // Base desconhecida e o app com outro texto: o arquivo não refaz o
          // texto do app, então ele vai antes para o histórico. Sem cópia
          // (histórico cheio, quota), NADA é gravado: vira conflito (base '') e
          // o roteirista decide — e, com o histórico cheio, sabe como liberar lugar.
          if (verdict === 'apply-journal' && app) {
            guard();
            const kept = journalAppText(sid, eventId, 'unknown-base', app, cardHeadingOf(eventId, st));
            if (kept !== 'ok') {
              if (kept === 'full' || kept === 'full-reason') historyFull = journalFailure(kept, 'unknown-base');
              const since = st.conflicts?.[eventId]?.since ?? now;
              st.conflicts = { ...(st.conflicts ?? {}), [eventId]: { since, baseHash: '', fileHash: pages.hash, appHash: appHash ?? '' } };
              held++;
              st.events[eventId] = state;
              continue;
            }
          }
          clearConflict(eventId);
          if (verdict === 'converge') {
            setBase(state, pages.hash); // o app já tem o texto do arquivo: sem save
          } else if (verdict !== 'skip') {
            const out = withAppTitlePage(eventId, pages, app); // a folha de rosto do app fica
            // A tentativa vai para o mapa ANTES do save: se a resposta se perder
            // com o servidor tendo gravado, a próxima rodada reconhece as páginas.
            guard();
            state.attemptedHash = pages.hash;
            st.events[eventId] = state;
            await saveSceneText(
              { projectId: sid, eventId, html: out.html, ledger: out.ledger, ...(state.extractedHash === pages.hash ? { stampExtracted: true } : {}) },
              auth.token,
            );
            noteCoworkWrite(sid, eventId);
            guard(); // um Undo no meio do save: a tentativa fica (attemptedHash), a base não anda
            setBase(state, pages.hash);
            extractLedger = out.ledger;
            summary.saved++;
          }
        } else {
          clearConflict(eventId); // o arquivo voltou à base: não há o que decidir
        }
        // A base é o que o motor JÁ gravou: vai para o mapa antes da lane 2, que
        // pode falhar (a extração que falhar re-tenta na próxima rodada; o save não).
        st.events[eventId] = state;
        // lane 2 — extração (só com corpo e só se mudou desde a última extração)
        if (pages.paragraphs > 0 && state.extractedHash !== pages.hash) {
          guard();
          await enqueueSceneExtraction({ projectId: sid, eventId, userId: auth.userId, sceneText: pages.text, ledger: extractLedger }, auth.token);
          guard();
          state.extractedHash = pages.hash;
          summary.extracted++;
          pulseExtractionGlobal(sid);
        }
      } catch (e) {
        if (e === ROUND_UNDONE) throw e;
        summary.errors++;
        console.warn('[fdx-sync] card failed', eventId, e);
      } finally {
        done++;
        if (current()) progress = { done, total: byEvent.size };
        emit();
      }
    }

    // ---- Cenas novas → job de IA (primeiro grupo contíguo) -----------------
    // O eco de uma escrita do app nunca minta card: uma cena que ele não
    // re-casou espera a próxima rodada normal.
    if (newIdx.length && !jobPending && !st.pending && !selfRound) {
      const cooldownActive = !manual && !!st.lastAiFailureAt && Date.now() - Date.parse(st.lastAiFailureAt) < AI_FAILURE_COOLDOWN_MS;
      if (cooldownActive) {
        note(`AI extraction failed recently — ${newIdx.length} new scene(s) waiting; Sync now retries`);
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
        guard();
        // Undo durante o enqueue: o job (se o servidor o aceitou) é de uma
        // sincronização desfeita — os cards dele vão para o Trash ao pousar.
        const disownIfUndone = (): void => { if (revoked()) disownJobAfterUndo(sid, braindumpId); };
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
        ).catch((e) => { disownIfUndone(); throw e; });
        if (revoked()) { disownIfUndone(); throw ROUND_UNDONE; }
        st.pending = job;
        // Com o ponto de desfazer desta story vivo, o job é da sincronização que
        // um Undo desfaz (seja qual for a rodada: a primeira, uma re-tentativa,
        // o grupo seguinte de cenas novas): os cards dele vão para o Trash.
        undoPoints.get(sid)?.jobIds.push(braindumpId);
        summary.enqueuedForAi = scenes.length;
        pulseExtractionGlobal(sid);
        if (current()) {
          clearPoll();
          schedulePoll();
        }
        if (newIdx.length > group.length) {
          console.info('[fdx-sync] more new scenes waiting for the next AI job', { waiting: newIdx.length - group.length });
        }
      }
    } else if (jobPending && current()) {
      schedulePoll();
    }

    // Keep-bias: cenas que sumiram do arquivo ficam no mapa, marcadas.
    for (const r of missing) {
      nextScenes[r.id] = { ...r, missingSince: r.missingSince ?? now };
    }
    summary.missing = missing.filter((r) => !r.decision && !trashed.has(r.eventId)).length;
    st.scenes = nextScenes;
    // Respostas do strip que remapearam cards DURANTE esta rodada: o mapa novo
    // foi montado antes delas e as desfaria (o registro voltaria para o card
    // morto). A lista é da story do módulo.
    if (current()) {
      const replayed = remapsDuringRun.length > 0;
      for (const r of remapsDuringRun) remapStoreCard(st, r.from, r.toId);
      remapsDuringRun = [];
      if (replayed) rerunAfter = true;
    }
    // Estado de cards que nenhum registro referencia mais é lixo.
    const referenced = new Set(Object.values(st.scenes).map((r) => r.eventId));
    for (const k of Object.keys(st.events)) if (!referenced.has(k)) delete st.events[k];
    // Conflito de card que não está vivo (Trash, apagado de vez) ou que não tem
    // mais NENHUMA cena no arquivo (o mapa não o segura, ou só por cenas
    // sumidas) sai: não há versão do arquivo para comparar — a pergunta de cena
    // sumida assume.
    if (st.conflicts) {
      const liveCards = new Set(Object.values(st.scenes).filter((r) => !r.missingSince).map((r) => r.eventId));
      for (const k of Object.keys(st.conflicts)) if (!liveCards.has(k) || !alive.has(k)) delete st.conflicts[k];
      if (!Object.keys(st.conflicts).length) st.conflicts = undefined;
    }
    // Guardas de envio de cards que o mapa não segura mais saem.
    if (st.sentGuards) for (const k of Object.keys(st.sentGuards)) if (!referenced.has(k)) dropSentGuard(st, k);
    // O eco foi processado (ou a escrita não aconteceu): sai do mapa.
    if (echo && st.expectedEcho === echo) st.expectedEcho = undefined;
    // Os bytes de antes de um envio que o shell não releu (unverified): nada dele
    // está no arquivo, então não há "Sent" a mostrar nem Undo.
    if (echoNoWrite && echo!.sendId && st.lastSend?.sendId === echo!.sendId) st.lastSend = undefined;
    guard(); // o mapa desfeito nunca é gravado (nem mesclado abaixo)
    persistStore(sid, st);
    if (storyId === sid && store !== st) {
      // A story saiu e voltou no meio da rodada (A → B → A): o store do módulo
      // foi relido do disco ANTES desta gravação e não tem o que a rodada fez.
      // Mapa, estado por card, conflitos, job de IA, eco e guardas de envio vêm
      // da rodada; arquivo, `connected` e auto ficam os de agora (a volta pode
      // tê-los mexido).
      Object.assign(store, {
        scenes: st.scenes, events: st.events, conflicts: st.conflicts, pending: st.pending,
        lastAiFailureAt: st.lastAiFailureAt, disownedJobs: st.disownedJobs,
        expectedEcho: st.expectedEcho, sentGuards: st.sentGuards,
      });
      persistStore(sid, store);
    }

    summary.at = new Date().toISOString();
    if (held) summary.held = held;
    completed = true;
    if (current()) {
      lastRunPayload = payload;
      trashedIds = new Set(Object.values(st.scenes).map((r) => r.eventId).filter((id) => trashed.has(id)));
      lastRun = summary;
      lastSyncAt = summary.at;
      // Só a rodada da leitura mais nova limpa o 'mudou': uma re-tentativa roda
      // a leitura de antes, e um save mais novo (auto OFF) continua esperando.
      if (payload === lastPayload || !lastPayload?.ok) dirty = false;
      const failures: string[] = [];
      if (compareFailed) failures.push(COMPARE_FAILED_ERROR);
      if (summary.errors > 0) failures.push(`${summary.errors} card(s) failed — the next run retries them`);
      status = failures.length ? 'error' : 'idle';
      if (failures.length) lastError = [...failures, ...(historyFull ? [historyFull] : [])].join(' ');
      else if (historyFull) lastError = lastError ? `${lastError} ${historyFull}` : historyFull;
      // Cards parados por falha (sem as páginas do app, card com erro): sem
      // re-tentativa, um card recém-adotado ficava sem páginas até o próximo
      // save do Final Draft (com auto OFF, até o Sync now).
      if ((compareFailed && held > 0) || summary.errors > 0) scheduleRetry(payload);
      else { clearRetry(); resetRetrySeries(); }
    }
    announced = true;
    try {
      window.dispatchEvent(new CustomEvent('ff-fdx-synced', { detail: { storyId: sid, summary } }));
    } catch { /* ambiente sem window (teste) */ }
  } catch (e) {
    if (e === ROUND_UNDONE) {
      // Desfeita no meio: nada a mostrar (o Undo já pôs a UI em "arquivo não
      // encontrado") e nada a re-tentar.
      console.info('[fdx-sync] round stopped: its file was undone');
    } else {
      if (current()) {
        status = 'error';
        lastError = (e as Error)?.message || String(e);
        scheduleRetry(payload);
      }
      console.warn('[fdx-sync] run failed', e);
    }
  } finally {
    progress = undefined;
    emit();
    // A rodada que gravou páginas e falhou depois (o job de IA recusado, um
    // Undo no meio) também avisa: a base desses cards já andou, a re-tentativa
    // não grava de novo (saved 0), e a página de roteiro, sem o aviso, seguia
    // mostrando o texto que o arquivo trocou.
    if (!announced && summary.saved > 0) {
      try {
        window.dispatchEvent(new CustomEvent('ff-fdx-synced', { detail: { storyId: sid, summary } }));
      } catch { /* ambiente sem window (teste) */ }
    }
  }
  return completed;
}

/** Só para testes: zera o estado do módulo. */
export function __resetFdxSyncForTests(): void {
  clearDebounce();
  clearPoll();
  storyId = null; boundAuth = null; store = emptyStore(); active = false; lastPayload = null;
  lastRunPayload = null; trashedIds = new Set(); remapsDuringRun = []; rerunAfter = false;
  fileMissing = undefined; resumeTriedFor = null; candidate = null; undoPoints.clear(); lastRoundPayload = null;
  status = 'idle'; lastError = undefined; lastSyncAt = undefined; lastChangeAt = undefined; dirty = false;
  running = false; pendingPayload = null; pendingManual = false; progress = undefined; lastRun = undefined;
  watchId = undefined; lastSeq = undefined; sharedWith = null; turnWaiters.length = 0;
  clearRetry(); resetRetrySeries(); storeEpochs.clear(); watchGen = 0; releaseGen = 0; latestPush = null; journalCache = null;
  resolving.clear();
  resolvingConflicts.clear();
  clearOutgoing();
  sending = false; cardTitles = new Map(); aliveEventIds = new Set();
  scriptPending.clear(); heldForScript = false; coworkWrites.clear();
  if (scriptSavedListener) {
    try { window.removeEventListener('ff-script-saved', scriptSavedListener); } catch { /* sem window */ }
    scriptSavedListener = null;
  }
  if (offChanged) { offChanged(); offChanged = null; }
  listeners.clear();
}
