/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// Lane 1 em 3 vias: antes de gravar as páginas de um card, o motor compara a
// base (o que ele gravou por último), o arquivo e o que o APP tem agora. Texto
// editado aqui nunca é sobrescrito em silêncio: conflito → o roteirista decide
// (resolveFdxConflict); o texto que o motor sobrescreve sem poder refazê-lo do
// arquivo vai antes para o histórico (journal). Motor real; o cliente do shell,
// a API e a auth são mockados. `craco test`.
jest.mock('./fdxClient', () => ({ openFdx: jest.fn(), watchFdx: jest.fn(), closeFdx: jest.fn(), onFdxChanged: jest.fn() }));
jest.mock('./freeformApi', () => ({
  listProjectEntities: jest.fn(), enqueueExtractionJob: jest.fn(), saveSceneText: jest.fn(), enqueueSceneExtraction: jest.fn(),
  updateCardName: jest.fn(), deleteCard: jest.fn(), ackSceneCleared: jest.fn(), listSceneTexts: jest.fn(), getSceneText: jest.fn(),
}));
jest.mock('./storySession', () => ({ pulseExtractionGlobal: jest.fn() }));
jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn(async () => ({})) }));

import { closeFdx, onFdxChanged, openFdx, watchFdx } from './fdxClient';
import { enqueueExtractionJob, enqueueSceneExtraction, getSceneText, listProjectEntities, listSceneTexts, saveSceneText } from './freeformApi';
import {
  COMPARE_FAILED_ERROR,
  JOURNAL_GRACE_MS,
  JOURNAL_MAX_ENTRIES,
  RETRY_DELAYS_MS,
  __resetFdxSyncForTests,
  appPagesHash,
  bindFdxSync,
  chooseFdxCandidate,
  confirmFdxCandidate,
  decideLane1,
  getFdxSyncSnapshot,
  journalKeyFor,
  listFdxJournal,
  migrateStore,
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
  withAppTitlePage,
  type FdxSceneRecord,
} from './fdxSync';

const AUTH = { userId: 'u1', token: 't' };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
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
const S2 = scene('2', 'EXT. STREET - NIGHT', 'Ana runs.');

/** O HTML que o editor de roteiro grava: ids de bloco, entidades. */
const editorHtml = (eventId: string, body: string): string =>
  `<p data-scene-id="${eventId}" data-line-type="scene" data-block-id="b1">${HEAD}</p>`
  + `<p data-line-type="description" data-block-id="b2">${body}</p>`;
const EDITED_HERE = editorHtml('e1', 'Ana cooks. Edited in the app.');

/** Story s1 em cowork com as cenas 1 e 2 sincronizadas (e1, e2). `events` substitui o estado por card. */
const seed = (events?: Record<string, unknown>): void => {
  localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
    v: 2, auto: true, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true,
    scenes: { r1: rec('r1', 'e1', S1, 0), r2: rec('r2', 'e2', S2, 1) },
    events: events ?? {
      e1: { savedHash: hashOf('e1', S1), extractedHash: hashOf('e1', S1) },
      e2: { savedHash: hashOf('e2', S2), extractedHash: hashOf('e2', S2) },
    },
  }));
};
/** As páginas que o app tem agora (listSceneTexts, e a relida de um card antes
 *  de gravar por cima: getSceneText, com o MESMO updatedAt). */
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
const savedFor = (eventId: string): any[] => (saveSceneText as jest.Mock).mock.calls.filter((c) => c[0].eventId === eventId);
const extractedFor = (eventId: string): any[] => (enqueueSceneExtraction as jest.Mock).mock.calls.filter((c) => c[0].eventId === eventId);

