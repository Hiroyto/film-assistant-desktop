/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// "Send to Final Draft" (fase 1) no motor: o envio confere de novo o que o
// roteirista revisou, grava o eco esperado ANTES de chamar o shell, roda o eco
// na hora (a base anda sem gravar nada nas páginas daqui, sem IA), arma as
// guardas de envio (o Final Draft salvando uma cópia velha por cima vira
// conflito), e o Undo/Backups… restauram sem nunca trocar o texto do app.
// Motor real; o cliente do shell, a API e a auth são mockados. `craco test`.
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

import {
  closeFdx, listFdxBackups as shellListFdxBackups, onFdxChanged, openFdx, probeFdx, restoreFdxBackup as shellRestore,
  revealFdxFile as shellReveal, sendFdx, watchFdx,
} from './fdxClient';
import {
  enqueueExtractionJob, enqueueSceneExtraction, getSceneText, listProjectEntities, listSceneTexts, saveSceneText,
} from './freeformApi';
import {
  AUTO_DEBOUNCE_MS,
  OUTGOING_REASON,
  __resetFdxSyncForTests,
  bindFdxSync,
  chooseFdxCandidate,
  confirmFdxCandidate,
  fdxCoworkWroteSince,
  getFdxOutgoing,
  getFdxSyncSnapshot,
  listFdxBackups,
  listFdxJournal,
  normHeading,
  previewFdxSend,
  probeFdxFile,
  rebaseFdxCardToScript,
  refreshFdxOutgoing,
  resolveFdxConflict,
  restoreFdxBackup,
  revealFdxFile,
  sceneRefusalReason,
  scenesToPages,
  sendFdxChanges,
  setFdxAuto,
  setFdxScriptPending,
  storeKeyFor,
  syncFdxNow,
  undoFdxResync,
  undoLastFdxSend,
} from './fdxSync';

const AUTH = { userId: 'u1', token: 't' };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
const PATH = 'C:/scripts/pilot.fdx';

