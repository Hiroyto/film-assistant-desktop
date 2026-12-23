// Tipagem ambiente da borda desktop (AD-07). Permite ao renderer detectar o shell:
//   if (window.electronAPI) { /* desktop */ } else { /* web */ }
// A superfície cresce nas Tarefas 06/07 (IPC: db.query, fs, deep-link, os.resumed...).

export {};

declare global {
  /** Payload de um deep link filmassistant:// recebido (emitido pelo shell — Tarefa 06). */
  interface DeepLinkPayload {
    scheme: string;
    host: string;
    path: string;
    query: Record<string, string>;
  }

  /** Tipo de linha de um parágrafo (mesmos valores do editor: data-line-type). */
  type FdxParaType = 'scene' | 'description' | 'character' | 'parenthetical' | 'dialogue' | 'transition';
  interface FdxParagraph {
    type: FdxParaType;
    text: string;
    /** O id do próprio Final Draft (`<Paragraph id="GUID">`, FD 13+): a âncora
     *  de uma escrita cirúrgica. Ausente em arquivos antigos, .fountain e payloads antigos. */
    id?: string;
    /** O app não representa este parágrafo fielmente (veio de um <DualDialogue>):
     *  a cena que o contém nunca é remendada. */
    opaque?: boolean;
  }

  /** Uma cena extraída do .fdx (heading + corpo até a próxima cena). */
  interface FdxScene {
    index: number;
    number: string;
    heading: string;
    snippet: string;
    lineCount: number;
    characters: string[];
    /** Parágrafos tipados do corpo (sem o heading). Ausente em payloads antigos. */
    paragraphs?: FdxParagraph[];
    /** id do Final Draft do parágrafo do slugline (FD 13+). */
    headingId?: string;
    /** Algum parágrafo da cena é `opaque`. */
    opaque?: boolean;
  }

  /** Os bytes do arquivo nesta leitura (fase 0 do "Send to Final Draft"). */
  interface FdxFileMeta {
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
  interface FdxBackupInfo {
    kind: 'original' | 'earliest';
    pinnedAt: string;
    sha256: string;
    path: string;
  }

  /** Snapshot de um roteiro observado (emitido pelo shell). Um .fdx chega com
   *  `scenes` pronto; um .fountain chega com o texto em `source` e o fdxClient
   *  monta as cenas (lib/fountainCowork) antes de entregar a quem consome. */
  interface FdxPayload {
    path: string;
    fileName: string;
    ok: boolean;
    /** Ausente = 'fdx' (payloads antigos). */
    format?: 'fdx' | 'fountain';
    /** Só em `format: 'fountain'`, e só entre o shell e o fdxClient. */
    source?: string;
    title?: string;
    sceneCount: number;
    paragraphCount: number;
    scenes: FdxScene[];
    fullText: string;
    updatedAt: string;
    error?: string;
    /** Os bytes desta leitura (ausente em shells antigos e quando a leitura falhou). */
    meta?: FdxFileMeta;
    /** Geração do watch no shell: sobe a cada startWatch. A leitura inicial
     *  (fdx:open / fdx:watch) e os pushes do mesmo watch levam o mesmo valor. */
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

  // ---- Fase 1 do "Send to Final Draft": escrita no .fdx observado --------

  /** Marcadores de produção do .fdx (fase 1 do "Send to Final Draft"): com
   *  qualquer um ligado o app não grava no arquivo. */
  interface FdxFileFlags {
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
  type FdxSendOp =
    | { op: 'edit'; id: string; expect: string; text: string; /** só quando o tipo muda */ type?: FdxParaType }
    | { op: 'insert'; /** o slugline da cena ou um parágrafo dela (o anterior no plano) */ afterId: string; /** UUID v4 minúsculo novo */ newId: string; type: FdxParaType; text: string }
    | { op: 'delete'; id: string; expect: string };

  /** Uma cena do arquivo a remendar. */
  interface FdxSendScene {
    /** Chave do lado do app (`<eventId>#<índice da cena no card>`), devolvida nos resultados. */
    key: string;
    headingId: string;
    /** Texto limpo do slugline que o plano viu (guarda). */
    expectHeading: string;
    ops: FdxSendOp[];
  }

  interface FdxSendRequest {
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
  type FdxSendRefusal =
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
  type FdxSceneRefusal =
    | 'heading-not-found' | 'heading-changed' | 'para-not-found' | 'para-changed' | 'para-outside-scene'
    | 'opaque' // DualDialogue ou outro bloco que o app não representa
    | 'mixed-formatting' // a edição cruza runs com formatação diferente (negrito, revisão, tag…)
    | 'type-not-editable' // apagar/retipar um parágrafo que não é dos 6 tipos do editor (New Act, Shot…)
    | 'duplicate-id'
    | 'notes'; // uma marca do FD guardada por posição (texto apagado de revisão, nota ilegível) que o app não sabe levar junto

  interface FdxSendSceneResult { key: string; ok: boolean; refusal?: FdxSceneRefusal; paragraphId?: string; detail?: string }

  /** Uma cópia do arquivo guardada pelo shell (userData/cowork/<pasta do arquivo>). */
  interface FdxBackupEntry {
    kind: 'original' | 'earliest' | 'before' | 'after' | 'before-restore';
    at: string;
    sha256: string;
    size: number;
    path: string;
    sendId?: string;
    label?: string;
  }

  interface FdxSendResult {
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
  interface FdxProbeResult {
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
  interface FdxRestoreRequest {
    path: string;
    /** Uma FdxBackupEntry.path da lista deste arquivo, ou a cópia visível. */
    backupPath: string;
    /** sha256 do arquivo que a UI viu: recusa ('base-changed') se mudou. */
    expectSha256: string;
    confirmedClosed?: boolean;
  }

  interface ElectronAPI {
    readonly isDesktop: true;
    readonly platform: NodeJS.Platform | string;

    // --- Superfície adicionada na Tarefa 06 (shell/ipc, deep-links) — opcional aqui. ---
    /** Abre uma URL no browser externo do OS (shell.openExternal). */
    openExternal?: (url: string) => Promise<void> | void;
    /** Query SQL parametrizada no SQLite local (BC-08). */
    dbQuery?: (req: { sql: string; params?: unknown[]; mode: 'run' | 'all' | 'get' }) => Promise<any>;
    /** Batch transacional de statements (BC-08). */
    dbBatch?: (req: { ops: { sql: string; params?: unknown[] }[] }) => Promise<any>;
    /** Inscreve um handler para deep links filmassistant://. Retorna unsubscribe. */
    onDeepLink?: (handler: (payload: DeepLinkPayload) => void) => () => void;
    /** Inscreve handler de eventos OS lifecycle (resume/before-quit/online/offline). Retorna unsubscribe. */
    onOsEvent?: (event: 'resumed' | 'before-quit' | 'online' | 'offline', handler: () => void) => () => void;
    /** Inscreve handler de eventos de auto-update (AD-09). Retorna unsubscribe. */
    onUpdate?: (handler: (info: { type: 'available' | 'downloaded'; version?: string }) => void) => () => void;
    /** Inscreve handler de itens do menu nativo (SCR-0027). Retorna unsubscribe. */
    onMenu?: (handler: (event: string) => void) => () => void;
    /** Relaunch para instalar o update baixado (SCR-0029). */
    installUpdate?: () => Promise<void>;

    // --- Protótipo coworking .fdx (SOMENTE LEITURA) ---
    /** Abre um seletor de .fdx e começa a observá-lo. Retorna o snapshot inicial. */
    openFdx?: () => Promise<FdxPayload | null>;
    /** Volta a observar um .fdx conhecido (sem seletor). null = o arquivo sumiu. */
    watchFdx?: (path: string) => Promise<FdxPayload | null>;
    /** Para de observar o .fdx atual. */
    closeFdx?: () => Promise<void>;
    /** Inscreve handler para mudanças do .fdx observado. Retorna unsubscribe. */
    onFdxChanged?: (handler: (payload: FdxPayload) => void) => () => void;
    /** Remenda o .fdx observado (ou só confere, com dryRun). */
    sendFdx?: (req: FdxSendRequest) => Promise<FdxSendResult>;
    /** Sonda o arquivo: aberto no Final Draft? marcadores de produção? */
    probeFdx?: (path: string) => Promise<FdxProbeResult>;
    /** As cópias que o shell guardou do arquivo. */
    listFdxBackups?: (path: string) => Promise<FdxBackupEntry[]>;
    /** Restaura uma cópia por cima do arquivo (guarda os bytes atuais antes). */
    restoreFdxBackup?: (req: FdxRestoreRequest) => Promise<FdxSendResult>;
    /** Mostra o arquivo (ou uma cópia dele) na pasta. */
    revealFdxFile?: (path: string) => Promise<boolean>;
  }

  /**
   * Capacidades do main expostas pelo preload SOMENTE sob ELECTRON_IS_TEST=1.
   * Espelho de shell/src/test/testBridge.ts. Sua presença sinaliza "modo teste".
   */
  interface TestShell {
    emitOs: (event: string) => Promise<void>;
    emitDeepLink: (url: string) => Promise<boolean>;
    emitUpdate: (type: string, version?: string) => Promise<void>;
    installRequested: () => Promise<boolean>;
    menuStructure: () => Promise<any[]>;
    menuItemEnabled: (id: string) => Promise<boolean | null>;
    clickMenu: (event: string) => Promise<void>;
    clickMenuLabel: (label: string) => Promise<boolean>;
    lastOpenExternal: () => Promise<string | null>;
  }

  interface Window {
    /** Presente apenas quando a SPA roda dentro do shell Electron. */
    electronAPI?: ElectronAPI;
    /** Ponte de teste do shell — só em builds de paridade (ELECTRON_IS_TEST=1). */
    __TEST_SHELL__?: TestShell;
    /** Superfície que os parity specs consomem — montada por test-bridge/install.ts. */
    __TEST__?: Record<string, (...args: any[]) => any>;
  }
}
