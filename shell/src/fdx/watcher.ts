// Cowork de roteiro. Observa um arquivo Final Draft (.fdx) ou
// Fountain (.fountain) editado por OUTRO app e faz push para o renderer a cada save.
//
// - chokidar com awaitWriteFinish: só dispara quando o arquivo ESTABILIZA, o que
//   cobre save em curso e save atômico (temp -> rename) sem debounce manual.
// - .fdx: parse puro em ./parse (fast-xml-parser; imune a XXE), cenas prontas.
// - .fountain: o parser vive só no renderer (src/lib/fountain.ts); daqui sai o
//   texto cru (`source`) e o renderer monta as cenas (src/lib/fountainCowork.ts).
// - "Tempo real" = a cada SAVE do outro app (granularidade de disco), não por tecla.
// - Fase 0 do "Send to Final Draft": cada leitura OK leva `meta` (sha256/EOL/BOM
//   dos bytes, ./fileMeta), toda leitura leva `watchId` + `seq` (geração do
//   watch e ordem da leitura), e o open/watch leva `backup` (a cópia fixa do
//   arquivo em userData/cowork, ./backups).
// - Fase 1: o app ESCREVE no .fdx observado (./send: FDX_SEND, FDX_RESTORE…,
//   registrados aqui). Depois de cada escrita, uma releitura entra NESTA fila
//   (mesmo watchId, próxima seq) e sai com origin 'self' — e qualquer push
//   seguinte com o sha256 que o app gravou também, até aparecer outro sha.
//   Leitura OK de .fdx leva `flags` (revisão, páginas travadas, ids).
import { app, dialog, ipcMain, shell, BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { watch, FSWatcher } from 'chokidar';
import { IPC, FdxBackupInfo, FdxPayload } from '../ipc/channels';
import { sendToRenderer } from '../ipc/bridge';
import { parseFdx } from './parse';
import { decodeFdxBytes, decodeTextBytes, fileMetaOf } from './fileMeta';
import { pinBackup } from './backups';
import { createFdxSender } from './send';

let watcher: FSWatcher | null = null;

/** O watch ativo. As leituras dele (a inicial e os pushes) correm UMA por vez. */
interface WatchState {
  id: number;
  path: string;
  getWindow: () => BrowserWindow | null;
  /** Próxima seq: 0 = a leitura inicial (fdx:open / fdx:watch), +1 por push. */
  nextSeq: number;
  /** Há uma leitura em curso. */
  reading: boolean;
  /** Chegou save durante a leitura: ler de novo quando ela acabar. */
  queued: boolean;
  /** Quem pediu uma releitura (o eco de uma escrita do app): recebe a próxima
   *  leitura que COMEÇAR depois do pedido (null se o watch parar). */
  waiters: Array<(payload: FdxPayload | null) => void>;
  /** sha256 que o app acabou de gravar: leituras com ele saem origin 'self'
   *  (até uma leitura OK com outro sha). */
  selfSha?: string;
  /** Leituras seguidas que falharam com o arquivo preso por outro programa, e a
   *  próxima tentativa (ver retryLocked). */
  lockedReads: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

let active: WatchState | null = null;
let watchCounter = 0; // geração do watch: sobe a cada startWatch

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Extensões que o cowork observa. */
const SCREENPLAY_EXT = /[.](fdx|fountain)$/i;
const isFountainPath = (filePath: string): boolean => /[.]fountain$/i.test(filePath);

const emptyPayload = (filePath: string): FdxPayload => ({
  path: filePath,
  fileName: path.basename(filePath),
  ok: false,
  sceneCount: 0,
  paragraphCount: 0,
  scenes: [],
  fullText: '',
  updatedAt: new Date().toISOString(),
});

/** Lê o arquivo UMA vez como bytes (+ mtime). O stat vem ANTES da leitura: se o
 *  arquivo mudar no meio, o mtime fica mais velho que os bytes (nunca mais novo)
 *  e uma conferência futura por mtime erra para o lado seguro ("mudou"). */
async function readBytes(filePath: string): Promise<{ buf: Buffer; mtimeMs: number }> {
  const { mtimeMs } = await fs.promises.stat(filePath);
  const buf = await fs.promises.readFile(filePath);
  return { buf, mtimeMs };
}

/** Lê um .fountain e manda o TEXTO: quem parseia é o renderer. Texto puro não
 *  tem marca de "arquivo completo" como o XML do .fdx; o que dá para ver é o
 *  arquivo VAZIO de um save em curso (truncar -> escrever). Sem esta guarda, um
 *  snapshot vazio marcaria todas as cenas do board como "missing". */
async function readFountain(filePath: string, tries = 3): Promise<FdxPayload> {
  const base: FdxPayload = { ...emptyPayload(filePath), format: 'fountain' };
  for (let t = 0; t < tries; t++) {
    let bytes: { buf: Buffer; mtimeMs: number };
    try {
      bytes = await readBytes(filePath);
    } catch (e) {
      return { ...base, error: `read failed: ${(e as Error).message}` };
    }
    const { text: source, encodingOk } = decodeTextBytes(bytes.buf);
    if (!source.trim()) {
      if (t < tries - 1) { await delay(120); continue; }
      return { ...base, error: 'the file is empty (mid-save?)' };
    }
    return {
      ...base,
      ok: true,
      source,
      updatedAt: new Date().toISOString(),
      meta: fileMetaOf(bytes.buf, bytes.mtimeMs, encodingOk),
    };
  }
  return base;
}

/** Lê o roteiro observado no formato dele (pela extensão). */
function readScreenplay(filePath: string): Promise<FdxPayload> {
  return isFountainPath(filePath) ? readFountain(filePath) : readFdx(filePath);
}

/** Lê + parseia; retry curto se o XML parecer incompleto (save em curso). */
async function readFdx(filePath: string, tries = 3): Promise<FdxPayload> {
  const base: FdxPayload = { ...emptyPayload(filePath), format: 'fdx' };
  for (let t = 0; t < tries; t++) {
    let bytes: { buf: Buffer; mtimeMs: number };
    try {
      bytes = await readBytes(filePath);
    } catch (e) {
      return { ...base, error: `read failed: ${(e as Error).message}` };
    }
    const { text: xml, encodingOk } = decodeFdxBytes(bytes.buf);
    if (!/<FinalDraft\b[\s\S]*<\/FinalDraft>/i.test(xml)) {
      if (t < tries - 1) { await delay(120); continue; }
      return { ...base, error: 'incomplete .fdx file (mid-write?)' };
    }
    try {
      const { title, scenes, paragraphCount, fullText, flags } = parseFdx(xml);
      return {
        ...base,
        ok: true,
        title,
        scenes,
        sceneCount: scenes.length,
        paragraphCount,
        fullText,
        updatedAt: new Date().toISOString(),
        meta: fileMetaOf(bytes.buf, bytes.mtimeMs, encodingOk),
        flags,
      };
    } catch (e) {
      if (t < tries - 1) { await delay(120); continue; }
      return { ...base, error: `parse failed: ${(e as Error).message}` };
    }
  }
  return base;
}

/** Uma leitura do watch, carimbada com watchId + a próxima seq (dada na ordem
 *  em que as leituras COMEÇAM). */
async function readFor(w: WatchState): Promise<FdxPayload> {
  const seq = w.nextSeq++;
  return { ...(await readScreenplay(w.path)), watchId: w.id, seq };
}

/** origin 'self' numa leitura com o sha256 que o app gravou; uma leitura OK
 *  com outro sha encerra a marca. */
function markOrigin(w: WatchState, payload: FdxPayload): FdxPayload {
  const sha = payload.ok ? payload.meta?.sha256 : undefined;
  if (!sha || !w.selfSha) return payload;
  if (sha === w.selfSha) return { ...payload, origin: 'self' };
  w.selfSha = undefined;
  return payload;
}

const LOCKED_READ = /^read failed: (EBUSY|EPERM|EACCES)\b/;
const LOCKED_RETRY_MAX_MS = 15000;

/** A leitura falhou porque outro programa segura o arquivo (um sync, um
 *  antivírus): nada avisa quando ele solta, e o save — ou o que o app acabou de
 *  gravar — ficava sem ser lido até o próximo save. Tenta de novo sozinha (1 s,
 *  2 s, 4 s… até 15 s) enquanto o watch for este. */
function retryLocked(w: WatchState): void {
  if (w.retryTimer) return;
  w.retryTimer = setTimeout(() => {
    w.retryTimer = undefined;
    if (active === w) void pump(w);
  }, Math.min(LOCKED_RETRY_MAX_MS, 1000 * 2 ** Math.min(w.lockedReads - 1, 4)));
}

/** Push serializado: uma leitura por vez, em ordem. Save que chega durante uma
 *  leitura só marca `queued` — uma rajada vira UMA leitura extra, e a última
 *  leitura é sempre a do estado final. Watch parado/trocado não manda nada.
 *  Quem pediu releitura (selfRead) antes de uma leitura começar recebe ela. */
async function pump(w: WatchState): Promise<void> {
  if (w.reading) { w.queued = true; return; }
  w.reading = true;
  try {
    do {
      w.queued = false;
      const waiters = w.waiters.splice(0);
      if (active !== w) { for (const r of waiters) r(null); return; }
      let payload: FdxPayload | null = null;
      try {
        payload = markOrigin(w, await readFor(w));
        if (active !== w) payload = null; // parado/trocado durante a leitura: payload velho
        else {
          w.lockedReads = !payload.ok && LOCKED_READ.test(payload.error ?? '') ? w.lockedReads + 1 : 0;
          // preso: avisa uma vez e insiste calado
          if (w.lockedReads < 2) sendToRenderer(w.getWindow(), IPC.FDX_CHANGED, payload);
          if (w.lockedReads) retryLocked(w);
        }
      } catch (e) {
        console.error('[fdx] push falhou', e);
      }
      for (const r of waiters) r(payload);
    } while (w.queued);
  } finally {
    w.reading = false;
  }
}

/** Releitura pedida pelo próprio app (o eco de uma escrita): entra na fila
 *  como um push (mesmo watchId, próxima seq, vai ao renderer) e devolve o
 *  payload. null = o watch parou ou trocou. */
function selfRead(w: WatchState): Promise<FdxPayload | null> {
  return new Promise((resolve) => {
    if (active !== w) { resolve(null); return; }
    w.waiters.push(resolve);
    void pump(w);
  });
}

/** Leitura inicial (seq 0) + cópia fixa do watch que acabou de começar. Ocupa a
 *  fila até a RESPOSTA do open/watch sair: um save que chegue durante a leitura
 *  ou a cópia vira push DEPOIS dela. A fila só reabre num setImmediate, que
 *  roda depois de o ipcMain.handle mandar a resposta (ela sai nos microtasks
 *  que seguem o fim do handler); sem isso um push seq 1 podia chegar ao
 *  renderer antes da resposta seq 0 e ser descartado (o motor ainda não sabia
 *  deste watch). */
async function initialRead(w: WatchState, kind: FdxBackupInfo['kind']): Promise<FdxPayload> {
  w.reading = true;
  try {
    return await withBackup(await readFor(w), kind);
  } finally {
    setImmediate(() => {
      w.reading = false;
      if (w.queued) void pump(w);
    });
  }
}

/** Fixa a cópia do arquivo (./backups, em userData/cowork) e a anexa ao payload.
 *  Só depois de uma leitura OK e só com os MESMOS bytes dela (expectSha256): um
 *  save em curso nunca vira a cópia fixa. Falhar aqui nunca segura o payload. */
async function withBackup(payload: FdxPayload, kind: FdxBackupInfo['kind']): Promise<FdxPayload> {
  if (!payload.ok || !payload.meta) return payload;
  try {
    const rootDir = path.join(app.getPath('userData'), 'cowork');
    const backup = await pinBackup(payload.path, rootDir, kind, new Date(), payload.meta.sha256);
    return backup ? { ...payload, backup } : payload;
  } catch (e) {
    console.warn('[fdx] cópia fixa falhou', e);
    return payload;
  }
}

function startWatch(filePath: string, getWindow: () => BrowserWindow | null): WatchState {
  stopWatch();
  const w: WatchState = { id: ++watchCounter, path: filePath, getWindow, nextSeq: 0, reading: false, queued: false, waiters: [], lockedReads: 0 };
  active = w;
  watcher = watch(filePath, {
    ignoreInitial: true, // a leitura inicial vai no fdx:open / fdx:watch
    awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
  });
  watcher.on('change', () => void pump(w));
  watcher.on('add', () => void pump(w)); // reaparecimento após rename atômico
  watcher.on('error', (e) => console.error('[fdx] watcher erro', e));
  console.log('[fdx] observando', filePath);
  return w;
}

export function stopWatch(): void {
  if (watcher) { void watcher.close(); watcher = null; }
  const old = active;
  active = null;
  if (old?.retryTimer) { clearTimeout(old.retryTimer); old.retryTimer = undefined; }
  if (old) for (const r of old.waiters.splice(0)) r(null);
}

/** Registra os handlers IPC do cowork (.fdx / .fountain). Chamar uma vez no boot do main. */
export function registerFdx(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle(IPC.FDX_OPEN, async (): Promise<FdxPayload | null> => {
    const win = getWindow();
    const opts: Electron.OpenDialogOptions = {
      title: 'Open a screenplay (.fdx or .fountain)',
      filters: [
        { name: 'Screenplays', extensions: ['fdx', 'fountain'] },
        { name: 'Final Draft', extensions: ['fdx'] },
        { name: 'Fountain', extensions: ['fountain'] },
        { name: 'All files', extensions: ['*'] },
      ],
      properties: ['openFile'],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) return null;
    const filePath = res.filePaths[0];
    const w = startWatch(filePath, getWindow);
    // leitura inicial imediata; a cópia fixa é a do arquivo como o roteirista o escolheu
    return initialRead(w, 'original');
  });

  // Reconexão sem diálogo: o renderer guarda o caminho do arquivo por story e,
  // ao reabrir o app (ou voltar à story), pede para observar o MESMO arquivo.
  // null = o arquivo não está mais lá (movido/apagado/outra máquina); o
  // renderer oferece escolher de novo.
  ipcMain.handle(IPC.FDX_WATCH, async (_event, args: { path?: string } | undefined): Promise<FdxPayload | null> => {
    const filePath = String(args?.path ?? '');
    if (!filePath || !SCREENPLAY_EXT.test(filePath)) return null;
    try {
      if (!(await fs.promises.stat(filePath)).isFile()) return null;
    } catch {
      return null;
    }
    const w = startWatch(filePath, getWindow);
    // reconexão: a cópia que já há (ou, cowork de antes desta versão, a mais antiga que dá para ter)
    return initialRead(w, 'earliest');
  });

  ipcMain.handle(IPC.FDX_CLOSE, async (): Promise<void> => {
    stopWatch();
  });

  // Fase 1: escrita no .fdx observado (./send). Só o arquivo do watch ativo;
  // o eco de cada escrita passa pela fila de leituras dele.
  const sender = createFdxSender({
    rootDir: () => path.join(app.getPath('userData'), 'cowork'),
    watchedPath: () => active?.path ?? null,
    noteSelfWrite: (sha256) => { if (active) active.selfSha = sha256; },
    echo: () => (active ? selfRead(active) : Promise.resolve(null)),
    reveal: (filePath) => shell.showItemInFolder(filePath),
  });
  ipcMain.handle(IPC.FDX_SEND, (_event, req: unknown) => sender.send(req));
  ipcMain.handle(IPC.FDX_PROBE, (_event, args: unknown) => sender.probe(args));
  ipcMain.handle(IPC.FDX_BACKUPS, (_event, args: unknown) => sender.backups(args));
  ipcMain.handle(IPC.FDX_RESTORE, (_event, req: unknown) => sender.restore(req));
  ipcMain.handle(IPC.FDX_REVEAL, (_event, args: unknown) => sender.reveal(args));
}