beforeEach(() => {
  __resetFdxSyncForTests();
  localStorage.clear();
  sessionStorage.clear();
  (watchFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (openFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (closeFdx as jest.Mock).mockResolvedValue(undefined);
  (onFdxChanged as jest.Mock).mockReturnValue(() => {});
  (listProjectEntities as jest.Mock).mockReset().mockResolvedValue({ entities: [card('e1'), card('e2')] });
  (enqueueExtractionJob as jest.Mock).mockReset().mockResolvedValue(undefined);
  (saveSceneText as jest.Mock).mockReset().mockResolvedValue(undefined);
  (enqueueSceneExtraction as jest.Mock).mockReset().mockResolvedValue(undefined);
  (listSceneTexts as jest.Mock).mockReset().mockResolvedValue({ projectId: 's1', sceneTexts: [] });
  (getSceneText as jest.Mock).mockReset().mockResolvedValue({ kind: 'empty' }); // relida do card antes de gravar
});
afterAll(() => __resetFdxSyncForTests());

describe('decideLane1 (puro): a regra das 3 vias', () => {
  it('base = arquivo → skip; base desconhecida → apply (journal se o app difere); app parado → apply; app = arquivo → converge; senão conflito', () => {
    expect(decideLane1('B', 'B', 'X')).toBe('skip');
    expect(decideLane1(undefined, 'F', null)).toBe('apply');
    expect(decideLane1(undefined, 'F', 'F')).toBe('apply');
    expect(decideLane1(undefined, 'F', 'A')).toBe('apply-journal');
    expect(decideLane1('B', 'F', null)).toBe('apply');
    expect(decideLane1('B', 'F', 'B')).toBe('apply');
    expect(decideLane1('B', 'F', 'F')).toBe('converge');
    expect(decideLane1('B', 'F', 'A')).toBe('conflict');
  });
});

describe('appPagesHash (puro): o hash das páginas do app na família do savedHash', () => {
  it('as páginas que o próprio motor grava dão o MESMO hash do savedHash', () => {
    const p = scenesToPages('e1', [scene('1', HEAD, 'Ana cooks & sings. "Ok," she said; it\'s <late>.')]);
    expect(appPagesHash(p.html)).toBe(p.hash);
  });

  it('o HTML do editor (ids de bloco, entidades, espaços) vale pelo texto dos blocos', () => {
    const file = scenesToPages('e1', [scene('1', HEAD, 'Ana cooks & that’s that.')]);
    expect(appPagesHash(editorHtml('e1', 'Ana  cooks &amp; that&#8217;s that.'))).toBe(file.hash);
    expect(appPagesHash(editorHtml('e1', 'Ana cooks <em>&amp;</em> that&#8217;s that.'))).toBe(file.hash);
  });

  it('sem data-line-type: cada <p>; sem páginas ou sem texto: null', () => {
    expect(appPagesHash(`<p>${HEAD}</p><p>Ana cooks.</p>`)).toBe(hashOf('e1', S1));
    expect(appPagesHash('')).toBeNull();
    expect(appPagesHash(undefined)).toBeNull();
    expect(appPagesHash('<p data-line-type="scene"></p>')).toBeNull();
  });
});

describe('a lane 1 no motor', () => {
  it('app sem mudança + arquivo mudou → grava (mudança normal vinda do arquivo)', async () => {
    seed();
    appPages({ e1: scenesToPages('e1', [S1]).html, e2: scenesToPages('e2', [S2]).html });
    await start([S1F, S2]);
    expect(listSceneTexts).toHaveBeenCalledTimes(1); // uma leitura em lote por rodada
    expect(listSceneTexts).toHaveBeenCalledWith({ projectId: 's1' }, 't');
    expect(savedFor('e1')).toHaveLength(1);
    expect(savedFor('e1')[0][0].html).toContain('Burns it.');
    expect(savedFor('e2')).toHaveLength(0);
    expect(extractedFor('e1')).toHaveLength(1);
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1F));
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(listFdxJournal('s1')).toEqual([]);
  });

  it('app mudou + arquivo igual → nada é gravado, sem conflito (e nem lê as páginas do app)', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]);
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(enqueueSceneExtraction).not.toHaveBeenCalled();
    expect(listSceneTexts).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
  });

  it('os dois mudaram para o MESMO texto → converge sem save', async () => {
    seed();
    const same = scene('1', HEAD, 'Ana cooks & sings.');
    appPages({ e1: editorHtml('e1', 'Ana cooks &amp; sings.') });
    await start([same, S2]);
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', same));
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(listFdxJournal('s1')).toEqual([]);
  });

  it('os dois mudaram, cada um para um texto → nada gravado nem extraído; o conflito é persistido, aparece no snapshot e sobrevive a um reload', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(enqueueSceneExtraction).not.toHaveBeenCalled();
    const st = persisted('s1');
    expect(st.events.e1.savedHash).toBe(hashOf('e1', S1)); // a base não andou
    expect(st.conflicts.e1).toEqual({
      since: expect.any(String), baseHash: hashOf('e1', S1), fileHash: hashOf('e1', S1F), appHash: appPagesHash(EDITED_HERE),
    });
    const snap = getFdxSyncSnapshot();
    expect(snap.conflicts).toEqual([{ eventId: 'e1', heading: `1. ${HEAD}`, since: st.conflicts.e1.since }]);
    expect(snap.lastRun?.held).toBe(1);
    expect(snap.status).toBe('idle'); // um conflito não é erro de sync

    // Reload do app: o store volta do localStorage com o conflito; a rodada de
    // reconexão (mesmo arquivo, mesmo app) mantém o MESMO since.
    const since = st.conflicts.e1.since;
    __resetFdxSyncForTests();
    expect(migrateStore(persisted('s1'))?.conflicts?.e1?.since).toBe(since);
    bindFdxSync('s1', AUTH);
    // Antes da rodada de reconexão não há leitura do arquivo: "Use Final Draft's" espera.
    expect(getFdxSyncSnapshot().conflicts).toEqual([{ eventId: 'e1', heading: `1. ${HEAD}`, since, fileUnavailable: 'waiting' }]);
    await tick();
    expect(getFdxSyncSnapshot().active).toBe(true);
    expect(getFdxSyncSnapshot().conflicts).toEqual([{ eventId: 'e1', heading: `1. ${HEAD}`, since }]);
    expect(saveSceneText).not.toHaveBeenCalled();
  });

  it('o conflito some sozinho quando o app alcança o arquivo', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    expect(getFdxSyncSnapshot().conflicts).toHaveLength(1);
    appPages({ e1: scenesToPages('e1', [S1F]).html }); // o roteirista colou o texto do FD aqui
    await syncFdxNow();
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(persisted('s1').conflicts).toBeUndefined();
    expect(saveSceneText).not.toHaveBeenCalled(); // converge
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1F));
  });

  it('resolver "file": o texto daqui vai para o histórico, as páginas viram as do arquivo, extração, conflito resolvido', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    await resolveFdxConflict('e1', 'file');
    const journal = listFdxJournal('s1');
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ eventId: 'e1', reason: 'use-file', html: EDITED_HERE });
    expect(savedFor('e1')).toHaveLength(1);
    expect(savedFor('e1')[0][0]).toMatchObject({ projectId: 's1', eventId: 'e1', html: scenesToPages('e1', [S1F]).html });
    expect(extractedFor('e1')).toHaveLength(1);
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(getFdxSyncSnapshot().resolvingConflictIds).toEqual([]);
    const st = persisted('s1');
    expect(st.conflicts).toBeUndefined();
    expect(st.events.e1).toEqual({ savedHash: hashOf('e1', S1F), extractedHash: hashOf('e1', S1F) });
  });

  it('resolver "mine": nada gravado; a base vira o arquivo atual; a próxima rodada com o mesmo arquivo não grava nada', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    await resolveFdxConflict('e1', 'mine');
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(listFdxJournal('s1')).toEqual([]);
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1F));
    await syncFdxNow();
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(enqueueSceneExtraction).not.toHaveBeenCalled(); // o texto do FD não está nas páginas: não é extraído
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
  });

  it('uma decisão espera a rodada em curso acabar (uma coisa de cada vez)', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    expect(getFdxSyncSnapshot().conflicts).toHaveLength(1);
    // Rodada 2: o FD mudou também a cena 2; ela fica presa gravando e2.
    setFdxAuto(false);
    let release: (v: unknown) => void = () => {};
    (saveSceneText as jest.Mock).mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const changed = (onFdxChanged as jest.Mock).mock.calls[0][0];
    changed(payload([S1F, scene('2', 'EXT. STREET - NIGHT', 'Ana runs. Fast.')]));
    void syncFdxNow();
    await tick();
    expect(savedFor('e2')).toHaveLength(1); // presa aqui
    const decided = resolveFdxConflict('e1', 'mine');
    await tick();
    expect(getFdxSyncSnapshot().resolvingConflictIds).toEqual(['e1']);
    expect(persisted('s1').conflicts?.e1).toBeDefined(); // ainda não decidiu: espera a vez
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1));
    release(undefined);
    await decided;
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(getFdxSyncSnapshot().resolvingConflictIds).toEqual([]);
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1F));
    expect(savedFor('e1')).toHaveLength(0);
  });

  it('base desconhecida (outro device, store perdido) com outro texto no app → grava E guarda o texto do app no histórico', async () => {
    seed({}); // o mapa existe, o estado por card não
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]);
    expect(savedFor('e1')).toHaveLength(1);
    expect(savedFor('e2')).toHaveLength(1); // sem páginas no app: grava, sem histórico
    const journal = listFdxJournal('s1');
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({ eventId: 'e1', reason: 'unknown-base', html: EDITED_HERE });
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
  });

  it('a leitura das páginas do app falha → nada é sobrescrito, o resto da rodada segue, lastError visível; a próxima rodada tenta de novo e grava', async () => {
    seed();
    (listSceneTexts as jest.Mock).mockReset()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValue({ projectId: 's1', sceneTexts: [{ eventId: 'e1', html: scenesToPages('e1', [S1]).html, updatedAt: 'x' }] });
    await start([S1F, S2, scene('3', 'INT. CAR - NIGHT', 'Ana drives.')]);
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(enqueueSceneExtraction).not.toHaveBeenCalled();
    expect(enqueueExtractionJob).toHaveBeenCalledTimes(1); // a cena nova ainda vai para a IA
    const snap = getFdxSyncSnapshot();
    expect(snap.lastError).toBe(COMPARE_FAILED_ERROR);
    expect(snap.status).toBe('error');
    expect(snap.lastRun?.held).toBe(1);
    expect(snap.conflicts).toEqual([]);
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1));

    await syncFdxNow();
    expect(savedFor('e1')).toHaveLength(1);
    expect(savedFor('e1')[0][0].html).toContain('Burns it.');
    expect(getFdxSyncSnapshot().lastError).toBeUndefined();
    expect(getFdxSyncSnapshot().status).toBe('idle');
  });
});

