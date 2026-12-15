/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A trava do cowork faz o ARQUIVO ser o roteiro: a ordem do roteiro do app
// vem do mapa do motor (scriptOrderOf / fdxScriptOrderFor), e um card apagado
// no board não manda a cena de novo para a IA (antes: card duplicado a cada
// Trash). Destravar ("Enable editing…") devolve o comportamento antigo.
// Motor real; o cliente do shell, a API e a auth são mockados. `craco test`.
jest.mock('./fdxClient', () => ({ openFdx: jest.fn(), watchFdx: jest.fn(), closeFdx: jest.fn(), onFdxChanged: jest.fn() }));
jest.mock('./freeformApi', () => ({
  listProjectEntities: jest.fn(), enqueueExtractionJob: jest.fn(), saveSceneText: jest.fn(), enqueueSceneExtraction: jest.fn(),
  updateCardName: jest.fn(), deleteCard: jest.fn(), ackSceneCleared: jest.fn(),
}));
jest.mock('./storySession', () => ({ pulseExtractionGlobal: jest.fn() }));
jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn(async () => ({})) }));

import { closeFdx, onFdxChanged, openFdx, watchFdx } from './fdxClient';
import { enqueueExtractionJob, enqueueSceneExtraction, listProjectEntities, saveSceneText } from './freeformApi';
import {
  __resetFdxSyncForTests,
  bindFdxSync,
  emptyStore,
  fdxCoworkLockedFor,
  fdxEditUnlocked,
  fdxFilePagesFor,
  fdxScriptOrderFor,
  getFdxSyncSnapshot,
  normHeading,
  scenesToPages,
  scriptOrderOf,
  setFdxEditUnlocked,
  storeKeyFor,
  subscribeFdxSync,
  type FdxSceneRecord,
  type FdxSyncStore,
} from './fdxSync';

const AUTH = { userId: 'u1', token: 't' };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
const payload = (scenes: FdxScene[]): FdxPayload => ({
  ok: true, path: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', title: 'Pilot', sceneCount: scenes.length, paragraphCount: 0, scenes, fullText: '',
  updatedAt: '2026-12-15T12:00:00.000Z',
});
const scene = (number: string, heading: string, body: string): FdxScene =>
  ({ index: 0, number, heading, snippet: body, lineCount: 1, characters: [], paragraphs: [{ type: 'description', text: body }] });
const rec = (id: string, eventId: string, s: FdxScene, over: Partial<FdxSceneRecord> = {}): FdxSceneRecord => ({
  id, eventId, number: s.number, heading: s.heading, headingNorm: normHeading(s.heading), bodyHash: '', lastSeenAt: '', ...over,
});
const persisted = (storyId: string): any => JSON.parse(localStorage.getItem(storeKeyFor(storyId)) ?? 'null');

const S1 = scene('1', 'INT. KITCHEN - DAY', 'Ana cooks.');
const S2 = scene('2', 'EXT. STREET - NIGHT', 'Ana runs.');
const S3 = scene('3', 'INT. CAR - NIGHT', 'Ana drives.');

/** Story s1 em cowork com 3 cenas já sincronizadas (e1, e2, e3), hashes em dia. */
const seedSynced = (): void => {
  const pages = (id: string, s: FdxScene) => scenesToPages(id, [s]).hash;
  localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
    v: 2, auto: true, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true,
    scenes: { r1: rec('r1', 'e1', S1), r2: rec('r2', 'e2', S2), r3: rec('r3', 'e3', S3) },
    events: {
      e1: { savedHash: pages('e1', S1), extractedHash: pages('e1', S1) },
      e2: { savedHash: pages('e2', S2), extractedHash: pages('e2', S2) },
      e3: { savedHash: pages('e3', S3), extractedHash: pages('e3', S3) },
    },
  }));
};
const card = (id: string, over: Record<string, unknown> = {}) => ({ id, type: 'event', working_title: id, ...over });

beforeEach(() => {
  __resetFdxSyncForTests();
  localStorage.clear();
  sessionStorage.clear();
  (watchFdx as jest.Mock).mockReset().mockResolvedValue(null);
  (openFdx as jest.Mock).mockResolvedValue(null);
  (closeFdx as jest.Mock).mockResolvedValue(undefined);
  (onFdxChanged as jest.Mock).mockReturnValue(() => {});
  (listProjectEntities as jest.Mock).mockReset().mockResolvedValue({ entities: [] });
  (enqueueExtractionJob as jest.Mock).mockReset().mockResolvedValue(undefined);
  (saveSceneText as jest.Mock).mockReset().mockResolvedValue(undefined);
  (enqueueSceneExtraction as jest.Mock).mockReset().mockResolvedValue(undefined);
});
afterAll(() => __resetFdxSyncForTests());