const p = (type: FdxParaType, text: string, id?: string): FdxParagraph => ({ type, text, ...(id ? { id } : {}) });
const fscene = (number: string, heading: string, headingId: string, paragraphs: FdxParagraph[]): FdxScene => ({
  index: 0, number, heading, headingId, snippet: paragraphs[0]?.text ?? '', lineCount: paragraphs.length, characters: [], paragraphs,
});
const KITCHEN = fscene('1', 'INT. KITCHEN - DAY', 'h1', [p('description', 'Ana cooks.', 'p1'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ready.', 'p3')]);
/** A cena 1 como o arquivo fica depois do envio (o texto do app, ids do arquivo). */
const KITCHEN_SENT = fscene('1', 'INT. KITCHEN - DAY', 'h1', [p('description', 'Ana cooks. Burns it.', 'p1'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ready.', 'p3')]);
const KITCHEN_OTHER = fscene('1', 'INT. KITCHEN - DAY', 'h1', [p('description', 'Ana cooks pasta.', 'p1'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ready.', 'p3')]);
const STREET = fscene('2', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana runs.', 'p4')]);

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const editorHtml = (eventId: string, s: FdxScene, heading = s.heading): string =>
  [`<p data-scene-id="${eventId}" data-line-type="scene" data-block-id="b0">${esc(heading)}</p>`,
    ...(s.paragraphs ?? []).map((q, i) => `<p data-line-type="${q.type}" data-block-id="b${i + 1}">${esc(q.text)}</p>`)].join('');
const hashOf = (eventId: string, s: FdxScene): string => scenesToPages(eventId, [s]).hash;

const meta = (sha256: string): FdxFileMeta => ({ sha256, size: 100, mtimeMs: 1, eol: 'lf', bom: false, encodingOk: true });
const payload = (scenes: FdxScene[], sha256: string, over: Partial<FdxPayload> = {}): FdxPayload => ({
  ok: true, path: PATH, fileName: 'pilot.fdx', format: 'fdx', title: 'Pilot', sceneCount: scenes.length, paragraphCount: 0,
  scenes, fullText: '', updatedAt: `2026-12-18T12:00:00.000Z#${sha256}`, watchId: 1, seq: 0, meta: meta(sha256),
  flags: { revisionMode: false, lockedPages: false, hasIds: true }, ...over,
});
const rec = (id: string, eventId: string, s: FdxScene, idx: number) => ({
  id, eventId, number: s.number, heading: s.heading, headingNorm: normHeading(s.heading), bodyHash: '', lastSeenAt: '', idx,
});
const persisted = (storyId = 's1'): any => JSON.parse(localStorage.getItem(storeKeyFor(storyId)) ?? 'null');
const seed = (over: Record<string, unknown> = {}): void => {
  localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
    v: 2, auto: true, filePath: PATH, fileName: 'pilot.fdx', connected: true,
    scenes: { r1: rec('r1', 'e1', KITCHEN, 0), r2: rec('r2', 'e2', STREET, 1) },
    events: {
      e1: { savedHash: hashOf('e1', KITCHEN), extractedHash: hashOf('e1', KITCHEN) },
      e2: { savedHash: hashOf('e2', STREET), extractedHash: hashOf('e2', STREET) },
    },
    ...over,
  }));
};
/** As páginas que o app tem agora (listSceneTexts e a relida de um card). */
const appPages = (pages: Record<string, string>): void => {
  (listSceneTexts as jest.Mock).mockResolvedValue({
    projectId: 's1', sceneTexts: Object.entries(pages).map(([eventId, html]) => ({ eventId, html, updatedAt: 'x' })),
  });
  (getSceneText as jest.Mock).mockImplementation(async ({ eventId }: { eventId: string }) => (
    pages[eventId] !== undefined ? { kind: 'saved', html: pages[eventId], updatedAt: 'x' } : { kind: 'empty' }
  ));
};
const EDITED_HERE = (): Record<string, string> => ({ e1: editorHtml('e1', KITCHEN_SENT), e2: editorHtml('e2', STREET) });
/** O handler que o motor inscreveu no watcher do shell. */
const changedHandler = (): ((pl: FdxPayload) => void) => (onFdxChanged as jest.Mock).mock.calls[0][0];

const BEFORE: FdxBackupEntry = { kind: 'before', at: '2026-12-18T12:01:00.000Z', sha256: 'sha-A', size: 100, path: 'U:/cowork/pilot/before-1.fdx', sendId: 'send-1', label: 'Sent 1 change' };
/** A resposta do shell a um envio bem-sucedido da cena 1 (com a releitura, origin 'self'). */
const sentOk = (scenes: FdxScene[] = [KITCHEN_SENT, STREET], sha = 'sha-B'): FdxSendResult => ({
  ok: true, scenes: [{ key: 'e1#0', ok: true }], sha256Before: 'sha-A', sha256After: sha, sendId: 'send-1',
  backups: { before: BEFORE, visibleCopy: 'C:/scripts/pilot (before FilmAssistant).fdx' },
  payload: payload(scenes, sha, { seq: 1, origin: 'self' }),
});

/** Story s1 em cowork com o arquivo (sha-A) e a cena 1 editada AQUI: a lista tem e1#0 pronta. */
const start = async (): Promise<void> => {
  seed();
  appPages(EDITED_HERE());
  (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
  bindFdxSync('s1', AUTH);
  await tick();
  expect(getFdxSyncSnapshot().active).toBe(true);
  expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready']]);
};

beforeEach(() => {
  __resetFdxSyncForTests();
  localStorage.clear();
  for (const m of [watchFdx, openFdx, sendFdx, probeFdx, shellListFdxBackups, shellRestore, shellReveal]) (m as jest.Mock).mockReset();
  (closeFdx as jest.Mock).mockReset().mockResolvedValue(undefined);
  (onFdxChanged as jest.Mock).mockReset().mockReturnValue(() => {});
  (listProjectEntities as jest.Mock).mockReset().mockResolvedValue({
    entities: [{ id: 'e1', type: 'event', working_title: 'Kitchen' }, { id: 'e2', type: 'event', working_title: 'Street' }],
  });
  for (const m of [enqueueExtractionJob, saveSceneText, enqueueSceneExtraction]) (m as jest.Mock).mockReset().mockResolvedValue(undefined);
  (listSceneTexts as jest.Mock).mockReset().mockResolvedValue({ projectId: 's1', sceneTexts: [] });
  (getSceneText as jest.Mock).mockReset().mockResolvedValue({ kind: 'empty' });
});
afterAll(() => __resetFdxSyncForTests());

describe('sendFdxChanges: o caminho feliz', () => {
  it('eco esperado gravado ANTES do shell; o eco converge sem gravar nada aqui e sem IA; guardas e último envio ficam', async () => {
    await start();
    const sentHash = hashOf('e1', KITCHEN_SENT);
    let echoAtCall: any;
    (sendFdx as jest.Mock).mockImplementation(async () => { echoAtCall = persisted().expectedEcho; return sentOk(); });
    const res = await sendFdxChanges(['e1#0']);
    expect(res.ok).toBe(true);
    expect(sendFdx).toHaveBeenCalledTimes(1);
    const req = (sendFdx as jest.Mock).mock.calls[0][0] as FdxSendRequest;
    expect(req).toMatchObject({ path: PATH, baseSha256: 'sha-A', label: 'Sent 1 change' });
    expect(req.dryRun).toBeUndefined();
    expect(req.confirmedClosed).toBeUndefined();
    expect(req.scenes).toEqual([{
      key: 'e1#0', headingId: 'h1', expectHeading: 'INT. KITCHEN - DAY',
      ops: [{ op: 'edit', id: 'p1', expect: 'Ana cooks.', text: 'Ana cooks. Burns it.' }],
    }]);
    expect(echoAtCall).toMatchObject({ kind: 'send', baseSha256: 'sha-A', cards: { e1: { beforeHash: hashOf('e1', KITCHEN), sentHash } } });
    expect(echoAtCall.records.r1).toEqual({ heading: 'INT. KITCHEN - DAY', bodyHash: expect.any(String), headingId: 'h1' });
    // O eco: nada gravado nas páginas daqui, nada extraído, nenhum card mintado.
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(enqueueSceneExtraction).not.toHaveBeenCalled();
    expect(enqueueExtractionJob).not.toHaveBeenCalled();
    const st = persisted();
    expect(st.events.e1).toEqual({ savedHash: sentHash, extractedHash: sentHash });
    expect(st.expectedEcho).toBeUndefined();
    expect(st.sentGuards.e1).toMatchObject({ sendId: 'send-1', beforeHash: hashOf('e1', KITCHEN), sentHash, verifiedClosed: true });
    expect(st.conflicts).toBeUndefined();
    const snap = getFdxSyncSnapshot();
    expect(snap.lastSend).toEqual({
      sendId: 'send-1', at: expect.any(String), scenes: 1, sha256After: 'sha-B', canUndo: true, visibleCopy: 'C:/scripts/pilot (before FilmAssistant).fdx',
    });
    expect(snap.dirty).toBe(false);
    expect(snap.sending).toBe(false);
    await tick();
    expect(getFdxOutgoing()).toMatchObject({ ready: 0, scenes: [], baseSha256: 'sha-B' }); // o arquivo agora tem o texto daqui
  });

  it('o push da mesma releitura chega antes da resposta: uma rodada de eco só, e o "mudou" sai', async () => {
    await start();
    setFdxAuto(false);
    (sendFdx as jest.Mock).mockImplementation(async () => {
      changedHandler()(payload([KITCHEN_SENT, STREET], 'sha-B', { seq: 1, origin: 'self' })); // o shell empurra antes de responder
      return sentOk();
    });
    const rounds = (): number => (listProjectEntities as jest.Mock).mock.calls.length;
    const before = rounds();
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    await tick();
    expect(rounds()).toBe(before + 1);
    expect(getFdxSyncSnapshot().dirty).toBe(false);
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN_SENT));
  });

  it('heading E corpo editados no mesmo envio: o eco re-casa a cena (nada de card novo pela IA)', async () => {
    seed();
    const both = fscene('1', 'INT. KITCHEN - NIGHT', 'h1', [p('description', 'Ana cooks. Burns it.', 'p1'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ready.', 'p3')]);
    appPages({ e1: editorHtml('e1', both), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk([both, STREET]));
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    expect(enqueueExtractionJob).not.toHaveBeenCalled();
    expect(saveSceneText).not.toHaveBeenCalled();
    const st = persisted();
    expect(st.scenes.r1).toMatchObject({ eventId: 'e1', heading: 'INT. KITCHEN - NIGHT' });
    expect(st.events.e1.savedHash).toBe(hashOf('e1', both));
    expect(getFdxSyncSnapshot().missing).toEqual([]);
  });
});

describe('sendFdxChanges: recusas', () => {
  it('recusa do shell: o eco esperado sai, sem último envio nem guardas', async () => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue({ ok: false, refusal: 'open-elsewhere', message: 'Close pilot.fdx in Final Draft first (File › Close), then send again.', scenes: [] });
    const res = await sendFdxChanges(['e1#0']);
    expect(res).toMatchObject({ ok: false, refusal: 'open-elsewhere' });
    const st = persisted();
    expect(st.expectedEcho).toBeUndefined();
    expect(st.lastSend).toBeUndefined();
    expect(st.sentGuards).toBeUndefined();
    expect(st.events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
  });

  it('o texto daqui mudou depois da revisão: recusa sem chamar o shell ("review again")', async () => {
    await start();
    appPages({ ...EDITED_HERE(), e1: editorHtml('e1', KITCHEN_OTHER) });
    const res = await sendFdxChanges(['e1#0']);
    expect(res).toMatchObject({ ok: false, refusal: 'base-changed', message: OUTGOING_REASON.changedWhileReviewing });
    expect(sendFdx).not.toHaveBeenCalled();
    expect(persisted().expectedEcho).toBeUndefined();
    // A lista em cache já é a nova (o roteirista revisa de novo).
    expect(getFdxOutgoing()?.scenes[0].lines[0]).toMatchObject({ after: 'Ana cooks pasta.' });
  });

  it('revisado no dry run e a lista recalculada depois (save do editor): o envio confere contra o que foi revisado', async () => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue({ ok: true, scenes: [{ key: 'e1#0', ok: true }], sha256Before: 'sha-A' });
    expect((await previewFdxSend(['e1#0'])).ok).toBe(true);
    appPages({ ...EDITED_HERE(), e1: editorHtml('e1', KITCHEN_OTHER) });
    await refreshFdxOutgoing(); // a lista nova tem e1#0 pronta, com OUTRO texto
    expect(getFdxOutgoing()?.ready).toBe(1);
    expect(await sendFdxChanges(['e1#0'])).toMatchObject({ ok: false, message: OUTGOING_REASON.changedWhileReviewing });
    expect(sendFdx).toHaveBeenCalledTimes(1); // só o dry run
    // Revisado de novo: agora vai o texto novo.
    (sendFdx as jest.Mock).mockResolvedValue({ ok: true, scenes: [{ key: 'e1#0', ok: true }], sha256Before: 'sha-A' });
    await previewFdxSend(['e1#0']);
    (sendFdx as jest.Mock).mockResolvedValue({ ...sentOk([KITCHEN_OTHER, STREET]) });
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    expect((sendFdx as jest.Mock).mock.calls[2][0].scenes[0].ops).toEqual([{ op: 'edit', id: 'p1', expect: 'Ana cooks.', text: 'Ana cooks pasta.' }]);
  });

  it('chave que não está pronta, ou um save do Final Draft ainda não sincronizado: recusa sem chamar o shell', async () => {
    await start();
    expect(await sendFdxChanges(['e2#0'])).toMatchObject({ ok: false, message: OUTGOING_REASON.changedWhileReviewing });
    setFdxAuto(false);
    changedHandler()(payload([KITCHEN, STREET], 'sha-C', { seq: 1 }));
    expect(await sendFdxChanges(['e1#0'])).toMatchObject({ ok: false, refusal: 'base-changed', message: OUTGOING_REASON.dirty });
    expect(sendFdx).not.toHaveBeenCalled();
  });

  it('dry run (previewFdxSend): a cena recusada pelo shell fica parada com o motivo, também depois de recalcular', async () => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue({ ok: false, refusal: 'scenes', scenes: [{ key: 'e1#0', ok: false, refusal: 'mixed-formatting' }] });
    const res = await previewFdxSend(['e1#0']);
    expect(res.refusal).toBe('scenes');
    expect((sendFdx as jest.Mock).mock.calls[0][0]).toMatchObject({ dryRun: true, baseSha256: 'sha-A', scenes: [expect.objectContaining({ key: 'e1#0' })] });
    expect(getFdxOutgoing()).toMatchObject({ ready: 0, blocked: 1, scenes: [{ key: 'e1#0', status: 'blocked', reason: OUTGOING_REASON.mixedFormatting }] });
    await refreshFdxOutgoing();
    expect(getFdxOutgoing()?.scenes[0]).toMatchObject({ status: 'blocked', reason: OUTGOING_REASON.mixedFormatting });
    expect(await sendFdxChanges(['e1#0'])).toMatchObject({ ok: false, refusal: 'base-changed' }); // não está mais pronta
  });
});

describe('guardas de envio', () => {
  const sendThenFdSaves = async (fileScene: FdxScene, opts?: { confirmedClosed?: boolean }): Promise<void> => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk());
    expect((await sendFdxChanges(['e1#0'], opts)).ok).toBe(true);
    setFdxAuto(false);
    changedHandler()(payload([fileScene, STREET], 'sha-C', { seq: 2 })); // o Final Draft salvou
    await syncFdxNow();
  };

  it('o Final Draft salva a cópia de ANTES por cima do envio: conflito "reverted", nada gravado aqui', async () => {
    await sendThenFdSaves(KITCHEN);
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().conflicts.e1).toMatchObject({ kind: 'reverted', fileHash: hashOf('e1', KITCHEN), baseHash: hashOf('e1', KITCHEN_SENT) });
    expect(getFdxSyncSnapshot().conflicts).toEqual([expect.objectContaining({ eventId: 'e1', kind: 'reverted' })]);
    expect(getFdxSyncSnapshot().lastSend?.canUndo).toBe(false); // uma leitura de fora mudou o arquivo
    await tick();
    expect(getFdxOutgoing()?.scenes[0]).toMatchObject({ status: 'conflict', reason: OUTGOING_REASON.reverted });
  });

  it('"Keep mine" no conflito da guarda: a guarda sai e o texto daqui volta a ser mudança a mandar', async () => {
    await sendThenFdSaves(KITCHEN);
    await resolveFdxConflict('e1', 'mine');
    const st = persisted();
    expect(st.sentGuards).toBeUndefined();
    expect(st.conflicts).toBeUndefined();
    expect(st.events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
    await tick();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready']]);
  });

  it('outra coisa salva sem a sonda ter conferido (confirmedClosed): conflito "both"', async () => {
    await sendThenFdSaves(KITCHEN_OTHER, { confirmedClosed: true });
    expect((sendFdx as jest.Mock).mock.calls[0][0].confirmedClosed).toBe(true);
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().conflicts.e1).toMatchObject({ kind: 'both' });
  });

  it('outra coisa salva com a sonda tendo conferido (verifiedClosed): a guarda sai e vale a 3 vias normal', async () => {
    await sendThenFdSaves(KITCHEN_OTHER);
    expect(persisted().sentGuards).toBeUndefined();
    expect(persisted().conflicts).toBeUndefined();
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e1', html: expect.stringContaining('Ana cooks pasta.') }), 't');
  });

  it('o Final Draft salva COM o texto enviado: a guarda sai, sem conflito', async () => {
    await sendThenFdSaves(KITCHEN_SENT);
    expect(persisted().sentGuards).toBeUndefined();
    expect(persisted().conflicts).toBeUndefined();
    expect(saveSceneText).not.toHaveBeenCalled();
  });
});

describe('Undo do envio e Backups…', () => {
  it('Undo: confere os bytes pela sonda, restaura a cópia "before" e o eco devolve a base SEM mexer no texto daqui', async () => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk());
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    (probeFdx as jest.Mock).mockResolvedValue({ exists: true, openElsewhere: false, detectable: true, readOnly: false, sha256: 'sha-B' });
    let echoAtCall: any;
    (shellRestore as jest.Mock).mockImplementation(async () => {
      echoAtCall = persisted().expectedEcho;
      return { ok: true, scenes: [], sha256Before: 'sha-B', sha256After: 'sha-A', payload: payload([KITCHEN, STREET], 'sha-A', { seq: 2, origin: 'self' }) };
    });
    const res = await undoLastFdxSend();
    expect(res.ok).toBe(true);
    expect(shellRestore).toHaveBeenCalledWith({ path: PATH, backupPath: BEFORE.path, expectSha256: 'sha-B' });
    expect(echoAtCall).toMatchObject({ kind: 'restore', baseSha256: 'sha-B', sha256After: 'sha-A' });
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(enqueueExtractionJob).not.toHaveBeenCalled();
    const st = persisted();
    expect(st.events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
    expect(st.sentGuards).toBeUndefined();
    expect(st.lastSend).toBeUndefined();
    expect(st.expectedEcho).toBeUndefined();
    await tick();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready']]); // o texto daqui volta a ser mudança
  });

  it('Undo com o arquivo já mudado (a sonda vê outros bytes): recusa, sem restaurar', async () => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk());
    await sendFdxChanges(['e1#0']);
    (probeFdx as jest.Mock).mockResolvedValue({ exists: true, openElsewhere: false, detectable: true, readOnly: false, sha256: 'sha-Z' });
    expect(await undoLastFdxSend()).toMatchObject({ ok: false, refusal: 'base-changed' });
    expect(shellRestore).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().lastSend?.canUndo).toBe(false);
  });

  it('Backups…: restaurar uma cópia mais velha muda a base dos cards afetados, nunca as páginas daqui', async () => {
    await start();
    const OLD_STREET = fscene('2', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana walks.', 'p4')]);
    const entry: FdxBackupEntry = { kind: 'original', at: '2026-12-15T14:02:00.000Z', sha256: 'sha-O', size: 90, path: 'U:/cowork/pilot/original.fdx' };
    (shellRestore as jest.Mock).mockResolvedValue({
      ok: true, scenes: [], sha256Before: 'sha-A', sha256After: 'sha-O', payload: payload([KITCHEN, OLD_STREET], 'sha-O', { seq: 1, origin: 'self' }),
    });
    const res = await restoreFdxBackup(entry, { confirmedClosed: true });
    expect(res.ok).toBe(true);
    expect(shellRestore).toHaveBeenCalledWith({ path: PATH, backupPath: entry.path, expectSha256: 'sha-A', confirmedClosed: true });
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().events.e2.savedHash).toBe(hashOf('e2', OLD_STREET));
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
    await tick();
    expect(getFdxOutgoing()?.scenes.map((s) => s.key)).toEqual(['e1#0', 'e2#0']); // a cena 2 daqui agora difere do arquivo
  });

  it('as cópias, a sonda e o "mostrar na pasta" passam pelo shell com o arquivo do cowork', async () => {
    await start();
    (shellListFdxBackups as jest.Mock).mockResolvedValue([BEFORE]);
    (probeFdx as jest.Mock).mockResolvedValue({ exists: true, openElsewhere: true, detectable: true, readOnly: false });
    (shellReveal as jest.Mock).mockResolvedValue(true);
    expect(await listFdxBackups()).toEqual([BEFORE]);
    expect(shellListFdxBackups).toHaveBeenCalledWith(PATH);
    expect(await probeFdxFile()).toMatchObject({ openElsewhere: true });
    expect(probeFdx).toHaveBeenCalledWith(PATH);
    expect(await revealFdxFile(BEFORE.path)).toBe(true);
  });
});

describe('o eco depois de o app cair entre a escrita e a resposta', () => {
  const echoSeed = (): void => seed({
    expectedEcho: {
      kind: 'send', baseSha256: 'sha-A', at: '2026-12-18T12:00:00.000Z',
      cards: { e1: { beforeHash: hashOf('e1', KITCHEN), sentHash: hashOf('e1', KITCHEN_SENT) } },
    },
  });

  it('reabrir com o arquivo já gravado: o eco é reconhecido pelo conteúdo, sem gravar aqui', async () => {
    echoSeed();
    appPages(EDITED_HERE());
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN_SENT, STREET], 'sha-B'));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(getFdxSyncSnapshot().conflicts).toEqual([]);
    const st = persisted();
    expect(st.events.e1.savedHash).toBe(hashOf('e1', KITCHEN_SENT));
    expect(st.expectedEcho).toBeUndefined();
  });

  it('reabrir com os bytes de antes: a escrita não aconteceu, o eco sai e a lista segue com a mudança', async () => {
    echoSeed();
    appPages(EDITED_HERE());
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(persisted().expectedEcho).toBeUndefined();
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
    expect(getFdxOutgoing()?.ready).toBe(1);
  });
});

