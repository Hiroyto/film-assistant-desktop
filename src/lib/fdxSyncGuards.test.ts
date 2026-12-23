/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// As guardas do cowork: um push do shell só roda se for DESTE arquivo, do watch
// que o motor ligou e mais novo que o último aceito; re-apontar o cowork solta
// o debounce do arquivo anterior; e um arquivo só faz cowork com UMA story.
// Motor real; o cliente do shell, a API e a auth são mockados. `craco test`.
jest.mock('./fdxClient', () => ({ openFdx: jest.fn(), watchFdx: jest.fn(), closeFdx: jest.fn(), onFdxChanged: jest.fn() }));
jest.mock('./freeformApi', () => ({
  listProjectEntities: jest.fn(), enqueueExtractionJob: jest.fn(), saveSceneText: jest.fn(), enqueueSceneExtraction: jest.fn(),
  updateCardName: jest.fn(), deleteCard: jest.fn(), ackSceneCleared: jest.fn(), listSceneTexts: jest.fn(), getSceneText: jest.fn(),
}));
jest.mock('./storySession', () => ({ pulseExtractionGlobal: jest.fn() }));
jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn(async () => ({})) }));

import { closeFdx, onFdxChanged, openFdx, watchFdx } from './fdxClient';
import { enqueueExtractionJob, getSceneText, listProjectEntities, listSceneTexts } from './freeformApi';
import {
  AUTO_DEBOUNCE_MS,
  SHARED_FILE_ERROR,
  __resetFdxSyncForTests,
  bindFdxSync,
  chooseFdxCandidate,
  confirmFdxCandidate,
  dismissFdxSharedWith,
  getFdxSyncSnapshot,
  moveFdxCoworkHere,
  normFdxPath,
  openFdxSync,
  setFdxAuto,
  storeKeyFor,
} from './fdxSync';

const AUTH = { userId: 'u1', token: 't' };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
/** Deixa as promises encadeadas da rodada andarem (com timers falsos). */
const flush = async (): Promise<void> => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
const scene = (number: string, heading: string, body: string): FdxScene =>
  ({ index: 0, number, heading, snippet: body, lineCount: 1, characters: [], paragraphs: [{ type: 'description', text: body }] });
const payload = (over: Partial<FdxPayload> = {}): FdxPayload => ({
  ok: true, path: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', title: 'Pilot', sceneCount: 1, paragraphCount: 1,
  scenes: [scene('1', 'INT. KITCHEN - DAY', 'Ana cooks.')], fullText: '', updatedAt: '2026-12-17T12:00:00.000Z', ...over,
});
const persisted = (storyId: string): any => JSON.parse(localStorage.getItem(storeKeyFor(storyId)) ?? 'null');
const seedStore = (storyId: string, over: Record<string, unknown> = {}): void => {
  localStorage.setItem(storeKeyFor(storyId), JSON.stringify({
    v: 2, auto: true, scenes: {}, events: {}, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true, ...over,
  }));
};
/** O handler que o motor inscreveu no watcher do shell. */
const changedHandler = (): ((p: FdxPayload) => void) => (onFdxChanged as jest.Mock).mock.calls[0][0];
const rounds = (): number => (listProjectEntities as jest.Mock).mock.calls.length;

