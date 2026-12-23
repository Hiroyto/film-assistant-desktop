/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// fdxClient: é nele que um .fountain do shell (texto cru) vira cenas, nas três
// portas — abrir, reconectar e o push de cada save. Um .fdx passa intacto.
// Fase 1 do "Send to Final Draft": os embrulhos do envio/sonda/cópias/
// restauração/mostrar na pasta, o payload do resultado hidratado como um push,
// e a recusa/null/[]/false fora do desktop.
jest.mock('./ipcClient', () => ({ isDesktop: jest.fn() }));

import { isDesktop } from './ipcClient';
import {
  listFdxBackups,
  onFdxChanged,
  openFdx,
  probeFdx,
  restoreFdxBackup,
  revealFdxFile,
  sendFdx,
  watchFdx,
} from './fdxClient';

const SOURCE = 'INT. KITCHEN - NIGHT\n\nMARA pours two coffees.\n\nJOÃO\nYou are up early.\n';
const fountain = (over: Partial<FdxPayload> = {}): FdxPayload => ({
  ok: true, path: 'C:/scripts/k.fountain', fileName: 'k.fountain', format: 'fountain', source: SOURCE,
  sceneCount: 0, paragraphCount: 0, scenes: [], fullText: '', updatedAt: '2026-11-10T12:00:00.000Z', ...over,
});
const fdx: FdxPayload = {
  ok: true, path: 'C:/scripts/p.fdx', fileName: 'p.fdx', format: 'fdx', sceneCount: 1, paragraphCount: 2,
  scenes: [{ index: 0, number: '1', heading: 'INT. LOFT - DAY', snippet: 'Rain.', lineCount: 1, characters: [], paragraphs: [{ type: 'description', text: 'Rain.' }] }],
  fullText: 'INT. LOFT - DAY\nRain.', updatedAt: '2026-11-10T12:00:00.000Z',
};
const KITCHEN = {
  ok: true, format: 'fountain', sceneCount: 1,
  scenes: [{
    number: '1', heading: 'INT. KITCHEN - NIGHT', characters: ['JOÃO'],
    paragraphs: [
      { type: 'description', text: 'MARA pours two coffees.' },
      { type: 'character', text: 'JOÃO' },
      { type: 'dialogue', text: 'You are up early.' },
    ],
  }],
};

beforeEach(() => {
  (isDesktop as jest.Mock).mockReturnValue(true);
});
afterEach(() => {
  delete window.electronAPI;
});

describe('fdxClient', () => {
  it('openFdx e watchFdx: o .fountain sai com as cenas montadas', async () => {
    window.electronAPI = { openFdx: async () => fountain(), watchFdx: async () => fountain() } as never;
    expect(await openFdx()).toMatchObject(KITCHEN);
    expect(await watchFdx('C:/scripts/k.fountain')).toMatchObject(KITCHEN);
  });

  it('onFdxChanged: cada save do .fountain chega ao handler já como cenas', () => {
    let push: (p: FdxPayload) => void = () => {};
    window.electronAPI = { onFdxChanged: (h: (p: FdxPayload) => void) => { push = h; return () => {}; } } as never;
    const seen: FdxPayload[] = [];
    onFdxChanged((p) => seen.push(p));
    push(fountain());
    push(fountain({ ok: false, source: undefined, error: 'the file is empty (mid-save?)' }));
    expect(seen[0]).toMatchObject(KITCHEN);
    expect(seen[0].source).toBeUndefined();
    expect(seen[1]).toMatchObject({ ok: false, error: 'the file is empty (mid-save?)', scenes: [] });
  });

  it('um .fdx passa como o shell mandou; cancelar o diálogo continua null', async () => {
    window.electronAPI = { openFdx: async () => fdx, watchFdx: async () => null } as never;
    expect(await openFdx()).toBe(fdx);
    expect(await watchFdx('C:/scripts/gone.fountain')).toBeNull();
  });

  it('fora do desktop: nada abre, nada assina', async () => {
    (isDesktop as jest.Mock).mockReturnValue(false);
    window.electronAPI = { openFdx: async () => fdx } as never;
    expect(await openFdx()).toBeNull();
    expect(onFdxChanged(() => {})()).toBeUndefined();
  });
});