// ---- Revisão da fase 1 -------------------------------------------------------

/** A cena 1 com uma edição feita no Final Draft. */
const KITCHEN_FD = fscene('1', 'INT. KITCHEN - DAY', 'h1', [p('description', 'Ana cooks pasta (written in Final Draft).', 'p1'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ready.', 'p3')]);

describe('a lista de saída nunca desfaz um save do Final Draft que o board ainda não tem (base ≠ arquivo)', () => {
  /** O Final Draft salva a cena 1 e a rodada conclui SEM trazer o texto ao card. */
  const fdSavesAndRoundHolds = async (failure: 'save' | 'read', appHere: FdxScene = KITCHEN): Promise<void> => {
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    if (appHere !== KITCHEN) appPages({ e1: editorHtml('e1', appHere), e2: editorHtml('e2', STREET) });
    if (failure === 'save') (saveSceneText as jest.Mock).mockRejectedValueOnce(new Error('500'));
    else (listSceneTexts as jest.Mock).mockRejectedValueOnce(new Error('timeout'));
    changedHandler()(payload([KITCHEN_FD, STREET], 'sha-C', { seq: 1 }));
    await syncFdxNow();
    await tick();
  };

  it('o save do texto do arquivo no card falhou: a cena fica parada ("Sync now first") e o envio recusa sem chamar o shell', async () => {
    await fdSavesAndRoundHolds('save');
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN)); // o board não pegou a edição do Final Draft
    const out = getFdxOutgoing();
    expect(out?.scenes.map((s) => [s.key, s.status, s.reason])).toEqual([['e1#0', 'blocked', OUTGOING_REASON.sceneChanged]]);
    expect(out?.ready).toBe(0);
    expect(getFdxSyncSnapshot().outgoing).toMatchObject({ ready: 0, blocked: 1, needsSync: true });
    expect(await sendFdxChanges(['e1#0'])).toMatchObject({ ok: false });
    expect(sendFdx).not.toHaveBeenCalled();
  });

  it('a rodada não leu as páginas daqui (card segurado): parada, não pronta', async () => {
    await fdSavesAndRoundHolds('read');
    expect(getFdxSyncSnapshot().lastRun?.held).toBe(1);
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'blocked']]);
  });

  it('editado dos dois lados e o card segurado: parada (nunca "pronta" por cima do Final Draft)', async () => {
    await fdSavesAndRoundHolds('read', KITCHEN_SENT);
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'blocked']]);
    expect(getFdxOutgoing()?.ready).toBe(0);
  });
});

