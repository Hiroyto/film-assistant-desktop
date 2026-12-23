/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A rede de segurança da fase 0, segunda revisão (o que os fixes F1–F10
// deixaram aberto): uma cópia já restaurada nunca conta como "a cópia" de um
// texto sobrescrito de novo; o histórico cheio diz QUAL tipo de cópia liberar;
// o Undo descarta todo job de IA do arquivo desfeito; o poll do job não
// derruba a desistência das re-tentativas nem roda, com auto OFF, uma leitura
// que o roteirista não pediu; "Use Final Draft's" com uma cena sumida sem
// decisão diz o que fazer; "Keep mine" usa a versão mais nova do arquivo; o
// ponto de desfazer sobrevive a uma ida a outra story; Undo depois de um Keep
// não deixa o card em branco. Terceira revisão: um Undo ou um stop clicado
// enquanto a reconexão (ou o "Move it here") ainda lê o arquivo vence; com
// auto OFF, a rodada de acompanhamento roda a leitura que o roteirista pediu
// por último, mesmo se ela falhou no meio. Motor real; o cliente do shell, a
// API e a auth são mockados. `craco test`.
jest.mock('./fdxClient', () => ({ openFdx: jest.fn(), watchFdx: jest.fn(), closeFdx: jest.fn(), onFdxChanged: jest.fn() }));
jest.mock('./freeformApi', () => ({
  listProjectEntities: jest.fn(), enqueueExtractionJob: jest.fn(), saveSceneText: jest.fn(), enqueueSceneExtraction: jest.fn(),
  updateCardName: jest.fn(), deleteCard: jest.fn(), ackSceneCleared: jest.fn(), listSceneTexts: jest.fn(), getSceneText: jest.fn(),
}));
jest.mock('./storySession', () => ({ pulseExtractionGlobal: jest.fn() }));
jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn(async () => ({})) }));

import { closeFdx, onFdxChanged, openFdx, watchFdx } from './fdxClient';
import {
  ackSceneCleared, deleteCard, enqueueExtractionJob, enqueueSceneExtraction, getSceneText, listProjectEntities, listSceneTexts, saveSceneText,
} from './freeformApi';
import {
  JOURNAL_KIND_LABEL,
  JOURNAL_MAX_ENTRIES,
  __resetFdxSyncForTests,
  bindFdxSync,
  bodyHashOf,
  chooseFdxCandidate,
  confirmFdxCandidate,
  deleteFdxJournalEntry,
  getFdxSyncSnapshot,
  journalKeyFor,
  listFdxJournal,
  moveFdxCoworkHere,
  normHeading,
  notifyFdxJobComplete,
  openFdxSync,
  remapFdxSyncCard,
  resolveFdxConflict,
  resolveMissingScene,
  restoreFdxJournalEntry,
  scenesToPages,
  setFdxAuto,
  stopFdxSync,
  storeKeyFor,
  syncFdxNow,
  undoFdxResync,
  type FdxSceneRecord,
} from './fdxSync';

const AUTH = { userId: 'u1', token: 't' };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
/** Deixa as promises encadeadas da rodada andarem (com timers falsos). */
const flush = async (): Promise<void> => { for (let i = 0; i < 300; i++) await Promise.resolve(); };
const deferred = <T = unknown>(): { promise: Promise<T>; resolve: (v: T) => void } => {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};
const payload = (scenes: FdxScene[], over: Partial<FdxPayload> = {}): FdxPayload => ({
  ok: true, path: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', title: 'Pilot', sceneCount: scenes.length, paragraphCount: 0, scenes, fullText: '',
  updatedAt: '2026-12-17T12:00:00.000Z', ...over,
});
const scene = (number: string, heading: string, body: string): FdxScene =>
  ({ index: 0, number, heading, snippet: body, lineCount: 1, characters: [], paragraphs: [{ type: 'description', text: body }] });
const rec = (id: string, eventId: string, s: FdxScene, idx: number): FdxSceneRecord => ({
  id, eventId, number: s.number, heading: s.heading, headingNorm: normHeading(s.heading), bodyHash: '', lastSeenAt: '', idx,
});
const persisted = (storyId: string): any => JSON.parse(localStorage.getItem(storeKeyFor(storyId)) ?? 'null');
const card = (id: string) => ({ id, type: 'event', working_title: id });
const minted = (id: string, jobId: string) => ({ id, type: 'event', working_title: id, src_braindump: jobId, src_start: '0', src_end: '10' });
const hashOf = (eventId: string, s: FdxScene): string => scenesToPages(eventId, [s]).hash;