describe('scriptOrderOf (puro): a ordem do roteiro segundo o arquivo', () => {
  const store = (scenes: FdxSceneRecord[]): FdxSyncStore => ({ ...emptyStore(), scenes: Object.fromEntries(scenes.map((r) => [r.id, r])) });

  it('segue o idx do arquivo, não a ordem do mapa', () => {
    expect(scriptOrderOf(store([rec('a', 'e3', S3, { idx: 2 }), rec('b', 'e1', S1, { idx: 0 }), rec('c', 'e2', S2, { idx: 1 })])))
      .toEqual(['e1', 'e2', 'e3']);
  });

  it('um card com várias cenas entra uma vez, na posição da primeira', () => {
    expect(scriptOrderOf(store([rec('a', 'e1', S1, { idx: 0 }), rec('b', 'e2', S2, { idx: 1 }), rec('c', 'e1', S3, { idx: 2 })])))
      .toEqual(['e1', 'e2']);
  });

  it('cena que sumiu do arquivo fica de fora', () => {
    expect(scriptOrderOf(store([rec('a', 'e1', S1, { idx: 0 }), rec('b', 'e2', S2, { idx: 1, missingSince: 'x' })])))
      .toEqual(['e1']);
  });

  it('mapa antigo, sem idx: a ordem de inserção (que já era a do arquivo)', () => {
    expect(scriptOrderOf(store([rec('a', 'e2', S2), rec('b', 'e1', S1)]))).toEqual(['e2', 'e1']);
  });
});