describe('as guardas de envio só saem com a prova de que o Final Draft releu o arquivo', () => {
  it('trocar de story e voltar (watch novo, sem a marca self): a guarda fica; a cópia velha do Final Draft vira "reverted"', async () => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk());
    expect((await sendFdxChanges(['e1#0'], { confirmedClosed: true })).ok).toBe(true);
    expect(persisted().sentGuards.e1).toMatchObject({ sha256After: 'sha-B' });
    setFdxAuto(false);
    bindFdxSync('s2', AUTH);
    await tick();
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN_SENT, STREET], 'sha-B', { watchId: 2, seq: 0 }));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().active).toBe(true);
    expect(persisted().sentGuards?.e1).toBeTruthy(); // a releitura com os bytes do envio não prova nada
    changedHandler()(payload([KITCHEN, STREET], 'sha-A2', { watchId: 2, seq: 1 })); // o Final Draft salva a cópia velha
    await syncFdxNow();
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().conflicts.e1.kind).toBe('reverted');
    expect(listFdxJournal('s1')).toEqual([]);
  });
});

describe('o eco é só a rodada do eco', () => {
  it('depois de um envio, o Sync now volta a mandar cenas novas para a IA (a leitura gravada pelo app não é "self" para sempre)', async () => {
    const ROOF = fscene('3', 'INT. ROOF - DAY', 'h3', [p('description', 'Wind.', 'p5')]);
    const realNow = Date.now();
    seed({
      pending: {
        braindumpId: 'fdx_1_abcdef', enqueuedAt: new Date(realNow - 5 * 60 * 1000).toISOString(), prose: 'INT. ROOF - DAY\nWind.',
        scenes: [{ number: '3', heading: 'INT. ROOF - DAY', headingNorm: normHeading('INT. ROOF - DAY'), offset: 0, bodyHash: 'x' }],
      },
    });
    appPages(EDITED_HERE());
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET, ROOF], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk([KITCHEN_SENT, STREET, ROOF]));
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    expect(enqueueExtractionJob).not.toHaveBeenCalled(); // o eco nunca minta
    const spy = jest.spyOn(Date, 'now').mockReturnValue(realNow + 2 * 60 * 1000); // o job estoura o tempo
    try {
      await syncFdxNow();
    } finally {
      spy.mockRestore();
    }
    expect(enqueueExtractionJob).toHaveBeenCalledTimes(1);
    expect((enqueueExtractionJob as jest.Mock).mock.calls[0][0].prose).toContain('INT. ROOF - DAY');
  });
});

describe('Backups…: restaurar re-casa as cenas pelos ids de linha do Final Draft', () => {
  it('a cópia de antes de um envio que mudou heading E corpo: a cena fica no card (sem "missing", sem card novo, a base anda)', async () => {
    seed();
    const BOTH = fscene('1', 'INT. KITCHEN - NIGHT', 'h1', [p('description', 'Ana cooks. Burns it.', 'p1'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ready.', 'p3')]);
    appPages({ e1: editorHtml('e1', BOTH), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk([BOTH, STREET]));
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    setFdxAuto(false);
    changedHandler()(payload([BOTH, STREET], 'sha-B2', { seq: 2 })); // o Final Draft reabre e salva: o Undo sai
    await syncFdxNow();
    expect(getFdxSyncSnapshot().lastSend?.canUndo).toBe(false);
    (shellRestore as jest.Mock).mockResolvedValue({
      ok: true, scenes: [], sha256Before: 'sha-B2', sha256After: 'sha-A', payload: payload([KITCHEN, STREET], 'sha-A', { seq: 3, origin: 'self' }),
    });
    expect((await restoreFdxBackup(BEFORE, { confirmedClosed: true })).ok).toBe(true);
    expect(getFdxSyncSnapshot().missing).toEqual([]);
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN)); // a base é o texto restaurado
    expect(saveSceneText).not.toHaveBeenCalled(); // o texto daqui fica
    changedHandler()(payload([KITCHEN, STREET], 'sha-A3', { seq: 4 }));
    await syncFdxNow();
    await tick();
    expect(enqueueExtractionJob).not.toHaveBeenCalled();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready']]); // o texto daqui volta a ser mudança a mandar
  });
});

describe('envio em voo e o mapa trocado no meio', () => {
  it('Undo do arquivo errado durante a escrita: o envio não grava o mapa desfeito por cima do restaurado', async () => {
    localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
      v: 2, auto: true, filePath: 'C:/scripts/old.fdx', fileName: 'old.fdx', connected: true,
      scenes: { r1: rec('r1', 'e1', KITCHEN, 0), r2: rec('r2', 'e2', STREET, 1) },
      events: {
        e1: { savedHash: hashOf('e1', KITCHEN), extractedHash: hashOf('e1', KITCHEN) },
        e2: { savedHash: hashOf('e2', STREET), extractedHash: hashOf('e2', STREET) },
      },
    }));
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(null); // old.fdx sumiu
    bindFdxSync('s1', AUTH);
    await tick();
    (openFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    expect(await chooseFdxCandidate()).toBeTruthy();
    expect(await confirmFdxCandidate()).toBe(true);
    await tick();
    appPages(EDITED_HERE());
    await refreshFdxOutgoing();
    expect(getFdxOutgoing()?.ready).toBe(1);
    let resolveSend: (v: FdxSendResult) => void = () => undefined;
    (sendFdx as jest.Mock).mockImplementation(() => new Promise((r) => { resolveSend = r; }));
    const sending = sendFdxChanges(['e1#0']);
    await tick();
    expect(sendFdx).toHaveBeenCalled();
    await undoFdxResync(); // "Wrong file? Undo" enquanto o shell grava
    expect(persisted().filePath).toBe('C:/scripts/old.fdx');
    resolveSend({ ok: true, scenes: [{ key: 'e1#0', ok: true }], sha256Before: 'sha-A', sha256After: 'sha-B', sendId: 'send-1' });
    await sending;
    await tick();
    expect(persisted()).toMatchObject({ filePath: 'C:/scripts/old.fdx' });
    expect(persisted().lastSend).toBeUndefined();
    expect(persisted().sentGuards).toBeUndefined();
  });

  it('trocar de story e voltar durante a escrita: o último envio e as guardas vão para o mapa relido', async () => {
    await start();
    let resolveSend: (v: FdxSendResult) => void = () => undefined;
    (sendFdx as jest.Mock).mockImplementation(() => new Promise((r) => { resolveSend = r; }));
    const sending = sendFdxChanges(['e1#0'], { confirmedClosed: true });
    await tick();
    bindFdxSync('s2', AUTH);
    await tick();
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN_SENT, STREET], 'sha-B', { watchId: 2, seq: 0 }));
    bindFdxSync('s1', AUTH);
    await tick();
    resolveSend({ ok: true, scenes: [{ key: 'e1#0', ok: true }], sha256Before: 'sha-A', sha256After: 'sha-B', sendId: 'send-1' });
    await sending;
    await tick();
    await tick();
    expect(persisted().lastSend).toMatchObject({ sendId: 'send-1', sha256After: 'sha-B' });
    expect(persisted().sentGuards.e1).toMatchObject({ sendId: 'send-1', verifiedClosed: false });
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN_SENT));
    expect(getFdxSyncSnapshot().lastSend).toMatchObject({ sendId: 'send-1' });
  });
});

