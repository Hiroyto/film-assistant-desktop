/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A lista de saída do "Send to Final Draft" (fase 1): o que o app tem de
// diferente do arquivo, cena a cena (computeOutgoing, puro), e como o motor a
// mantém em dia (refreshFdxOutgoing depois de cada rodada e do `ff-script-saved`
// do editor de roteiro, com folga). Motor real; o cliente do shell, a API e a
// auth são mockados. `craco test`.
jest.mock('./fdxClient', () => ({
  openFdx: jest.fn(), watchFdx: jest.fn(), closeFdx: jest.fn(), onFdxChanged: jest.fn(),
  sendFdx: jest.fn(), probeFdx: jest.fn(), listFdxBackups: jest.fn(), restoreFdxBackup: jest.fn(), revealFdxFile: jest.fn(),
}));
jest.mock('./freeformApi', () => ({
  listProjectEntities: jest.fn(), enqueueExtractionJob: jest.fn(), saveSceneText: jest.fn(), enqueueSceneExtraction: jest.fn(),
  updateCardName: jest.fn(), deleteCard: jest.fn(), ackSceneCleared: jest.fn(), listSceneTexts: jest.fn(), getSceneText: jest.fn(),
}));
jest.mock('./storySession', () => ({ pulseExtractionGlobal: jest.fn() }));
jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn(async () => ({})) }));

import { closeFdx, onFdxChanged, openFdx, watchFdx } from './fdxClient';
import { getSceneText, listProjectEntities, listSceneTexts } from './freeformApi';
import {
  OUTGOING_REASON,
  SCRIPT_SAVED_THROTTLE_MS,
  __resetFdxSyncForTests,
  appBlocksOf,
  bindFdxSync,
  computeOutgoing,
  getFdxOutgoing,
  getFdxSyncSnapshot,
  newParagraphId,
  normHeading,
  refreshFdxOutgoing,
  samePlan,
  scenesAfterSend,
  scenesToPages,
  stopFdxSync,
  storeKeyFor,
  type FdxOutgoingInput,
} from './fdxSync';

const AUTH = { userId: 'u1', token: 't' };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
const flush = async (): Promise<void> => { for (let i = 0; i < 25; i++) await Promise.resolve(); };

const p = (type: FdxParaType, text: string, id?: string): FdxParagraph => ({ type, text, ...(id ? { id } : {}) });
const fscene = (number: string, heading: string, headingId: string | undefined, paragraphs: FdxParagraph[], over: Partial<FdxScene> = {}): FdxScene => ({
  index: 0, number, heading, snippet: paragraphs[0]?.text ?? '', lineCount: paragraphs.length, characters: [], paragraphs,
  ...(headingId ? { headingId } : {}), ...over,
});
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** O HTML que o editor de roteiro grava: tag de região no 1º bloco, ids de bloco. */
const editorHtml = (eventId: string, lines: Array<[string, string]>): string =>
  lines.map(([t, x], i) => `<p${i === 0 ? ` data-scene-id="${eventId}"` : ''} data-line-type="${t}" data-block-id="b${i}">${esc(x)}</p>`).join('');