const HEAD = 'INT. KITCHEN - DAY';
const S1 = scene('1', HEAD, 'Ana cooks.');
const S1F = scene('1', HEAD, 'Ana cooks. Burns it.'); // o Final Draft mudou a cena 1
const S1G = scene('1', HEAD, 'Ana cooks. Burns it. Cries.'); // e mudou de novo
const S2 = scene('2', 'EXT. STREET - NIGHT', 'Ana runs.');
const S2F = scene('2', 'EXT. STREET - NIGHT', 'Ana runs. Falls.');
const N1 = scene('1A', 'INT. ATTIC - DAY', 'Bo hides.');
const S3 = scene('3', 'INT. CAR - NIGHT', 'Ana drives.');
const S4 = scene('4', 'INT. ROOF - DAY', 'Bo waits.');
const EDITED_HERE = `<p data-scene-id="e1" data-line-type="scene" data-block-id="b1">${HEAD}</p>`
  + '<p data-line-type="description" data-block-id="b2">Ana cooks. Edited in the app.</p>';
const EDITED_E2 = '<p data-scene-id="e2" data-line-type="scene">EXT. STREET - NIGHT</p><p data-line-type="description">Ana runs. Edited here.</p>';
const HISTORY_FULL = 'History is full — restore or delete older copies in History first';