describe('fdxClient: envio ao Final Draft (fase 1)', () => {
  const req: FdxSendRequest = { path: 'C:/scripts/p.fdx', baseSha256: 'a'.repeat(64), scenes: [] };
  const restoreReq: FdxRestoreRequest = { path: 'C:/scripts/p.fdx', backupPath: 'C:/u/cowork/x/before.fdx', expectSha256: 'b'.repeat(64) };
  const entry: FdxBackupEntry = { kind: 'before', at: '2026-12-17T10:41:00.000Z', sha256: 'c'.repeat(64), size: 10, path: 'C:/u/cowork/x/before.fdx' };
  const probe: FdxProbeResult = { exists: true, openElsewhere: false, detectable: true, readOnly: false };

  it('passa ao shell; o payload que volta é hidratado como um push (um .fountain vira cenas)', async () => {
    const api = {
      sendFdx: jest.fn(async () => ({ ok: true, scenes: [], payload: fountain({ origin: 'self' }) })),
      restoreFdxBackup: jest.fn(async () => ({ ok: true, scenes: [], payload: fountain() })),
      probeFdx: jest.fn(async () => probe),
      listFdxBackups: jest.fn(async () => [entry]),
      revealFdxFile: jest.fn(async () => true),
    };
    window.electronAPI = api as never;
    const sent = await sendFdx(req);
    expect(api.sendFdx).toHaveBeenCalledWith(req);
    expect(sent.payload).toMatchObject({ ...KITCHEN, origin: 'self' });
    expect(sent.payload?.source).toBeUndefined();
    expect((await restoreFdxBackup(restoreReq)).payload).toMatchObject(KITCHEN);
    expect(api.restoreFdxBackup).toHaveBeenCalledWith(restoreReq);
    expect(await probeFdx('C:/scripts/p.fdx')).toBe(probe);
    expect(await listFdxBackups('C:/scripts/p.fdx')).toEqual([entry]);
    expect(await revealFdxFile('C:/scripts/p.fdx')).toBe(true);
    expect(api.revealFdxFile).toHaveBeenCalledWith('C:/scripts/p.fdx');
  });

  it('resultado sem payload (ou com .fdx) passa como veio', async () => {
    const refused: FdxSendResult = { ok: false, refusal: 'base-changed', message: 'p.fdx changed', scenes: [] };
    const withFdx: FdxSendResult = { ok: true, scenes: [], payload: fdx };
    window.electronAPI = { sendFdx: jest.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce(withFdx) } as never;
    expect(await sendFdx(req)).toBe(refused);
    expect((await sendFdx(req)).payload).toBe(fdx);
  });

  it('fora do desktop (ou shell antigo): recusa, null, [], false', async () => {
    const noShell = { ok: false, refusal: 'io', message: 'Sending needs the desktop app.', scenes: [] };
    window.electronAPI = {} as never; // shell antigo, sem os canais da fase 1
    expect(await sendFdx(req)).toEqual(noShell);
    (isDesktop as jest.Mock).mockReturnValue(false);
    window.electronAPI = { sendFdx: jest.fn(), probeFdx: jest.fn(), listFdxBackups: jest.fn(), restoreFdxBackup: jest.fn(), revealFdxFile: jest.fn() } as never;
    expect(await sendFdx(req)).toEqual(noShell);
    expect(await restoreFdxBackup(restoreReq)).toEqual(noShell);
    expect(await probeFdx('C:/scripts/p.fdx')).toBeNull();
    expect(await listFdxBackups('C:/scripts/p.fdx')).toEqual([]);
    expect(await revealFdxFile('C:/scripts/p.fdx')).toBe(false);
  });
});
