// Contrato de canais IPC (compartilhado main <-> preload). Single source of truth.
// O preload (renderer-facing) e o bridge (main) referenciam estes nomes.

export const IPC = {
  // invoke (renderer -> main, com retorno)
  OPEN_EXTERNAL: 'shell:openExternal',
  DB_QUERY: 'db:query', // { sql, params, mode: 'run'|'all'|'get' } -> resultado
  DB_BATCH: 'db:batch', // { ops: {sql,params}[] } em uma transação -> void
  UPDATE_INSTALL: 'shell:updateInstall', // invoke: relaunch p/ instalar update (AD-09)
  FDX_OPEN: 'fdx:open', // invoke: dialog + inicia watch de um .fdx/.fountain -> FdxPayload | null
  FDX_WATCH: 'fdx:watch', // invoke: { path } — retoma o watch de um .fdx/.fountain conhecido, sem dialog -> FdxPayload | null (arquivo sumiu)
  FDX_CLOSE: 'fdx:close', // invoke: para o watch atual -> void
  FDX_SEND: 'fdx:send', // invoke: FdxSendRequest -> FdxSendResult (remendo cirúrgico no .fdx observado; dryRun = só confere)
  FDX_PROBE: 'fdx:probe', // invoke: { path } -> FdxProbeResult (aberto no Final Draft? marcadores de produção)
  FDX_BACKUPS: 'fdx:backups', // invoke: { path } -> FdxBackupEntry[] (as cópias do arquivo, da mais nova à mais antiga)
  FDX_RESTORE: 'fdx:restore', // invoke: FdxRestoreRequest -> FdxSendResult (guarda os bytes atuais antes)
  FDX_REVEAL: 'fdx:reveal', // invoke: { path } -> boolean (mostra na pasta: o arquivo observado, sua cópia visível ou uma cópia dele)

  // send (main -> renderer, push)
  DEEP_LINK: 'shell:deepLink', // payload: DeepLinkPayload
  OS_EVENT: 'shell:osEvent', // payload: { event: 'resumed' | 'before-quit' }
  UPDATE: 'shell:update', // payload: { type: 'available' | 'downloaded', version?: string }
  MENU: 'shell:menu', // payload: { event: string } — item do menu nativo acionado (SCR-0027)
  FDX_CHANGED: 'fdx:changed', // payload: FdxPayload — o .fdx observado mudou no disco
} as const;

/** Tipo de linha de um parágrafo do roteiro — os MESMOS valores do editor de
 *  roteiro (data-line-type), para o cowork salvar texto tipado sem re-adivinhar. */
export type FdxParaType = 'scene' | 'description' | 'character' | 'parenthetical' | 'dialogue' | 'transition';
export interface FdxParagraph {
  type: FdxParaType;
  text: string;
  /** O id do próprio Final Draft (`<Paragraph id="GUID">`, FD 13+): a âncora de
   *  uma escrita cirúrgica. Ausente em arquivos antigos, .fountain e payloads antigos. */
  id?: string;
  /** O app não representa este parágrafo fielmente (veio de um <DualDialogue>):
   *  a cena que o contém nunca é remendada. */
  opaque?: boolean;
}

/** Uma cena extraída do .fdx (heading + corpo até a próxima cena). */
export interface FdxScene {
  index: number;
  number: string; // nº da cena (SceneProperties/Paragraph Number, ou sequencial)
  heading: string;
  snippet: string; // primeira linha de ação/diálogo (preview do card)
  lineCount: number; // parágrafos no corpo da cena
  characters: string[]; // personagens que falam nesta cena (cues de Character)
  /** Parágrafos tipados do corpo (sem o heading), em ordem. Ausente em payloads antigos. */
  paragraphs?: FdxParagraph[];
  /** id do Final Draft do parágrafo do slugline (FD 13+). */
  headingId?: string;
  /** Algum parágrafo da cena é `opaque`. */
  opaque?: boolean;
}

/** Os bytes do arquivo nesta leitura (fase 0 do "Send to Final Draft"). */
export interface FdxFileMeta {
  /** sha256 (hex) dos bytes exatos lidos. */
  sha256: string;
  size: number;
  mtimeMs: number;
  eol: 'lf' | 'crlf' | 'mixed' | 'none';
  bom: boolean;
  /** false = os bytes não eram UTF-8 válido (ou UTF-16 com BOM, no .fountain) e
   *  foram decodificados com troca/fallback: nunca regravar este arquivo. */
  encodingOk: boolean;
}

/** A cópia fixa que o shell guardou do arquivo (userData/cowork/…): nunca
 *  sobrescrita nem apagada pelo app. `original` = tirada quando o roteirista
 *  escolheu o arquivo; `earliest` = o cowork já existia antes desta versão, é a
 *  cópia mais antiga que o app tem. */
export interface FdxBackupInfo {
  kind: 'original' | 'earliest';
  pinnedAt: string;
  sha256: string;
  path: string;
}

