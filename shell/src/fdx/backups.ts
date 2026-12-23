// backups.ts — as cópias FIXAS do roteiro do cowork (fase 0 do "Send to Final Draft").
// Antes de o app algum dia escrever no arquivo do roteirista, o shell guarda uma
// cópia dele como estava: <rootDir>/<hash do caminho>/pinned-<data>.<ext>, com o
// histórico das cópias em pinned.json. Nunca sobrescreve, nunca apaga, e nunca
// escreve ao lado do arquivo do usuário.
//
// O histórico só cresce: um Open explícito ('original') de bytes que nenhuma
// cópia tem ganha cópia nova — outro roteiro salvo com o mesmo nome, outra
// story no mesmo caminho: o arquivo como o roteirista o escolheu DESTA vez fica
// guardado. A reconexão ('earliest') e o Open de bytes já copiados reusam a
// cópia que há. Quem for escrever (fase 1) confere backup.sha256 com meta.sha256.
//
// Fase 1 (o app passa a escrever no .fdx, ./send): a mesma pasta guarda também
// o histórico das escritas em history.json — a cópia 'before' (bytes exatos
// logo antes de cada envio), a 'after' (o que foi gravado) e a 'before-restore'
// (antes de uma restauração) — e o registro da cópia VISÍVEL que o 1º envio
// deixa ao lado do arquivo ("<nome> (before FilmAssistant).fdx", uma vez por
// arquivo). As cópias do histórico giram (ficam as 30 mais novas); as fixas nunca.
//
// Revisão 2: cópias e registros vão ao disco (fsync) antes de o arquivo do
// roteirista ser trocado; um registro ilegível é refeito pelas cópias da pasta
// (e quem regrava um registro que não deu para LER desiste); a restauração
// protege da rotação a cópia que volta; e um roteiro renomeado ou movido leva
// junto as cópias do caminho de antes (linkMovedFile).
//
// Revisão 3: cada arquivo tem a própria cópia fixa; e as cópias de um arquivo
// apagado seguem na lista e no "mostrar na pasta" sem o watch.
//
// Revisão 4: um arquivo renomeado HERDA as cópias do caminho de antes uma vez,
// como um retrato da lista daquele momento (`inherited`), com a prova de que é o
// mesmo: os bytes de agora são os que o app gravou lá por último (um modelo, um
// "Save As" ou uma cópia editada não os têm) e o arquivo de lá não existe mais.
// O que acontecer depois no caminho de antes (o pen drive que volta, um arquivo
// novo com o nome) não muda a lista deste, e as cópias de um não vão para o outro.
//
// PURO (fs/path/crypto, sem electron): o jest importa direto. O watcher passa
// rootDir = userData/cowork.
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { FdxBackupEntry, FdxBackupInfo } from '../ipc/channels';

const PINNED_JSON = 'pinned.json';
const HISTORY_JSON = 'history.json';
/** Quantas cópias before/after/before-restore ficam por arquivo (as fixas não contam). */
export const KEEP_HISTORY = 30;

/** Um registro do pinned.json: a info do contrato + o caminho real do original. */
interface PinnedRecord extends FdxBackupInfo {
  source: string;
}