describe('o histórico (journal)', () => {
  it('restaurar uma entrada grava o HTML guardado nas páginas, sem mexer na base', async () => {
    seed({});
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]);
    const [entry] = listFdxJournal('s1');
    (saveSceneText as jest.Mock).mockClear();
    const before = persisted('s1').events.e1.savedHash;
    expect(await restoreFdxJournalEntry('s1', entry.id)).toBe(true);
    expect(saveSceneText).toHaveBeenCalledWith({ projectId: 's1', eventId: 'e1', html: EDITED_HERE }, 't');
    expect(persisted('s1').events.e1.savedHash).toBe(before);
    expect(await restoreFdxJournalEntry('s1', 'nope')).toBe(false);
  });

  it('teto POR motivo: uma cópia automática só tira outra automática, e só fora da carência; um histórico corrompido lê como vazio', async () => {
    const oldAt = new Date(Date.now() - JOURNAL_GRACE_MS - 60_000).toISOString();
    const entry = (id: string, reason: string) => ({ id, eventId: 'eX', at: oldAt, reason, html: `<p>${id}</p>` });
    const old = [
      ...Array.from({ length: JOURNAL_MAX_ENTRIES }, (_, i) => entry(`ub_${i}`, 'unknown-base')),
      ...Array.from({ length: JOURNAL_MAX_ENTRIES }, (_, i) => entry(`uf_${i}`, 'use-file')),
    ];
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(old));
    seed({});
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]);
    const journal = listFdxJournal('s1');
    expect(journal).toHaveLength(2 * JOURNAL_MAX_ENTRIES);
    expect(journal[0]).toMatchObject({ eventId: 'e1', reason: 'unknown-base', heading: `1. ${HEAD}` });
    const ids = journal.map((e) => e.id);
    expect(ids).not.toContain(`ub_${JOURNAL_MAX_ENTRIES - 1}`); // a automática mais antiga saiu
    expect(ids.filter((id) => id.startsWith('uf_'))).toHaveLength(JOURNAL_MAX_ENTRIES); // nenhuma escolha do roteirista saiu
    expect(getFdxSyncSnapshot().journal[0]).toMatchObject({ eventId: 'e1', reason: 'unknown-base', heading: `1. ${HEAD}` });
    expect(getFdxSyncSnapshot().journal[0]).not.toHaveProperty('html');

    localStorage.setItem(journalKeyFor('s1'), '{not json');
    expect(listFdxJournal('s1')).toEqual([]);
  });

  it('histórico cheio de cópias recentes: nada sai, o texto daqui NÃO é sobrescrito e o card vira conflito (base desconhecida)', async () => {
    const fresh = Array.from({ length: JOURNAL_MAX_ENTRIES }, (_, i) => ({
      id: `ub_${i}`, eventId: 'eX', at: new Date().toISOString(), reason: 'unknown-base', html: `<p>${i}</p>`,
    }));
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(fresh));
    seed({});
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]);
    expect(savedFor('e1')).toHaveLength(0);
    expect(savedFor('e2')).toHaveLength(1); // sem páginas no app: grava, sem histórico
    expect(listFdxJournal('s1').map((e) => e.id)).toEqual(fresh.map((e) => e.id)); // intocado
    expect(persisted('s1').conflicts.e1).toMatchObject({ baseHash: '', fileHash: hashOf('e1', S1), appHash: appPagesHash(EDITED_HERE) });
    expect(getFdxSyncSnapshot().conflicts.map((c) => c.eventId)).toEqual(['e1']);
    expect(getFdxSyncSnapshot().lastRun?.held).toBe(1);
    // "Keep mine" resolve sem precisar de lugar no histórico.
    await resolveFdxConflict('e1', 'mine');
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1));
    expect(savedFor('e1')).toHaveLength(0);
  });

  it('a mesma cópia não se repete: um save que falha e re-tenta não enche o histórico', async () => {
    seed({});
    appPages({ e1: EDITED_HERE });
    (saveSceneText as jest.Mock).mockImplementation(async ({ eventId }: { eventId: string }) => {
      if (eventId === 'e1') throw new Error('503');
    });
    await start([S1, S2]);
    expect(savedFor('e1')).toHaveLength(1);
    await syncFdxNow();
    await syncFdxNow();
    expect(savedFor('e1')).toHaveLength(3);
    expect(listFdxJournal('s1')).toHaveLength(1);
  });

  it('quota do localStorage: tira UMA cópia que pode sair por vez e tenta de novo; nunca troca a lista inteira', async () => {
    const oldAt = new Date(Date.now() - JOURNAL_GRACE_MS - 60_000).toISOString();
    const old = Array.from({ length: 5 }, (_, i) => ({ id: `ub_${i}`, eventId: 'eX', at: oldAt, reason: 'unknown-base', html: `<p>${i}</p>` }));
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(old));
    const real = Storage.prototype.setItem;
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function setItem(this: Storage, key: string, value: string) {
      if (key.startsWith('ff-fdx-journal-') && JSON.parse(value).length > 3) throw new DOMException('quota', 'QuotaExceededError');
      return real.call(this, key, value);
    });
    try {
      seed({});
      appPages({ e1: EDITED_HERE });
      await start([S1, S2]);
    } finally {
      spy.mockRestore();
    }
    expect(listFdxJournal('s1').map((e) => e.id)).toEqual([expect.stringMatching(/^jr_/), 'ub_0', 'ub_1']); // saíram as 3 mais antigas
    expect(savedFor('e1')).toHaveLength(1);
  });

  it('quota sem nada que possa sair: o mapa ainda é gravado, o histórico fica como estava e o card não é sobrescrito', async () => {
    const fresh = [{ id: 'keep_me', eventId: 'eX', at: new Date().toISOString(), reason: 'unknown-base', html: '<p>x</p>' }];
    localStorage.setItem(journalKeyFor('s1'), JSON.stringify(fresh));
    const real = Storage.prototype.setItem;
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function setItem(this: Storage, key: string, value: string) {
      if (key.startsWith('ff-fdx-journal-')) throw new DOMException('quota', 'QuotaExceededError');
      return real.call(this, key, value);
    });
    try {
      seed({});
      appPages({ e1: EDITED_HERE });
      await start([S1, S2]);
      expect(savedFor('e1')).toHaveLength(0);
      expect(savedFor('e2')).toHaveLength(1);
      expect(persisted('s1').events.e2.savedHash).toBe(hashOf('e2', S2)); // o mapa foi gravado
      expect(persisted('s1').conflicts.e1).toMatchObject({ baseHash: '' });
      expect(listFdxJournal('s1').map((e) => e.id)).toEqual(['keep_me']);
    } finally {
      spy.mockRestore();
    }
  });

  it('"Use Final Draft\'s" sem conseguir guardar o texto daqui no histórico: nada é trocado', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    const real = Storage.prototype.setItem;
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function setItem(this: Storage, key: string, value: string) {
      if (key.startsWith('ff-fdx-journal-')) throw new DOMException('quota', 'QuotaExceededError');
      return real.call(this, key, value);
    });
    try {
      await resolveFdxConflict('e1', 'file');
    } finally {
      spy.mockRestore();
    }
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().conflicts).toHaveLength(1);
    expect(getFdxSyncSnapshot().lastError).toMatch(/could not keep a copy/);
  });
});
describe('a base é o que o motor gravou', () => {
  const S1G = scene('1', HEAD, 'Ana cooks. Burns it. Cries.');
  const changed = (): ((p: FdxPayload) => void) => (onFdxChanged as jest.Mock).mock.calls[0][0];

  it('a extração falhou depois do save: o próximo save do FD aplica (antes: falso conflito, as duas lanes paradas)', async () => {
    seed();
    appPages({ e1: scenesToPages('e1', [S1]).html, e2: scenesToPages('e2', [S2]).html });
    (enqueueSceneExtraction as jest.Mock).mockRejectedValueOnce(new Error('503'));
    await start([S1F, S2]);
    expect(savedFor('e1')).toHaveLength(1);
    expect(getFdxSyncSnapshot().lastRun?.errors).toBe(1);
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1F));
    // O roteirista segue no FD; o app tem o que o motor gravou.
    appPages({ e1: scenesToPages('e1', [S1F]).html, e2: scenesToPages('e2', [S2]).html });
    setFdxAuto(false);
    changed()(payload([S1G, S2]));
    await syncFdxNow();
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(savedFor('e1')).toHaveLength(2);
    expect(savedFor('e1')[1][0].html).toContain('Cries.');
    expect(extractedFor('e1').map((c) => c[0].sceneText)).toEqual([expect.stringContaining('Burns it.'), expect.stringContaining('Cries.')]);
  });

  it('o servidor gravou mas a resposta se perdeu: as páginas do app iguais à tentativa viram a base', async () => {
    seed();
    appPages({ e1: scenesToPages('e1', [S1]).html });
    (saveSceneText as jest.Mock).mockRejectedValueOnce(new Error('network timeout'));
    await start([S1F, S2]);
    expect(persisted('s1').events.e1).toMatchObject({ savedHash: hashOf('e1', S1), attemptedHash: hashOf('e1', S1F) });
    appPages({ e1: scenesToPages('e1', [S1F]).html }); // tinha gravado, sim
    setFdxAuto(false);
    changed()(payload([S1G, S2]));
    await syncFdxNow();
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(savedFor('e1')).toHaveLength(2);
    expect(savedFor('e1')[1][0].html).toContain('Cries.');
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1G));
    expect(persisted('s1').events.e1.attemptedHash).toBeUndefined();
  });

  it('desfazer o arquivo errado: a próxima sync com o arquivo certo aplica, sem falso conflito', async () => {
    seed();
    appPages({ e1: scenesToPages('e1', [S1]).html, e2: scenesToPages('e2', [S2]).html });
    bindFdxSync('s1', AUTH); // o arquivo sumiu (watchFdx → null)
    await tick();
    expect(getFdxSyncSnapshot().fileMissing).toBe('pilot.fdx');
    const S1W = scene('1', HEAD, 'Ana cooks. An older draft.');
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1W, S2], { path: 'D:/drafts/pilot.fdx' }));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    expect(savedFor('e1')).toHaveLength(1); // o rascunho errado foi gravado
    appPages({ e1: scenesToPages('e1', [S1W]).html, e2: scenesToPages('e2', [S2]).html });
    await undoFdxResync();
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1W)); // a base = o que ficou no servidor
    (openFdx as jest.Mock).mockResolvedValueOnce(payload([S1F, S2]));
    await chooseFdxCandidate();
    expect(await confirmFdxCandidate()).toBe(true);
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    expect(savedFor('e1')).toHaveLength(2);
    expect(savedFor('e1')[1][0].html).toContain('Burns it.');
  });

  it('conflito num card cuja única cena saiu do arquivo: some; Keep guarda o texto daqui no histórico antes de limpar', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    expect(getFdxSyncSnapshot().conflicts).toHaveLength(1);
    setFdxAuto(false);
    changed()(payload([S2])); // o roteirista apagou a cena 1 no FD
    await syncFdxNow();
    let snap = getFdxSyncSnapshot();
    expect(snap.conflicts).toEqual([]);
    expect(persisted('s1').conflicts).toBeUndefined();
    expect(snap.missing.map((m) => m.recordId)).toEqual(['r1']);
    await resolveMissingScene('r1', 'keep');
    snap = getFdxSyncSnapshot();
    expect(snap.lastError).toBeUndefined();
    expect(listFdxJournal('s1')[0]).toMatchObject({ eventId: 'e1', reason: 'use-file', html: EDITED_HERE });
    expect(saveSceneText).toHaveBeenCalledWith({ projectId: 's1', eventId: 'e1', html: '' }, 't');
    expect(snap.missing).toEqual([]);
  });

  it('Keep sem conseguir guardar o texto daqui: nada é limpo', async () => {
    seed();
    appPages({ e1: EDITED_HERE });
    await start([S1, S2]);
    setFdxAuto(false);
    changed()(payload([S2]));
    await syncFdxNow();
    const real = Storage.prototype.setItem;
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function setItem(this: Storage, key: string, value: string) {
      if (key.startsWith('ff-fdx-journal-')) throw new DOMException('quota', 'QuotaExceededError');
      return real.call(this, key, value);
    });
    try {
      await resolveMissingScene('r1', 'keep');
    } finally {
      spy.mockRestore();
    }
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().missing.map((m) => m.recordId)).toEqual(['r1']);
    expect(getFdxSyncSnapshot().lastError).toMatch(/could not keep a copy/);
  });

  it('edição salva aqui DEPOIS da leitura em lote: a relida do card pega, vira conflito e nada é sobrescrito', async () => {
    seed();
    appPages({ e1: scenesToPages('e1', [S1]).html });
    (getSceneText as jest.Mock).mockImplementation(async ({ eventId }: { eventId: string }) => (
      eventId === 'e1' ? { kind: 'saved', html: EDITED_HERE, updatedAt: 'y' } : { kind: 'empty' }
    ));
    await start([S1F, S2]);
    expect(savedFor('e1')).toHaveLength(0);
    expect(getSceneText).toHaveBeenCalledWith({ projectId: 's1', eventId: 'e1' }, 't');
    expect(persisted('s1').conflicts.e1).toMatchObject({ baseHash: hashOf('e1', S1), fileHash: hashOf('e1', S1F), appHash: appPagesHash(EDITED_HERE) });
  });
});