beforeEach(() => {
  __resetFdxSyncForTests();
  localStorage.clear();
  sessionStorage.clear();
  (watchFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (openFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (closeFdx as jest.Mock).mockReset().mockResolvedValue(undefined);
  (onFdxChanged as jest.Mock).mockReset().mockReturnValue(() => {});
  (listProjectEntities as jest.Mock).mockReset().mockResolvedValue({ entities: [] });
  (enqueueExtractionJob as jest.Mock).mockReset().mockResolvedValue(undefined);
  (listSceneTexts as jest.Mock).mockReset().mockResolvedValue({ projectId: 's1', sceneTexts: [] });
  (getSceneText as jest.Mock).mockReset().mockResolvedValue({ kind: 'empty' }); // relida do card antes de gravar
});
afterEach(() => {
  jest.useRealTimers();
  __resetFdxSyncForTests();
});

describe('normFdxPath (puro)', () => {
  it('barras e caixa de caminho Windows não contam; caminho POSIX mantém a caixa', () => {
    expect(normFdxPath('C:\\Scripts\\Pilot.FDX')).toBe(normFdxPath('c:/scripts/pilot.fdx'));
    expect(normFdxPath('\\\\server\\Share\\A.fdx')).toBe('//server/share/a.fdx');
    expect(normFdxPath('/Users/Ana/Pilot.fdx')).not.toBe(normFdxPath('/users/ana/pilot.fdx'));
  });
});

describe('guardas do push do shell (handleChanged)', () => {
  const startOn = async (first: FdxPayload): Promise<void> => {
    seedStore('s1');
    (watchFdx as jest.Mock).mockResolvedValue(first);
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().active).toBe(true);
    setFdxAuto(false); // `dirty` diz se o push foi aceito, sem rodar
  };

  it('push de OUTRO arquivo é ignorado; o mesmo arquivo com outras barras/caixa é aceito', async () => {
    await startOn(payload());
    changedHandler()(payload({ path: 'D:/other/pilot.fdx', updatedAt: '2026-12-17T12:01:00.000Z' }));
    expect(getFdxSyncSnapshot().dirty).toBe(false);
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('2026-12-17T12:00:00.000Z');
    changedHandler()(payload({ path: 'C:\\Scripts\\PILOT.fdx', updatedAt: '2026-12-17T12:02:00.000Z' }));
    expect(getFdxSyncSnapshot().dirty).toBe(true);
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('2026-12-17T12:02:00.000Z');
  });

  it('watchId de outro watch e seq que não sobe são ignorados; shell antigo (sem os campos) passa', async () => {
    await startOn(payload({ watchId: 3, seq: 0 }));
    const changed = changedHandler();
    changed(payload({ watchId: 2, seq: 5, updatedAt: 'T-old-watch' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('2026-12-17T12:00:00.000Z');
    changed(payload({ watchId: 3, seq: 0, updatedAt: 'T-seq0-again' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('2026-12-17T12:00:00.000Z');
    expect(getFdxSyncSnapshot().dirty).toBe(false);
    changed(payload({ watchId: 3, seq: 2, updatedAt: 'T2' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T2');
    expect(getFdxSyncSnapshot().dirty).toBe(true);
    changed(payload({ watchId: 3, seq: 1, updatedAt: 'T1-late' })); // chegou fora de ordem
    changed(payload({ watchId: 3, seq: 2, updatedAt: 'T2-dup' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T2');
    changed(payload({ watchId: 3, seq: 3, updatedAt: 'T3' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T3');
    changed(payload({ updatedAt: 'T-legacy' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T-legacy');
  });

  it('re-apontar o cowork (outro arquivo) solta o debounce do arquivo anterior', async () => {
    (openFdx as jest.Mock).mockResolvedValueOnce(payload());
    bindFdxSync('s1', AUTH);
    expect(await openFdxSync()).toBe(true);
    const afterOpenA = rounds();
    jest.useFakeTimers();
    // Um save de A arma o debounce do modo auto…
    changedHandler()(payload({ scenes: [scene('1', 'INT. A-ONLY - DAY', 'Only in A.')], updatedAt: '2026-12-17T12:01:00.000Z' }));
    // …e o roteirista troca para B antes de ele disparar.
    (openFdx as jest.Mock).mockResolvedValueOnce(payload({ path: 'D:/b.fdx', fileName: 'b.fdx', scenes: [scene('1', 'INT. B - DAY', 'B.')] }));
    const opened = openFdxSync();
    await flush();
    expect(await opened).toBe(true);
    const afterOpenB = rounds();
    expect(afterOpenB).toBe(afterOpenA + 1); // a rodada inicial de B
    jest.advanceTimersByTime(AUTO_DEBOUNCE_MS + 500);
    await flush();
    expect(rounds()).toBe(afterOpenB); // o debounce de A não rodou contra B
    const proses = (enqueueExtractionJob as jest.Mock).mock.calls.map((c) => String(c[0].prose));
    expect(proses.some((p) => p.includes('A-ONLY'))).toBe(false);
    expect(getFdxSyncSnapshot().fileName).toBe('b.fdx');
  });

  it('re-apontar com uma rodada do arquivo anterior em curso e auto OFF: a rodada inicial do arquivo novo roda depois dela', async () => {
    seedStore('s1', { auto: false });
    let release: (v: unknown) => void = () => {};
    (listProjectEntities as jest.Mock).mockImplementationOnce(() => new Promise((r) => { release = r; }));
    (watchFdx as jest.Mock).mockResolvedValue(payload({ scenes: [] }));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(rounds()).toBe(1); // a rodada de A, presa
    (openFdx as jest.Mock).mockResolvedValueOnce(payload({ path: 'D:/b.fdx', fileName: 'b.fdx', scenes: [scene('1', 'INT. B-ONLY - DAY', 'B.')] }));
    expect(await openFdxSync()).toBe(true);
    release({ entities: [] });
    await tick(); await tick();
    expect(rounds()).toBe(2);
    const proses = (enqueueExtractionJob as jest.Mock).mock.calls.map((c) => String(c[0].prose));
    expect(proses.some((p) => p.includes('B-ONLY'))).toBe(true);
  });
});

describe('um arquivo, uma story', () => {
  it('abrir um arquivo que outra story tem no cowork ligado é recusado; "Move it here" desliga lá e liga aqui sem segundo diálogo', async () => {
    seedStore('s2', { filePath: 'C:\\Scripts\\Pilot.fdx', fileName: 'Pilot.fdx' }); // mesmo arquivo, outro jeito de escrever
    (openFdx as jest.Mock).mockResolvedValue(payload());
    bindFdxSync('s1', AUTH);
    expect(await openFdxSync()).toBe(false);
    let snap = getFdxSyncSnapshot();
    expect(snap.active).toBe(false);
    expect(snap.sharedWith).toEqual({ storyId: 's2', fileName: 'Pilot.fdx' });
    expect(snap.lastError).toBe(SHARED_FILE_ERROR);
    expect(closeFdx).toHaveBeenCalled(); // o shell solta o arquivo
    expect(rounds()).toBe(0); // nenhuma rodada
    expect(persisted('s1')?.connected).toBeFalsy();
    expect(persisted('s2').connected).toBe(true);

    (watchFdx as jest.Mock).mockResolvedValue(payload({ watchId: 7, seq: 0 }));
    expect(await moveFdxCoworkHere()).toBe(true);
    expect(openFdx).toHaveBeenCalledTimes(1); // sem segundo diálogo
    expect(watchFdx).toHaveBeenCalledWith('C:/scripts/pilot.fdx');
    expect(persisted('s2').connected).toBe(false);
    expect(persisted('s1')).toMatchObject({ connected: true, filePath: 'C:/scripts/pilot.fdx' });
    snap = getFdxSyncSnapshot();
    expect(snap.active).toBe(true);
    expect(snap.sharedWith).toBeUndefined();
    expect(snap.lastError).toBeUndefined();
    expect(rounds()).toBe(1);
  });

  it('a outra story PAROU o cowork nesse arquivo (connected false): nada a recusar', async () => {
    seedStore('s2', { connected: false });
    (openFdx as jest.Mock).mockResolvedValue(payload());
    bindFdxSync('s1', AUTH);
    expect(await openFdxSync()).toBe(true);
    expect(getFdxSyncSnapshot().sharedWith).toBeUndefined();
    expect(getFdxSyncSnapshot().active).toBe(true);
  });

  it('confirmar um candidato da reconexão que outra story tem: recusado; mover traz o arquivo com o ponto de desfazer', async () => {
    seedStore('s1', { filePath: 'C:/old/pilot.fdx' }); // o arquivo antigo sumiu
    seedStore('s2', { filePath: 'C:/scripts/pilot.fdx' });
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().fileMissing).toBe('pilot.fdx');
    (openFdx as jest.Mock).mockResolvedValue(payload());
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(false);
    expect(getFdxSyncSnapshot()).toMatchObject({ active: false, sharedWith: { storyId: 's2' } });
    expect(getFdxSyncSnapshot().candidate).toBeUndefined();
    expect(rounds()).toBe(0);

    (watchFdx as jest.Mock).mockResolvedValue(payload());
    expect(await moveFdxCoworkHere()).toBe(true);
    const snap = getFdxSyncSnapshot();
    expect(snap.active).toBe(true);
    expect(snap.undo).toMatchObject({ fileName: 'pilot.fdx' });
    expect(persisted('s2').connected).toBe(false);
    expect(persisted('s1').filePath).toBe('C:/scripts/pilot.fdx');
  });

  it('recusa com esta story sincronizando OUTRO arquivo: volta a observá-lo; "Cancel" só some com a recusa', async () => {
    seedStore('s1', { filePath: 'C:/mine/a.fdx', fileName: 'a.fdx' });
    seedStore('s2', { filePath: 'C:/scripts/pilot.fdx' });
    (watchFdx as jest.Mock).mockResolvedValue(payload({ path: 'C:/mine/a.fdx', fileName: 'a.fdx' }));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: true, fileName: 'a.fdx' });
    (openFdx as jest.Mock).mockResolvedValue(payload()); // o roteirista abre o pilot.fdx da s2
    expect(await openFdxSync()).toBe(false);
    await tick();
    expect(watchFdx).toHaveBeenLastCalledWith('C:/mine/a.fdx');
    expect(getFdxSyncSnapshot()).toMatchObject({ active: true, fileName: 'a.fdx', sharedWith: { storyId: 's2' } });
    dismissFdxSharedWith();
    expect(getFdxSyncSnapshot().sharedWith).toBeUndefined();
    expect(getFdxSyncSnapshot().active).toBe(true);
    expect(persisted('s2').connected).toBe(true);
  });
});
describe('o watch vivo do shell', () => {
  const deferred = (): { promise: Promise<FdxPayload | null>; resolve: (v: FdxPayload | null) => void } => {
    let resolve: (v: FdxPayload | null) => void = () => {};
    const promise = new Promise<FdxPayload | null>((r) => { resolve = r; });
    return { promise, resolve };
  };

  it('push de um watch MAIOR do mesmo arquivo é o watch vivo: o motor passa a segui-lo; ids menores e outro arquivo seguem fora', async () => {
    seedStore('s1');
    (watchFdx as jest.Mock).mockResolvedValue(payload({ watchId: 3, seq: 0 }));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    const changed = changedHandler();
    changed(payload({ watchId: 5, seq: 0, updatedAt: 'T5-0' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T5-0');
    changed(payload({ watchId: 3, seq: 9, updatedAt: 'T3-9' }));
    changed(payload({ watchId: 5, seq: 0, updatedAt: 'T5-0-dup' }));
    changed(payload({ path: 'D:/x/pilot.fdx', watchId: 9, seq: 0, updatedAt: 'other-file' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T5-0');
    changed(payload({ watchId: 5, seq: 1, updatedAt: 'T5-1' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T5-1');
  });

  it('A → B → A com a 1ª reconexão de A ainda em voo: a resposta velha é ignorada e o motor liga no watch novo', async () => {
    seedStore('s1');
    seedStore('s2', { filePath: 'D:/b/b.fdx', fileName: 'b.fdx' });
    const first = deferred();
    const third = deferred();
    (watchFdx as jest.Mock)
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce(payload({ path: 'D:/b/b.fdx', fileName: 'b.fdx', watchId: 2, seq: 0 }))
      .mockImplementationOnce(() => third.promise);
    bindFdxSync('s1', AUTH); // reconexão #1 de A, em voo
    bindFdxSync('s2', AUTH);
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ storyId: 's2', active: true });
    bindFdxSync('s1', AUTH); // reconexão #2 de A
    first.resolve(payload({ watchId: 1, seq: 0 })); // a resposta velha chega antes
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ storyId: 's1', active: false }); // não liga no watch trocado
    third.resolve(payload({ watchId: 3, seq: 0 }));
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ storyId: 's1', active: true });
    setFdxAuto(false);
    changedHandler()(payload({ watchId: 3, seq: 1, updatedAt: 'T3-1' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T3-1');
  });

  it('candidato: um save do arquivo com o relatório na tela não se perde — a confirmação roda no mais novo', async () => {
    seedStore('s1', { filePath: 'C:/old/pilot.fdx' });
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().fileMissing).toBe('pilot.fdx');
    (openFdx as jest.Mock).mockResolvedValue(payload({ watchId: 4, seq: 0, scenes: [scene('1', 'INT. KITCHEN - DAY', 'Ana cooks.')] }));
    await chooseFdxCandidate();
    // O roteirista volta ao FD e salva antes de confirmar (o motor ainda não sincroniza).
    changedHandler()(payload({ watchId: 4, seq: 1, scenes: [scene('1', 'INT. KITCHEN - DAY', 'Ana cooks. SAVED AFTER CHOOSING.')] }));
    changedHandler()(payload({ watchId: 3, seq: 7, scenes: [scene('1', 'INT. OLD - DAY', 'OLD WATCH.')] })); // watch velho: nunca
    expect(getFdxSyncSnapshot().active).toBe(false);
    expect(await confirmFdxCandidate()).toBe(true);
    const proses = (enqueueExtractionJob as jest.Mock).mock.calls.map((c) => String(c[0].prose));
    expect(proses).toHaveLength(1);
    expect(proses[0]).toContain('SAVED AFTER CHOOSING.');
    expect(proses[0]).not.toContain('OLD WATCH');
    setFdxAuto(false);
    changedHandler()(payload({ watchId: 4, seq: 1, updatedAt: 'echo-of-seq-1' })); // já aceito
    expect(getFdxSyncSnapshot().lastChangeAt).not.toBe('echo-of-seq-1');
  });
});

describe('um arquivo, uma story: duplicatas de antes da recusa', () => {
  it('a reconexão avisa (sharedWith); reabrir o MESMO arquivo é recusado SEM desligar o cowork daqui', async () => {
    seedStore('s1');
    seedStore('s2'); // o mesmo pilot.fdx, ligado
    (watchFdx as jest.Mock).mockResolvedValue(payload({ watchId: 1, seq: 0 }));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: true, sharedWith: { storyId: 's2' } });
    dismissFdxSharedWith();
    (openFdx as jest.Mock).mockResolvedValue(payload({ watchId: 2, seq: 0 }));
    (watchFdx as jest.Mock).mockResolvedValue(payload({ watchId: 3, seq: 0 }));
    expect(await openFdxSync()).toBe(false);
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: true, sharedWith: { storyId: 's2' } });
    expect(watchFdx).toHaveBeenCalledTimes(2); // o motor voltou a observar o arquivo dele
    dismissFdxSharedWith();
    expect(getFdxSyncSnapshot().active).toBe(true);
    expect(persisted('s1').connected).toBe(true);
    setFdxAuto(false);
    changedHandler()(payload({ watchId: 3, seq: 1, updatedAt: 'T3-1' }));
    expect(getFdxSyncSnapshot().lastChangeAt).toBe('T3-1');
  });
});