const KITCHEN = fscene('1', 'INT. KITCHEN - DAY', 'h1', [
  p('description', 'Ana cooks.', 'p1'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ready.', 'p3'),
]);
const STREET = fscene('2', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana runs.', 'p4')]);
const kitchenLines = (): Array<[string, string]> => [
  ['scene', 'INT. KITCHEN - DAY'], ['description', 'Ana cooks.'], ['character', 'ANA'], ['dialogue', 'Dinner is ready.'],
];
const FILE: FdxOutgoingInput['file'] = {
  fileName: 'pilot.fdx', ok: true, format: 'fdx', flags: { revisionMode: false, lockedPages: false, hasIds: true },
  encodingOk: true, sha256: 'sha-A', dirty: false,
};
let seq = 0;
const ids = (): string => `new-${++seq}`;
/** Um card só (e1 = KITCHEN) com estas linhas no app. */
const one = (lines: Array<[string, string]>, over: Partial<FdxOutgoingInput> = {}, scene: FdxScene = KITCHEN) => computeOutgoing({
  cards: [{ eventId: 'e1', title: 'Kitchen', html: editorHtml('e1', lines), fileScenes: [scene] }],
  file: FILE, newId: ids, now: 'T', ...over,
});

beforeEach(() => { seq = 0; });

describe('appBlocksOf (puro): os blocos do app como o appPagesHash os lê', () => {
  it('blocos de fora com data-line-type, sem a folha de rosto nem linhas vazias; texto limpo como o parse.ts', () => {
    const html = '<p data-line-type="title">PILOT</p><p data-scene-id="e1" data-line-type="scene">INT.  KITCHEN&nbsp;- DAY</p>'
      + '<p data-line-type="description"></p><p data-line-type="description">Ana <em>cooks</em> &amp; sings.</p><p data-line-type="shot">CLOSE ON</p>';
    expect(appBlocksOf(html)).toEqual([
      p('scene', 'INT. KITCHEN - DAY'), p('description', 'Ana cooks & sings.'), p('description', 'CLOSE ON'),
    ]);
    expect(appBlocksOf('')).toBeNull();
    expect(appBlocksOf(null)).toBeNull();
  });
});

describe('computeOutgoing (puro)', () => {
  it('sem diferença: nada na lista (a folha de rosto do app não conta)', () => {
    const html = `<p data-scene-id="e1" data-line-type="title">PILOT</p>${editorHtml('x', kitchenLines()).replace(' data-scene-id="x"', '')}`;
    const { outgoing, plans } = computeOutgoing({ cards: [{ eventId: 'e1', title: 'Kitchen', html, fileScenes: [KITCHEN] }], file: FILE, now: 'T' });
    expect(outgoing).toEqual({ scenes: [], ready: 0, blocked: 0, conflicts: 0, computedAt: 'T', baseSha256: 'sha-A' });
    expect(plans).toEqual({});
  });

  it('texto editado numa linha: edit pronto, com o plano ancorado no id do Final Draft', () => {
    const lines = kitchenLines();
    lines[1] = ['description', 'Ana cooks. Burns it.'];
    const { outgoing, plans } = one(lines);
    expect(outgoing.ready).toBe(1);
    expect(outgoing.scenes).toEqual([{
      key: 'e1#0', eventId: 'e1', sceneIndex: 0, heading: '1. INT. KITCHEN - DAY', cardTitle: 'Kitchen', status: 'ready',
      lines: [{ kind: 'edit', type: 'description', before: 'Ana cooks.', after: 'Ana cooks. Burns it.' }],
    }]);
    expect(plans['e1#0'].send).toEqual({
      key: 'e1#0', headingId: 'h1', expectHeading: 'INT. KITCHEN - DAY',
      ops: [{ op: 'edit', id: 'p1', expect: 'Ana cooks.', text: 'Ana cooks. Burns it.' }],
    });
    expect(plans['e1#0'].after.paragraphs[0]).toEqual(p('description', 'Ana cooks. Burns it.'));
  });

  it('tipo trocado: retype (edit com type), o texto pode mudar junto', () => {
    const lines = kitchenLines();
    lines[1] = ['dialogue', 'Ana cooks!'];
    const { outgoing, plans } = one(lines);
    expect(outgoing.scenes[0].lines).toEqual([{ kind: 'retype', type: 'dialogue', beforeType: 'description', before: 'Ana cooks.', after: 'Ana cooks!' }]);
    expect(plans['e1#0'].send.ops).toEqual([{ op: 'edit', id: 'p1', expect: 'Ana cooks.', text: 'Ana cooks!', type: 'dialogue' }]);
  });

  it('linhas novas: insert depois do parágrafo do arquivo anterior (ou do slugline), na ordem, com UUID novo', () => {
    const lines: Array<[string, string]> = [
      ['scene', 'INT. KITCHEN - DAY'], ['description', 'The radio plays.'], ['description', 'Ana cooks.'],
      ['character', 'ANA'], ['dialogue', 'Dinner is ready.'], ['character', 'BEN'], ['dialogue', 'Coming!'],
    ];
    const { outgoing, plans } = one(lines);
    expect(outgoing.scenes[0].lines.map((l) => l.kind)).toEqual(['insert', 'insert', 'insert']);
    expect(plans['e1#0'].send.ops).toEqual([
      { op: 'insert', afterId: 'h1', newId: 'new-1', type: 'description', text: 'The radio plays.' },
      { op: 'insert', afterId: 'p3', newId: 'new-2', type: 'character', text: 'BEN' },
      { op: 'insert', afterId: 'p3', newId: 'new-3', type: 'dialogue', text: 'Coming!' },
    ]);
  });

  it('linha apagada: delete com o texto que o arquivo tem', () => {
    const lines = kitchenLines().filter((_, i) => i !== 1);
    const { outgoing, plans } = one(lines);
    expect(outgoing.scenes[0].lines).toEqual([{ kind: 'delete', type: 'description', before: 'Ana cooks.' }]);
    expect(plans['e1#0'].send.ops).toEqual([{ op: 'delete', id: 'p1', expect: 'Ana cooks.' }]);
  });

  it('slugline editado: edit no id do heading', () => {
    const lines = kitchenLines();
    lines[0] = ['scene', 'INT. KITCHEN - NIGHT'];
    const { outgoing, plans } = one(lines);
    expect(outgoing.scenes[0].lines).toEqual([{ kind: 'edit', type: 'scene', before: 'INT. KITCHEN - DAY', after: 'INT. KITCHEN - NIGHT' }]);
    expect(plans['e1#0'].send.ops).toEqual([{ op: 'edit', id: 'h1', expect: 'INT. KITCHEN - DAY', text: 'INT. KITCHEN - NIGHT' }]);
  });

  it('card com duas cenas: só a cena que mudou entra, com o índice dela no card', () => {
    const html = editorHtml('e1', [...kitchenLines(), ['scene', 'EXT. STREET - NIGHT'], ['description', 'Ana runs fast.']]);
    const { outgoing, plans } = computeOutgoing({ cards: [{ eventId: 'e1', title: 'Night', html, fileScenes: [KITCHEN, STREET] }], file: FILE, now: 'T' });
    expect(outgoing.scenes.map((s) => [s.key, s.sceneIndex, s.heading])).toEqual([['e1#1', 1, '2. EXT. STREET - NIGHT']]);
    expect(plans['e1#1'].send).toMatchObject({ headingId: 'h2', ops: [{ op: 'edit', id: 'p4', text: 'Ana runs fast.' }] });
  });

  it('uma cena a mais ou a menos no card, ou linhas antes do slugline: o card inteiro fica parado', () => {
    const extra = one([...kitchenLines(), ['scene', 'INT. HALL - DAY'], ['description', 'New.']]);
    expect(extra.outgoing.scenes).toEqual([expect.objectContaining({ key: 'e1#card', sceneIndex: -1, status: 'blocked', reason: OUTGOING_REASON.sceneCount })]);
    expect(extra.plans).toEqual({});
    const lead = one([['description', 'Before the heading.'], ...kitchenLines()]);
    expect(lead.outgoing.scenes[0]).toMatchObject({ status: 'blocked', reason: OUTGOING_REASON.leadLines });
  });

  it('cena com fala dupla (opaque) e cena sem ids ficam paradas, com o motivo', () => {
    const lines = kitchenLines();
    lines[1] = ['description', 'Ana cooks fast.'];
    expect(one(lines, {}, { ...KITCHEN, opaque: true }).outgoing.scenes[0]).toMatchObject({ status: 'blocked', reason: OUTGOING_REASON.opaque });
    const noIds = fscene('1', 'INT. KITCHEN - DAY', 'h1', [p('description', 'Ana cooks.'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ready.', 'p3')]);
    const r = one(lines, {}, noIds);
    expect(r.outgoing.scenes[0]).toMatchObject({ status: 'blocked', reason: OUTGOING_REASON.noIds });
    expect(r.plans).toEqual({});
    expect(one(lines, {}, { ...KITCHEN, headingId: undefined }).outgoing.scenes[0].reason).toBe(OUTGOING_REASON.noIds);
  });

  it('card em conflito (os dois lados) e conflito de guarda (reverted); card com cena sumida sem decisão', () => {
    const lines = kitchenLines();
    lines[1] = ['description', 'Ana cooks fast.'];
    expect(one(lines, { conflicts: { e1: {} } }).outgoing).toMatchObject({ ready: 0, conflicts: 1, scenes: [{ status: 'conflict', reason: OUTGOING_REASON.conflict }] });
    expect(one(lines, { conflicts: { e1: { kind: 'reverted' } } }).outgoing.scenes[0].reason).toBe(OUTGOING_REASON.reverted);
    expect(one(lines, { missing: ['e1'] }).outgoing.scenes[0]).toMatchObject({ status: 'blocked', reason: OUTGOING_REASON.missingScene });
  });

  it('card no Trash e card sem páginas no app não entram (nunca "apagar tudo")', () => {
    const lines = kitchenLines();
    lines[1] = ['description', 'Ana cooks fast.'];
    expect(one(lines, { trashed: ['e1'] }).outgoing.scenes).toEqual([]);
    const none = computeOutgoing({ cards: [{ eventId: 'e1', title: 'K', html: null, fileScenes: [KITCHEN] }], file: FILE });
    expect(none.outgoing.scenes).toEqual([]);
  });

  it('o arquivo inteiro parado: .fountain, revisão, páginas travadas, encoding, save novo esperando — só quando há o que segurar', () => {
    const lines = kitchenLines();
    lines[1] = ['description', 'Ana cooks fast.'];
    const cases: Array<[Partial<FdxOutgoingInput['file']>, string]> = [
      [{ format: 'fountain', fileName: 'pilot.fountain' }, OUTGOING_REASON.fountain],
      [{ flags: { revisionMode: true, lockedPages: false, hasIds: true } }, OUTGOING_REASON.revisionMode('pilot.fdx')],
      [{ flags: { revisionMode: false, lockedPages: true, hasIds: true } }, OUTGOING_REASON.lockedPages('pilot.fdx')],
      [{ encodingOk: false }, OUTGOING_REASON.encoding('pilot.fdx')],
      [{ dirty: true }, OUTGOING_REASON.dirty],
    ];
    for (const [over, reason] of cases) {
      const r = one(lines, { file: { ...FILE, ...over } });
      expect(r.outgoing).toMatchObject({ ready: 0, blocked: 1, blockedReason: reason, scenes: [{ status: 'blocked', reason }] });
      expect(r.plans).toEqual({});
      // Sem diferença aqui, nada segura: o arquivo "bate".
      expect(one(kitchenLines(), { file: { ...FILE, ...over } }).outgoing.blockedReason).toBeUndefined();
    }
    expect(OUTGOING_REASON.fountain).toBe('Sending to .fountain files comes later — make this change in your Fountain editor.');
  });

  it('sem leitura ok (ou sem a impressão digital dos bytes): nada é comparado', () => {
    const lines = kitchenLines();
    lines[1] = ['description', 'Ana cooks fast.'];
    expect(one(lines, { file: { ...FILE, ok: false } }).outgoing).toMatchObject({ scenes: [], blockedReason: OUTGOING_REASON.notRead('pilot.fdx') });
    expect(one(lines, { file: { ...FILE, sha256: undefined } }).outgoing.blockedReason).toBe(OUTGOING_REASON.noFingerprint('pilot.fdx'));
  });

  it('scenesAfterSend: o hash das páginas depois do envio é o das páginas do app (a família do savedHash)', () => {
    const lines = kitchenLines();
    lines[2] = ['dialogue', 'ANA'];
    lines.push(['transition', 'CUT TO:']);
    const { plans } = one(lines);
    const after = scenesAfterSend([KITCHEN], [plans['e1#0']]);
    expect(scenesToPages('e1', after).hash).toBe(scenesToPages('e1', [fscene('1', 'INT. KITCHEN - DAY', 'h1', lines.slice(1).map(([t, x]) => p(t as FdxParaType, x)))]).hash);
    expect(after[0].paragraphs?.map((q) => q.type)).toEqual(['description', 'dialogue', 'dialogue', 'transition']);
  });

  it('samePlan ignora só os ids novos dos inserts; newParagraphId é um UUID v4 minúsculo', () => {
    const lines = [...kitchenLines(), ['description', 'Later.'] as [string, string]];
    const a = one(lines).plans['e1#0'].send;
    const b = one(lines).plans['e1#0'].send;
    expect(a).not.toEqual(b);
    expect(samePlan(a, b)).toBe(true);
    expect(samePlan(a, { ...b, ops: [...b.ops, { op: 'delete', id: 'p2', expect: 'ANA' }] })).toBe(false);
    expect(newParagraphId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

// ---- O motor mantém a lista em dia -------------------------------------------

const payload = (scenes: FdxScene[], over: Partial<FdxPayload> = {}): FdxPayload => ({
  ok: true, path: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', format: 'fdx', title: 'Pilot', sceneCount: scenes.length, paragraphCount: 0,
  scenes, fullText: '', updatedAt: '2026-12-18T12:00:00.000Z', watchId: 1, seq: 0,
  meta: { sha256: 'sha-A', size: 100, mtimeMs: 1, eol: 'lf', bom: false, encodingOk: true },
  flags: { revisionMode: false, lockedPages: false, hasIds: true },
  ...over,
});
const rec = (id: string, eventId: string, s: FdxScene, idx: number) => ({
  id, eventId, number: s.number, heading: s.heading, headingNorm: normHeading(s.heading), bodyHash: '', lastSeenAt: '', idx,
});
const hashOf = (eventId: string, s: FdxScene): string => scenesToPages(eventId, [s]).hash;
const seed = (): void => {
  localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
    v: 2, auto: true, filePath: 'C:/scripts/pilot.fdx', fileName: 'pilot.fdx', connected: true,
    scenes: { r1: rec('r1', 'e1', KITCHEN, 0), r2: rec('r2', 'e2', STREET, 1) },
    events: {
      e1: { savedHash: hashOf('e1', KITCHEN), extractedHash: hashOf('e1', KITCHEN) },
      e2: { savedHash: hashOf('e2', STREET), extractedHash: hashOf('e2', STREET) },
    },
  }));
};
const appPages = (pages: Record<string, string>): void => {
  (listSceneTexts as jest.Mock).mockResolvedValue({
    projectId: 's1', sceneTexts: Object.entries(pages).map(([eventId, html]) => ({ eventId, html, updatedAt: 'x' })),
  });
  (getSceneText as jest.Mock).mockImplementation(async ({ eventId }: { eventId: string }) => (
    pages[eventId] !== undefined ? { kind: 'saved', html: pages[eventId], updatedAt: 'x' } : { kind: 'empty' }
  ));
};
const EDITED = (): string => {
  const lines = kitchenLines();
  lines[1] = ['description', 'Ana cooks. Burns it.'];
  return editorHtml('e1', lines);
};

describe('o motor mantém a lista de saída', () => {
  beforeEach(() => {
    __resetFdxSyncForTests();
    localStorage.clear();
    (watchFdx as jest.Mock).mockReset().mockResolvedValue(payload([KITCHEN, STREET]));
    (openFdx as jest.Mock).mockReset().mockResolvedValue(null);
    (closeFdx as jest.Mock).mockReset().mockResolvedValue(undefined);
    (onFdxChanged as jest.Mock).mockReset().mockReturnValue(() => {});
    (listProjectEntities as jest.Mock).mockReset().mockResolvedValue({
      entities: [{ id: 'e1', type: 'event', working_title: 'Kitchen' }, { id: 'e2', type: 'event', working_title: 'Street' }],
    });
    (listSceneTexts as jest.Mock).mockReset();
    (getSceneText as jest.Mock).mockReset().mockResolvedValue({ kind: 'empty' });
    appPages({ e1: EDITED(), e2: scenesToPages('e2', [STREET]).html });
  });
  afterEach(() => {
    jest.useRealTimers();
    __resetFdxSyncForTests();
  });

  it('depois da rodada a lista já está calculada (snapshot) com o título do card; parar limpa', async () => {
    seed();
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().active).toBe(true);
    expect(getFdxSyncSnapshot().outgoing).toEqual({ ready: 1, blocked: 0, conflicts: 0 });
    expect(getFdxSyncSnapshot().sending).toBe(false);
    expect(getFdxOutgoing()?.scenes).toEqual([expect.objectContaining({ key: 'e1#0', cardTitle: 'Kitchen', status: 'ready' })]);
    expect(getFdxOutgoing()?.baseSha256).toBe('sha-A');
    await stopFdxSync();
    expect(getFdxOutgoing()).toBeNull();
    expect(getFdxSyncSnapshot().outgoing).toBeUndefined();
    expect(await refreshFdxOutgoing()).toBeNull();
  });

  it('a leitura das páginas daqui falhou: a lista diz por quê, sem nada pronto', async () => {
    seed();
    bindFdxSync('s1', AUTH);
    await tick();
    (listSceneTexts as jest.Mock).mockRejectedValueOnce(new Error('network down'));
    const o = await refreshFdxOutgoing();
    expect(o).toMatchObject({ ready: 0, scenes: [], blockedReason: OUTGOING_REASON.readFailed });
  });

  it('ff-script-saved da story: um recálculo por janela de folga; de outra story, nenhum', async () => {
    seed();
    bindFdxSync('s1', AUTH);
    await tick();
    const calls = (): number => (listSceneTexts as jest.Mock).mock.calls.length;
    const before = calls();
    jest.useFakeTimers();
    const saved = (storyId: string): void => { window.dispatchEvent(new CustomEvent('ff-script-saved', { detail: { storyId } })); };
    saved('s1'); saved('s1'); saved('s1');
    saved('other');
    jest.advanceTimersByTime(SCRIPT_SAVED_THROTTLE_MS - 1);
    await flush();
    expect(calls()).toBe(before);
    jest.advanceTimersByTime(1);
    await flush();
    expect(calls()).toBe(before + 1);
    saved('s1');
    jest.advanceTimersByTime(SCRIPT_SAVED_THROTTLE_MS);
    await flush();
    expect(calls()).toBe(before + 2);
    saved('other');
    jest.advanceTimersByTime(SCRIPT_SAVED_THROTTLE_MS * 2);
    await flush();
    expect(calls()).toBe(before + 2);
  });
});