const sha256Of = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
const pad2 = (n: number): string => String(n).padStart(2, '0');
/** YYYYMMDD-HHmmss no horário local (é o nome que o roteirista vê na pasta). */
const stampOf = (d: Date): string =>
  `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;

const isPinnedRecord = (r: unknown): r is PinnedRecord => {
  const rec = r as Partial<PinnedRecord> | null;
  return (
    !!rec &&
    (rec.kind === 'original' || rec.kind === 'earliest') &&
    typeof rec.pinnedAt === 'string' &&
    typeof rec.sha256 === 'string' &&
    typeof rec.path === 'string'
  );
};

const infoOf = (r: PinnedRecord): FdxBackupInfo => ({ kind: r.kind, pinnedAt: r.pinnedAt, sha256: r.sha256, path: r.path });

const codeOf = (e: unknown): string => String((e as NodeJS.ErrnoException)?.code ?? '');

/** Grava e leva ao disco (fsync) antes de seguir: uma cópia ou um registro que
 *  uma queda de energia esvazia não protege nada — e o arquivo do roteirista é
 *  trocado logo depois. 'wx' que falha no meio não deixa o arquivo pela metade. */
async function writeDurable(file: string, data: Buffer | string, flag: 'wx' | 'w'): Promise<void> {
  const fh = await fs.promises.open(file, flag);
  try {
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch (e) {
    if (flag === 'wx') await fs.promises.unlink(file).catch(() => undefined);
    throw e;
  }
}

/** Uma cópia (fixa ou do histórico) pelo nome que ela tem na pasta:
 *  `<tipo>-AAAAMMDD-HHmmss[-n].<ext>`. */
const COPY_NAME = /^(pinned|before-restore|before|after)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-\d+)?(\.[^.]+)$/;

/** As cópias que estão na pasta, achadas pelo nome — para quando o registro
 *  (pinned.json/history.json) ficou ilegível (queda de energia, disco cheio):
 *  sem isto elas sumiam da lista e o próximo envio gravava um registro novo por
 *  cima. Só arquivos com cara de roteiro (um .fdx tem <FinalDraft); o sha256 é
 *  o de agora (o do registro se perdeu). */
async function copiesOnDisk(dir: string, kinds: ReadonlySet<string>): Promise<Array<{ kind: string; at: string; sha256: string; size: number; path: string }>> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return [];
  }
  const out: Array<{ kind: string; at: string; sha256: string; size: number; path: string }> = [];
  for (const name of names) {
    const m = COPY_NAME.exec(name);
    if (!m || !kinds.has(m[1])) continue;
    const file = path.join(dir, name);
    try {
      const bytes = await fs.promises.readFile(file);
      if (!bytes.length) continue;
      if (/\.fdx$/i.test(name) && !bytes.toString('utf8').includes('<FinalDraft')) continue;
      const at = new Date(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7]).toISOString();
      out.push({ kind: m[1], at, sha256: sha256Of(bytes), size: bytes.length, path: file });
    } catch { /* ilegível: fica de fora */ }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.path < b.path ? -1 : 1));
}

/** O registro existe mas não deu para LER (não é JSON quebrado: o arquivo
 *  travado por um antivírus, um erro de disco). Quem vai regravar o registro
 *  para aqui — reescrevê-lo pelo que se achou na pasta apagaria o que ele tem. */
class RegistryUnreadable extends Error {}

/** Lê um registro da pasta: o texto, null = não existe. `forWrite`: um erro de
 *  leitura (não ENOENT) lança RegistryUnreadable. */
async function readRegistry(file: string, forWrite: boolean): Promise<string | null> {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null;
    if (forWrite) throw new RegistryUnreadable(`${path.basename(file)}: ${(e as Error)?.message}`);
    return null;
  }
}

/** O histórico da pasta, do mais antigo ao mais novo: `{ pins: [...] }`. O
 *  formato antigo (um registro só) lê como histórico de um. Registro ilegível
 *  (ou sumido com cópias na pasta) = as cópias achadas pelo nome, como
 *  'earliest' (copiesOnDisk); sem nenhuma, vazio. `forWrite`: ver readRegistry. */
async function readPins(dir: string, forWrite = false): Promise<PinnedRecord[]> {
  let parsed: unknown;
  try {
    const raw = await readRegistry(path.join(dir, PINNED_JSON), forWrite);
    parsed = raw === null ? undefined : JSON.parse(raw);
  } catch (e) {
    if (e instanceof RegistryUnreadable) throw e;
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== 'object') {
    return (await copiesOnDisk(dir, new Set(['pinned']))).map((c) => ({
      kind: 'earliest', pinnedAt: c.at, sha256: c.sha256, path: c.path, source: '',
    }));
  }
  const pins = (parsed as { pins?: unknown } | null)?.pins;
  return (Array.isArray(pins) ? pins : [parsed]).filter(isPinnedRecord);
}

/** Os registros cuja cópia ainda existe no disco (cópia sumida não conta, mas
 *  o registro fica no histórico). */
async function existingPins(pins: PinnedRecord[]): Promise<PinnedRecord[]> {
  const out: PinnedRecord[] = [];
  for (const p of pins) {
    try {
      if ((await fs.promises.stat(p.path)).isFile()) out.push(p);
    } catch { /* cópia sumida */ }
  }
  return out;
}

/** Grava a cópia com flag 'wx' (nunca sobrescreve): se o nome do segundo já
 *  existir (outra cópia, sobra de uma tentativa interrompida), tenta com sufixo. */
async function writeNoClobber(dir: string, base: string, ext: string, bytes: Buffer): Promise<string> {
  for (let n = 1; ; n++) {
    const file = path.join(dir, n === 1 ? `${base}${ext}` : `${base}-${n}${ext}`);
    try {
      await writeDurable(file, bytes, 'wx');
      return file;
    } catch (e) {
      if (codeOf(e) !== 'EEXIST' || n >= 10) throw e;
    }
  }
}

/** Fixações em curso por pasta: open + watch do mesmo arquivo ao mesmo tempo
 *  esperam a MESMA cópia em vez de fazer duas. */
const inFlight = new Map<string, Promise<FdxBackupInfo | null>>();

/** Fila por pasta: quem lê-e-regrava pinned.json/history.json (o pin do
 *  open/watch, o envio, a restauração) passa um por vez. */
const dirLocks = new Map<string, Promise<unknown>>();
async function withDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = dirLocks.get(dir) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  dirLocks.set(dir, tail);
  try {
    return await run;
  } finally {
    if (dirLocks.get(dir) === tail) dirLocks.delete(dir);
  }
}

/** A pasta das cópias de um arquivo, pelo caminho REAL (no Windows, sem caixa). */
export function backupDirFor(realPath: string, rootDir: string): string {
  const key = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
  return path.join(rootDir, createHash('sha1').update(key).digest('hex').slice(0, 16));
}

/** Grava um JSON da pasta via temp (levado ao disco) + rename: nunca fica meio escrito. */
async function writeJsonAtomic(dir: string, name: string, data: unknown): Promise<void> {
  const tmp = path.join(dir, `${name}.tmp`);
  await writeDurable(tmp, JSON.stringify(data, null, 2), 'w');
  await fs.promises.rename(tmp, path.join(dir, name));
}

async function pinInto(
  dir: string,
  real: string,
  kind: FdxBackupInfo['kind'],
  now: Date,
  expectSha256: string | undefined,
): Promise<FdxBackupInfo | null> {
  const pins = await readPins(dir, true);
  const existing = await existingPins(pins);
  /** A cópia destes bytes, se há; senão a mais nova. */
  const pick = (sha: string | undefined): PinnedRecord => {
    const same = sha ? existing.filter((p) => p.sha256 === sha) : [];
    const from = same.length ? same : existing;
    return from[from.length - 1];
  };
  // Reconexão, ou o caller já validou bytes que uma cópia tem: devolve a que há.
  if (existing.length && (kind === 'earliest' || (expectSha256 && existing.some((p) => p.sha256 === expectSha256)))) {
    return infoOf(pick(expectSha256));
  }

  const bytes = await fs.promises.readFile(real); // lido UMA vez
  const sha256 = sha256Of(bytes);
  if (expectSha256 && sha256 !== expectSha256) {
    // O arquivo mudou desde a leitura que o caller conferiu (save em curso?):
    // não fixa bytes que ninguém validou. O próximo open/watch tenta de novo.
    console.log('[fdx] roteiro mudou desde a leitura; cópia fixa fica para depois', real);
    return null;
  }
  if (existing.some((p) => p.sha256 === sha256)) return infoOf(pick(sha256));

  await fs.promises.mkdir(dir, { recursive: true });
  const copy = await writeNoClobber(dir, `pinned-${stampOf(now)}`, path.extname(real), bytes);
  // Confere a cópia no disco contra os bytes da origem; cópia ruim não fica.
  if (sha256Of(await fs.promises.readFile(copy)) !== sha256) {
    await fs.promises.unlink(copy).catch(() => undefined);
    console.warn('[fdx] cópia fixa não confere com o original; descartada', copy);
    return null;
  }
  const info: FdxBackupInfo = { kind, pinnedAt: now.toISOString(), sha256, path: copy };
  const rec: PinnedRecord = { ...info, source: real };
  // pinned.json via temp + rename: nunca fica meio escrito. O histórico inteiro
  // vai junto (registros de cópia sumida também: nada sai dele).
  await writeJsonAtomic(dir, PINNED_JSON, { pins: [...pins, rec] });
  return info;
}

/** Fixa a cópia do roteiro em rootDir (uma pasta por arquivo, pelo caminho
 *  real). 'original' (Open explícito) de bytes que nenhuma cópia tem = cópia
 *  nova no histórico; 'earliest' (reconexão) ou bytes já copiados = devolve a
 *  cópia que há (a destes bytes, senão a mais nova) sem tocar em nada.
 *  `expectSha256` (opcional): só cria a cópia se os bytes lidos forem os da
 *  leitura que o caller já validou (o watcher passa o sha256 de uma leitura
 *  OK); senão null. Qualquer erro = console.warn e null: nunca lança. */
export async function pinBackup(
  srcPath: string,
  rootDir: string,
  kind: 'original' | 'earliest',
  now = new Date(),
  expectSha256?: string,
): Promise<FdxBackupInfo | null> {
  try {
    const real = await fs.promises.realpath(srcPath);
    const dir = backupDirFor(real, rootDir);
    const pending = inFlight.get(dir);
    if (pending) return await pending;
    const job = withDirLock(dir, () => pinInto(dir, real, kind, now, expectSha256));
    inFlight.set(dir, job);
    try {
      return await job;
    } finally {
      inFlight.delete(dir);
    }
  } catch (e) {
    console.warn('[fdx] não foi possível fixar a cópia do roteiro', srcPath, e);
    return null;
  }
}

// ---- fase 1: as cópias das escritas (history.json) e a cópia visível --------

/** Um registro do history.json: a entrada do contrato + o caminho real do original. */
interface HistoryRecord extends FdxBackupEntry {
  source: string;
  /** sha256 do que a escrita desta cópia ('before', 'before-restore') pôs no
   *  arquivo: depois de uma restauração, é o que o app gravou por último. */
  wrote?: string;
  /** Nunca sai na rotação (HistoryCopyInput.keep). */
  keep?: boolean;
}

/** A cópia visível que o 1º envio deixa ao lado do arquivo. */
export interface VisibleCopyRecord {
  path: string;
  at: string;
  sha256: string;
}

interface HistoryFile {
  entries: HistoryRecord[];
  visibleCopy?: VisibleCopyRecord;
  /** As cópias herdadas do caminho de antes (linkMovedFile): o retrato da lista
   *  de lá quando o arquivo foi reconhecido aqui. Os arquivos ficam na pasta de
   *  lá; as que a rotação de lá apagar saem da lista sozinhas. */
  inherited?: FdxBackupEntry[];
  /** A cópia visível que o arquivo deixou no caminho de antes. */
  inheritedVisible?: VisibleCopyRecord;
  /** O registro ficou ilegível e foi refeito pelas cópias da pasta
   *  (copiesOnDisk): o da cópia visível se perdeu, então outra não é feita — o
   *  arquivo de agora pode já ter escritas do app, e o nome "(before
   *  FilmAssistant)" mentiria. */
  rebuiltAt?: string;
}

const HISTORY_KINDS = new Set<string>(['before', 'after', 'before-restore']);
const ENTRY_KINDS = new Set<string>(['original', 'earliest', ...HISTORY_KINDS]);
/** O nome de uma pasta de cópias (backupDirFor). */
const DIR_NAME = /^[0-9a-f]{16}$/;

const isEntry = (r: unknown, kinds: ReadonlySet<string>): r is FdxBackupEntry => {
  const rec = r as Partial<FdxBackupEntry> | null;
  return (
    !!rec &&
    kinds.has(String(rec.kind)) &&
    typeof rec.at === 'string' &&
    typeof rec.sha256 === 'string' &&
    typeof rec.path === 'string' &&
    typeof rec.size === 'number'
  );
};
const isHistoryRecord = (r: unknown): r is HistoryRecord => isEntry(r, HISTORY_KINDS);
const visibleCopyOf = (v: unknown): VisibleCopyRecord | undefined => {
  const c = v as Partial<VisibleCopyRecord> | null | undefined;
  return c && typeof c.path === 'string' && typeof c.at === 'string' && typeof c.sha256 === 'string'
    ? { path: c.path, at: c.at, sha256: c.sha256 }
    : undefined;
};

/** history.json da pasta. Sem ele numa pasta sem cópias = histórico novo.
 *  Ilegível (ou sumido com cópias na pasta) = refeito pelas cópias achadas
 *  pelo nome (copiesOnDisk), marcado `rebuiltAt`: nada some da lista por isso.
 *  `forWrite` (quem vai regravá-lo): ver readRegistry. */
async function readHistory(dir: string, forWrite = false): Promise<HistoryFile> {
  const file = path.join(dir, HISTORY_JSON);
  const raw = await readRegistry(file, forWrite);
  let missing = false;
  if (raw === null) {
    try {
      await fs.promises.stat(file);
    } catch (e) {
      missing = codeOf(e) === 'ENOENT';
    }
  }
  let parsed: unknown;
  try {
    parsed = raw === null ? undefined : JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== 'object') {
    const found = await copiesOnDisk(dir, HISTORY_KINDS);
    if (missing && !found.length) return { entries: [] };
    console.warn('[fdx] history.json ilegível; refeito pelas cópias da pasta', dir);
    return {
      entries: found.map((c) => ({ ...c, kind: c.kind as HistoryRecord['kind'], source: '' })),
      rebuiltAt: new Date().toISOString(),
    };
  }
  const h = parsed as Record<string, unknown>;
  const out: HistoryFile = { entries: Array.isArray(h.entries) ? h.entries.filter(isHistoryRecord) : [] };
  const visible = visibleCopyOf(h.visibleCopy);
  if (visible) out.visibleCopy = visible;
  if (Array.isArray(h.inherited)) out.inherited = h.inherited.filter((e): e is FdxBackupEntry => isEntry(e, ENTRY_KINDS));
  const inheritedVisible = visibleCopyOf(h.inheritedVisible);
  if (inheritedVisible) out.inheritedVisible = inheritedVisible;
  if (typeof h.rebuiltAt === 'string') out.rebuiltAt = h.rebuiltAt;
  return out;
}

/**
 * O que o app gravou por ÚLTIMO no arquivo desta pasta: a prova de que um arquivo
 * de agora é ele com outro nome (linkMovedFile). Só o que o app gravou: os bytes
 * que o arquivo tinha ANTES da escrita (as cópias fixas de até ali) qualquer
 * cópia dele tem — o modelo de onde ele e outro episódio saíram, um backup do
 * roteirista —, também quando um Undo os pôs de volta. null = nada que prove.
 */
function lastAppWrite(pins: PinnedRecord[], entries: HistoryRecord[]): string | null {
  const last = entries[entries.length - 1];
  if (!last) return null;
  const write = last.sendId ? entries.filter((e) => e.sendId === last.sendId) : [last];
  const sha = write.find((e) => e.kind === 'after')?.sha256 ?? write.find((e) => e.wrote)?.wrote;
  if (!sha || pins.some((p) => p.sha256 === sha && p.pinnedAt <= write[0].at)) return null;
  return sha;
}

/** O que uma pasta de cópias registra, lido sem refazer registro nenhum (barato:
 *  serve para olhar todas as pastas). `sources` = os caminhos do arquivo de onde
 *  as cópias saíram; `lastWrite` = ver lastAppWrite. */
interface FolderRecords {
  sources: string[];
  lastWrite: string | null;
  visibleCopy?: VisibleCopyRecord;
}

async function folderRecords(dir: string): Promise<FolderRecords> {
  const read = async (name: string): Promise<Record<string, unknown> | null> => {
    try {
      const v: unknown = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8'));
      return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const pinned = await read(PINNED_JSON);
  const hist = await read(HISTORY_JSON);
  const pins = pinned ? (Array.isArray(pinned.pins) ? pinned.pins : [pinned]).filter(isPinnedRecord) : [];
  const entries = hist && Array.isArray(hist.entries) ? hist.entries.filter(isHistoryRecord) : [];
  const sources = [...pins.map((p) => p.source), ...entries.map((e) => e.source)].filter((s): s is string => typeof s === 'string' && !!s);
  const visibleCopy = visibleCopyOf(hist?.visibleCopy);
  return { sources, lastWrite: lastAppWrite(pins, entries), ...(visibleCopy ? { visibleCopy } : {}) };
}

/** Algum destes caminhos ainda existe no disco? */
async function anyExists(paths: string[]): Promise<boolean> {
  for (const p of new Set(paths)) {
    try {
      await fs.promises.stat(p);
      return true;
    } catch { /* sumiu */ }
  }
  return false;
}

/** O arquivo de onde as cópias da pasta saíram não existe mais no disco. */
const sourceGone = async (r: FolderRecords): Promise<boolean> => !!r.sources.length && !(await anyExists(r.sources));

/** Os nomes das pastas de cópias que há em rootDir. */
async function folderNames(rootDir: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(rootDir)).filter((n) => DIR_NAME.test(n));
  } catch {
    return []; // sem pasta de cópias ainda
  }
}

/** O mesmo caminho, como chave (no Windows, sem caixa). */
const pathKey = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

/**
 * O arquivo de agora é um roteiro já coworkado que mudou de nome ou de pasta?
 * As cópias são guardadas pelo caminho (backupDirFor): sem isto, depois de
 * renomear "Lighthouse.fdx" a lista ficava vazia (a original inclusive) e o
 * próximo envio punha ao lado como "(before FilmAssistant)" os bytes que o app
 * já tinha escrito. É o mesmo roteiro só com PROVA: o arquivo das cópias de lá
 * não existe mais e os bytes de agora são, byte a byte, os que o app gravou lá
 * por último (lastAppWrite). Ids de slugline em comum não bastam (um "Save As" —
 * o episódio 2 feito do 1 — leva todos eles), nem os bytes de um estado mais
 * velho (o modelo de onde os dois saíram). Renomeado depois de um save do Final
 * Draft: fica sem vínculo (as cópias de lá seguem no disco; as deste começam
 * aqui). As cópias de lá entram na lista deste como um retrato (`inherited`): o
 * que for guardado lá depois é de outro arquivo. Conferido a cada lista, envio e
 * restauração — um arquivo que volta ao nome de antes (A → B → A), ou vai para um
 * caminho que já teve outro cowork, herda as cópias do caminho de onde veio.
 * `currentSha` = o sha256 do arquivo de agora. Nunca lança.
 */
export async function linkMovedFile(
  realPath: string, rootDir: string, currentSha: () => Promise<string | null>,
): Promise<void> {
  const dir = backupDirFor(realPath, rootDir);
  const own = path.basename(dir);
  try {
    const sha = await currentSha();
    // como o app o deixou AQUI: ele não veio de outro caminho
    if (!sha || (await folderRecords(dir)).lastWrite === sha) return;
    const found: Array<{ dir: string; visibleCopy?: VisibleCopyRecord }> = [];
    for (const name of await folderNames(rootDir)) {
      if (name === own) continue;
      const from = path.join(rootDir, name);
      const r = await folderRecords(from);
      if (r.lastWrite === sha && (await sourceGone(r))) found.push({ dir: from, visibleCopy: r.visibleCopy });
    }
    if (!found.length) return;
    await withDirLock(dir, async () => {
      const history = await readHistory(dir, true);
      const inherited = [...(history.inherited ?? [])];
      const known = new Set(inherited.map((e) => pathKey(e.path)));
      let visible = history.inheritedVisible;
      for (const f of found) {
        for (const e of (await listFolder(f.dir)).reverse()) { // na ordem do registro: da mais velha à mais nova
          if (known.has(pathKey(e.path))) continue;
          known.add(pathKey(e.path));
          inherited.push(e);
        }
        visible = visible ?? f.visibleCopy ?? (await readHistory(f.dir)).inheritedVisible;
      }
      if (inherited.length === (history.inherited ?? []).length) return;
      console.log('[fdx] o roteiro continua um cowork de outro caminho; as cópias de lá vêm junto', realPath, found.map((f) => path.basename(f.dir)));
      await fs.promises.mkdir(dir, { recursive: true });
      await writeJsonAtomic(dir, HISTORY_JSON, { ...history, inherited, ...(visible ? { inheritedVisible: visible } : {}) });
    });
  } catch (e) {
    console.warn('[fdx] não foi possível conferir se o roteiro mudou de nome', realPath, e);
  }
}

/** O caminho de um arquivo coworkado que não existe mais (apagado, movido, o
 *  pen drive fora) e deixou cópias: `asked` resolvido (com a pasta dele pelo
 *  caminho real, se ela ainda existe). null = o arquivo existe, ou nada dele foi
 *  guardado. A lista das cópias dele segue sem o watch (trocar de story ou
 *  reabrir o app soltam o watch de um arquivo sumido). */
export async function goneCoworkedFile(asked: string, rootDir: string): Promise<string | null> {
  if (!asked || !path.isAbsolute(asked)) return null;
  try {
    await fs.promises.lstat(asked);
    return null;
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') return null;
  }
  const candidates = [path.resolve(asked)];
  try {
    candidates.unshift(path.join(await fs.promises.realpath(path.dirname(asked)), path.basename(asked)));
  } catch { /* a pasta sumiu também */ }
  for (const c of candidates) {
    if ((await folderRecords(backupDirFor(c, rootDir))).sources.length) return c;
  }
  return null;
}

/** `file` (caminho real) é uma cópia que o app guardou de um arquivo coworkado
 *  que não existe mais no disco: um arquivo de uma pasta de cópias cujo arquivo
 *  sumiu, ou a cópia visível registrada nela. O "mostrar na pasta" dela segue
 *  liberado sem o watch — é quando o roteirista mais precisa dela. */
export async function isCopyOfGoneFile(file: string, rootDir: string): Promise<boolean> {
  let realRoot = rootDir;
  try {
    realRoot = await fs.promises.realpath(rootDir);
  } catch {
    return false; // sem pasta de cópias: nada guardado
  }
  const rel = path.relative(realRoot, file);
  const parts = rel.split(path.sep);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && parts.length === 2 && DIR_NAME.test(parts[0])) {
    return sourceGone(await folderRecords(path.join(realRoot, parts[0])));
  }
  for (const n of await folderNames(realRoot)) {
    const r = await folderRecords(path.join(realRoot, n));
    if (r.visibleCopy && samePath(r.visibleCopy.path, file) && (await sourceGone(r))) return true;
  }
  return false;
}

const entryOf = (r: HistoryRecord): FdxBackupEntry => {
  const { source: _source, wrote: _wrote, keep: _keep, ...entry } = r;
  return entry;
};

const fileSha256 = async (file: string): Promise<string | null> => {
  try {
    return sha256Of(await fs.promises.readFile(file));
  } catch {
    return null;
  }
};

/** Mesmo arquivo? (no Windows, sem caixa) */
export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

/** Garante uma cópia fixa ÍNTEGRA do arquivo antes de uma escrita: a mais
 *  antiga cujo arquivo ainda existe e ainda bate com o sha256 do registro. Sem
 *  nenhuma assim (cowork de antes da fase 0, cópias apagadas ou estragadas, um
 *  arquivo renomeado que continua outro), fixa os bytes ATUAIS (`bytes`, que o
 *  caller já conferiu) como 'earliest' — na pasta DESTE arquivo: uma herdada
 *  (linkMovedFile) é de outros bytes, e os de antes do envio ficariam só na
 *  'before', que gira.
 *  null = não deu para ter uma cópia conferida: o caller não escreve. Nunca lança. */
export async function ensurePinned(
  realPath: string,
  rootDir: string,
  bytes: Buffer,
  now = new Date(),
): Promise<FdxBackupInfo | null> {
  const dir = backupDirFor(realPath, rootDir);
  try {
    return await withDirLock(dir, async () => {
      const pins = await readPins(dir, true);
      for (const p of await existingPins(pins)) {
        if ((await fileSha256(p.path)) === p.sha256) return infoOf(p);
      }
      const sha256 = sha256Of(bytes);
      await fs.promises.mkdir(dir, { recursive: true });
      const copy = await writeNoClobber(dir, `pinned-${stampOf(now)}`, path.extname(realPath), bytes);
      if ((await fileSha256(copy)) !== sha256) {
        await fs.promises.unlink(copy).catch(() => undefined);
        console.warn('[fdx] cópia fixa não confere; descartada', copy);
        return null;
      }
      const info: FdxBackupInfo = { kind: 'earliest', pinnedAt: now.toISOString(), sha256, path: copy };
      const rec: PinnedRecord = { ...info, source: realPath };
      await writeJsonAtomic(dir, PINNED_JSON, { pins: [...pins, rec] });
      return info;
    });
  } catch (e) {
    console.warn('[fdx] não foi possível garantir a cópia fixa', realPath, e);
    return null;
  }
}

export interface HistoryCopyInput {
  kind: 'before' | 'after' | 'before-restore';
  bytes: Buffer;
  at?: Date;
  sendId?: string;
  label?: string;
  /** Cópias que a rotação NÃO apaga desta vez: a que está sendo restaurada
   *  (senão, sendo a mais velha de um histórico cheio, a restauração apagava
   *  a própria origem — e, se a escrita falhasse, aquela versão sumia). */
  protect?: string[];
  /** sha256 do que a escrita vai pôr no arquivo (HistoryRecord.wrote). */
  wrote?: string;
  /** A única cópia que há deste conteúdo (o que outro programa gravou por cima
   *  do envio): nunca sai na rotação, nem conta nela. */
  keep?: boolean;
}

/** Guarda uma cópia do histórico (bytes exatos, 'wx', levada ao disco e
 *  conferida relendo), registra em history.json e gira o histórico: ficam as
 *  KEEP_HISTORY mais novas (os arquivos das que saem são apagados; as fixas
 *  nunca entram na conta; as de `protect` e `keep` ficam). null = a cópia não pôde ser
 *  feita e conferida (nada registrado). Nunca lança. */
export async function addHistoryCopy(
  realPath: string,
  rootDir: string,
  input: HistoryCopyInput,
): Promise<FdxBackupEntry | null> {
  const dir = backupDirFor(realPath, rootDir);
  const at = input.at ?? new Date();
  try {
    return await withDirLock(dir, async () => {
      // O registro ANTES da cópia nova: refeito pela pasta (registro ilegível),
      // ele não a conta duas vezes; sem dar para lê-lo, nada é feito.
      const history = await readHistory(dir, true);
      await fs.promises.mkdir(dir, { recursive: true });
      const sha256 = sha256Of(input.bytes);
      const copy = await writeNoClobber(dir, `${input.kind}-${stampOf(at)}`, path.extname(realPath), input.bytes);
      if ((await fileSha256(copy)) !== sha256) {
        await fs.promises.unlink(copy).catch(() => undefined);
        console.warn('[fdx] cópia do histórico não confere; descartada', copy);
        return null;
      }
      const entry: FdxBackupEntry = { kind: input.kind, at: at.toISOString(), sha256, size: input.bytes.length, path: copy };
      if (input.sendId) entry.sendId = input.sendId;
      if (input.label) entry.label = input.label;
      const entries: HistoryRecord[] = [...history.entries, {
        ...entry, source: realPath, ...(input.wrote ? { wrote: input.wrote } : {}), ...(input.keep ? { keep: true } : {}),
      }];
      const kept = (r: HistoryRecord): boolean => !!r.keep || (input.protect ?? []).some((p) => samePath(p, r.path));
      const dropped: HistoryRecord[] = [];
      // as mais velhas saem primeiro; a nova (a última) e as protegidas nunca
      for (let i = 0, excess = entries.filter((r) => !r.keep).length - KEEP_HISTORY; excess > 0 && i < entries.length - 1;) {
        if (kept(entries[i])) { i++; continue; }
        dropped.push(...entries.splice(i, 1));
        excess--;
      }
      await writeJsonAtomic(dir, HISTORY_JSON, { ...history, entries });
      for (const d of dropped) await fs.promises.unlink(d.path).catch(() => undefined);
      return entry;
    });
  } catch (e) {
    console.warn('[fdx] não foi possível guardar a cópia', input.kind, realPath, e);
    return null;
  }
}

/** Tira do histórico a cópia de uma escrita que não aconteceu (só apaga o
 *  arquivo se ele está registrado no histórico deste arquivo). Nunca lança. */
export async function removeHistoryCopy(realPath: string, rootDir: string, copyPath: string): Promise<void> {
  const dir = backupDirFor(realPath, rootDir);
  try {
    await withDirLock(dir, async () => {
      const history = await readHistory(dir, true);
      const entries = history.entries.filter((e) => !samePath(e.path, copyPath));
      if (entries.length === history.entries.length) return;
      await writeJsonAtomic(dir, HISTORY_JSON, { ...history, entries });
      await fs.promises.unlink(copyPath).catch(() => undefined);
    });
  } catch (e) {
    console.warn('[fdx] não foi possível tirar a cópia do histórico', copyPath, e);
  }
}

/** As cópias de uma pasta, da mais nova à mais antiga: as fixas
 *  ('original'/'earliest', `at` = pinnedAt), as do histórico e as herdadas do
 *  caminho de antes (linkMovedFile) — só as que ainda existem no disco. Num
 *  arquivo que herdou, as fixas feitas AQUI contam como 'earliest' (já têm o que
 *  o app escreveu — a "Original" é a herdada); a que também veio na herança
 *  (A → B → A) fica com o nome que tem lá. */
async function listFolder(dir: string): Promise<FdxBackupEntry[]> {
  const found: FdxBackupEntry[] = [];
  const seen = new Set<string>();
  const add = async (e: FdxBackupEntry): Promise<void> => {
    if (seen.has(pathKey(e.path))) return;
    seen.add(pathKey(e.path));
    try {
      const st = await fs.promises.stat(e.path);
      if (st.isFile()) found.push({ ...e, size: st.size });
    } catch { /* cópia sumida */ }
  };
  const history = await readHistory(dir);
  const inherited = history.inherited ?? [];
  for (const e of inherited) await add(e);
  for (const p of await readPins(dir)) {
    await add({ kind: inherited.length ? 'earliest' : p.kind, at: p.pinnedAt, sha256: p.sha256, size: 0, path: p.path });
  }
  for (const r of history.entries) await add(entryOf(r));
  // mais nova primeiro; no empate, a registrada depois primeiro
  return found
    .map((entry, i) => ({ entry, i }))
    .sort((a, b) => (a.entry.at < b.entry.at ? 1 : a.entry.at > b.entry.at ? -1 : b.i - a.i))
    .map((x) => x.entry);
}

/** As cópias do arquivo (ver listFolder). */
export async function listBackupEntries(realPath: string, rootDir: string): Promise<FdxBackupEntry[]> {
  return listFolder(backupDirFor(realPath, rootDir));
}

/** O registro da cópia visível deste arquivo — ou a que ele deixou no caminho de
 *  antes (renomeado) — (null = ainda não houve envio). */
export async function getVisibleCopy(realPath: string, rootDir: string): Promise<VisibleCopyRecord | null> {
  const history = await readHistory(backupDirFor(realPath, rootDir));
  return history.visibleCopy ?? history.inheritedVisible ?? null;
}

/** A cópia visível do 1º envio: "<nome> (before FilmAssistant).fdx" ao lado do
 *  arquivo (" (before FilmAssistant 2).fdx"… se o nome já existe), criada com
 *  'wx' a partir dos bytes que o caller conferiu e relida para conferir. Uma
 *  vez por arquivo: com o registro em history.json não faz de novo, mesmo que
 *  o roteirista a tenha apagado — nem com o registro refeito (rebuiltAt), nem num
 *  arquivo em que o app já gravou (uma cópia 'after', ou o que ele herdou do nome
 *  de antes): os bytes de agora já têm o que o app escreveu. O caller a pede só DEPOIS de uma
 *  escrita que deu certo, com os bytes de logo antes dela. null = já feita
 *  antes, ou não deu. Nunca lança: a rede de segurança é a cópia 'before'. */
export async function makeVisibleCopy(
  realPath: string,
  rootDir: string,
  bytes: Buffer,
  now = new Date(),
): Promise<string | null> {
  const dir = backupDirFor(realPath, rootDir);
  try {
    return await withDirLock(dir, async () => {
      const history = await readHistory(dir, true);
      if (history.visibleCopy || history.rebuiltAt || history.inherited?.length || history.entries.some((e) => e.kind === 'after')) return null;
      const ext = path.extname(realPath);
      const stem = path.basename(realPath, ext);
      const folder = path.dirname(realPath);
      const sha256 = sha256Of(bytes);
      let file: string | null = null;
      for (let n = 1; n <= 50 && !file; n++) {
        const candidate = path.join(folder, `${stem} (before FilmAssistant${n === 1 ? '' : ` ${n}`})${ext}`);
        try {
          await writeDurable(candidate, bytes, 'wx');
          file = candidate;
        } catch (e) {
          if (codeOf(e) !== 'EEXIST') throw e;
        }
      }
      if (!file) return null;
      if ((await fileSha256(file)) !== sha256) {
        await fs.promises.unlink(file).catch(() => undefined);
        console.warn('[fdx] cópia visível não confere; descartada', file);
        return null;
      }
      await fs.promises.mkdir(dir, { recursive: true });
      await writeJsonAtomic(dir, HISTORY_JSON, { ...history, visibleCopy: { path: file, at: now.toISOString(), sha256 } });
      return file;
    });
  } catch (e) {
    console.warn('[fdx] não foi possível fazer a cópia visível', realPath, e);
    return null;
  }
}
