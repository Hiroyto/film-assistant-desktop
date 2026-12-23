// scriptPrefetch: o pacote que o board aquece para a página de roteiro diz de
// quando são as leituras dele. A página data a base de cada região por ele (não
// pela hora em que montou): uma escrita do cowork entre o aquecimento e o clique
// em Script conta como DEPOIS da base, e o save da região vira conflito em vez de
// trocar o texto do Final Draft em silêncio.
jest.mock('./freeformApi', () => ({ listProjectEntities: jest.fn(), listBraindumps: jest.fn(), listSceneTexts: jest.fn() }));

/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
import { listBraindumps, listProjectEntities, listSceneTexts } from './freeformApi';
import { prefetchScriptData, takeScriptPrefetch } from './scriptPrefetch';

beforeEach(() => {
  (listProjectEntities as jest.Mock).mockReset().mockResolvedValue({ entities: [] });
  (listBraindumps as jest.Mock).mockReset().mockResolvedValue({ projectId: 's1', braindumps: [] });
  (listSceneTexts as jest.Mock).mockReset().mockResolvedValue({ projectId: 's1', sceneTexts: [] });
});

describe('scriptPrefetch', () => {
  it('o pacote leva a hora em que as leituras começaram; passar o mouse de novo não a renova', async () => {
    const t0 = 1_000_000;
    let now = t0;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      prefetchScriptData('s1', 'tok');
      now = t0 + 5_000;
      prefetchScriptData('s1', 'tok'); // ainda quente: não lê de novo
      expect(listSceneTexts).toHaveBeenCalledTimes(1);
      now = t0 + 10_000; // o clique em Script
      const bundle = await takeScriptPrefetch('s1');
      expect(bundle?.readAt).toBe(t0);
      expect(takeScriptPrefetch('s1')).toBeNull(); // um uso só
    } finally {
      spy.mockRestore();
    }
  });
});