describe('o editor de roteiro e as páginas que o motor escreve', () => {
  it('editor com texto ainda sem gravar: a rodada segura o card; o editor grava e a rodada seguinte vê o conflito', async () => {
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    setFdxScriptPending('s1', true); // o roteirista está digitando na cena 1
    changedHandler()(payload([KITCHEN_FD, STREET], 'sha-C', { seq: 1 }));
    await syncFdxNow();
    expect(saveSceneText).not.toHaveBeenCalled(); // nada por cima do que ele digita
    expect(getFdxSyncSnapshot().lastRun?.held).toBe(1);
    appPages({ e1: editorHtml('e1', KITCHEN_SENT), e2: editorHtml('e2', STREET) }); // o save do editor chegou
    setFdxScriptPending('s1', false);
    await tick();
    await tick();
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().conflicts.e1).toMatchObject({ fileHash: hashOf('e1', KITCHEN_FD), baseHash: hashOf('e1', KITCHEN) });
  });

  it('Sync now (de qualquer botão) pede antes que o editor grave o que segura: um save que falhou não segura a rodada para sempre', async () => {
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    const page = { flush: jest.fn(async () => { setFdxScriptPending('s1', false, page); }) };
    setFdxScriptPending('s1', true, page); // o save do editor falhou
    changedHandler()(payload([KITCHEN_FD, STREET], 'sha-C', { seq: 1 }));
    await syncFdxNow();
    await tick();
    expect(page.flush).toHaveBeenCalledTimes(1);
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e1' }), 't'); // o texto do Final Draft entrou
    expect(getFdxSyncSnapshot().lastRun?.held).toBeUndefined();
    // o save falhando de novo: a rodada roda mesmo assim (e segura)
    const broken = { flush: jest.fn(async () => { throw new Error('offline'); }) };
    setFdxScriptPending('s1', true, broken);
    changedHandler()(payload([KITCHEN_OTHER, STREET], 'sha-D', { seq: 2 }));
    await syncFdxNow();
    expect(broken.flush).toHaveBeenCalledTimes(1);
    expect(getFdxSyncSnapshot().lastRun?.held).toBe(1);
  });

  it('o save do editor demora e o roteirista abre outra story: o Sync now pedido na primeira não roda na segunda', async () => {
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', STREET) });
    const OTHER = 'C:/scripts/other.fdx';
    localStorage.setItem(storeKeyFor('s2'), JSON.stringify({
      v: 2, auto: false, filePath: OTHER, fileName: 'other.fdx', connected: true,
      scenes: { r1: rec('r1', 'e1', KITCHEN, 0) }, events: { e1: { savedHash: hashOf('e1', KITCHEN), extractedHash: hashOf('e1', KITCHEN) } },
    }));
    (watchFdx as jest.Mock).mockImplementation(async (pth: string) => (pth === OTHER
      ? payload([KITCHEN], 'sha-X', { path: OTHER, fileName: 'other.fdx', watchId: 2 })
      : payload([KITCHEN, STREET], 'sha-A')));
    bindFdxSync('s1', AUTH);
    await tick();
    let saved: () => void = () => undefined;
    setFdxScriptPending('s1', true, { flush: () => new Promise<void>((r) => { saved = r; }) });
    const asked = syncFdxNow();
    bindFdxSync('s2', AUTH);
    await tick();
    expect(getFdxSyncSnapshot()).toMatchObject({ storyId: 's2', active: true, auto: false });
    changedHandler()(payload([KITCHEN_FD], 'sha-Y', { path: OTHER, fileName: 'other.fdx', watchId: 2, seq: 1 }));
    expect(getFdxSyncSnapshot().dirty).toBe(true);
    saved();
    await asked;
    await tick();
    expect(getFdxSyncSnapshot().dirty).toBe(true); // com auto desligado, só o Sync now DESTA story
    expect(saveSceneText).not.toHaveBeenCalled();
  });

  it('duas páginas da mesma story: a que saiu e ainda grava não solta a espera da que está aberta (e vice-versa)', async () => {
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    const gone = {};
    const open = {};
    setFdxScriptPending('s1', true, gone);
    setFdxScriptPending('s1', false, open); // a página nova abre, sem nada a gravar
    changedHandler()(payload([KITCHEN_FD, STREET], 'sha-C', { seq: 1 }));
    await syncFdxNow();
    expect(saveSceneText).not.toHaveBeenCalled(); // o último save da que saiu ainda está a caminho
    setFdxScriptPending('s1', true, open); // e o roteirista digita na nova
    setFdxScriptPending('s1', false, gone); // o da que saiu chegou
    await tick();
    expect(saveSceneText).not.toHaveBeenCalled();
    setFdxScriptPending('s1', false, open);
    await tick();
    await tick();
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e1' }), 't');
  });

  it('o editor gravou uma região de antes da escrita do motor: a base volta à do editor e vira conflito (nada some)', async () => {
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    const builtAt = Date.now();
    await tick();
    changedHandler()(payload([KITCHEN_FD, STREET], 'sha-C', { seq: 1 }));
    await syncFdxNow();
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e1' }), 't'); // o texto do Final Draft
    expect(fdxCoworkWroteSince('s1', 'e1', builtAt)).toBe(true);
    expect(fdxCoworkWroteSince('s1', 'e2', builtAt)).toBe(false);
    expect(fdxCoworkWroteSince('s1', 'e1', Date.now() + 1000)).toBe(false);
    // o editor (região de antes) grava o texto velho + o que foi digitado por cima
    appPages({ e1: editorHtml('e1', KITCHEN_SENT), e2: editorHtml('e2', STREET) });
    (saveSceneText as jest.Mock).mockClear();
    await rebaseFdxCardToScript('s1', 'e1', editorHtml('e1', KITCHEN));
    await tick();
    await tick();
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().conflicts.e1).toMatchObject({ baseHash: hashOf('e1', KITCHEN), fileHash: hashOf('e1', KITCHEN_FD) });
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'conflict']]);
  });
});

describe('textos da lista de saída', () => {
  it('a recusa "notes" do shell vira o motivo para o roteirista', () => {
    expect(sceneRefusalReason('notes')).toBe(OUTGOING_REASON.notes);
    expect(OUTGOING_REASON.notes).toMatch(/notes/);
  });

  it('cenas que o envio não cobre (nova aqui, esvaziada aqui, no Trash) contam à parte: a faixa não diz que bate', async () => {
    seed();
    (listProjectEntities as jest.Mock).mockResolvedValue({
      entities: [
        { id: 'e1', type: 'event', working_title: 'Kitchen' }, { id: 'e2', type: 'event', working_title: 'Street' },
        { id: 'e3', type: 'event', working_title: 'Roof' },
      ],
    });
    appPages({ e1: editorHtml('e1', KITCHEN), e2: '', e3: '<p data-line-type="scene">INT. ROOF - DAY</p><p data-line-type="description">New here.</p>' });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    await refreshFdxOutgoing();
    expect(getFdxOutgoing()).toMatchObject({ ready: 0, scenes: [], unsent: 2 });
    expect(getFdxSyncSnapshot().outgoing).toMatchObject({ ready: 0, unsent: 2 });
  });
});

// ---- Revisão 2 da fase 1 -------------------------------------------------------