/** Story s1 em cowork com as cenas 1 e 2 sincronizadas (e1, e2). `events` substitui o estado por card. */
const seed = (events?: Record<string, unknown>, over: Record<string, unknown> = {}): void => {
  localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
    v: 2, auto: true, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true,
    scenes: { r1: rec('r1', 'e1', S1, 0), r2: rec('r2', 'e2', S2, 1) },
    events: events ?? {
      e1: { savedHash: hashOf('e1', S1), extractedHash: hashOf('e1', S1) },
      e2: { savedHash: hashOf('e2', S2), extractedHash: hashOf('e2', S2) },
    },
    ...over,
  }));
};
/** Servidor falso: o que o save grava é o que as leituras devolvem. */
let server: Record<string, string> = {};
const useServer = (): void => {
  (listSceneTexts as jest.Mock).mockImplementation(async () => ({
    projectId: 's1', sceneTexts: Object.entries(server).map(([eventId, html]) => ({ eventId, html, updatedAt: 'x' })),
  }));
  (getSceneText as jest.Mock).mockImplementation(async ({ eventId }: { eventId: string }) => (
    server[eventId] !== undefined ? { kind: 'saved', html: server[eventId], updatedAt: 'x' } : { kind: 'empty' }
  ));
  (saveSceneText as jest.Mock).mockImplementation(async ({ eventId, html }: { eventId: string; html: string }) => { server[eventId] = html; });
};
const filePages = (): void => { server = { e1: scenesToPages('e1', [S1]).html, e2: scenesToPages('e2', [S2]).html }; };
/** Reconexão (resumeFdxSync) com esta leitura do arquivo: roda a primeira rodada. */
const start = async (scenes: FdxScene[]): Promise<void> => {
  (watchFdx as jest.Mock).mockResolvedValue(payload(scenes));
  bindFdxSync('s1', AUTH);
  await tick();
  expect(getFdxSyncSnapshot().active).toBe(true);
};
/** O arquivo da story sumiu na reconexão (fileMissing). */
const startMissing = async (): Promise<void> => {
  bindFdxSync('s1', AUTH); // watchFdx → null
  await tick();
  expect(getFdxSyncSnapshot().fileMissing).toBe('pilot.fdx');
};
const changed = (): ((p: FdxPayload) => void) => (onFdxChanged as jest.Mock).mock.calls[0][0];
const savedFor = (eventId: string): any[] => (saveSceneText as jest.Mock).mock.calls.filter((c) => c[0].eventId === eventId);
const rounds = (): number => (listProjectEntities as jest.Mock).mock.calls.length;
const jobIdAt = (n: number): string => String((enqueueExtractionJob as jest.Mock).mock.calls[n][0].braindumpId);
const trashedCards = (): string[] => (deleteCard as jest.Mock).mock.calls.map((c) => c[0].cardId);
const disowned = (): string[] => (persisted('s1').disownedJobs ?? []).map((j: { id: string }) => j.id);
/** Cópias recentes (dentro da carência) num card que não está no mapa. */
const recentCopies = (n: number, reason: string, prefix: string) => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}_${i}`, eventId: 'eX', at: new Date().toISOString(), reason, html: `<p>${prefix} ${i}</p>`, heading: 'X',
}));

beforeEach(() => {
  __resetFdxSyncForTests();
  localStorage.clear();
  sessionStorage.clear();
  server = {};
  (watchFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (openFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (closeFdx as jest.Mock).mockReset().mockResolvedValue(undefined);
  (onFdxChanged as jest.Mock).mockReset().mockReturnValue(() => {});
  (listProjectEntities as jest.Mock).mockReset().mockResolvedValue({ entities: [card('e1'), card('e2')] });
  (enqueueExtractionJob as jest.Mock).mockReset().mockResolvedValue(undefined);
  (saveSceneText as jest.Mock).mockReset();
  (enqueueSceneExtraction as jest.Mock).mockReset().mockResolvedValue(undefined);
  (deleteCard as jest.Mock).mockReset().mockResolvedValue(undefined);
  (ackSceneCleared as jest.Mock).mockReset().mockResolvedValue(undefined);
  (listSceneTexts as jest.Mock).mockReset();
  (getSceneText as jest.Mock).mockReset();
  useServer();
});
afterEach(() => {
  jest.useRealTimers();
  __resetFdxSyncForTests();
});

describe('uma cópia já restaurada não é "a cópia" de um texto sobrescrito de novo', () => {
  it('Keep → Restore no card vazio → o FD devolve a cena → "Use Final Draft\'s": o texto daqui ganha uma cópia NÃO restaurada, que o histórico cheio não tira', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(recentCopies(JOURNAL_MAX_ENTRIES - 1, 'use-file', 'uf')));
    seed();
    server = { e1: EDITED_HERE, e2: scenesToPages('e2', [S2]).html };
    await start([S1, S2]); // base = arquivo em e1: nada a fazer (o app tem uma edição daqui)
    setFdxAuto(false);
    changed()(payload([S2])); // o roteirista apagou a cena 1 no FD
    await syncFdxNow();
    await resolveMissingScene('r1', 'keep');
    const [K] = listFdxJournal('s1');
    expect(K).toMatchObject({ eventId: 'e1', reason: 'use-file', html: EDITED_HERE });
    expect(server.e1).toBe('');
    expect(await restoreFdxJournalEntry('s1', K.id)).toBe(true); // card vazio: Restore não guarda cópia
    expect(server.e1).toBe(EDITED_HERE);
    changed()(payload([S1F, S2])); // o FD devolve a cena 1, com outro texto
    await syncFdxNow();
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
    await resolveFdxConflict('e1', 'file');
    expect(server.e1).toContain('Burns it.');
    const copies = listFdxJournal('s1').filter((e) => e.html === EDITED_HERE);
    expect(copies).toHaveLength(1);
    expect(copies[0].restoredAt).toBeUndefined(); // a cópia vale de novo (e a carência conta de agora)
    expect(getFdxSyncSnapshot().journal.find((e) => e.id === copies[0].id)?.restoredAt).toBeUndefined();
    // Histórico no teto de cópias recentes: o "Use Final Draft's" seguinte não tem lugar e não troca nada.
    server.e2 = EDITED_E2;
    changed()(payload([S1F, S2F]));
    await syncFdxNow();
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e2']);
    await resolveFdxConflict('e2', 'file');
    expect(server.e2).toBe(EDITED_E2);
    expect(getFdxSyncSnapshot().lastError).toContain(HISTORY_FULL);
    expect(listFdxJournal('s1').some((e) => e.html === EDITED_HERE)).toBe(true);
  });

  it('a mesma cópia NÃO restaurada segue sem se repetir (o save que falha e re-tenta)', async () => {
    seed();
    server = { e1: EDITED_HERE };
    await start([S1F, S2]);
    (saveSceneText as jest.Mock).mockRejectedValueOnce(new Error('network down'));
    await resolveFdxConflict('e1', 'file');
    await resolveFdxConflict('e1', 'file');
    expect(listFdxJournal('s1').filter((e) => e.html === EDITED_HERE)).toHaveLength(1);
    expect(server.e1).toContain('Burns it.');
  });
});

describe('o histórico cheio diz qual tipo de cópia liberar', () => {
  it('"Use Final Draft\'s" no teto das cópias desse tipo: a mensagem nomeia o tipo; apagar uma de OUTRO tipo não basta, uma do mesmo tipo sim', async () => {
    const old = { id: 'old', eventId: 'eY', at: new Date(Date.now() - 8 * 86400000).toISOString(), reason: 'unknown-base', html: '<p>old</p>', heading: 'Y' };
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify([...recentCopies(JOURNAL_MAX_ENTRIES, 'use-file', 'uf'), old]));
    seed();
    server = { e1: EDITED_HERE };
    await start([S1F, S2]);
    await resolveFdxConflict('e1', 'file');
    const msg = getFdxSyncSnapshot().lastError ?? '';
    expect(msg).toContain(HISTORY_FULL);
    expect(msg).toContain(`"${JOURNAL_KIND_LABEL['use-file']}"`);
    expect(deleteFdxJournalEntry('s1', 'old')).toBe(true);
    await resolveFdxConflict('e1', 'file');
    expect(savedFor('e1')).toHaveLength(0);
    expect(deleteFdxJournalEntry('s1', 'uf_7')).toBe(true);
    await resolveFdxConflict('e1', 'file');
    expect(savedFor('e1')).toHaveLength(1);
  });

  it('a rodada sem base no teto das cópias automáticas: a mensagem nomeia as da primeira sync', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(recentCopies(JOURNAL_MAX_ENTRIES, 'unknown-base', 'ub')));
    seed({});
    server = { e1: EDITED_HERE };
    await start([S1, S2]);
    expect(savedFor('e1')).toHaveLength(0);
    expect(getFdxSyncSnapshot().lastError).toContain(`"${JOURNAL_KIND_LABEL['unknown-base']}"`);
  });

  it('cheio por TAMANHO (qualquer cópia libera): a mensagem genérica, sem tipo', async () => {
    const big = (i: number) => ({ id: `big_${i}`, eventId: 'eX', at: new Date().toISOString(), reason: 'unknown-base', html: `<p>${'x'.repeat(90 * 1000)}</p>` });
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify([0, 1, 2, 3, 4].map(big)));
    seed();
    server = { e1: EDITED_HERE };
    await start([S1F, S2]);
    await resolveFdxConflict('e1', 'file');
    expect(savedFor('e1')).toHaveLength(0);
    const msg = getFdxSyncSnapshot().lastError ?? '';
    expect(msg).toContain(HISTORY_FULL);
    expect(msg).not.toContain('the ones marked');
  });
});

describe('o Undo descarta todo job de IA do arquivo desfeito', () => {
  /** O arquivo sumiu; o roteirista escolhe outro (o errado). */
  const candidateOf = async (scenes: FdxScene[], over: Partial<FdxPayload> = {}): Promise<void> => {
    (openFdx as jest.Mock).mockResolvedValueOnce(payload(scenes, { path: 'D:/drafts/pilot.fdx', ...over }));
    await chooseFdxCandidate();
  };

  it('o enqueue da 1ª rodada falha e uma rodada seguinte enfileira o job: depois de pousar e ser adotado, o Undo o descarta', async () => {
    seed();
    filePages();
    await startMissing();
    await candidateOf([S1, S2, S3]);
    (enqueueExtractionJob as jest.Mock).mockRejectedValueOnce(new Error('503'));
    expect(await confirmFdxCandidate()).toBe(true);
    expect(getFdxSyncSnapshot().status).toBe('error');
    await syncFdxNow();
    const j = jobIdAt(1);
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2'), minted('evt_w', j)] });
    await syncFdxNow(); // pousou, adotado
    expect(getFdxSyncSnapshot().pending).toBeUndefined();
    await undoFdxResync();
    await tick();
    expect(trashedCards()).toContain('evt_w');
    expect(disowned()).toEqual([j]);
  });

  it('dois grupos de cenas novas (dois jobs): os cards dos DOIS vão para o Trash', async () => {
    seed();
    filePages();
    await startMissing();
    await candidateOf([N1, S1, S2, S3]);
    expect(await confirmFdxCandidate()).toBe(true);
    const j1 = jobIdAt(0);
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2'), minted('evt_n1', j1)] });
    await syncFdxNow(); // J1 pousa → adota e enfileira J2 (o 2º grupo)
    expect(enqueueExtractionJob).toHaveBeenCalledTimes(2);
    const j2 = jobIdAt(1);
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2'), minted('evt_n1', j1), minted('evt_n2', j2)] });
    await syncFdxNow();
    expect(getFdxSyncSnapshot().pending).toBeUndefined();
    await undoFdxResync();
    await tick();
    expect(trashedCards()).toEqual(expect.arrayContaining(['evt_n1', 'evt_n2']));
    expect(disowned().sort()).toEqual([j1, j2].sort());
  });

  it('confirmar com a vez ocupada (um Restore em voo): o job da rodada que ficou guardada também é descartado', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify([{ id: 'm', eventId: 'e1', at: new Date().toISOString(), reason: 'use-file', html: EDITED_HERE }]));
    seed();
    filePages();
    await startMissing();
    const gate = deferred<unknown>();
    (getSceneText as jest.Mock).mockImplementationOnce(() => gate.promise);
    const restoring = restoreFdxJournalEntry('s1', 'm');
    await tick();
    await candidateOf([S1, S2, S3]);
    expect(await confirmFdxCandidate()).toBe(true); // a rodada ficou guardada atrás do Restore
    expect(enqueueExtractionJob).not.toHaveBeenCalled();
    gate.resolve({ kind: 'saved', html: scenesToPages('e1', [S1]).html, updatedAt: 'x' });
    expect(await restoring).toBe(true);
    await tick();
    expect(enqueueExtractionJob).toHaveBeenCalledTimes(1);
    const j = jobIdAt(0);
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2'), minted('evt_w', j)] });
    await syncFdxNow();
    await undoFdxResync();
    await tick();
    expect(trashedCards()).toContain('evt_w');
    expect(disowned()).toEqual([j]);
  });

  it('Undo com o enqueue em voo, outro arquivo confirmado logo, e um 2º Undo: o job da 1ª rodada segue descartado', async () => {
    seed();
    filePages();
    await startMissing();
    await candidateOf([S1, S2, S3], { path: 'D:/drafts/a.fdx', fileName: 'a.fdx' });
    const job = deferred<unknown>();
    (enqueueExtractionJob as jest.Mock).mockImplementationOnce(() => job.promise);
    const c1 = confirmFdxCandidate();
    await tick();
    const j1 = jobIdAt(0);
    await undoFdxResync(); // a rodada 1 segue presa no enqueue
    await candidateOf([S1, S2], { path: 'D:/drafts/b.fdx', fileName: 'b.fdx' });
    const c2 = confirmFdxCandidate(); // a rodada 2 fica guardada atrás da 1
    await tick();
    job.resolve(undefined); // o enqueue volta: J1 vai para os disownedJobs do mapa atual
    await c1;
    await c2;
    await tick();
    expect(disowned()).toEqual([j1]);
    expect(getFdxSyncSnapshot().undo).toBeDefined();
    await undoFdxResync(); // b.fdx também era o errado
    await tick();
    expect(disowned()).toEqual([j1]);
  });
});

describe('o poll do job de IA', () => {
  const pendingJob = {
    braindumpId: 'fdx_1765000000000_abcdef', enqueuedAt: new Date().toISOString(), prose: 'INT. CAR - NIGHT\nAna drives.',
    scenes: [{ number: '3', heading: 'INT. CAR - NIGHT', headingNorm: normHeading('INT. CAR - NIGHT'), offset: 0, bodyHash: bodyHashOf(S3) }],
  };
  const advance = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 60_000) { jest.advanceTimersByTime(Math.min(60_000, ms - t)); await flush(); }
  };

  it('job pendente e rodadas que falham antes de chegar nele: o poll não re-arma, e as re-tentativas param depois de ~1 hora', async () => {
    jest.useFakeTimers();
    seed(undefined, { pending: { ...pendingJob, enqueuedAt: new Date().toISOString() } });
    filePages();
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1, S2, S3]));
    (listProjectEntities as jest.Mock).mockRejectedValue(new Error('server 500'));
    bindFdxSync('s1', AUTH);
    await flush();
    expect(rounds()).toBe(1);
    await advance(70 * 60_000);
    const stoppedAt = rounds();
    expect(stoppedAt).toBeLessThan(20); // só a série de re-tentativas (antes: o poll a cada 15–30 s)
    await advance(3 * 60 * 60_000);
    expect(rounds()).toBe(stoppedAt);
    expect(getFdxSyncSnapshot().status).toBe('error');
  });

  it('auto OFF: o poll roda a leitura da última rodada, não um save do FD que o roteirista ainda não pediu; o pouso avisado pelo board também', async () => {
    jest.useFakeTimers();
    seed(undefined, { auto: false, pending: { ...pendingJob, enqueuedAt: new Date().toISOString() } });
    filePages();
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1, S2, S3]));
    bindFdxSync('s1', AUTH);
    await flush();
    expect(rounds()).toBe(1);
    expect(getFdxSyncSnapshot().pending).toBeDefined();
    changed()(payload([S1F, S2, S3], { seq: 2 })); // o FD salvou: auto OFF, espera o Sync now
    expect(getFdxSyncSnapshot().dirty).toBe(true);
    await advance(20_000); // o poll do job
    expect(rounds()).toBe(2);
    expect(savedFor('e1')).toHaveLength(0);
    expect(getFdxSyncSnapshot().dirty).toBe(true);
    notifyFdxJobComplete(pendingJob.braindumpId, { events: 1 });
    await flush();
    expect(rounds()).toBe(3);
    expect(savedFor('e1')).toHaveLength(0);
    const now = syncFdxNow(); // o roteirista pede
    await flush();
    await now;
    expect(savedFor('e1')).toHaveLength(1);
    expect(getFdxSyncSnapshot().dirty).toBe(false);
  });
});

describe('"Use Final Draft\'s" com uma cena do card sumida e sem decisão', () => {
  it('o motivo é a cena sumida (não "a próxima sync atualiza"); decidida a cena, o conflito se atualiza e o botão volta', async () => {
    const both = scenesToPages('e1', [S1, S2]).hash;
    localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
      v: 2, auto: true, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true,
      scenes: { r1: rec('r1', 'e1', S1, 0), r2: rec('r2', 'e1', S2, 1) },
      events: { e1: { savedHash: both, extractedHash: both } },
    }));
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1')] });
    server = { e1: EDITED_HERE };
    await start([S1F, S2]);
    expect(getFdxSyncSnapshot().conflicts).toEqual([expect.objectContaining({ eventId: 'e1' })]);
    expect(getFdxSyncSnapshot().conflicts[0].fileUnavailable).toBeUndefined();
    setFdxAuto(false);
    changed()(payload([S1F]));
    await syncFdxNow();
    await syncFdxNow();
    expect(getFdxSyncSnapshot().conflicts).toEqual([expect.objectContaining({ eventId: 'e1', fileUnavailable: 'missing-scene' })]);
    await resolveFdxConflict('e1', 'file');
    expect(savedFor('e1')).toHaveLength(0);
    expect(getFdxSyncSnapshot().lastError).toMatch(/missing from the file/i);
    await resolveMissingScene('r2', 'keep');
    await tick(); // a rodada que re-salva o card sem a cena decidida
    expect(savedFor('e1')).toHaveLength(0); // mudou aqui e no arquivo: segue conflito, nada gravado
    expect(getFdxSyncSnapshot().conflicts).toEqual([expect.objectContaining({ eventId: 'e1' })]);
    expect(getFdxSyncSnapshot().conflicts[0].fileUnavailable).toBeUndefined();
    await resolveFdxConflict('e1', 'file');
    expect(server.e1).toContain('Burns it.');
    expect(server.e1).not.toContain('Ana runs.');
  });
});

describe('"Keep mine" usa a versão mais nova do arquivo', () => {
  it('a rodada seguinte leu outra versão sem conseguir comparar: "Keep mine" vale para ela, e o conflito não volta', async () => {
    seed();
    server = { e1: EDITED_HERE, e2: scenesToPages('e2', [S2]).html };
    await start([S1F, S2]);
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
    setFdxAuto(false);
    (listSceneTexts as jest.Mock).mockRejectedValueOnce(new Error('network down'));
    changed()(payload([S1G, S2]));
    await syncFdxNow(); // e1 parado (sem as páginas do app); o conflito fica, com a versão desta leitura
    expect(getFdxSyncSnapshot().conflicts).toEqual([expect.objectContaining({ eventId: 'e1' })]);
    expect(getFdxSyncSnapshot().conflicts[0].fileUnavailable).toBeUndefined();
    await resolveFdxConflict('e1', 'mine');
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1G));
    await syncFdxNow();
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(savedFor('e1')).toHaveLength(0);
  });
});

describe('o ponto de desfazer é da story em que nasceu, e fica com ela', () => {
  it('confirmar em A, ir para B e voltar: o Undo de A segue lá e funciona', async () => {
    seed();
    localStorage.setItem(storeKeyFor('s2'), JSON.stringify({ v: 2, auto: true, filePath: 'D:/other/b.fdx', fileName: 'b.fdx', connected: false, scenes: {}, events: {} }));
    filePages();
    await startMissing();
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1, S2], { path: 'D:/drafts/pilot.fdx' }));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    expect(getFdxSyncSnapshot().undo).toBeDefined();
    bindFdxSync('s2', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().undo).toBeUndefined();
    await undoFdxResync(); // em B: não mexe em nada
    expect(persisted('s2').filePath).toBe('D:/other/b.fdx');
    expect(persisted('s1').filePath).toBe('D:/drafts/pilot.fdx');
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1, S2], { path: 'D:/drafts/pilot.fdx' }));
    bindFdxSync('s1', AUTH); // A reconecta no arquivo confirmado
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: true, undo: expect.objectContaining({ fileName: 'pilot.fdx' }) });
    await undoFdxResync();
    expect(persisted('s1').filePath).toBe('C:/scripts/pilot.fdx');
    expect(getFdxSyncSnapshot()).toMatchObject({ active: false, fileMissing: 'pilot.fdx' });
    expect(getFdxSyncSnapshot().undo).toBeUndefined();
  });
});

describe('Undo depois de um Keep de uma cena que só faltava no arquivo errado', () => {
  it('o card que o Keep limpou volta a receber as páginas do arquivo certo', async () => {
    seed();
    filePages();
    await startMissing();
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S2], { path: 'C:/wrong/other.fdx', fileName: 'other.fdx' }));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    expect(getFdxSyncSnapshot().missing.map((m) => m.eventId)).toEqual(['e1']);
    await resolveMissingScene('r1', 'keep');
    expect(server.e1).toBe('');
    await undoFdxResync();
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1, S2], { path: 'C:/scripts2/pilot.fdx' }));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    expect(server.e1).toBe(scenesToPages('e1', [S1]).html);
    expect(listFdxJournal('s1')).toEqual([]); // o card estava vazio: nada a guardar
  });
});

describe('Undo ou stop durante a reconexão: vence o clique, não a leitura que ainda volta', () => {
  /** A em cowork com o arquivo errado (confirmado), ida a B e volta: a reconexão de A fica presa no watchFdx. */
  const resumingWrongFile = async (): Promise<{ resolve: (p: FdxPayload | null) => void }> => {
    seed();
    localStorage.setItem(storeKeyFor('s2'), JSON.stringify({ v: 2, auto: true, scenes: {}, events: {} }));
    filePages();
    await startMissing();
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S2, S3], { path: 'D:/wrong/pilot.fdx' }));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    bindFdxSync('s2', AUTH);
    await tick();
    const w = deferred<FdxPayload | null>();
    (watchFdx as jest.Mock).mockImplementationOnce(() => w.promise);
    bindFdxSync('s1', AUTH); // a reconexão de A: o shell ainda está lendo o arquivo
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: false, undo: expect.objectContaining({ fileName: 'pilot.fdx' }) });
    return w;
  };

  it('Undo: a leitura que volta depois não religa o arquivo desfeito nem manda o roteiro dele para a IA', async () => {
    const w = await resumingWrongFile();
    const jobs = (enqueueExtractionJob as jest.Mock).mock.calls.length;
    await undoFdxResync();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: false, fileMissing: 'pilot.fdx' });
    const before = rounds();
    const closes = (closeFdx as jest.Mock).mock.calls.length;
    w.resolve(payload([S2, S3], { path: 'D:/wrong/pilot.fdx', watchId: 7 }));
    await tick();
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: false, fileMissing: 'pilot.fdx', filePath: 'C:/scripts/pilot.fdx' });
    expect(persisted('s1').filePath).toBe('C:/scripts/pilot.fdx');
    expect(getFdxSyncSnapshot().missing).toEqual([]);
    expect(rounds()).toBe(before); // nenhuma rodada com o arquivo desfeito
    expect(enqueueExtractionJob).toHaveBeenCalledTimes(jobs);
    // O watch que o shell ligou depois do close do Undo não fica órfão.
    expect((closeFdx as jest.Mock).mock.calls.length).toBe(closes + 1);
  });

  it('stop: a leitura que volta depois não religa o cowork', async () => {
    const w = await resumingWrongFile();
    const before = rounds();
    await stopFdxSync();
    const closes = (closeFdx as jest.Mock).mock.calls.length;
    w.resolve(payload([S2, S3], { path: 'D:/wrong/pilot.fdx', watchId: 7 }));
    await tick();
    await tick();
    expect(getFdxSyncSnapshot().active).toBe(false);
    expect(persisted('s1').connected).toBe(false);
    expect(rounds()).toBe(before);
    expect((closeFdx as jest.Mock).mock.calls.length).toBe(closes + 1);
  });

  it('a reconexão sem clique no meio segue igual (liga e roda a rodada)', async () => {
    const w = await resumingWrongFile();
    const before = rounds();
    w.resolve(payload([S2, S3], { path: 'D:/wrong/pilot.fdx', watchId: 7 }));
    await tick();
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: true, filePath: 'D:/wrong/pilot.fdx' });
    expect(rounds()).toBe(before + 1);
  });

  it('"Move it here" e um stop enquanto o shell lê o arquivo: o stop vence', async () => {
    seed(undefined, { connected: false });
    localStorage.setItem(storeKeyFor('s2'), JSON.stringify({
      v: 2, auto: true, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true, scenes: {}, events: {},
    }));
    bindFdxSync('s1', AUTH);
    await tick();
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1, S2]));
    expect(await openFdxSync()).toBe(false); // o arquivo já está no cowork de s2
    expect(getFdxSyncSnapshot().sharedWith).toMatchObject({ storyId: 's2' });
    const w = deferred<FdxPayload | null>();
    (watchFdx as jest.Mock).mockImplementationOnce(() => w.promise);
    const moving = moveFdxCoworkHere();
    await tick();
    await stopFdxSync();
    w.resolve(payload([S1, S2], { watchId: 3 }));
    expect(await moving).toBe(false);
    await tick();
    expect(getFdxSyncSnapshot().active).toBe(false);
    expect(persisted('s1').connected).toBe(false);
    expect(rounds()).toBe(0);
  });
});

describe('auto OFF: a rodada de acompanhamento nunca volta para uma leitura mais velha', () => {
  it('o Sync now grava o card e falha no job de IA; um remap do strip re-roda a leitura do Sync now, não a de antes', async () => {
    localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
      v: 2, auto: false, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true,
      scenes: { r1: rec('r1', 'e1', S1, 0), r2: rec('r2', 'e2', S2, 1), r3: rec('r3', 'e3', S3, 2) },
      events: {
        e1: { savedHash: hashOf('e1', S1), extractedHash: hashOf('e1', S1) },
        e2: { savedHash: hashOf('e2', S2), extractedHash: hashOf('e2', S2) },
        e3: { savedHash: hashOf('e3', S3), extractedHash: hashOf('e3', S3) },
      },
    }));
    server = { e1: scenesToPages('e1', [S1]).html, e2: scenesToPages('e2', [S2]).html, e3: scenesToPages('e3', [S3]).html };
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2'), card('e3')] });
    await start([S1, S2, S3]);
    expect(savedFor('e1')).toHaveLength(0);
    changed()(payload([S1F, S2, S3, S4], { seq: 2 }));
    (enqueueExtractionJob as jest.Mock).mockRejectedValueOnce(new Error('503'));
    await syncFdxNow();
    expect(getFdxSyncSnapshot().status).toBe('error');
    expect(server.e1).toContain('Burns it.');
    remapFdxSyncCard('e3', 'e2'); // o roteirista respondeu um merge no strip
    await tick();
    await tick();
    expect(server.e1).toContain('Burns it.');
    expect(savedFor('e1').every((c) => String(c[0].html).includes('Burns it.'))).toBe(true);
    expect(enqueueExtractionJob).toHaveBeenCalledTimes(2); // a cena 4 vai de novo (o que a re-tentativa faria)
  });
});