describe('a trava do cowork no motor', () => {
  it('fdxScriptOrderFor: com a trava, a ordem do arquivo; destravado ou sem cowork, null (siga o board)', () => {
    seedSynced();
    expect(fdxCoworkLockedFor('s1')).toBe(true);
    expect(fdxScriptOrderFor('s1')).toEqual(['e1', 'e2', 'e3']);
    setFdxEditUnlocked('s1', true);
    expect(fdxEditUnlocked('s1')).toBe(true);
    expect(fdxScriptOrderFor('s1')).toBeNull();
    expect(fdxScriptOrderFor('s2')).toBeNull(); // story sem cowork
  });

  it('destravar/travar avisa os assinantes (as telas da trava se recalculam juntas)', () => {
    const fn = jest.fn();
    const off = subscribeFdxSync(fn);
    setFdxEditUnlocked('s1', true);
    setFdxEditUnlocked('s1', false);
    off();
    expect(fn).toHaveBeenCalledTimes(2);
    expect(fdxEditUnlocked('s1')).toBe(false);
  });

  it('a rodada grava o idx de cada cena: o arquivo reordenado reordena o roteiro', async () => {
    seedSynced();
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2'), card('e3')] });
    (watchFdx as jest.Mock).mockResolvedValue(payload([S3, S1, S2])); // o roteirista moveu a cena 3 para o começo no FD
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().active).toBe(true);
    expect(fdxScriptOrderFor('s1')).toEqual(['e3', 'e1', 'e2']);
    expect(Object.values<any>(persisted('s1').scenes).map((r) => [r.eventId, r.idx])).toEqual(
      expect.arrayContaining([['e3', 0], ['e1', 1], ['e2', 2]]),
    );
  });

  it('card apagado no board com a trava: a cena fica presa ao card, NÃO volta para a IA, e o motor não grava nele', async () => {
    seedSynced();
    (listProjectEntities as jest.Mock).mockResolvedValue({
      entities: [card('e1'), card('e2', { deleted_at: '2026-12-15T11:00:00Z' }), card('e3')],
    });
    const changed = scene('2', 'EXT. STREET - NIGHT', 'Ana runs. Faster.'); // e o arquivo mudou a cena dele
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1, changed, S3]));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(enqueueExtractionJob).not.toHaveBeenCalled(); // antes: a cena 2 ia para a IA → card duplicado
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(enqueueSceneExtraction).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().lastRun?.trashedKept).toBe(1);
    expect(fdxScriptOrderFor('s1')).toEqual(['e1', 'e2', 'e3']); // e o roteiro mantém a cena, na ordem do arquivo
    // As páginas do card apagado saem da última leitura do arquivo (com a mudança).
    const html = fdxFilePagesFor('s1', 'e2') ?? '';
    expect(html).toContain('EXT. STREET - NIGHT');
    expect(html).toContain('Faster.');
    expect(fdxFilePagesFor('s1', 'nope')).toBeNull();
  });

  it('restaurar o card do Trash: a próxima rodada regrava o texto que mudou enquanto estava apagado', async () => {
    seedSynced();
    const changed = scene('2', 'EXT. STREET - NIGHT', 'Ana runs. Faster.');
    (listProjectEntities as jest.Mock).mockResolvedValue({
      entities: [card('e1'), card('e2', { deleted_at: '2026-12-15T11:00:00Z' }), card('e3')],
    });
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1, changed, S3]));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(saveSceneText).not.toHaveBeenCalled();
    // Restaurado; o motor ganha uma nova leitura do mesmo arquivo (Sync now).
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2'), card('e3')] });
    const { syncFdxNow } = await import('./fdxSync');
    await syncFdxNow();
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e2' }), 't');
    expect(enqueueExtractionJob).not.toHaveBeenCalled();
  });

  it('card no Trash com uma cena SUMIDA do arquivo: o registro sumido fica; restaurar não regrava o card sem a decisão', async () => {
    // e2 junta as cenas 2 e 3 do arquivo; a 3 saiu do arquivo (sem decisão) e o card foi para o Trash.
    const pagesHash = scenesToPages('e2', [S2, S3]).hash;
    localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
      v: 2, auto: true, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true,
      scenes: { r1: rec('r1', 'e1', S1, { idx: 0 }), r2: rec('r2', 'e2', S2, { idx: 1 }), r3: rec('r3', 'e2', S3, { idx: 2 }) },
      events: { e1: { savedHash: scenesToPages('e1', [S1]).hash, extractedHash: scenesToPages('e1', [S1]).hash }, e2: { savedHash: pagesHash, extractedHash: pagesHash } },
    }));
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2', { deleted_at: '2026-12-15T11:00:00Z' })] });
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1, S2])); // a cena 3 sumiu
    bindFdxSync('s1', AUTH);
    await tick();
    const recs = persisted('s1').scenes;
    expect(recs.r3).toMatchObject({ eventId: 'e2' });
    expect(recs.r3.missingSince).toBeTruthy(); // o registro sumido do card no Trash NÃO foi apagado
    expect(getFdxSyncSnapshot().missing).toEqual([]); // e não pede decisão enquanto o card está no Trash
    expect(getFdxSyncSnapshot().mappedCount).toBe(1); // nem conta como "on board"
    // Restaurado: a cena sumida volta a pedir decisão e o card NÃO é regravado só com a cena 2.
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2')] });
    const { syncFdxNow } = await import('./fdxSync');
    await syncFdxNow();
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().missing.map((m) => m.recordId)).toEqual(['r3']);
  });

  it('remap do strip durante uma rodada em curso: sobrevive à troca do mapa no fim da rodada', async () => {
    seedSynced();
    // A rodada 1 já fez o matching (e2 vivo) e está presa gravando o texto novo de e1.
    (listProjectEntities as jest.Mock)
      .mockResolvedValueOnce({ entities: [card('e1'), card('e2'), card('e3'), card('eB')] })
      .mockResolvedValue({ entities: [card('e1'), card('e2', { deleted_at: '2026-12-15T11:00:00Z' }), card('e3'), card('eB')] });
    let release: (v: unknown) => void = () => {};
    (saveSceneText as jest.Mock).mockImplementationOnce(() => new Promise((r) => { release = r; }));
    (watchFdx as jest.Mock).mockResolvedValue(payload([scene('1', 'INT. KITCHEN - DAY', 'Ana cooks. Burns it.'), S2, S3]));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e1' }), 't'); // presa aqui
    const { remapFdxSyncCard } = await import('./fdxSync');
    remapFdxSyncCard('e2', 'eB'); // o roteirista respondeu "mesma cena": e2 → eB (o board apaga e2)
    release(undefined);
    await tick(); await tick(); await tick();
    expect(persisted('s1').scenes.r2.eventId).toBe('eB'); // antes: voltava para e2 (preso no Trash com a trava)
    expect(fdxScriptOrderFor('s1')).toEqual(['e1', 'eB', 'e3']);
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'eB' }), 't'); // a rodada extra grava o sobrevivente
  });

  it('fdxFilePagesFor lê a leitura da última rodada pelo idx, não a leitura mais nova do arquivo', async () => {
    seedSynced();
    (listProjectEntities as jest.Mock).mockResolvedValue({ entities: [card('e1'), card('e2', { deleted_at: 'x' }), card('e3')] });
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1, S2, S3]));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(fdxFilePagesFor('s1', 'e2')).toContain('Ana runs.');
    // Uma cena inserida antes renumera tudo no arquivo; sem rodada (auto off), o mapa ainda é o antigo.
    const { setFdxAuto } = await import('./fdxSync');
    setFdxAuto(false);
    const onChanged = (onFdxChanged as jest.Mock).mock.calls[0]?.[0];
    expect(onChanged).toBeDefined();
    onChanged(payload([scene('1', 'INT. HALL - DAY', 'New.'), { ...S1, number: '2' }, { ...S2, number: '3' }, { ...S3, number: '4' }]));
    await tick();
    expect(fdxFilePagesFor('s1', 'e2')).toContain('Ana runs.'); // continua achando a cena certa
  });

  it('destravado ("Enable editing…"): o comportamento antigo — a cena do card apagado volta a ser nova e vai para a IA', async () => {
    seedSynced();
    sessionStorage.setItem('ff-fdx-edit-unlock-s1', '1');
    (listProjectEntities as jest.Mock).mockResolvedValue({
      entities: [card('e1'), card('e2', { deleted_at: '2026-12-15T11:00:00Z' }), card('e3')],
    });
    (watchFdx as jest.Mock).mockResolvedValue(payload([S1, S2, S3]));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(enqueueExtractionJob).toHaveBeenCalledTimes(1);
    expect(getFdxSyncSnapshot().lastRun?.trashedKept).toBeUndefined();
  });
});