/** A cena 2 com o texto que um 2º envio grava. */
const STREET_SENT = fscene('2', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana runs fast.', 'p4')]);
/** A cena 2 editada aqui. */
const STREET_APP = fscene('2', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana runs home (typed here).', 'p4')]);
/** A cena 2 com uma edição feita no Final Draft. */
const STREET_FD = fscene('2', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana runs to the car (written in FD).', 'p4')]);

/** As páginas daqui como o servidor as tem: o save do motor muda o que a leitura seguinte vê. */
const livePages = (pages: Record<string, string>, failSave?: (eventId: string) => boolean): Record<string, string> => {
  const stamp = (html: string): string => `v-${html.length}`;
  (listSceneTexts as jest.Mock).mockImplementation(async () => ({
    projectId: 's1', sceneTexts: Object.entries(pages).map(([eventId, html]) => ({ eventId, html, updatedAt: stamp(html) })),
  }));
  (getSceneText as jest.Mock).mockImplementation(async ({ eventId }: { eventId: string }) => (
    pages[eventId] !== undefined ? { kind: 'saved', html: pages[eventId], updatedAt: stamp(pages[eventId]) } : { kind: 'empty' }
  ));
  (saveSceneText as jest.Mock).mockImplementation(async ({ eventId, html }: { eventId: string; html: string }) => {
    if (failSave?.(eventId)) throw new Error('500');
    pages[eventId] = html;
  });
  return pages;
};
const undoOk = (scenes: FdxScene[], sha: string, seq: number): void => {
  (probeFdx as jest.Mock).mockResolvedValue({ exists: true, openElsewhere: false, detectable: true, readOnly: false, sha256: 'sha-B' });
  (shellRestore as jest.Mock).mockResolvedValue({
    ok: true, scenes: [], sha256Before: 'sha-B', sha256After: sha, payload: payload(scenes, sha, { seq, origin: 'self' }),
  });
};

describe('envio que o shell desfez (verify-failed): a releitura dos bytes que voltaram atrás nunca troca o texto daqui', () => {
  /** O watcher leu os bytes do envio (marcados 'self') antes de o shell pôr os de antes de volta. */
  const verifyFailsAfterASelfRead = (): void => {
    (sendFdx as jest.Mock).mockImplementation(async () => {
      changedHandler()(payload([KITCHEN_SENT, STREET], 'sha-B', { seq: 1, origin: 'self' }));
      return {
        ok: false, refusal: 'verify-failed', message: 'pilot.fdx didn\'t read back as written, so it was put back as it was.',
        scenes: [{ key: 'e1#0', ok: true }], sha256Before: 'sha-A', sendId: 'send-1', backups: { before: BEFORE },
      };
    });
  };

  it('auto ligado: a leitura do meio não move a base; os bytes de antes, de volta, não aplicam o texto velho', async () => {
    await start();
    verifyFailsAfterASelfRead();
    expect(await sendFdxChanges(['e1#0'])).toMatchObject({ ok: false, refusal: 'verify-failed' });
    await tick();
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
    changedHandler()(payload([KITCHEN, STREET], 'sha-A', { seq: 2 })); // os bytes de antes, de volta
    await new Promise((r) => setTimeout(r, AUTO_DEBOUNCE_MS + 300));
    await tick();
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(listFdxJournal('s1')).toEqual([]);
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
    expect(getFdxSyncSnapshot().dirty).toBe(false);
    await tick();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready']]); // o texto daqui segue a mandar
  });

  it('auto desligado: Sync now antes e depois de os bytes de antes voltarem não troca o texto daqui', async () => {
    await start();
    setFdxAuto(false);
    verifyFailsAfterASelfRead();
    expect(await sendFdxChanges(['e1#0'])).toMatchObject({ ok: false, refusal: 'verify-failed' });
    await tick();
    await syncFdxNow(); // a leitura de agora ainda é a dos bytes desfeitos
    changedHandler()(payload([KITCHEN, STREET], 'sha-A', { seq: 2 }));
    await syncFdxNow();
    await tick();
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
  });
});

describe('envio gravado que o shell não conseguiu reler (unverified): a próxima leitura diz, nada fica parado', () => {
  const unverified = (sha = 'sha-B'): FdxSendResult => ({
    ok: false, refusal: 'verify-failed', unverified: true, message: 'pilot.fdx was written, but another program is holding it.',
    scenes: [{ key: 'e1#0', ok: true }], sha256Before: 'sha-A', sha256After: sha, sendId: 'send-1', backups: { before: BEFORE },
  });
  /** O watcher não conseguiu ler: o arquivo está preso. */
  const lockedRead = (seq: number): FdxPayload => ({ ...payload([], 'x', { seq }), ok: false, meta: undefined, error: 'read failed: EBUSY: resource busy or locked' });

  it('a leitura que sai depois tem o texto enviado: conta como o eco do envio (base, guarda, Undo), sem Sync now', async () => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue(unverified());
    expect(await sendFdxChanges(['e1#0'])).toMatchObject({ ok: false, refusal: 'verify-failed', unverified: true });
    changedHandler()(lockedRead(1));
    await tick();
    expect(getFdxSyncSnapshot().lastSend?.canUndo ?? false).toBe(false); // ainda não se leu o que ficou
    changedHandler()(payload([KITCHEN_SENT, STREET], 'sha-B', { seq: 2, origin: 'self' }));
    await tick();
    await tick();
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN_SENT));
    expect(persisted().sentGuards.e1).toMatchObject({ sendId: 'send-1', sha256After: 'sha-B' });
    expect(persisted().expectedEcho).toBeUndefined();
    expect(getFdxSyncSnapshot()).toMatchObject({ dirty: false, lastSend: { sendId: 'send-1', canUndo: true } });
    expect(getFdxOutgoing()?.scenes).toEqual([]);
    expect(saveSceneText).not.toHaveBeenCalled();
    // o Final Draft com a cópia velha aberta salva por cima: conflito, o texto enviado não some
    changedHandler()(payload([KITCHEN, STREET], 'sha-C', { seq: 3 }));
    await syncFdxNow();
    await tick();
    expect(persisted().conflicts.e1).toMatchObject({ kind: 'reverted' });
    expect(saveSceneText).not.toHaveBeenCalled();
  });

  it('a leitura que sai depois tem os bytes de ANTES (o arquivo não ficou com o envio): a mudança segue a mandar, sem "Sent"', async () => {
    await start();
    setFdxAuto(false); // sem o debounce do auto a lista não fica à espera dele
    (sendFdx as jest.Mock).mockResolvedValue(unverified());
    await sendFdxChanges(['e1#0']);
    changedHandler()(payload([KITCHEN, STREET], 'sha-A', { seq: 1 }));
    await syncFdxNow();
    await tick();
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
    expect(persisted().expectedEcho).toBeUndefined();
    expect(getFdxSyncSnapshot().lastSend).toBeUndefined();
    await refreshFdxOutgoing();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready']]);
    expect(saveSceneText).not.toHaveBeenCalled();
  });

  it('uma restauração gravada e não relida: a leitura que sai depois é o eco dela, e o texto daqui fica', async () => {
    await start();
    const OLD: FdxBackupEntry = { kind: 'original', at: '2026-12-15T14:02:00.000Z', sha256: 'sha-O', size: 90, path: 'U:/cowork/pilot/original.fdx' };
    (shellRestore as jest.Mock).mockResolvedValue({
      ok: false, refusal: 'verify-failed', unverified: true, message: 'x', scenes: [], sha256Before: 'sha-A', sha256After: 'sha-O',
    });
    expect((await restoreFdxBackup(OLD)).ok).toBe(false);
    changedHandler()(payload([KITCHEN_OTHER, STREET], 'sha-O', { seq: 1, origin: 'self' }));
    await tick();
    await tick();
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN_OTHER));
    expect(getFdxSyncSnapshot().dirty).toBe(false);
    expect(saveSceneText).not.toHaveBeenCalled();
  });
});

describe('a guarda de um envio sobrevive aos bytes de um envio seguinte', () => {
  /** Envia a cena 1 (sha-B) e depois a cena 2 (sha-C), sem a sonda conferir (confirmedClosed). */
  const twoSends = async (): Promise<void> => {
    await start();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk());
    expect((await sendFdxChanges(['e1#0'], { confirmedClosed: true })).ok).toBe(true);
    appPages({ e1: editorHtml('e1', KITCHEN_SENT), e2: editorHtml('e2', STREET_SENT) });
    await refreshFdxOutgoing();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e2#0', 'ready']]);
    (sendFdx as jest.Mock).mockResolvedValue({
      ok: true, scenes: [{ key: 'e2#0', ok: true }], sha256Before: 'sha-B', sha256After: 'sha-C', sendId: 'send-2',
      backups: { before: { ...BEFORE, sha256: 'sha-B', sendId: 'send-2', path: 'U:/cowork/pilot/before-2.fdx' } },
      payload: payload([KITCHEN_SENT, STREET_SENT], 'sha-C', { seq: 2, origin: 'self' }),
    });
    expect((await sendFdxChanges(['e2#0'], { confirmedClosed: true })).ok).toBe(true);
    setFdxAuto(false);
  };
  /** O Final Draft salva a cópia que tinha aberta desde ANTES dos dois envios. */
  const staleFdSave = async (watchId: number, seq: number): Promise<void> => {
    changedHandler()(payload([KITCHEN, STREET], 'sha-D', { watchId, seq }));
    await syncFdxNow();
    await tick();
  };
  const expectBothReverted = (): void => {
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(persisted().conflicts).toMatchObject({ e1: { kind: 'reverted' }, e2: { kind: 'reverted' } });
    expect(listFdxJournal('s1')).toEqual([]);
  };

  it('trocar de story e voltar (a releitura tem os bytes do 2º envio): as duas guardas ficam', async () => {
    await twoSends();
    bindFdxSync('s2', AUTH);
    await tick();
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN_SENT, STREET_SENT], 'sha-C', { watchId: 2, seq: 0 }));
    bindFdxSync('s1', AUTH);
    await tick();
    await tick();
    expect(getFdxSyncSnapshot().active).toBe(true);
    expect(Object.keys(persisted().sentGuards ?? {}).sort()).toEqual(['e1', 'e2']);
    await staleFdSave(2, 1);
    expectBothReverted();
  });

  it('Sync now logo depois do 2º envio: as duas guardas ficam', async () => {
    await twoSends();
    await syncFdxNow();
    expect(Object.keys(persisted().sentGuards ?? {}).sort()).toEqual(['e1', 'e2']);
    await staleFdSave(1, 3);
    expectBothReverted();
  });
});

