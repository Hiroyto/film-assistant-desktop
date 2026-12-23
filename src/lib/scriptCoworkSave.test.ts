// O estado do save do editor de roteiro durante um cowork (lib/scriptCoworkSave):
// um save que termina não diz "saved" por cima de texto digitado durante ele, e
// cada região sabe de quando é a base dela (para saber se o motor do cowork
// gravou a cena depois disso).
import {
  carveVerdict, createScriptSaveTracker, openScriptPage, releaseAfterFinalSave, stateAfterLoad, stateAfterSave,
} from './scriptCoworkSave';

describe('openScriptPage', () => {
  it('uma página só é a mais nova da story dela até outra abrir; outra story não conta', () => {
    const first = openScriptPage('sA');
    const other = openScriptPage('sB');
    expect([first(), other()]).toEqual([true, true]);
    const second = openScriptPage('sA');
    expect([first(), second(), other()]).toEqual([false, true, true]);
  });
});

describe('createScriptSaveTracker', () => {
  it('um save sem digitação no meio termina "saved"; com digitação no meio, continua "dirty"', () => {
    const t = createScriptSaveTracker(1000);
    t.edited();
    const a = t.begin();
    expect(t.settle(a)).toBe('saved');
    const b = t.begin();
    t.edited(); // o roteirista digitou enquanto o save ia ao servidor
    expect(t.settle(b)).toBe('dirty');
    const c = t.begin();
    expect(t.settle(c)).toBe('saved');
  });

  it('a base de cada região: a do documento lido, até a região ser gravada; documento novo zera', () => {
    const t = createScriptSaveTracker(1000);
    expect(t.regionBaseAt('e1')).toBe(1000);
    t.regionSaved('e1', 2500);
    expect(t.regionBaseAt('e1')).toBe(2500);
    expect(t.regionBaseAt('e2')).toBe(1000);
    t.loaded(4000);
    expect(t.regionBaseAt('e1')).toBe(4000);
    expect(t.regionBaseAt('e2')).toBe(4000);
  });
});

describe('stateAfterSave: o estado quando um save termina', () => {
  it('o rascunho solto (texto depois da última cena) não chegou ao servidor: "error", nunca "saved"', () => {
    // sem cena suja: antes, 'dirty' virava 'saved' e a página se reconstruía do servidor por cima do rascunho
    expect(stateAfterSave('dirty', { failed: true, wrote: false, settled: 'saved' })).toBe('error');
    expect(stateAfterSave('saving', { failed: true, wrote: true, settled: 'saved' })).toBe('error');
  });

  it('tudo gravado: "saved" se nada foi digitado no meio; um "error" de antes sai quando o que faltava grava', () => {
    expect(stateAfterSave('saving', { failed: false, wrote: true, settled: 'saved' })).toBe('saved');
    expect(stateAfterSave('saving', { failed: false, wrote: true, settled: 'dirty' })).toBe('dirty');
    expect(stateAfterSave('dirty', { failed: false, wrote: false, settled: 'saved' })).toBe('saved');
    expect(stateAfterSave('error', { failed: false, wrote: false, settled: 'saved' })).toBe('saved');
    expect(stateAfterSave('idle', { failed: false, wrote: false, settled: 'saved' })).toBe('idle');
  });
});

describe('stateAfterLoad: o estado quando a página se reconstrói do servidor', () => {
  it('"dirty" de um documento que já não está na tela não fica preso (o cowork seguraria tudo para sempre)', () => {
    expect(stateAfterLoad('dirty', false)).toBe('idle');
    expect(stateAfterLoad('saved', false)).toBe('saved');
  });

  it('"error" fica: o texto que não chegou ao servidor não está no documento novo, e o aviso é o que resta ao roteirista', () => {
    expect(stateAfterLoad('error', false)).toBe('error');
    expect(stateAfterLoad('error', true)).toBe('error');
  });

  it('um save ainda armado ou em voo decide o estado ele mesmo', () => {
    expect(stateAfterLoad('dirty', true)).toBe('dirty');
    expect(stateAfterLoad('saving', false)).toBe('saving');
  });
});

describe('releaseAfterFinalSave: a página sai', () => {
  it('a espera do cowork só sai DEPOIS de o último save assentar (dando certo ou não)', async () => {
    let finish: () => void = () => undefined;
    const release = jest.fn();
    const done = releaseAfterFinalSave(() => new Promise<void>((r) => { finish = r; }), release);
    await Promise.resolve();
    expect(release).not.toHaveBeenCalled();
    finish();
    await done;
    expect(release).toHaveBeenCalledTimes(1);
    const release2 = jest.fn();
    await releaseAfterFinalSave(() => Promise.reject(new Error('offline')), release2);
    expect(release2).toHaveBeenCalledTimes(1);
  });
});

describe('carveVerdict: a escavação do rascunho e o cowork', () => {
  it('espera com um diálogo do cowork aberto, com escritas do motor que a página ainda não mostra, ou com a cena do rabo escrita pelo motor', () => {
    const calm = { dialogOpen: false, coworkWrotePages: false, tailWrittenByCowork: false };
    expect(carveVerdict(calm)).toBe('go');
    expect(carveVerdict({ ...calm, dialogOpen: true })).toBe('wait');
    expect(carveVerdict({ ...calm, coworkWrotePages: true })).toBe('wait');
    expect(carveVerdict({ ...calm, tailWrittenByCowork: true })).toBe('wait');
  });
});