describe('a folha de rosto do app', () => {
  const TITLE = '<p data-scene-id="e1" data-line-type="title" data-block-id="t1">THE KITCHEN</p><p data-line-type="title" data-block-id="t2">by Ana &amp; Bo</p>';
  const withTitle = (html: string): string => TITLE + html.replace(' data-scene-id="e1"', '');

  it('appPagesHash não conta os blocos title (o arquivo nunca os tem como cena)', () => {
    expect(appPagesHash(withTitle(scenesToPages('e1', [S1]).html))).toBe(hashOf('e1', S1));
    expect(appPagesHash(TITLE)).toBeNull();
  });

  it('withAppTitlePage: títulos na frente com a tag de região, slugline sem ela, um bloco de ledger por título, hash igual', () => {
    const pages = scenesToPages('e1', [S1F]);
    const out = withAppTitlePage('e1', pages, withTitle(scenesToPages('e1', [S1]).html));
    expect(out.html).toBe(TITLE + pages.html.replace(' data-scene-id="e1"', ''));
    expect(out.ledger).toEqual([
      { b: 't1', h: strHash(normText('THE KITCHEN')), l: 11 },
      { b: 't2', h: strHash(normText('by Ana & Bo')), l: 11 },
      ...pages.ledger,
    ]);
    expect(out.hash).toBe(pages.hash);
    expect(withAppTitlePage('e1', pages, scenesToPages('e1', [S1]).html)).toBe(pages);
    expect(withAppTitlePage('e1', pages, undefined)).toBe(pages);
  });

  it('no motor: o card com a folha de rosto do app aplica a mudança do FD sem conflito, e a folha de rosto fica', async () => {
    seed();
    appPages({ e1: withTitle(scenesToPages('e1', [S1]).html) });
    await start([S1F, S2]);
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    const html = String(savedFor('e1')[0][0].html);
    expect(html.startsWith('<p data-scene-id="e1" data-line-type="title"')).toBe(true);
    expect(html).toContain('Burns it.');
    expect(html.match(/data-scene-id/g)).toHaveLength(1);
    expect(appPagesHash(html)).toBe(hashOf('e1', S1F));
    expect(savedFor('e1')[0][0].ledger).toHaveLength(scenesToPages('e1', [S1F]).ledger.length + 2);
  });
});