describe('Undo/Backups…: o eco só mexe nos cards que a cópia restaurada mudou', () => {
  it('um conflito de outro card (mudou aqui E no Final Draft) sobrevive ao Undo', async () => {
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN_SENT), e2: editorHtml('e2', STREET_APP) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    changedHandler()(payload([KITCHEN, STREET_FD], 'sha-A2', { seq: 1 }));
    await syncFdxNow();
    await tick();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready'], ['e2#0', 'conflict']]);
    (sendFdx as jest.Mock).mockResolvedValue({
      ...sentOk([KITCHEN_SENT, STREET_FD], 'sha-B'), sha256Before: 'sha-A2', payload: payload([KITCHEN_SENT, STREET_FD], 'sha-B', { seq: 2, origin: 'self' }),
    });
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    undoOk([KITCHEN, STREET_FD], 'sha-A2', 3);
    expect((await undoLastFdxSend()).ok).toBe(true);
    await tick();
    expect(persisted().conflicts?.e2).toMatchObject({ fileHash: hashOf('e2', STREET_FD), baseHash: hashOf('e2', STREET) });
    expect(persisted().events.e2.savedHash).toBe(hashOf('e2', STREET));
    expect(persisted().events.e1.savedHash).toBe(hashOf('e1', KITCHEN));
    expect(saveSceneText).not.toHaveBeenCalled();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready'], ['e2#0', 'conflict']]);
  });

  it('um card atrás do arquivo (o save do texto do Final Draft falhou) não vira mudança pronta com o texto velho', async () => {
    seed();
    let failE2 = true;
    const pages = livePages({ e1: editorHtml('e1', KITCHEN_SENT), e2: editorHtml('e2', STREET) }, (id) => id === 'e2' && failE2);
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    changedHandler()(payload([KITCHEN, STREET_FD], 'sha-A2', { seq: 1 }));
    await syncFdxNow();
    await tick();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready'], ['e2#0', 'blocked']]);
    (sendFdx as jest.Mock).mockResolvedValue({
      ...sentOk([KITCHEN_SENT, STREET_FD], 'sha-B'), sha256Before: 'sha-A2', payload: payload([KITCHEN_SENT, STREET_FD], 'sha-B', { seq: 2, origin: 'self' }),
    });
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    expect(persisted().events.e2.savedHash).toBe(hashOf('e2', STREET)); // ainda atrás (o save segue falhando)
    failE2 = false;
    (saveSceneText as jest.Mock).mockClear();
    undoOk([KITCHEN, STREET_FD], 'sha-A2', 3);
    expect((await undoLastFdxSend()).ok).toBe(true);
    await tick();
    // o card atrás recebe o texto do Final Draft (a mesma 3 vias de sempre), nunca uma base sem páginas
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e2', html: expect.stringContaining('written in FD') }), 't');
    expect(pages.e2).toContain('written in FD');
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e1#0', 'ready']]);
  });

  it('um card adotado de um job de IA que pousa no eco do Undo recebe as páginas do arquivo', async () => {
    const ROOF = fscene('3', 'INT. ROOF - DAY', 'h3', [p('description', 'Wind.', 'p5')]);
    seed({
      pending: {
        braindumpId: 'fdx_1_abcdef', enqueuedAt: new Date().toISOString(), prose: 'INT. ROOF - DAY\nWind.',
        scenes: [{ number: '3', heading: 'INT. ROOF - DAY', headingNorm: normHeading('INT. ROOF - DAY'), offset: 0, bodyHash: 'x' }],
      },
    });
    appPages(EDITED_HERE());
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET, ROOF], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxSyncSnapshot().pending).toBeTruthy();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk([KITCHEN_SENT, STREET, ROOF]));
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    (listProjectEntities as jest.Mock).mockResolvedValue({
      entities: [
        { id: 'e1', type: 'event', working_title: 'Kitchen' }, { id: 'e2', type: 'event', working_title: 'Street' },
        { id: 'e3', type: 'event', working_title: 'Up on the roof', src_braindump: 'fdx_1_abcdef', src_start: 0, src_end: 21 },
      ],
    });
    undoOk([KITCHEN, STREET, ROOF], 'sha-A', 2);
    expect((await undoLastFdxSend()).ok).toBe(true);
    await tick();
    expect(Object.values(persisted().scenes).map((r: any) => r.eventId).sort()).toEqual(['e1', 'e2', 'e3']);
    expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e3', html: expect.stringContaining('Wind.') }), 't');
  });
});

