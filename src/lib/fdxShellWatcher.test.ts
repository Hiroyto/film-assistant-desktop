/**
 * @jest-environment node
 */
/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// O watcher do cowork no shell (shell/src/fdx/watcher.ts): a fila de leituras
// (uma por vez; rajada de saves = UMA leitura extra, a do estado final), o
// watchId/seq de cada leitura, nada enviado depois de parar ou trocar o watch,
// e a resposta do open (seq 0) SEMPRE antes do primeiro push (seq 1). Fase 1:
// o envio (FDX_SEND) relê o arquivo NA MESMA fila (eco com origin 'self', próxima
// seq) e os pushes seguintes com o sha gravado também saem 'self'. electron,
// chokidar e o bridge são mockados; fs é o real, numa pasta nova de os.tmpdir().
// Ambiente node: é código do main (setImmediate, Buffer).
jest.mock('electron', () => ({
  app: { getPath: jest.fn() },
  dialog: { showOpenDialog: jest.fn() },
  ipcMain: { handle: jest.fn() },
  shell: { showItemInFolder: jest.fn() },
}));
jest.mock('chokidar', () => ({ watch: jest.fn() }));
jest.mock('../../shell/src/ipc/bridge', () => ({ sendToRenderer: jest.fn() }));

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { watch } from 'chokidar';
import { app, dialog, ipcMain, shell } from 'electron';
import { IPC } from '../../shell/src/ipc/channels';
import { sendToRenderer } from '../../shell/src/ipc/bridge';
import { registerFdx, stopWatch } from '../../shell/src/fdx/watcher';

const FIXTURE = path.join(__dirname, '__fixtures__', 'lighthouse-fd13.fdx');
const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
const wait = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Espera uma condição (as leituras são I/O de verdade). */
const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout esperando a condição');
    await wait();
  }
};

interface FakeWatcher { path: string; handlers: Record<string, () => void>; close: jest.Mock }
type Handler = (event: unknown, args?: unknown) => Promise<FdxPayload | null | void>;

let tmp: string;
let src: string;
let other: string;
let handlers: Map<string, Handler>;
let watchers: FakeWatcher[];
let sent: FdxPayload[];
let order: string[];
/** Portão das leituras do roteiro: fechado, a leitura do watcher para no stat. */
let gate: { promise: Promise<void>; open: () => void } | null;
let srcStats: number;
let spies: jest.SpyInstance[];

const closeGate = (): void => {
  let open = (): void => undefined;
  const promise = new Promise<void>((r) => { open = r; });
  gate = { promise, open };
};
const openGate = (): void => {
  const g = gate;
  gate = null;
  g?.open();
};
const call = (channel: string, args?: unknown): Promise<FdxPayload | null | void> => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`sem handler para ${channel}`);
  return fn({}, args);
};
const lastWatcher = (): FakeWatcher => watchers[watchers.length - 1];
const fire = (w: FakeWatcher): void => w.handlers.change?.();

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fdx-watch-'));
  fs.mkdirSync(path.join(tmp, 'roteiros'));
  src = path.join(tmp, 'roteiros', 'Lighthouse.fdx');
  other = path.join(tmp, 'roteiros', 'Other.fdx');
  fs.copyFileSync(FIXTURE, src);
  fs.copyFileSync(FIXTURE, other);
  handlers = new Map();
  watchers = [];
  sent = [];
  order = [];
  gate = null;
  srcStats = 0;
  // O CRA reseta as implementações dos mocks entre testes: refeitas aqui.
  (ipcMain.handle as jest.Mock).mockImplementation((channel: string, fn: Handler) => { handlers.set(channel, fn); });
  (app.getPath as jest.Mock).mockImplementation(() => path.join(tmp, 'userData'));
  (dialog.showOpenDialog as jest.Mock).mockImplementation(async () => ({ canceled: false, filePaths: [src] }));
  (watch as jest.Mock).mockImplementation((p: string) => {
    const w: FakeWatcher & { on: (ev: string, fn: () => void) => FakeWatcher } = {
      path: p,
      handlers: {},
      close: jest.fn(async () => undefined),
      on(ev: string, fn: () => void) { this.handlers[ev] = fn; return this; },
    };
    watchers.push(w);
    return w;
  });
  (sendToRenderer as jest.Mock).mockImplementation((_win: unknown, channel: string, payload: FdxPayload) => {
    if (channel === IPC.FDX_CHANGED) { sent.push(payload); order.push(`send:${payload.seq}`); }
  });
  const realStat = fs.promises.stat.bind(fs.promises);
  spies = [
    jest.spyOn(fs.promises, 'stat').mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === src) {
        srcStats++;
        if (gate) await gate.promise;
      }
      return (realStat as (...a: unknown[]) => Promise<fs.Stats>)(p, ...rest);
    }) as typeof fs.promises.stat),
    jest.spyOn(console, 'log').mockImplementation(() => undefined),
    jest.spyOn(console, 'warn').mockImplementation(() => undefined),
  ];
  registerFdx(() => null);
});