/** Snapshot de um roteiro observado (.fdx ou .fountain).
 *  .fdx: parseado aqui no main (fdx/parse.ts), `scenes` já vem pronto.
 *  .fountain: o parser Fountain vive SÓ no renderer (src/lib/fountain.ts), então
 *  o main manda o texto cru em `source` e o renderer monta as cenas
 *  (src/lib/fountainCowork.ts, via fdxClient) antes de qualquer consumidor ver. */
export interface FdxPayload {
  path: string;
  fileName: string;
  ok: boolean; // leitura bem-sucedida (false = mid-write / não é roteiro / erro)
  /** Ausente = 'fdx' (payloads antigos). */
  format?: 'fdx' | 'fountain';
  /** Só em `format: 'fountain'`: o texto do arquivo, já decodificado. */
  source?: string;
  title?: string;
  sceneCount: number;
  paragraphCount: number;
  scenes: FdxScene[];
  fullText: string; // roteiro reconstruído (entrada da extração por IA)
  updatedAt: string; // ISO do momento da leitura
  error?: string;
  /** Os bytes desta leitura (ausente em shells antigos e quando a leitura falhou). */
  meta?: FdxFileMeta;
  /** Geração do watch: sobe a cada startWatch. A leitura inicial (fdx:open /
   *  fdx:watch) e os pushes do mesmo watch levam o mesmo valor. */
  watchId?: number;
  /** Ordem das leituras dentro de um watch: 0 na leitura inicial, +1 por push. */
  seq?: number;
  /** A cópia fixa do arquivo (ver FdxBackupInfo). Ausente se a cópia falhou. */
  backup?: FdxBackupInfo;
  /** Marcadores de produção do .fdx (ausente em .fountain e em shells antigos). */
  flags?: FdxFileFlags;
  /** 'self' = a releitura logo depois de uma escrita do próprio app (envio,
   *  Undo, restauração): o motor a trata como eco, nunca como save do Final Draft. */
  origin?: 'self';
}

// ---- Fase 1 do "Send to Final Draft": escrita no .fdx observado ----------

/** Marcadores de produção do .fdx (fase 1 do "Send to Final Draft"): com
 *  qualquer um ligado o app não grava no arquivo. */
export interface FdxFileFlags {
  /** `<Revisions RevisionMode="Yes">`: o FD está marcando revisões. */
  revisionMode: boolean;
  /** `<LockedPages>` com conteúdo: páginas travadas (rascunho de produção). */
  lockedPages: boolean;
  /** Todo parágrafo do corpo (e todo slugline) tem `id` (FD 13+). */
  hasIds: boolean;
}

/** Uma operação de envio numa cena do arquivo. Âncora = `id` do parágrafo do
 *  FD. `expect` = o texto LIMPO (como o parse.ts o devolve) que o plano viu no
 *  arquivo: o shell recusa se o XML de agora não bate. Texto novo é o do app,
 *  já limpo (sem quebras). */
export type FdxSendOp =
  | { op: 'edit'; id: string; expect: string; text: string; /** só quando o tipo muda */ type?: FdxParaType }
  | { op: 'insert'; /** o slugline da cena ou um parágrafo dela (o anterior no plano) */ afterId: string; /** UUID v4 minúsculo novo */ newId: string; type: FdxParaType; text: string }
  | { op: 'delete'; id: string; expect: string };

/** Uma cena do arquivo a remendar. */
export interface FdxSendScene {
  /** Chave do lado do app (`<eventId>#<índice da cena no card>`), devolvida nos resultados. */
  key: string;
  headingId: string;
  /** Texto limpo do slugline que o plano viu (guarda). */
  expectHeading: string;
  ops: FdxSendOp[];
}

export interface FdxSendRequest {
  /** Tem de ser o arquivo que o shell está observando agora (allow-list). */
  path: string;
  /** sha256 da leitura de onde o plano saiu: o shell relê e recusa se mudou. */
  baseSha256: string;
  scenes: FdxSendScene[];
  /** Valida, remenda e confere em memória; não grava nada. */
  dryRun?: boolean;
  /** O roteirista confirmou que o arquivo está fechado no Final Draft. Só é
   *  exigido onde a sonda não detecta (FdxProbeResult.detectable = false). */
  confirmedClosed?: boolean;
  /** Rótulo para a lista de cópias ("Sent 3 scenes"). */
  label?: string;
}