describe('re-tentativa de uma rodada com cards parados', () => {
  /** Deixa as promises encadeadas da rodada andarem (com timers falsos). */
  const flush = async (): Promise<void> => { for (let i = 0; i < 300; i++) await Promise.resolve(); };
  afterEach(() => jest.useRealTimers());

  it('a leitura das páginas do app falhou: re-tenta sozinha, mesmo com auto OFF, e com a MESMA leitura', async () => {
    jest.useFakeTimers();
    seed();
    localStorage.setItem(storeKeyFor('s1'), JSON.stringify({ ...persisted('s1'), auto: false }));
    (listSceneTexts as jest.Mock).mockReset()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue({ projectId: 's1', sceneTexts: [{ eventId: 'e1', html: scenesToPages('e1', [S1]).html, updatedAt: 'x' }] });
    (getSceneText as jest.Mock).mockResolvedValue({ kind: 'saved', html: scenesToPages('e1', [S1]).html, updatedAt: 'x' });
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1F, S2]));
    bindFdxSync('s1', AUTH);
    await flush();
    expect(getFdxSyncSnapshot()).toMatchObject({ active: true, lastError: COMPARE_FAILED_ERROR });
    expect(getFdxSyncSnapshot().lastRun?.held).toBe(1);
    expect(saveSceneText).not.toHaveBeenCalled();
    // Um save novo do FD com auto OFF espera o Sync now: a re-tentativa não o aplica.
    (onFdxChanged as jest.Mock).mock.calls[0][0](payload([scene('1', HEAD, 'NEWER, NOT SYNCED.'), S2]));
    jest.advanceTimersByTime(RETRY_DELAYS_MS[0] - 1000);
    await flush();
    expect(saveSceneText).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    await flush();
    expect(savedFor('e1')).toHaveLength(1);
    expect(savedFor('e1')[0][0].html).toContain('Burns it.');
    expect(savedFor('e1')[0][0].html).not.toContain('NEWER');
    const snap = getFdxSyncSnapshot();
    expect(snap.lastError).toBeUndefined();
    expect(snap.status).toBe('idle');
    expect(snap.dirty).toBe(true); // o save mais novo continua esperando
    jest.advanceTimersByTime(10 * 60 * 1000);
    await flush();
    expect(savedFor('e1')).toHaveLength(1); // rodada limpa: nada mais re-tenta
  });
});