afterEach(async () => {
  stopWatch();
  openGate();
  await wait(20);
  for (const s of spies) s.mockRestore();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('watcher do cowork (shell)', () => {
  it('leitura inicial: seq 0 e o watchId do watch; cada open é um watch novo; meta + cópia fixa', async () => {
    const a = (await call(IPC.FDX_OPEN)) as FdxPayload;
    expect(a.ok).toBe(true);
    expect(a.seq).toBe(0);
    expect(typeof a.watchId).toBe('number');
    expect(a.meta?.sha256).toBe(sha256(fs.readFileSync(src)));
    expect(a.backup?.kind).toBe('original');
    const b = (await call(IPC.FDX_WATCH, { path: src })) as FdxPayload;
    expect(b.seq).toBe(0);
    expect(b.watchId).toBe(a.watchId! + 1);
    expect(b.backup).toEqual(a.backup); // reconexão: a mesma cópia
  });

  it('uma leitura por vez: rajada de saves durante uma leitura = UMA leitura extra, a do estado final', async () => {
    const first = (await call(IPC.FDX_OPEN)) as FdxPayload;
    await wait(20); // a fila reabre num setImmediate depois da resposta
    const w = lastWatcher();
    const before = srcStats;
    closeGate();
    fire(w);
    await until(() => srcStats === before + 1); // a 1ª leitura parou no portão
    const xml = fs.readFileSync(src, 'utf8');
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(src, xml.replace('>hammers<', `>hammers v${i}<`));
      fire(w);
    }
    await wait(30);
    expect(srcStats).toBe(before + 1); // nenhuma leitura começou junto
    openGate();
    await until(() => sent.length === 2);
    await wait(50);
    expect(sent).toHaveLength(2); // a rajada virou UMA leitura extra
    expect(srcStats).toBe(before + 2);
    expect(sent.map((p) => [p.watchId, p.seq])).toEqual([[first.watchId, 1], [first.watchId, 2]]);
    expect(sent[1].meta?.sha256).toBe(sha256(fs.readFileSync(src)));
    expect(sent[1].scenes[0].paragraphs?.[0].text).toContain('v4');
  });

  it('nada é enviado depois do FDX_CLOSE (nem da leitura que estava em curso)', async () => {
    await call(IPC.FDX_OPEN);
    await wait(20);
    const w = lastWatcher();
    closeGate();
    fire(w);
    await until(() => srcStats >= 2);
    await call(IPC.FDX_CLOSE);
    expect(w.close).toHaveBeenCalled();
    openGate();
    await wait(50);
    fire(w); // um evento atrasado do watcher fechado
    await wait(50);
    expect(sent).toEqual([]);
  });

  it('um FDX_WATCH mais novo troca o watch: a leitura em curso do anterior e os eventos dele não saem', async () => {
    await call(IPC.FDX_OPEN);
    await wait(20);
    const old = lastWatcher();
    closeGate();
    fire(old);
    await until(() => srcStats >= 2);
    const next = (await call(IPC.FDX_WATCH, { path: other })) as FdxPayload; // outro arquivo: fora do portão
    expect(next.path).toBe(other);
    openGate();
    await wait(50);
    fire(old);
    await wait(50);
    expect(sent).toEqual([]);
    fs.writeFileSync(other, fs.readFileSync(other, 'utf8').replace('>hammers<', '>still hammers<'));
    fire(lastWatcher());
    await until(() => sent.length === 1);
    expect(sent[0]).toMatchObject({ path: other, watchId: next.watchId, seq: 1 });
  });

  it('save durante a leitura inicial (ou a cópia fixa): o push seq 1 sai DEPOIS da resposta seq 0', async () => {
    closeGate();
    const reply = call(IPC.FDX_OPEN).then((p) => { order.push(`reply:${(p as FdxPayload).seq}`); return p as FdxPayload; });
    await until(() => srcStats === 1); // a leitura inicial parou no portão
    const w = lastWatcher();
    fs.writeFileSync(src, fs.readFileSync(src, 'utf8').replace('>hammers<', '>hammers (saved)<'));
    fire(w);
    openGate();
    const first = await reply;
    await until(() => sent.length === 1);
    expect(order).toEqual(['reply:0', 'send:1']);
    expect(sent[0]).toMatchObject({ watchId: first.watchId, seq: 1 });
    expect(sent[0].meta?.sha256).toBe(sha256(fs.readFileSync(src)));
  });
});

describe('watcher + envio (fase 1)', () => {
  const ACTION1 = '6904c66a-9624-49e8-9059-b4993fa5aee5';
  const sendCall = (args: unknown): Promise<FdxSendResult> => (handlers.get(IPC.FDX_SEND) as unknown as (e: unknown, a: unknown) => Promise<FdxSendResult>)({}, args);

  it('o eco do envio entra na fila (mesmo watchId, próxima seq), vai ao renderer e volta no resultado com origin self', async () => {
    const first = (await call(IPC.FDX_OPEN)) as FdxPayload;
    expect(first.flags).toEqual({ revisionMode: false, lockedPages: false, hasIds: true });
    await wait(20);
    const s1 = first.scenes[0];
    const action = s1.paragraphs![0];
    expect(action.id).toBe(ACTION1);
    const res = await sendCall({
      path: src,
      baseSha256: first.meta!.sha256,
      confirmedClosed: true, // fora do Windows a sonda não detecta
      scenes: [{ key: 'c#0', headingId: s1.headingId, expectHeading: s1.heading, ops: [{ op: 'edit', id: action.id, expect: action.text, text: 'Rain.' }] }],
    });
    expect(res).toMatchObject({ ok: true, sha256After: sha256(fs.readFileSync(src)) });
    expect(res.payload).toMatchObject({ origin: 'self', watchId: first.watchId, seq: 1, meta: { sha256: res.sha256After } });
    expect(res.payload?.scenes[0].paragraphs?.[0]).toEqual({ type: 'description', text: 'Rain.', id: ACTION1 });
    expect(sent).toEqual([res.payload]);
    // o chokidar avisa da mesma escrita: push com o mesmo sha também sai self
    fire(lastWatcher());
    await until(() => sent.length === 2);
    expect(sent[1]).toMatchObject({ origin: 'self', seq: 2 });
    // um save de outro programa: sem origin (e daí em diante também)
    fs.writeFileSync(src, fs.readFileSync(src, 'utf8').replace('>Rain.<', '>Rain again.<'));
    fire(lastWatcher());
    await until(() => sent.length === 3);
    expect(sent[2].origin).toBeUndefined();
    expect(sent[2].seq).toBe(3);
    // os outros canais da fase 1 estão registrados; mostrar na pasta usa o shell do electron
    const reveal = handlers.get(IPC.FDX_REVEAL) as unknown as (e: unknown, a: unknown) => Promise<boolean>;
    expect(await reveal({}, { path: src })).toBe(true);
    expect(shell.showItemInFolder).toHaveBeenCalledWith(fs.realpathSync.native(src));
    for (const ch of [IPC.FDX_PROBE, IPC.FDX_BACKUPS, IPC.FDX_RESTORE]) expect(handlers.has(ch)).toBe(true);
  });

  /** Outro programa segura o roteiro: toda leitura dele falha com EBUSY até `free`. */
  const holdReads = (): { hold: () => void; free: () => void; restore: () => void } => {
    const real = fs.realpathSync.native(src);
    const realReadFile = fs.promises.readFile.bind(fs.promises);
    let held = false;
    const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      if (held && (String(p) === real || String(p) === src)) throw Object.assign(new Error('EBUSY: resource busy or locked, open'), { code: 'EBUSY' });
      return (realReadFile as (...a: unknown[]) => Promise<Buffer | string>)(p, ...rest);
    }) as typeof fs.promises.readFile);
    return { hold: () => { held = true; }, free: () => { held = false; }, restore: () => spy.mockRestore() };
  };

  it('a leitura de um save falha porque outro programa segura o arquivo: ela é refeita sozinha quando ele solta, sem outro save', async () => {
    await call(IPC.FDX_OPEN);
    await wait(20);
    const lock = holdReads();
    try {
      fs.writeFileSync(src, fs.readFileSync(src, 'utf8').replace('hammers', 'drums on'));
      lock.hold();
      fire(lastWatcher());
      await until(() => sent.length === 1);
      expect(sent[0]).toMatchObject({ ok: false, error: expect.stringContaining('EBUSY') });
      await wait(1500); // segue preso: as tentativas que falham não enchem o renderer
      expect(sent).toHaveLength(1);
      lock.free();
      await until(() => sent.length === 2, 8000);
      expect(sent[1]).toMatchObject({ ok: true, meta: { sha256: sha256(fs.readFileSync(src)) } });
      lock.hold();
      fire(lastWatcher());
      await until(() => sent.length === 3);
      stopWatch(); // o watch parado não insiste
      lock.free();
      await wait(1500);
      expect(sent).toHaveLength(3);
    } finally {
      lock.restore();
    }
  }, 20000);

  it('envio gravado com o arquivo preso logo depois: unverified, e a releitura sai (origin self) quando ele solta', async () => {
    const first = (await call(IPC.FDX_OPEN)) as FdxPayload;
    await wait(20);
    const s1 = first.scenes[0];
    const action = s1.paragraphs![0];
    const lock = holdReads();
    const realRename = fs.promises.rename.bind(fs.promises);
    const spy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      await realRename(from, to);
      if (String(to) === fs.realpathSync.native(src)) lock.hold();
    });
    try {
      const res = await sendCall({
        path: src,
        baseSha256: first.meta!.sha256,
        confirmedClosed: true,
        scenes: [{ key: 'c#0', headingId: s1.headingId, expectHeading: s1.heading, ops: [{ op: 'edit', id: action.id, expect: action.text, text: 'Rain.' }] }],
      });
      expect(res).toMatchObject({ ok: false, refusal: 'verify-failed', unverified: true, sha256After: sha256(fs.readFileSync(src)) });
      await until(() => sent.some((p) => !p.ok)); // a releitura também bateu na trava
      lock.free();
      await until(() => sent.some((p) => p.ok), 8000);
      expect(sent.find((p) => p.ok)).toMatchObject({ origin: 'self', meta: { sha256: res.sha256After } });
    } finally {
      spy.mockRestore();
      lock.restore();
    }
  }, 20000);

  it('eco pedido com o watch parado: null, o envio segue ok sem payload', async () => {
    const first = (await call(IPC.FDX_OPEN)) as FdxPayload;
    await wait(20);
    const s1 = first.scenes[0];
    const action = s1.paragraphs![0];
    // o watch para no meio do envio (o roteirista fechou o cowork): o arquivo segue gravado
    const sending = sendCall({
      path: src,
      baseSha256: first.meta!.sha256,
      confirmedClosed: true,
      scenes: [{ key: 'c#0', headingId: s1.headingId, expectHeading: s1.heading, ops: [{ op: 'edit', id: action.id, expect: action.text, text: 'Rain.' }] }],
    });
    const realRename = fs.promises.rename.bind(fs.promises);
    const spy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      await realRename(from, to);
      if (String(to) === fs.realpathSync.native(src)) stopWatch();
    });
    try {
      const res = await sending;
      expect(res.ok).toBe(true);
      expect(res.payload).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(sent).toEqual([]);
  });
});