/** Por que o envio inteiro não foi feito (nada gravado). */
export type FdxSendRefusal =
  | 'not-watched' // o caminho não é o arquivo observado
  | 'not-fdx' // .fountain ou outro formato
  | 'base-changed' // o arquivo mudou desde a leitura do plano
  | 'open-elsewhere' // aberto por outro programa (Final Draft) — sonda win32
  | 'not-confirmed-closed' // plataforma sem sonda e sem confirmedClosed
  | 'encoding' // bytes não são UTF-8 válido
  | 'revision-mode'
  | 'locked-pages'
  | 'no-ids' // arquivo sem ids de parágrafo (FD antigo)
  | 'link' // symlink/junction para outro lugar ou nlink > 1
  | 'no-backup' // a cópia "before" (ou a fixa) não pôde ser feita e conferida
  | 'scenes' // alguma cena foi recusada (ver scenes[].refusal); nada gravado
  | 'verify-failed' // o resultado não conferiu (em memória ou em disco; disco restaurado)
  | 'io'
  | 'busy'; // outro envio/restauração em curso

/** Por que UMA cena não pode ser remendada. */
export type FdxSceneRefusal =
  | 'heading-not-found' | 'heading-changed' | 'para-not-found' | 'para-changed' | 'para-outside-scene'
  | 'opaque' // DualDialogue ou outro bloco que o app não representa
  | 'mixed-formatting' // a edição cruza runs com formatação diferente (negrito, revisão, tag…)
  | 'type-not-editable' // apagar/retipar um parágrafo que não é dos 6 tipos do editor (New Act, Shot…)
  | 'duplicate-id'
  | 'notes'; // uma marca do FD guardada por posição (texto apagado de revisão, nota ilegível) que o app não sabe levar junto

export interface FdxSendSceneResult { key: string; ok: boolean; refusal?: FdxSceneRefusal; paragraphId?: string; detail?: string }

/** Uma cópia do arquivo guardada pelo shell (userData/cowork/<pasta do arquivo>). */
export interface FdxBackupEntry {
  kind: 'original' | 'earliest' | 'before' | 'after' | 'before-restore';
  at: string;
  sha256: string;
  size: number;
  path: string;
  sendId?: string;
  label?: string;
}

export interface FdxSendResult {
  /** true = gravado e conferido (ou, em dryRun, tudo remendável). */
  ok: boolean;
  refusal?: FdxSendRefusal;
  /** Frase em inglês pronta para a UI quando ok = false. */
  message?: string;
  /** Com ok = false e refusal 'verify-failed': o app GRAVOU (sha256After), mas
   *  não conseguiu reler o arquivo para conferir (outro programa o segurava). Ele
   *  deve ter o texto novo; a próxima leitura diz. */
  unverified?: true;
  scenes: FdxSendSceneResult[];
  sha256Before?: string;
  /** sha256 dos bytes gravados (ausente em dryRun). */
  sha256After?: string;
  sendId?: string;
  backups?: { before?: FdxBackupEntry; after?: FdxBackupEntry; /** cópia visível ao lado do arquivo, criada no 1º envio */ visibleCopy?: string };
  /** A releitura do arquivo depois da escrita, na mesma fila do watcher
   *  (watchId/seq seguem a ordem dos pushes), com origin 'self'. */
  payload?: FdxPayload;
}

/** O que a sonda sabe do arquivo agora. */
export interface FdxProbeResult {
  exists: boolean;
  /** win32: outro programa segura o arquivo sem deixar escrever (o Final Draft
   *  com o documento aberto, um sincronizador). */
  openElsewhere: boolean;
  /** false = esta plataforma não detecta isso (macOS): a UI pede a confirmação. */
  detectable: boolean;
  readOnly: boolean;
  sha256?: string;
  flags?: FdxFileFlags;
}

/** Restaurar uma cópia por cima do arquivo (Backups… e Undo do envio). */
export interface FdxRestoreRequest {
  path: string;
  /** Uma FdxBackupEntry.path da lista deste arquivo, ou a cópia visível. */
  backupPath: string;
  /** sha256 do arquivo que a UI viu: recusa ('base-changed') se mudou. */
  expectSha256: string;
  confirmedClosed?: boolean;
}

/** Eventos emitidos pelos itens do menu nativo (SCR-0027). */
export type MenuEvent =
  | 'story.new'
  | 'story.save'
  | 'commands.cmdk.open'
  | 'tour.open'
  | 'help.about.open'
  | 'updater.check'
  | 'fdx.open';

export interface DeepLinkPayload {
  scheme: string;
  host: string;
  path: string;
  query: Record<string, string>;
}

export type OsEvent = 'resumed' | 'before-quit' | 'online' | 'offline';
export type UpdatePayload = { type: 'available' | 'downloaded'; version?: string };

/** Scheme do protocolo de deep link registrado no OS. */
export const DEEP_LINK_SCHEME = 'filmassistant';

/** Parse de uma URL filmassistant://host/path?query em DeepLinkPayload. */
export function parseDeepLink(url: string): DeepLinkPayload | null {
  try {
    const u = new URL(url);
    const scheme = u.protocol.replace(/:$/, '');
    if (scheme !== DEEP_LINK_SCHEME) return null;
    const query: Record<string, string> = {};
    u.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    return { scheme, host: u.hostname, path: u.pathname, query };
  } catch {
    return null;
  }
}
