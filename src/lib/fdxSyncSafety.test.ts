/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A rede de segurança da fase 0, achados da revisão independente (F1–F10): o
// Undo vence uma rodada em curso; Keep e Restore nunca trocam texto daqui sem
// cópia; o histórico cheio diz o que fazer e tem como esvaziar; as decisões de
// conflito funcionam sem leitura do arquivo e nunca com uma leitura mais velha;
// o poll do job de IA não se perde com a vez ocupada; o ponto de desfazer e o
// candidato são da story deles; as re-tentativas automáticas param. Motor real;
// o cliente do shell, a API e a auth são mockados. `craco test`.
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
  normHeading,
  normText,
  resolveFdxConflict,
  resolveMissingScene,
  restoreFdxJournalEntry,
  scenesToPages,
  setFdxAuto,
  storeKeyFor,
  strHash,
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
const hashOf = (eventId: string, s: FdxScene): string => scenesToPages(eventId, [s]).hash;

const HEAD = 'INT. KITCHEN - DAY';
const S1 = scene('1', HEAD, 'Ana cooks.');
const S1F = scene('1', HEAD, 'Ana cooks. Burns it.'); // o Final Draft mudou a cena 1
const S1G = scene('1', HEAD, 'Ana cooks. Burns it. Cries.'); // e mudou de novo
const S1W = scene('1', HEAD, 'Ana cooks. An older draft.'); // o rascunho do arquivo ERRADO
const S2 = scene('2', 'EXT. STREET - NIGHT', 'Ana runs.');
const S3 = scene('3', 'INT. CAR - NIGHT', 'Ana drives.');
const EDITED_HERE = `<p data-scene-id="e1" data-line-type="scene" data-block-id="b1">${HEAD}</p>`
  + '<p data-line-type="description" data-block-id="b2">Ana cooks. Edited in the app.</p>';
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
const seedOther = (): void => {
  localStorage.setItem(storeKeyFor('s2'), JSON.stringify({ v: 2, auto: true, filePath: 'D:/other/b.fdx', fileName: 'b.fdx', connected: false, scenes: {}, events: {} }));
};
/** As páginas que o app tem agora (listSceneTexts, e a relida de um card: getSceneText, com o MESMO updatedAt). */
const appPages = (pages: Record<string, string>): void => {
  (listSceneTexts as jest.Mock).mockResolvedValue({
    projectId: 's1', sceneTexts: Object.entries(pages).map(([eventId, html]) => ({ eventId, html, updatedAt: 'x' })),
  });
  (getSceneText as jest.Mock).mockImplementation(async ({ eventId }: { eventId: string }) => (
    pages[eventId] !== undefined ? { kind: 'saved', html: pages[eventId], updatedAt: 'x' } : { kind: 'empty' }
  ));
};
/** Reconexão (resumeFdxSync) com esta leitura do arquivo: roda a primeira rodada. */
const start = async (scenes: FdxScene[]): Promise<void> => {
  (watchFdx as jest.Mock).mockResolvedValue(payload(scenes));
  bindFdxSync('s1', AUTH);
  await tick();
  expect(getFdxSyncSnapshot().active).toBe(true);
};
const changed = (): ((p: FdxPayload) => void) => (onFdxChanged as jest.Mock).mock.calls[0][0];
const savedFor = (eventId: string): any[] => (saveSceneText as jest.Mock).mock.calls.filter((c) => c[0].eventId === eventId);
const rounds = (): number => (listProjectEntities as jest.Mock).mock.calls.length;
/** Cópias recentes (dentro da carência) num card que não está no mapa. */
const recentCopies = (n: number, reason: string, prefix: string) => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}_${i}`, eventId: 'eX', at: new Date().toISOString(), reason, html: `<p>${prefix} ${i}</p>`, heading: 'X',
}));

beforeEach(() => {
  __resetFdxSyncForTests();
  localStorage.clear();
  sessionStorage.clear();
  (watchFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (openFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (closeFdx as jest.Mock).mockReset().mockResolvedValue(undefined);
  (onFdxChanged as jest.Mock).mockReset().mockReturnValue(() => {});
  (listProjectEntities as jest.Mock).mockReset().mockResolvedValue({ entities: [card('e1'), card('e2')] });
  (enqueueExtractionJob as jest.Mock).mockReset().mockResolvedValue(undefined);
  (saveSceneText as jest.Mock).mockReset().mockResolvedValue(undefined);
  (enqueueSceneExtraction as jest.Mock).mockReset().mockResolvedValue(undefined);
  (deleteCard as jest.Mock).mockReset().mockResolvedValue(undefined);
  (ackSceneCleared as jest.Mock).mockReset().mockResolvedValue(undefined);
  (listSceneTexts as jest.Mock).mockReset().mockResolvedValue({ projectId: 's1', sceneTexts: [] });
  (getSceneText as jest.Mock).mockReset().mockResolvedValue({ kind: 'empty' });
});
afterEach(() => {
  jest.useRealTimers();
  __resetFdxSyncForTests();
});

describe('F1 — o Undo vence a primeira rodada do arquivo confirmado', () => {
  /** O arquivo da story sumiu; o roteirista escolhe outro (o errado) e ele fica como candidato. */
  const missingThenCandidate = async (scenes: FdxScene[]): Promise<void> => {
    seed();
    bindFdxSync('s1', AUTH); // watchFdx → null
    await tick();
    expect(getFdxSyncSnapshot().fileMissing).toBe('pilot.fdx');
    (openFdx as jest.Mock).mockResolvedValueOnce(payload(scenes, { path: 'D:/drafts/pilot.fdx' }));
    await chooseFdxCandidate();
  };

  it('Undo com um save da rodada em voo: ela para antes da próxima escrita, não grava nem mescla no mapa restaurado; a UI fica em "arquivo não encontrado"', async () => {
    appPages({ e1: scenesToPages('e1', [S1]).html, e2: scenesToPages('e2', [S2]).html });
    await missingThenCandidate([S1W, S2, S3]);
    const save = deferred();
    (saveSceneText as jest.Mock).mockImplementationOnce(() => save.promise);
    const confirming = confirmFdxCandidate();
    await tick();
    expect(savedFor('e1')).toHaveLength(1); // a rodada do arquivo errado, presa no save de e1
    await undoFdxResync();
    save.resolve(undefined);
    await confirming;
    await tick();
    expect(enqueueSceneExtraction).not.toHaveBeenCalled(); // nada de lane 2 depois do Undo
    expect(enqueueExtractionJob).not.toHaveBeenCalled(); // nem job de IA para a cena 3
    const st = persisted('s1');
    expect(st.filePath).toBe('C:/scripts/pilot.fdx');
    expect(Object.keys(st.scenes).sort()).toEqual(['r1', 'r2']);
    expect(st.pending).toBeUndefined();
    // O save em voo pode ter chegado: fica como tentativa (vira a base se o app tiver essas páginas).
    expect(st.events.e1).toMatchObject({ savedHash: hashOf('e1', S1), attemptedHash: hashOf('e1', S1W) });
    const snap = getFdxSyncSnapshot();
    expect(snap).toMatchObject({ active: false, fileMissing: 'pilot.fdx', fileName: 'pilot.fdx', status: 'idle', mappedCount: 2 });
    expect(snap.undo).toBeUndefined();
    expect(snap.pending).toBeUndefined();

    // O arquivo certo: o servidor ficou com o rascunho errado, que a tentativa reconhece como base.
    appPages({ e1: scenesToPages('e1', [S1W]).html, e2: scenesToPages('e2', [S2]).html });
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1F, S2]));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(savedFor('e1')).toHaveLength(2);
    expect(savedFor('e1')[1][0].html).toContain('Burns it.');
  });

  it('Undo com o job de IA da rodada em voo: o job vai para os disownedJobs do mapa restaurado e o card dele vai para o Trash quando pousa', async () => {
    await missingThenCandidate([S1, S2, S3]);
    const job = deferred();
    (enqueueExtractionJob as jest.Mock).mockImplementationOnce(() => job.promise);
    const confirming = confirmFdxCandidate();
    await tick();
    expect(enqueueExtractionJob).toHaveBeenCalledTimes(1);
    const jobId = String((enqueueExtractionJob as jest.Mock).mock.calls[0][0].braindumpId);
    await undoFdxResync();
    job.resolve(undefined);
    await confirming;
    await tick();
    const st = persisted('s1');
    expect(st.pending).toBeUndefined();
    expect(st.disownedJobs).toEqual([expect.objectContaining({ id: jobId })]);
    expect(st.filePath).toBe('C:/scripts/pilot.fdx');
    expect(Object.keys(st.scenes).sort()).toEqual(['r1', 'r2']);
    expect(getFdxSyncSnapshot()).toMatchObject({ active: false, fileMissing: 'pilot.fdx', fileName: 'pilot.fdx' });
    expect(getFdxSyncSnapshot().pending).toBeUndefined();

    // O card do job desfeito pousa; a rodada do arquivo certo o manda para o Trash.
    (listProjectEntities as jest.Mock).mockResolvedValue({
      entities: [card('e1'), card('e2'), { id: 'evt_wrong', type: 'event', working_title: 'W', src_braindump: jobId, src_start: '0', src_end: '10' }],
    });
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1, S2]));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    expect(deleteCard).toHaveBeenCalledWith({ cardId: 'evt_wrong', projectId: 's1' }, 't');
  });
});

describe('F2 — Keep numa cena sumida não apaga a folha de rosto', () => {
  const TITLE = '<p data-scene-id="e1" data-line-type="title" data-block-id="t1">THE KITCHEN</p><p data-line-type="title" data-block-id="t2">by Ana &amp; Bo</p>';

  it('a folha de rosto do card fica nas páginas, e o HTML daqui vai antes para o histórico (os blocos title não vêm do arquivo)', async () => {
    seed();
    const appHtml = TITLE + scenesToPages('e1', [S1]).html.replace(' data-scene-id="e1"', '');
    appPages({ e1: appHtml, e2: scenesToPages('e2', [S2]).html });
    await start([S1, S2]);
    setFdxAuto(false);
    changed()(payload([S2])); // o roteirista apagou a cena 1 no FD
    await syncFdxNow();
    expect(getFdxSyncSnapshot().missing.map((m) => m.recordId)).toEqual(['r1']);
    await resolveMissingScene('r1', 'keep');
    expect(getFdxSyncSnapshot().lastError).toBeUndefined();
    expect(listFdxJournal('s1')[0]).toMatchObject({ eventId: 'e1', reason: 'use-file', html: appHtml });
    const saves = savedFor('e1');
    expect(saves).toHaveLength(1);
    expect(saves[0][0].html).toBe(TITLE);
    expect(saves[0][0].ledger).toEqual([
      { b: 't1', h: strHash(normText('THE KITCHEN')), l: 11 },
      { b: 't2', h: strHash(normText('by Ana & Bo')), l: 11 },
    ]);
    expect(getFdxSyncSnapshot().missing).toEqual([]);
  });
});

describe('F3 — o histórico cheio', () => {
  const conflictOnE1 = async (): Promise<void> => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
  };

  it('(a) uma cópia restaurada sai primeiro: com o histórico cheio de cópias recentes, "Use Final Draft\'s" funciona depois de um Restore', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(recentCopies(JOURNAL_MAX_ENTRIES, 'use-file', 'uf')));
    await conflictOnE1();
    expect(await restoreFdxJournalEntry('s1', 'uf_5')).toBe(true);
    expect(listFdxJournal('s1').find((e) => e.id === 'uf_5')?.restoredAt).toEqual(expect.any(String));
    expect(getFdxSyncSnapshot().journal.find((e) => e.id === 'uf_5')).toMatchObject({ restoredAt: expect.any(String) });
    await resolveFdxConflict('e1', 'file');
    expect(getFdxSyncSnapshot().lastError).toBeUndefined();
    expect(savedFor('e1')).toHaveLength(1);
    const ids = listFdxJournal('s1').map((e) => e.id);
    expect(ids).not.toContain('uf_5');
    expect(ids).toHaveLength(JOURNAL_MAX_ENTRIES);
    expect(listFdxJournal('s1')[0]).toMatchObject({ eventId: 'e1', reason: 'use-file', html: EDITED_HERE });
  });

  it('(b) apagar uma cópia (deleteFdxJournalEntry) abre lugar', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(recentCopies(JOURNAL_MAX_ENTRIES, 'use-file', 'uf')));
    await conflictOnE1();
    expect(deleteFdxJournalEntry('s1', 'uf_3')).toBe(true);
    expect(listFdxJournal('s1').map((e) => e.id)).not.toContain('uf_3');
    expect(getFdxSyncSnapshot().journal.map((e) => e.id)).not.toContain('uf_3');
    expect(deleteFdxJournalEntry('s1', 'nope')).toBe(false);
    await resolveFdxConflict('e1', 'file');
    expect(savedFor('e1')).toHaveLength(1);
    expect(listFdxJournal('s1')).toHaveLength(JOURNAL_MAX_ENTRIES);
  });

  it('(c) nada que possa sair: a mensagem diz o que fazer; o conflito fica e "Keep mine" funciona', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(recentCopies(JOURNAL_MAX_ENTRIES, 'use-file', 'uf')));
    await conflictOnE1();
    await resolveFdxConflict('e1', 'file');
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().lastError).toContain(HISTORY_FULL);
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
    await resolveFdxConflict('e1', 'mine');
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1F));
  });

  it('(c) a rodada sem base com o histórico cheio: segura o card como conflito e diz o que fazer', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(recentCopies(JOURNAL_MAX_ENTRIES, 'unknown-base', 'ub')));
    seed({});
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]);
    expect(savedFor('e1')).toHaveLength(0);
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
    expect(getFdxSyncSnapshot().lastError).toContain(HISTORY_FULL);
  });
});

describe('F4 — Restore guarda o que o card tem agora e espera a vez', () => {
  it('o texto de agora vai antes para o histórico (motivo restore); o próximo save do FD vira conflito', async () => {
    seed({});
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]); // base desconhecida: grava o arquivo e guarda o texto daqui
    const [entry] = listFdxJournal('s1');
    const fileHtml = String(savedFor('e1')[0][0].html);
    appPages({ e1: fileHtml, e2: String(savedFor('e2')[0][0].html) });
    (saveSceneText as jest.Mock).mockClear();
    expect(await restoreFdxJournalEntry('s1', entry.id)).toBe(true);
    expect(saveSceneText).toHaveBeenCalledWith({ projectId: 's1', eventId: 'e1', html: EDITED_HERE }, 't');
    expect(listFdxJournal('s1')[0]).toMatchObject({ eventId: 'e1', reason: 'restore', html: fileHtml });
    // O FD muda a cena: o texto restaurado não é sobrescrito.
    appPages({ e1: EDITED_HERE });
    setFdxAuto(false);
    changed()(payload([S1F, S2]));
    await syncFdxNow();
    expect(savedFor('e1')).toHaveLength(1); // só o Restore
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
  });

  it('espera a rodada em curso acabar', async () => {
    seed({});
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]);
    const [entry] = listFdxJournal('s1');
    (saveSceneText as jest.Mock).mockClear();
    const gate = deferred();
    (listProjectEntities as jest.Mock).mockImplementationOnce(() => gate.promise);
    void syncFdxNow();
    await tick();
    const restoring = restoreFdxJournalEntry('s1', entry.id);
    await tick();
    expect(saveSceneText).not.toHaveBeenCalled();
    gate.resolve({ entities: [card('e1'), card('e2')] });
    expect(await restoring).toBe(true);
    expect(saveSceneText).toHaveBeenCalledWith({ projectId: 's1', eventId: 'e1', html: EDITED_HERE }, 't');
  });

  it('sem lugar para a cópia do texto de agora: recusa com a mensagem do histórico cheio, nada é gravado', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify([
      { id: 'mine', eventId: 'e1', at: new Date().toISOString(), reason: 'unknown-base', html: EDITED_HERE },
      ...recentCopies(JOURNAL_MAX_ENTRIES, 'restore', 'rs'),
    ]));
    seed();
    appPages({ e1: scenesToPages('e1', [S1]).html });
    await start([S1, S2]);
    expect(await restoreFdxJournalEntry('s1', 'mine')).toBe(false);
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().lastError).toContain(HISTORY_FULL);
    expect(listFdxJournal('s1')).toHaveLength(JOURNAL_MAX_ENTRIES + 1);
  });

  it('card sem base: a base passa a ser a versão do arquivo de agora, e o próximo save do FD vira conflito (não sobrescreve)', async () => {
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify([{ id: 'mine', eventId: 'e1', at: new Date().toISOString(), reason: 'use-file', html: EDITED_HERE }]));
    seed({});
    (listSceneTexts as jest.Mock).mockReset().mockRejectedValueOnce(new Error('network down'));
    await start([S1, S2]); // a leitura das páginas falhou: nada gravado, a base segue desconhecida
    expect(persisted('s1').events.e1?.savedHash).toBeUndefined();
    expect(await restoreFdxJournalEntry('s1', 'mine')).toBe(true);
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1));
    appPages({ e1: EDITED_HERE, e2: scenesToPages('e2', [S2]).html });
    setFdxAuto(false);
    changed()(payload([S1F, S2]));
    await syncFdxNow();
    expect(savedFor('e1').map((c) => c[0].html)).toEqual([EDITED_HERE]); // só o Restore
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
  });
});

describe('F5 — as decisões de conflito sem a leitura do arquivo', () => {
  /** Conflito em e1 e o app reaberto com o arquivo sumido (sem leitura do arquivo). */
  const reopenedWithoutTheFile = async (): Promise<void> => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    __resetFdxSyncForTests(); // reabrir o app
    (watchFdx as jest.Mock).mockResolvedValue(null);
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().fileMissing).toBe('pilot.fdx');
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
  };

  it('reaberto com o arquivo sumido: "Keep mine" funciona sem leitura do arquivo (a base vira o fileHash do conflito)', async () => {
    await reopenedWithoutTheFile();
    await resolveFdxConflict('e1', 'mine');
    expect(getFdxSyncSnapshot().lastError).toBeUndefined();
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(persisted('s1').events.e1).toMatchObject({ savedHash: hashOf('e1', S1F), extractedHash: hashOf('e1', S1F) });
    expect(saveSceneText).not.toHaveBeenCalled();
  });

  it('reaberto com o arquivo sumido: "Use Final Draft\'s" diz por que não (o snapshot leva o motivo para a UI)', async () => {
    await reopenedWithoutTheFile();
    expect(getFdxSyncSnapshot().conflicts).toEqual([expect.objectContaining({ eventId: 'e1', fileUnavailable: 'not-found' })]);
    await resolveFdxConflict('e1', 'file');
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().lastError).toMatch(/not found/i);
    expect(getFdxSyncSnapshot().conflicts).toHaveLength(1);
  });

  it('reconectando (a primeira leitura não terminou): "Use Final Draft\'s" espera; com a rodada pronta, fica disponível', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    expect(getFdxSyncSnapshot().conflicts[0].fileUnavailable).toBeUndefined();
    __resetFdxSyncForTests();
    const gate = deferred();
    (listProjectEntities as jest.Mock).mockImplementationOnce(() => gate.promise);
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().conflicts[0].fileUnavailable).toBe('waiting');
    gate.resolve({ entities: [card('e1'), card('e2')] });
    await tick();
    expect(getFdxSyncSnapshot().conflicts[0].fileUnavailable).toBeUndefined();
  });
});

describe('F6 — o poll do job de IA com a vez ocupada', () => {
  it('auto OFF: o poll que vence durante uma decisão de conflito não se perde', async () => {
    jest.useFakeTimers();
    seed(undefined, {
      auto: false,
      pending: {
        braindumpId: 'fdx_1765000000000_abcdef', enqueuedAt: new Date().toISOString(), prose: 'INT. CAR - NIGHT\nAna drives.',
        scenes: [{ number: '3', heading: 'INT. CAR - NIGHT', headingNorm: normHeading('INT. CAR - NIGHT'), offset: 0, bodyHash: bodyHashOf(S3) }],
      },
    });
    appPages({ e1: EDITED_HERE });
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1F, S2, S3]));
    bindFdxSync('s1', AUTH);
    await flush();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: true, auto: false });
    expect(getFdxSyncSnapshot().pending).toBeDefined();
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
    expect(rounds()).toBe(1);
    const gate = deferred();
    (listSceneTexts as jest.Mock).mockImplementationOnce(() => gate.promise);
    const deciding = resolveFdxConflict('e1', 'file');
    await flush();
    jest.advanceTimersByTime(20_000); // o poll do job vence com a vez na decisão
    await flush();
    expect(rounds()).toBe(1);
    gate.resolve({ projectId: 's1', sceneTexts: [{ eventId: 'e1', html: EDITED_HERE, updatedAt: 'x' }] });
    await flush();
    await deciding;
    expect(savedFor('e1')).toHaveLength(1);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(rounds()).toBeGreaterThanOrEqual(2); // o poll voltou: o job pendente é checado
  });
});

describe('F7 — "Use Final Draft\'s" nunca aplica uma leitura mais velha que a do conflito', () => {
  it('a rodada registra o conflito e depois falha: recusa (a versão que o mapa tem é mais velha) e o conflito fica', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    setFdxAuto(false);
    (enqueueExtractionJob as jest.Mock).mockRejectedValueOnce(new Error('no credits'));
    changed()(payload([S1G, S2, S3]));
    await syncFdxNow();
    expect(getFdxSyncSnapshot().status).toBe('error');
    await resolveFdxConflict('e1', 'file');
    expect(savedFor('e1')).toHaveLength(0); // antes: gravava S1F, mais velha que a versão do conflito (S1G)
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
    expect(getFdxSyncSnapshot().lastError).toMatch(/changed since/i);
    expect(getFdxSyncSnapshot().conflicts).toEqual([expect.objectContaining({ eventId: 'e1', fileUnavailable: 'changed' })]);
  });
});

describe('F8 — o ponto de desfazer e o candidato são da story em que nasceram', () => {
  it('confirmar em A e ir para B: B não mostra o Undo de A, e um Undo ali não mexe em nada', async () => {
    seed();
    seedOther();
    bindFdxSync('s1', AUTH);
    await tick();
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1, S2], { path: 'D:/drafts/pilot.fdx' }));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    expect(getFdxSyncSnapshot().undo).toBeDefined();
    const before1 = localStorage.getItem(storeKeyFor('s1'));
    const before2 = localStorage.getItem(storeKeyFor('s2'));
    bindFdxSync('s2', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().storyId).toBe('s2');
    expect(getFdxSyncSnapshot().undo).toBeUndefined();
    await undoFdxResync();
    expect(localStorage.getItem(storeKeyFor('s2'))).toBe(before2);
    expect(localStorage.getItem(storeKeyFor('s1'))).toBe(before1);
  });

  it('escolher um candidato em A e ir para B: o candidato some (o shell solta o arquivo) e não confirma em B', async () => {
    seed();
    seedOther();
    bindFdxSync('s1', AUTH);
    await tick();
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1, S2], { path: 'D:/drafts/pilot.fdx' }));
    await chooseFdxCandidate();
    expect(getFdxSyncSnapshot().candidate).toBeDefined();
    (closeFdx as jest.Mock).mockClear();
    const before2 = localStorage.getItem(storeKeyFor('s2'));
    bindFdxSync('s2', AUTH);
    expect(getFdxSyncSnapshot().candidate).toBeUndefined();
    expect(closeFdx).toHaveBeenCalled();
    expect(await confirmFdxCandidate()).toBe(false);
    expect(localStorage.getItem(storeKeyFor('s2'))).toBe(before2);
    expect(listProjectEntities).not.toHaveBeenCalled();
  });
});

describe('F10 — as re-tentativas automáticas param', () => {
  it('um card que falha sempre: param depois de ~1 hora com o erro à vista; Sync now recomeça a série', async () => {
    jest.useFakeTimers();
    seed();
    appPages({ e1: scenesToPages('e1', [S1]).html, e2: scenesToPages('e2', [S2]).html });
    (enqueueSceneExtraction as jest.Mock).mockRejectedValue(new Error('no credits'));
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1F, S2]));
    bindFdxSync('s1', AUTH);
    await flush();
    expect(rounds()).toBe(1);
    expect(getFdxSyncSnapshot().status).toBe('error');
    const advance = async (ms: number): Promise<void> => {
      for (let t = 0; t < ms; t += 60_000) { jest.advanceTimersByTime(Math.min(60_000, ms - t)); await flush(); }
    };
    await advance(70 * 60_000);
    const stoppedAt = rounds();
    expect(stoppedAt).toBeGreaterThan(5);
    await advance(3 * 60 * 60_000);
    expect(rounds()).toBe(stoppedAt);
    expect(getFdxSyncSnapshot().status).toBe('error');
    expect(getFdxSyncSnapshot().lastError).toMatch(/failed/);
    const now = syncFdxNow();
    await flush();
    await now;
    expect(rounds()).toBe(stoppedAt + 1);
    await advance(20_000); // a série recomeçou do primeiro intervalo
    expect(rounds()).toBe(stoppedAt + 2);
  });
});