describe('Backups…: re-casar pelo id do slugline quando o Final Draft renumerou as cenas', () => {
  it('heading E corpo enviados, restaurando uma cópia em que a cena tinha outro número: a cena fica no card', async () => {
    const ROOF = fscene('2', 'INT. ROOF - DAY', 'h3', [p('description', 'Wind.', 'p5')]);
    const STREET3 = fscene('3', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana runs.', 'p4')]);
    const ALLEY3 = fscene('3', 'EXT. ALLEY - NIGHT', 'h2', [p('description', 'Ana hides.', 'p4')]);
    const STREET2 = fscene('2', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana runs.', 'p4')]);
    localStorage.setItem(storeKeyFor('s1'), JSON.stringify({
      v: 2, auto: true, filePath: PATH, fileName: 'pilot.fdx', connected: true,
      scenes: { r1: rec('r1', 'e1', KITCHEN, 0), r3: rec('r3', 'e3', ROOF, 1), r2: rec('r2', 'e2', STREET3, 2) },
      events: {
        e1: { savedHash: hashOf('e1', KITCHEN), extractedHash: hashOf('e1', KITCHEN) },
        e2: { savedHash: hashOf('e2', STREET3), extractedHash: hashOf('e2', STREET3) },
        e3: { savedHash: hashOf('e3', ROOF), extractedHash: hashOf('e3', ROOF) },
      },
    }));
    (listProjectEntities as jest.Mock).mockResolvedValue({
      entities: [{ id: 'e1', type: 'event', working_title: 'Kitchen' }, { id: 'e2', type: 'event', working_title: 'Street' }, { id: 'e3', type: 'event', working_title: 'Roof' }],
    });
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', ALLEY3), e3: editorHtml('e3', ROOF) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, ROOF, STREET3], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxOutgoing()?.scenes.map((s) => [s.key, s.status])).toEqual([['e2#0', 'ready']]);
    (sendFdx as jest.Mock).mockResolvedValue({
      ok: true, scenes: [{ key: 'e2#0', ok: true }], sha256Before: 'sha-A', sha256After: 'sha-B', sendId: 'send-1',
      backups: { before: BEFORE }, payload: payload([KITCHEN, ROOF, ALLEY3], 'sha-B', { seq: 1, origin: 'self' }),
    });
    expect((await sendFdxChanges(['e2#0'])).ok).toBe(true);
    expect(persisted().scenes.r2).toMatchObject({ eventId: 'e2', heading: 'EXT. ALLEY - NIGHT' });
    // a cópia é de antes de o Final Draft acrescentar o ROOF: a STREET era a cena 2
    const entry: FdxBackupEntry = { kind: 'original', at: '2026-12-15T14:02:00.000Z', sha256: 'sha-O', size: 90, path: 'U:/cowork/pilot/original.fdx' };
    (shellRestore as jest.Mock).mockResolvedValue({
      ok: true, scenes: [], sha256Before: 'sha-B', sha256After: 'sha-O', payload: payload([KITCHEN, STREET2], 'sha-O', { seq: 2, origin: 'self' }),
    });
    expect((await restoreFdxBackup(entry, { confirmedClosed: true })).ok).toBe(true);
    await tick();
    expect(persisted().scenes.r2).toMatchObject({ eventId: 'e2', number: '2', heading: 'EXT. STREET - NIGHT' });
    expect(getFdxSyncSnapshot().missing.filter((m) => m.eventId === 'e2')).toEqual([]);
    setFdxAuto(false);
    changedHandler()(payload([KITCHEN, STREET2], 'sha-O2', { seq: 3 }));
    await syncFdxNow();
    await tick();
    expect(enqueueExtractionJob).not.toHaveBeenCalled();
    expect(saveSceneText).not.toHaveBeenCalled();
  });
});

describe('a rodada que grava páginas e falha depois', () => {
  it('ainda avisa a página de roteiro (ff-fdx-synced), para ela se reconstruir com o texto gravado', async () => {
    const ROOF = fscene('3', 'INT. ROOF - DAY', 'h3', [p('description', 'Wind.', 'p5')]);
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    const events: any[] = [];
    const on = (e: Event): void => { events.push((e as CustomEvent).detail); };
    window.addEventListener('ff-fdx-synced', on);
    try {
      (enqueueExtractionJob as jest.Mock).mockRejectedValueOnce(new Error('503'));
      changedHandler()(payload([KITCHEN_FD, STREET, ROOF], 'sha-C', { seq: 1 }));
      await syncFdxNow();
      expect(saveSceneText).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e1' }), 't');
      expect(getFdxSyncSnapshot().status).toBe('error');
      expect(events).toEqual([expect.objectContaining({ storyId: 's1', summary: expect.objectContaining({ saved: 1 }) })]);
    } finally {
      window.removeEventListener('ff-fdx-synced', on);
    }
  });
});

describe('o editor gravou por cima da escrita do motor uma região que estava vazia', () => {
  it('cena esvaziada aqui, o Final Draft a reescreve e o roteirista digita na região vazia: conflito, nada some', async () => {
    seed();
    const pages = livePages({ e1: '', e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    setFdxAuto(false);
    changedHandler()(payload([KITCHEN_FD, STREET], 'sha-C', { seq: 1 }));
    await syncFdxNow();
    expect(saveSceneText).toHaveBeenCalledTimes(1); // o texto do Final Draft no card esvaziado
    // o editor (que leu a região vazia antes) grava só o que foi digitado
    pages.e1 = '<p data-scene-id="e1" data-line-type="scene">INT. KITCHEN - DAY</p><p data-line-type="description">Typed here.</p>';
    await rebaseFdxCardToScript('s1', 'e1', '');
    await tick();
    await syncFdxNow();
    await tick();
    expect(saveSceneText).toHaveBeenCalledTimes(1);
    expect(persisted().conflicts?.e1).toMatchObject({ fileHash: hashOf('e1', KITCHEN_FD) });
    expect(getFdxOutgoing()?.scenes.find((s) => s.eventId === 'e1')?.status).toBe('conflict');
  });
});

describe('caracteres que o XML não aceita', () => {
  it('um controle colado no texto daqui não vira mudança que o envio nunca grava (e o resto da linha ainda vai)', async () => {
    seed();
    appPages({ e1: editorHtml('e1', KITCHEN).replace('Ana cooks.', 'Ana co\u0002oks.'), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    expect(getFdxOutgoing()).toMatchObject({ ready: 0, scenes: [] });
    appPages({ e1: editorHtml('e1', KITCHEN_SENT).replace('Burns', 'Bu\u0002rns'), e2: editorHtml('e2', STREET) });
    await refreshFdxOutgoing();
    (sendFdx as jest.Mock).mockResolvedValue({ ok: true, scenes: [{ key: 'e1#0', ok: true }], sha256Before: 'sha-A' });
    expect((await previewFdxSend(['e1#0'])).ok).toBe(true);
    expect((sendFdx as jest.Mock).mock.calls[0][0].scenes[0].ops).toEqual([{ op: 'edit', id: 'p1', expect: 'Ana cooks.', text: 'Ana cooks. Burns it.' }]);
  });
});

describe('o rótulo das cópias conta cenas, como a faixa e o diálogo', () => {
  it('três linhas mudadas numa cena = "Sent 1 change"', async () => {
    seed();
    const MANY = fscene('1', 'INT. KITCHEN - DAY', 'h1', [p('description', 'Ana cooks. Burns it.', 'p1'), p('character', 'ANA', 'p2'), p('dialogue', 'Dinner is ruined.', 'p3'), p('description', 'Smoke.')]);
    appPages({ e1: editorHtml('e1', MANY), e2: editorHtml('e2', STREET) });
    (watchFdx as jest.Mock).mockResolvedValue(payload([KITCHEN, STREET], 'sha-A'));
    bindFdxSync('s1', AUTH);
    await tick();
    (sendFdx as jest.Mock).mockResolvedValue(sentOk([MANY, STREET]));
    expect((await sendFdxChanges(['e1#0'])).ok).toBe(true);
    const req = (sendFdx as jest.Mock).mock.calls[0][0] as FdxSendRequest;
    expect(req.scenes[0].ops).toHaveLength(3);
    expect(req.label).toBe('Sent 1 change');
  });
});

describe('a releitura de uma escrita do app (eco) ainda confere as guardas dos cards que ela não escreveu', () => {
  /** A cena 2 numa cópia mais velha (Backups…). */
  const STREET_OLD = fscene('2', 'EXT. STREET - NIGHT', 'h2', [p('description', 'Ana walks.', 'p4')]);
  /** Envia a cena 1 (sha-B) e o Final Draft salva por cima a cópia que tinha aberta: conflito 'reverted' em e1. */
  const sentThenReverted = async (opts?: { confirmedClosed?: boolean; fdScene?: FdxScene }): Promise<Record<string, string>> => {
    await start();
    const pages = livePages(EDITED_HERE());
    (sendFdx as jest.Mock).mockResolvedValue(sentOk());
    expect((await sendFdxChanges(['e1#0'], opts)).ok).toBe(true);
    setFdxAuto(false);
    changedHandler()(payload([opts?.fdScene ?? KITCHEN, STREET], 'sha-C', { seq: 2 }));
    await syncFdxNow();
    await tick();
    expect(persisted().conflicts?.e1).toBeDefined();
    return pages;
  };
  const expectSentTextKept = (pages: Record<string, string>, kind: 'reverted' | 'both'): void => {
    expect(saveSceneText).not.toHaveBeenCalledWith(expect.objectContaining({ eventId: 'e1' }), expect.anything());
    expect(pages.e1).toContain('Ana cooks. Burns it.');
    expect(persisted().conflicts?.e1).toMatchObject({ kind });
    expect(persisted().sentGuards?.e1).toBeDefined();
  };

  it('Backups…: restaurar uma cópia que não muda a cena 1 (igual à cópia velha do Final Draft) não aplica o texto velho', async () => {
    const pages = await sentThenReverted();
    const ORIGINAL: FdxBackupEntry = { kind: 'original', at: '2026-12-15T14:02:00.000Z', sha256: 'sha-O', size: 90, path: 'U:/cowork/pilot/original.fdx' };
    (shellRestore as jest.Mock).mockResolvedValue({
      ok: true, scenes: [], sha256Before: 'sha-C', sha256After: 'sha-O', payload: payload([KITCHEN, STREET_OLD], 'sha-O', { seq: 3, origin: 'self' }),
    });
    expect((await restoreFdxBackup(ORIGINAL, { confirmedClosed: true })).ok).toBe(true);
    await tick();
    expectSentTextKept(pages, 'reverted');
    expect(persisted().events.e2.savedHash).toBe(hashOf('e2', STREET_OLD)); // a cena que a cópia mudou: a base anda
  });

  it('enviar OUTRA cena com o conflito "reverted" da cena 1 aberto: o eco do envio não aplica a cópia velha', async () => {
    const pages = await sentThenReverted();
    pages.e2 = editorHtml('e2', STREET_SENT);
    await refreshFdxOutgoing();
    expect(getFdxOutgoing()?.scenes.find((x) => x.key === 'e2#0')?.status).toBe('ready');
    (sendFdx as jest.Mock).mockResolvedValue({
      ok: true, scenes: [{ key: 'e2#0', ok: true }], sha256Before: 'sha-C', sha256After: 'sha-D', sendId: 'send-2',
      backups: { before: { ...BEFORE, sha256: 'sha-C', sendId: 'send-2', path: 'U:/cowork/pilot/before-2.fdx' } },
      payload: payload([KITCHEN, STREET_SENT], 'sha-D', { seq: 3, origin: 'self' }),
    });
    expect((await sendFdxChanges(['e2#0'])).ok).toBe(true);
    await tick();
    expectSentTextKept(pages, 'reverted');
    expect(persisted().events.e2.savedHash).toBe(hashOf('e2', STREET_SENT));
  });

  it('conflito "both" (sem a sonda conferir, macOS) e um Backups… que não muda a cena 1: o texto enviado fica', async () => {
    const pages = await sentThenReverted({ confirmedClosed: true, fdScene: KITCHEN_OTHER });
    const ORIGINAL: FdxBackupEntry = { kind: 'original', at: '2026-12-15T14:02:00.000Z', sha256: 'sha-O', size: 90, path: 'U:/cowork/pilot/original.fdx' };
    (shellRestore as jest.Mock).mockResolvedValue({
      ok: true, scenes: [], sha256Before: 'sha-C', sha256After: 'sha-O', payload: payload([KITCHEN_OTHER, STREET_OLD], 'sha-O', { seq: 3, origin: 'self' }),
    });
    expect((await restoreFdxBackup(ORIGINAL, { confirmedClosed: true })).ok).toBe(true);
    await tick();
    expectSentTextKept(pages, 'both');
  });

  it('o eco de uma restauração não avisa "does not match what was sent" (nada foi enviado nela)', async () => {
    await start();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const ORIGINAL: FdxBackupEntry = { kind: 'original', at: '2026-12-15T14:02:00.000Z', sha256: 'sha-O', size: 90, path: 'U:/cowork/pilot/original.fdx' };
      (shellRestore as jest.Mock).mockResolvedValue({
        ok: true, scenes: [], sha256Before: 'sha-A', sha256After: 'sha-O', payload: payload([KITCHEN, STREET_OLD], 'sha-O', { seq: 1, origin: 'self' }),
      });
      expect((await restoreFdxBackup(ORIGINAL, { confirmedClosed: true })).ok).toBe(true);
      await tick();
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('does not match what was sent'))).toEqual([]);
      expect(persisted().events.e2.savedHash).toBe(hashOf('e2', STREET_OLD));
    } finally {
      warn.mockRestore();
    }
  });
});