describe('trocar de story no meio', () => {
  const seedOther = (): void => {
    localStorage.setItem(storeKeyFor('s2'), JSON.stringify({ v: 2, auto: true, filePath: 'D:/other/b.fdx', fileName: 'b.fdx', connected: false, scenes: {}, events: {} }));
  };

  it('"Use Final Draft\'s" com a story trocada no meio: não grava nada, no mapa de nenhuma das duas', async () => {
    seed();
    seedOther();
    appPages({ e1: EDITED_HERE });
    await start([S1F, S2]);
    const before1 = localStorage.getItem(storeKeyFor('s1'));
    const before2 = localStorage.getItem(storeKeyFor('s2'));
    let release: (v: unknown) => void = () => {};
    (listSceneTexts as jest.Mock).mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const decided = resolveFdxConflict('e1', 'file');
    await tick();
    bindFdxSync('s2', AUTH);
    release({ projectId: 's1', sceneTexts: [{ eventId: 'e1', html: EDITED_HERE, updatedAt: 'x' }] });
    await decided;
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(localStorage.getItem(storeKeyFor('s1'))).toBe(before1);
    expect(localStorage.getItem(storeKeyFor('s2'))).toBe(before2);
    expect(getFdxSyncSnapshot()).toMatchObject({ storyId: 's2', fileName: 'b.fdx', mappedCount: 0, conflicts: [] });
  });

  it('uma rodada com a story trocada no meio: o mapa dela vai para a chave dela; o da outra story fica intacto', async () => {
    seed();
    seedOther();
    appPages({ e1: scenesToPages('e1', [S1]).html });
    let release: (v: unknown) => void = () => {};
    (listProjectEntities as jest.Mock).mockImplementationOnce(() => new Promise((r) => { release = r; }));
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1F, S2]));
    bindFdxSync('s1', AUTH);
    await tick(); // a rodada de s1, presa
    const before2 = localStorage.getItem(storeKeyFor('s2'));
    bindFdxSync('s2', AUTH);
    release({ entities: [card('e1'), card('e2')] });
    await tick(); await tick();
    expect(persisted('s1')).toMatchObject({ filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx' });
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1F));
    expect(Object.keys(persisted('s1').scenes).sort()).toEqual(['r1', 'r2']);
    expect(localStorage.getItem(storeKeyFor('s2'))).toBe(before2);
    const snap = getFdxSyncSnapshot();
    expect(snap).toMatchObject({ storyId: 's2', fileName: 'b.fdx', mappedCount: 0 });
    expect(snap.lastRun).toBeUndefined();
  });

  it('A → B → A no meio de uma rodada: o resultado dela vale para o store relido (sem regravar o card)', async () => {
    seed();
    seedOther();
    appPages({ e1: scenesToPages('e1', [S1]).html });
    let release: (v: unknown) => void = () => {};
    (listProjectEntities as jest.Mock).mockImplementationOnce(() => new Promise((r) => { release = r; }));
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1F, S2]));
    bindFdxSync('s1', AUTH);
    await tick();
    bindFdxSync('s2', AUTH);
    bindFdxSync('s1', AUTH); // volta: o store de s1 é relido do disco e a reconexão espera a vez
    await tick();
    release({ entities: [card('e1'), card('e2')] });
    await tick(); await tick(); await tick();
    expect(savedFor('e1')).toHaveLength(1); // a rodada da volta já vê a base nova
    expect(persisted('s1').events.e1.savedHash).toBe(hashOf('e1', S1F));
    expect(getFdxSyncSnapshot()).toMatchObject({ storyId: 's1', active: true, conflicts: [] });
  });
});
