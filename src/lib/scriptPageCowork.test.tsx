/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A página de roteiro (pages/app/freeform-script) com o motor do cowork, montada
// de verdade: um TipTap real no lugar do ScriptEditor, a API num "servidor" em
// memória e o motor (lib/fdxSync) trocado por mocks. Cobre o que os helpers de
// lib/scriptCoworkSave não pegam sozinhos:
// - a escavação do rascunho (a geração da IA pousou) que termina DEPOIS de a
//   página sair nunca deixa o motor segurado (setFdxScriptPending true por
//   último, sem ninguém para soltar);
// - o texto digitado no rascunho enquanto a escavação lê as listas chega ao
//   servidor e volta na página reconstruída;
// - um save em voo quando a escavação roda: ela espera por ele e, se ele falhou,
//   grava de novo antes de reconstruir — ou desiste, com o texto na tela e o aviso;
// - o pacote aquecido no hover de "Script →" com uma escrita do cowork depois
//   da leitura dele não é usado: a página lê de novo;
// - a página que sai manda o texto dela NA HORA, uma vez, e nada dela grava
//   depois: uma resposta atrasada não põe o texto velho por cima do que a página
//   reaberta já gravou;
// - uma escavação por vez, e o cabeçalho diz que as páginas estão travadas;
// - o motor pode pedir o save que a página segura (o Sync now de qualquer botão).
jest.mock('aws-amplify/auth', () => ({
  fetchAuthSession: jest.fn(async () => ({ tokens: { idToken: { toString: () => 'tok', payload: { 'cognito:username': 'u1' } } } })),
}));
jest.mock('./freeformApi', () => {
  const actual = jest.requireActual('./freeformApi');
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(actual)) out[k] = typeof actual[k] === 'function' ? jest.fn(async () => ({})) : actual[k];
  return out;
});
jest.mock('./fdxSync', () => ({
  fdxCoworkWroteSince: jest.fn(() => false),
  rebaseFdxCardToScript: jest.fn(async () => undefined),
  setFdxScriptPending: jest.fn(),
}));
jest.mock('../components/widgets/CoworkBar', () => ({ CoworkBar: () => null }));
jest.mock('./localGraphStore', () => ({ loadStoredGraph: jest.fn(async () => null), saveStoredGraph: jest.fn(async () => undefined) }));
jest.mock('./storySession', () => ({
  acquireStorySession: jest.fn(() => ({ release: () => undefined, subscribe: () => () => undefined })),
  queueEditGlobal: jest.fn(),
  pulseExtractionGlobal: jest.fn(),
}));
// O ScriptEditor real (paginado) não monta no jsdom: um TipTap de uma página só,
// com os atributos de linha que o walker lê.
jest.mock('../components/Scripts/ScriptEditor', () => {
  const React = require('react');
  const { Editor } = require('@tiptap/core');
  const Document = require('@tiptap/extension-document').default;
  const Paragraph = require('@tiptap/extension-paragraph').default;
  const Text = require('@tiptap/extension-text').default;
  const attr = (name: string) => ({
    default: null,
    parseHTML: (el: HTMLElement) => el.getAttribute(name),
    renderHTML: (a: Record<string, unknown>) => (a[name] ? { [name]: a[name] } : {}),
  });
  const P = Paragraph.extend({
    addAttributes() {
      return { 'data-scene-id': attr('data-scene-id'), 'data-block-id': attr('data-block-id'), 'data-line-type': attr('data-line-type') };
    },
  });
  function StubEditor(props: any) {
    React.useEffect(() => {
      const doc = (global as any).document as Document;
      const el = doc.createElement('div');
      doc.body.appendChild(el);
      const ed = new Editor({ element: el, extensions: [Document, P, Text], content: props.initialContent || '<p></p>' });
      (global as any).__editor = ed;
      if (props.getAllEditorsRef) props.getAllEditorsRef.current = () => [ed];
      props.onEditorReady?.(ed);
      return () => {
        // como o ScriptEditor real depois de desmontar: o ref do PaginatedEditor
        // some (aqui: nada, ou o editor que o teste pedir)
        if (props.getAllEditorsRef) props.getAllEditorsRef.current = () => ((global as any).__afterUnmountEditors ?? []);
        ed.destroy();
        el.remove();
      };
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return React.createElement('div', { 'data-testid': 'stub-editor' });
  }
  return { __esModule: true, default: StubEditor };
});

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { fetchAuthSession } from 'aws-amplify/auth';
import * as api from './freeformApi';
import * as fdx from './fdxSync';
import * as graphStore from './localGraphStore';
import * as storySession from './storySession';
import FreeformScript from '../pages/app/freeform-script';
import { prefetchScriptData } from './scriptPrefetch';

const A = api as unknown as Record<string, jest.Mock>;
const F = fdx as unknown as Record<string, jest.Mock>;

const E1 = '<p data-line-type="scene" data-block-id="b1">INT. ROOM - DAY</p><p data-line-type="description" data-block-id="b2">Alice sits.</p>';
const SCRATCH = '<p data-line-type="description" data-block-id="s1">Rain falls.</p>';
const ONE_CARD = { entities: [{ id: 'e1', type: 'event', working_title: 'One' }], edges: { precedes: [], contains: [] } };
/** A geração do rascunho pousou: o card e2 que ela mintou. */
const LANDED_CARDS = {
  entities: [{ id: 'e1', type: 'event', working_title: 'One' }, { id: 'e2', type: 'event', working_title: 'Two', src_braindump: 'bd1' }],
  edges: { precedes: [], contains: [] },
};
const LANDED_BDS = { projectId: 's1', braindumps: [{ braindumpId: 'bd1', prose: 'x', continuationBlocks: 0 }] };

let server: Map<string, string>;
let pending: Array<{ v: boolean; at: string }>;

function gate<T>(): { p: Promise<T>; open: (v: T) => void; fail: (e: unknown) => void } {
  let open: (v: T) => void = () => undefined;
  let fail: (e: unknown) => void = () => undefined;
  const p = new Promise<T>((res, rej) => { open = res; fail = rej; });
  return { p, open, fail };
}
const sleep = (ms: number) => act(async () => { await new Promise((res) => setTimeout(res, ms)); });
const editor = (): any => (global as any).__editor;
const endOfBlock = (ed: any, blockId: string): number => {
  let at = -1;
  ed.state.doc.descendants((n: any, pos: number) => { if (n.attrs?.['data-block-id'] === blockId) at = pos + n.nodeSize - 1; });
  return at;
};
const typeAt = (blockId: string, text: string): void => {
  act(() => { editor().commands.insertContentAt(endOfBlock(editor(), blockId), text); });
};
const savesOf = (eventId: string): string[] => A.saveSceneText.mock.calls.filter((c: any[]) => c[0].eventId === eventId).map((c: any[]) => c[0].html);
/** A última palavra da página para o motor: false = ele não fica segurado. */
const lastPending = (): boolean | undefined => (pending.length ? pending[pending.length - 1].v : undefined);
const mount = () => render(
  <MemoryRouter initialEntries={['/freeform/s1/script']}>
    <Routes><Route path="/freeform/:storyId/script" element={<FreeformScript />} /></Routes>
  </MemoryRouter>,
);
/** Uma geração do rascunho em voo (o marcador que a página restaura ao montar). */
const inflight = (): void => {
  localStorage.setItem('ff-scratch-inflight-s1', JSON.stringify({ braindumpId: 'bd1', hash: 'h', tailSceneId: null, blocks: [], at: Date.now() }));
};
/** A escavação foi às listas (só ela lista os braindumps depois da carga). */
async function carveListing(): Promise<void> {
  const before = A.listBraindumps.mock.calls.length;
  await waitFor(() => expect(A.listBraindumps.mock.calls.length).toBeGreaterThan(before), { timeout: 8000 });
}
async function mounted() {
  (global as any).__editor = undefined;
  const view = mount();
  await waitFor(() => expect(editor()).toBeTruthy(), { timeout: 5000 });
  return view;
}

let spies: jest.SpyInstance[] = [];
beforeEach(() => {
  localStorage.clear();
  (global as any).__afterUnmountEditors = undefined;
  server = new Map([['e1', E1], ['__scratch__', SCRATCH]]);
  pending = [];
  // o jest do CRA zera as implementações dos mocks antes de cada teste (resetMocks)
  (fetchAuthSession as jest.Mock).mockImplementation(async () => ({ tokens: { idToken: { toString: () => 'tok', payload: { 'cognito:username': 'u1' } } } }));
  (graphStore.loadStoredGraph as jest.Mock).mockImplementation(async () => null);
  (graphStore.saveStoredGraph as jest.Mock).mockImplementation(async () => undefined);
  (storySession.acquireStorySession as jest.Mock).mockImplementation(() => ({ release: () => undefined, subscribe: () => () => undefined }));
  for (const k of Object.keys(A)) if (typeof A[k]?.mockImplementation === 'function') A[k].mockReset().mockImplementation(async () => ({}));
  A.listProjectEntities.mockImplementation(async () => ONE_CARD);
  A.listBraindumps.mockImplementation(async () => ({ projectId: 's1', braindumps: [] }));
  A.listSceneTexts.mockImplementation(async () => ({
    projectId: 's1', sceneTexts: [...server].map(([eventId, html]) => ({ eventId, html, updatedAt: 't' })),
  }));
  A.saveSceneText.mockImplementation(async (req: any) => { server.set(req.eventId, req.html); return { saved: true, eventId: req.eventId, updatedAt: 'now' }; });
  F.fdxCoworkWroteSince.mockReset().mockImplementation(() => false);
  F.rebaseFdxCardToScript.mockReset().mockImplementation(async () => undefined);
  F.setFdxScriptPending.mockReset().mockImplementation((sid: string, v: boolean) => { if (sid === 's1') pending.push({ v, at: 'page' }); });
  spies = [
    jest.spyOn(console, 'info').mockImplementation(() => undefined),
    jest.spyOn(console, 'warn').mockImplementation(() => undefined),
    jest.spyOn(console, 'log').mockImplementation(() => undefined),
  ];
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
});

describe('a escavação do rascunho e a página que sai', () => {
  it('a escavação que estava gravando quando a página saiu: o motor termina solto (a última palavra é false)', async () => {
    inflight();
    const view = await mounted();
    const ents = gate<any>();
    A.listProjectEntities.mockImplementation(() => ents.p);
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    await carveListing(); // o poll da escavação
    typeAt('b2', ' More.'); // um save armado: a escavação grava o que ele segurava primeiro
    await sleep(50);
    const flush = gate<any>();
    A.saveSceneText.mockImplementation((req: any) => (req.eventId === 'e1'
      ? flush.p.then(() => { server.set('e1', req.html); return { saved: true }; })
      : Promise.resolve().then(() => { server.set(req.eventId, req.html); return { saved: true }; })));
    await act(async () => { ents.open(LANDED_CARDS); });
    await waitFor(() => expect(savesOf('e1').length).toBeGreaterThan(0), { timeout: 3000 });
    pending.push({ v: false, at: 'UNMOUNT' }); // marca: o que vem depois é da página que saiu
    const u = pending.length;
    view.unmount();
    await sleep(30);
    await act(async () => { flush.open({ saved: true }); });
    await sleep(400);
    expect(pending.slice(u).some((x) => !x.v)).toBe(true); // o cinto da saída soltou
    expect(lastPending()).toBe(false); // e nada segurou de novo depois
    expect(server.get('e1')).toContain('More.'); // o texto digitado chegou ao servidor
  }, 30000);

  it('sair logo depois de digitar, com a geração pousada e ainda não escavada: a saída não começa uma escavação', async () => {
    inflight();
    const view = await mounted();
    (global as any).__afterUnmountEditors = [editor()]; // como o ScriptEditor real: sobra o activeEditor
    await sleep(300);
    A.listProjectEntities.mockImplementation(async () => LANDED_CARDS);
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    typeAt('b2', ' More.');
    await sleep(100);
    pending.push({ v: false, at: 'UNMOUNT' });
    const listsBefore = A.listBraindumps.mock.calls.length;
    view.unmount();
    await sleep(800);
    expect(lastPending()).toBe(false);
    expect(A.listBraindumps.mock.calls.length).toBe(listsBefore); // nenhuma escavação começou
    expect(server.get('__scratch__')).toContain('Rain falls.');
    expect(server.get('e1')).toContain('More.'); // o save da saída gravou o texto
    expect(localStorage.getItem('ff-scratch-inflight-s1')).not.toBeNull(); // a próxima abertura escava
  }, 30000);

  it('o poll da escavação não continua depois de a página sair', async () => {
    inflight();
    const view = await mounted();
    (global as any).__afterUnmountEditors = [editor()]; // como o ScriptEditor real: sobra o activeEditor
    typeAt('b2', ' More.');
    await sleep(100);
    pending.push({ v: false, at: 'UNMOUNT' });
    view.unmount(); // a geração ainda não pousou
    await sleep(300);
    const scratchBefore = savesOf('__scratch__').length;
    const listsBefore = A.listBraindumps.mock.calls.length; // só a escavação lista os braindumps depois da carga
    A.listProjectEntities.mockImplementation(async () => LANDED_CARDS); // ...e pousa com o roteirista no board
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    await sleep(4800); // o poll de 4 s depois da carga
    expect(A.listBraindumps.mock.calls.length).toBe(listsBefore);
    expect(savesOf('__scratch__').length).toBe(scratchBefore);
    expect(lastPending()).toBe(false);
  }, 30000);
});

describe('a escavação e o texto que chega enquanto ela trabalha', () => {
  it('texto digitado no rascunho enquanto a escavação lê as listas: chega ao servidor e volta na página reconstruída', async () => {
    inflight();
    const view = await mounted();
    const ents = gate<any>();
    A.listProjectEntities.mockImplementation(() => ents.p);
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    await carveListing();
    typeAt('s1', ' Thunder.'); // o roteirista segue escrevendo no fim
    await sleep(50);
    const reloadsBefore = A.listSceneTexts.mock.calls.length;
    await act(async () => { ents.open(LANDED_CARDS); });
    await waitFor(() => expect(A.listSceneTexts.mock.calls.length).toBeGreaterThan(reloadsBefore), { timeout: 5000 });
    await waitFor(() => expect(editor()?.getHTML?.() ?? '').toContain('Rain falls.'), { timeout: 5000 });
    expect(server.get('__scratch__')).toContain('Thunder.');
    expect(editor().getHTML()).toContain('Thunder.');
    view.unmount();
  }, 30000);

  it('um save em voo que falha quando a escavação roda: ela espera, grava de novo e só então reconstrói', async () => {
    inflight();
    const view = await mounted();
    A.listProjectEntities.mockImplementation(async () => LANDED_CARDS);
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    const slow = gate<any>();
    let first = true;
    A.saveSceneText.mockImplementation(async (req: any) => {
      if (req.eventId === 'e1' && first) { first = false; return slow.p; } // rede lenta, e depois falha
      server.set(req.eventId, req.html);
      return { saved: true };
    });
    typeAt('b2', ' More.');
    // o debounce (3 s) manda o save de e1, que fica em voo; o poll (4 s) acha a geração pousada
    await waitFor(() => expect(savesOf('e1').length).toBe(1), { timeout: 5000 });
    const bdsBefore = A.listBraindumps.mock.calls.length;
    await waitFor(() => expect(A.listBraindumps.mock.calls.length).toBeGreaterThan(bdsBefore), { timeout: 8000 });
    await sleep(100);
    await act(async () => { slow.fail(new Error('network')); });
    await waitFor(() => expect(server.get('e1')).toContain('More.'), { timeout: 5000 });
    await sleep(800);
    expect(editor().getHTML()).toContain('More.');
    expect(screen.queryByText(/Save failed/)).toBeNull();
    view.unmount();
  }, 30000);

  it('o save que a escavação faz antes de reconstruir falha: ela desiste, o texto fica na tela e o aviso aparece', async () => {
    inflight();
    const view = await mounted();
    A.listProjectEntities.mockImplementation(async () => LANDED_CARDS);
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    const slow = gate<any>();
    let first = true;
    A.saveSceneText.mockImplementation(async (req: any) => {
      if (req.eventId === 'e1') {
        if (first) { first = false; return slow.p; }
        throw new Error('offline');
      }
      server.set(req.eventId, req.html);
      return { saved: true };
    });
    typeAt('b2', ' More.');
    await waitFor(() => expect(savesOf('e1').length).toBe(1), { timeout: 5000 });
    const bdsBefore = A.listBraindumps.mock.calls.length;
    await waitFor(() => expect(A.listBraindumps.mock.calls.length).toBeGreaterThan(bdsBefore), { timeout: 8000 });
    const reloadsBefore = A.listSceneTexts.mock.calls.length;
    await sleep(100);
    await act(async () => { slow.fail(new Error('network')); });
    await sleep(1200);
    expect(A.listSceneTexts.mock.calls.length).toBe(reloadsBefore); // nada reconstruído
    expect(editor().getHTML()).toContain('More.');
    expect(editor().isEditable).toBe(true);
    expect(screen.getByText(/Save failed/)).toBeTruthy();
    view.unmount();
  }, 30000);
});

/** O texto de uma cena no "servidor", sem as tags. */
const textOf = (eventId: string): string => (server.get(eventId) ?? '').replace(/<[^>]+>/g, '|');
/** O servidor aplica cada save na hora; a RESPOSTA do primeiro de `eventId` (com `having`) só vem com `answer`. */
function lateFirstAnswer(eventId: string, having = ''): { answer: () => Promise<void> } {
  const slow = gate<any>();
  let first = true;
  A.saveSceneText.mockImplementation(async (req: any) => {
    server.set(req.eventId, req.html);
    if (req.eventId === eventId && first && req.html.includes(having)) { first = false; await slow.p; }
    return { saved: true };
  });
  return { answer: () => act(async () => { slow.open({}); }) };
}

/** Uma geração que continua a cena e1 com o bloco s1 do rascunho, em voo: a 1ª escrita da escavação é a e1 com ele. */
const continuation = (): void => {
  let h = 0;
  for (const c of 'Rain falls.') h = ((h << 5) - h + c.charCodeAt(0)) | 0;
  localStorage.setItem('ff-scratch-inflight-s1', JSON.stringify({
    braindumpId: 'bd1', hash: 'h', tailSceneId: 'e1', blocks: [{ b: 's1', h: String(h), l: 11 }], at: Date.now(),
  }));
};
const CONTINUED_BDS = { projectId: 's1', braindumps: [{ braindumpId: 'bd1', prose: 'x', continuationBlocks: 1 }] };

describe('a página que sai e a que abre depois (uma resposta atrasada)', () => {
  for (const via of ['o link do board', 'outra saída'] as const) {
    it(`sair por ${via}: o último texto vai na hora, e a resposta atrasada do save de antes não põe o texto velho por cima do novo`, async () => {
      const view = await mounted();
      const { answer } = lateFirstAnswer('e1');
      typeAt('b2', ' One.');
      await waitFor(() => expect(savesOf('e1').length).toBe(1), { timeout: 5000 }); // o debounce mandou; a resposta não veio
      typeAt('b2', ' Two.');
      await sleep(500);
      if (via === 'o link do board') fireEvent.click(screen.getByLabelText('Back to the board'));
      view.unmount();
      await sleep(50);
      expect(textOf('e1')).toContain('One. Two.'); // foi na saída, sem esperar a resposta
      const view2 = await mounted();
      expect(editor().getText()).toContain('One. Two.');
      typeAt('b2', ' NEW.');
      await waitFor(() => expect(textOf('e1')).toContain('NEW.'), { timeout: 5000 });
      const saves = savesOf('e1').length;
      await answer();
      await sleep(3500); // nem um debounce esquecido da página que saiu
      expect(textOf('e1')).toContain('One. Two. NEW.');
      expect(savesOf('e1').length).toBe(saves);
      view2.unmount();
    }, 30000);
  }

  it('várias cenas a gravar: um save que esperava a resposta da primeira não manda as outras depois de a página sair', async () => {
    server.set('e2', '<p data-line-type="scene" data-block-id="c1">EXT. YARD - DAY</p><p data-line-type="description" data-block-id="c2">Bob digs.</p>');
    server.set('__scratch__', '');
    A.listProjectEntities.mockImplementation(async () => ({
      entities: [{ id: 'e1', type: 'event', working_title: 'One' }, { id: 'e2', type: 'event', working_title: 'Two' }],
      edges: { precedes: [{ from: 'e1', to: 'e2' }], contains: [] },
    }));
    const view = await mounted();
    const { answer } = lateFirstAnswer('e1');
    typeAt('b2', ' One.');
    typeAt('c2', ' Deep.');
    await waitFor(() => expect(savesOf('e1').length).toBe(1), { timeout: 5000 });
    expect(savesOf('e2').length).toBe(0); // espera a resposta da e1
    view.unmount();
    await sleep(50);
    expect(textOf('e2')).toContain('Bob digs. Deep.'); // a saída manda tudo de uma vez
    const view2 = await mounted();
    typeAt('c2', ' NEW.');
    await waitFor(() => expect(textOf('e2')).toContain('NEW.'), { timeout: 5000 });
    await answer();
    await sleep(300);
    expect(textOf('e2')).toContain('Deep. NEW.');
    view2.unmount();
  }, 30000);

  it('sair com a escavação à espera de um save em voo: o texto vai na saída, e ela não grava o documento velho depois', async () => {
    inflight();
    const view = await mounted();
    const { answer } = lateFirstAnswer('e1');
    typeAt('b2', ' One.');
    await waitFor(() => expect(savesOf('e1').length).toBe(1), { timeout: 5000 });
    typeAt('b2', ' Two.');
    A.listProjectEntities.mockImplementation(async () => LANDED_CARDS);
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    await waitFor(() => expect(editor().isEditable).toBe(false), { timeout: 8000 }); // congelou, espera o save
    view.unmount();
    await sleep(50);
    expect(textOf('e1')).toContain('One. Two.');
    server.set('e1', E1.replace('Alice sits.', 'Alice sits. One. Two. NEW.')); // a página reaberta gravou
    const saves = A.saveSceneText.mock.calls.length;
    await answer();
    await sleep(500);
    expect(textOf('e1')).toContain('NEW.');
    expect(A.saveSceneText.mock.calls.length).toBe(saves);
    expect(lastPending()).toBe(false);
  }, 30000);

  for (const reopened of [true, false]) {
    it(`sair no meio das escritas da escavação ${reopened ? 'e reabrir: ela para, não grava por cima da página nova' : 'sem reabrir: ela termina (o texto não fica em dois lugares)'}`, async () => {
      continuation();
      const view = await mounted();
      A.listBraindumps.mockImplementation(async () => CONTINUED_BDS);
      const { answer } = lateFirstAnswer('e1', 'Rain falls.');
      await waitFor(() => expect(textOf('e1')).toContain('Rain falls.'), { timeout: 8000 });
      view.unmount();
      await sleep(50);
      expect(textOf('e1')).toContain('Rain falls.'); // a saída não põe de volta a e1 sem a continuação
      const view2 = reopened ? await mounted() : null;
      if (reopened) server.set('__scratch__', '<p data-line-type="description" data-block-id="s9">Typed on the new page.</p>');
      await answer();
      await sleep(400);
      expect(textOf('e1')).toContain('Rain falls.');
      expect(textOf('__scratch__')).toBe(reopened ? '|Typed on the new page.|' : '');
      expect(lastPending()).toBe(false);
      // a extração da cena que cresceu leva a cena INTEIRA, não só o que sobrou de um documento desmontado
      const extracted = A.enqueueSceneExtraction.mock.calls.map((c: any[]) => c[0]).filter((r: any) => r.eventId === 'e1');
      expect(extracted).toEqual([expect.objectContaining({ sceneText: expect.stringMatching(/Alice sits\.[\s\S]*Rain falls\./) })]);
      view2?.unmount();
    }, 30000);
  }

  it('trocar de story na mesma página no meio da escavação: a resposta atrasada não vira "cena apagada" na story nova', async () => {
    continuation();
    let go: (to: string) => void = () => undefined;
    const Nav = (): null => { go = useNavigate(); return null; };
    (global as any).__editor = undefined;
    const view = render(
      <MemoryRouter initialEntries={['/freeform/s1/script']}>
        <Nav />
        <Routes><Route path="/freeform/:storyId/script" element={<FreeformScript />} /></Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(editor()).toBeTruthy(), { timeout: 5000 });
    const F1 = '<p data-line-type="scene" data-block-id="f1b">INT. CAR - DAY</p><p data-line-type="description" data-block-id="f2b">Carol waves.</p>';
    const ofS1 = A.listSceneTexts.getMockImplementation()!;
    A.listSceneTexts.mockImplementation(async (req: any) => (req.projectId === 's2'
      ? { projectId: 's2', sceneTexts: [{ eventId: 'f1', html: server.get('f1') ?? F1, updatedAt: 't' }] }
      : ofS1(req)));
    A.listProjectEntities.mockImplementation(async (req: any) => (req.projectId === 's2'
      ? { entities: [{ id: 'f1', type: 'event', working_title: 'Car' }], edges: { precedes: [], contains: [] } }
      : ONE_CARD));
    A.listBraindumps.mockImplementation(async (req: any) => (req.projectId === 's2' ? { projectId: 's2', braindumps: [] } : CONTINUED_BDS));
    const { answer } = lateFirstAnswer('e1', 'Rain falls.');
    await waitFor(() => expect(textOf('e1')).toContain('Rain falls.'), { timeout: 8000 });
    act(() => go('/freeform/s2/script'));
    await waitFor(() => expect(editor().getText()).toContain('Carol waves.'), { timeout: 5000 });
    await answer(); // a e1 da story de antes, já com o documento da s2 na tela
    await sleep(200);
    typeAt('f2b', ' Hi.');
    await waitFor(() => expect(textOf('f1')).toContain('Hi.'), { timeout: 5000 });
    await sleep(200);
    const toS2 = A.saveSceneText.mock.calls.map((c: any[]) => c[0]).filter((r: any) => r.projectId === 's2').map((r: any) => r.eventId);
    expect(new Set(toS2)).toEqual(new Set(['f1']));
    expect(textOf('e1')).toContain('Rain falls.');
    view.unmount();
  }, 30000);
});

describe('uma escavação por vez', () => {
  const syncButton = (): HTMLElement => screen.getByRole('button', { name: /^(Syncing…|Sync board)$/ });

  it('"Sync board" com a escavação em curso: nenhuma segunda começa, e o texto digitado depois do reload fica', async () => {
    inflight();
    const view = await mounted();
    const ents = gate<any>();
    let lists = 0;
    A.listProjectEntities.mockImplementation(() => { lists++; return lists === 1 ? ents.p : Promise.resolve(LANDED_CARDS); });
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    await waitFor(() => expect(lists).toBe(1), { timeout: 8000 });
    fireEvent.click(syncButton());
    fireEvent.click(syncButton());
    await sleep(100);
    expect(lists).toBe(1);
    const old = editor();
    const reloadsBefore = A.listSceneTexts.mock.calls.length;
    await act(async () => { ents.open(LANDED_CARDS); });
    await waitFor(() => expect(editor()).not.toBe(old), { timeout: 5000 });
    expect(editor().isEditable).toBe(true);
    typeAt('s1', ' Lightning.');
    await waitFor(() => expect(textOf('__scratch__')).toContain('Lightning.'), { timeout: 5000 });
    expect(A.listSceneTexts.mock.calls.length).toBe(reloadsBefore + 1);
    expect(editor().getText()).toContain('Lightning.');
    view.unmount();
  }, 30000);

  it('"Sync board" com as listas fora do ar enquanto a escavação grava: as páginas seguem travadas até ela acabar', async () => {
    inflight();
    const view = await mounted();
    let lists = 0;
    A.listProjectEntities.mockImplementation(async () => { lists++; if (lists === 2) throw new Error('network'); return LANDED_CARDS; });
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    const rem = gate<any>();
    A.saveSceneText.mockImplementation(async (req: any) => { await rem.p; server.set(req.eventId, req.html); return { saved: true }; });
    await waitFor(() => expect(editor().isEditable).toBe(false), { timeout: 8000 });
    await waitFor(() => expect(A.saveSceneText.mock.calls.length).toBeGreaterThan(0), { timeout: 3000 });
    fireEvent.click(syncButton());
    await sleep(200);
    expect(editor().isEditable).toBe(false);
    expect(lists).toBe(1);
    const old = editor();
    await act(async () => { rem.open({}); });
    await waitFor(() => expect(editor()).not.toBe(old), { timeout: 5000 });
    view.unmount();
  }, 30000);

  it('as páginas travadas: o cabeçalho diz o que acontece, não "Saved", até elas voltarem', async () => {
    inflight();
    const view = await mounted();
    A.listProjectEntities.mockImplementation(async () => LANDED_CARDS);
    A.listBraindumps.mockImplementation(async () => LANDED_BDS);
    const rem = gate<any>();
    A.saveSceneText.mockImplementation(async (req: any) => { await rem.p; server.set(req.eventId, req.html); return { saved: true }; });
    await waitFor(() => expect(editor().isEditable).toBe(false), { timeout: 8000 });
    expect(await screen.findByText('Placing your new scenes… (typing is paused)')).toBeTruthy();
    expect(screen.queryByText('Saved')).toBeNull();
    const old = editor();
    await act(async () => { rem.open({}); });
    await waitFor(() => expect(editor()).not.toBe(old), { timeout: 5000 });
    await sleep(100);
    expect(editor().isEditable).toBe(true);
    expect(screen.queryByText(/Placing your new scenes/)).toBeNull();
    view.unmount();
  }, 30000);

  it('a aba escondida enquanto a página se reconstrói depois da escavação: o rascunho velho não volta por cima do resto', async () => {
    continuation();
    const view = await mounted();
    A.listBraindumps.mockImplementation(async () => CONTINUED_BDS);
    const old = editor();
    const read = gate<any>();
    const real = A.listSceneTexts.getMockImplementation()!;
    const readsBefore = A.listSceneTexts.mock.calls.length;
    const vis = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const hide = (): void => { vis.mockReturnValue('hidden'); document.dispatchEvent(new Event('visibilitychange')); vis.mockReturnValue('visible'); };
    let saves = -1;
    A.listSceneTexts.mockImplementation(async (...args: any[]) => {
      if (saves < 0) { // a leitura começa: o documento velho ainda está montado por um instante
        saves = A.saveSceneText.mock.calls.length;
        hide();
      }
      await read.p;
      return real(...args);
    });
    try {
      await waitFor(() => expect(A.listSceneTexts.mock.calls.length).toBe(readsBefore + 1), { timeout: 9000 });
      await sleep(200);
      act(hide); // e de novo, já sem editor nenhum na tela
      await sleep(200);
    } finally {
      vis.mockRestore();
    }
    expect(textOf('__scratch__')).toBe(''); // o que a escavação deixou no servidor
    expect(A.saveSceneText.mock.calls.length).toBe(saves);
    expect(textOf('e1')).toContain('Rain falls.');
    await act(async () => { read.open({}); });
    await waitFor(() => expect(editor()).not.toBe(old), { timeout: 5000 });
    expect(editor().getText().match(/Rain falls\./g)).toHaveLength(1);
    view.unmount();
  }, 30000);
});

describe('o motor pede o save que a página segura', () => {
  it('um save que falhou: o flush entregue ao motor grava de novo; a página que saiu não grava mais nada por ele', async () => {
    const view = await mounted();
    let offline = true;
    A.saveSceneText.mockImplementation(async (req: any) => { if (offline) throw new Error('offline'); server.set(req.eventId, req.html); return { saved: true }; });
    typeAt('b2', ' More.');
    expect(await screen.findByText(/Save failed/, undefined, { timeout: 5000 })).toBeTruthy();
    const held = F.setFdxScriptPending.mock.calls.filter((c: any[]) => c[1] === true);
    const holder = held[held.length - 1][2];
    expect(typeof holder?.flush).toBe('function');
    offline = false;
    await act(async () => { await holder.flush(); });
    expect(textOf('e1')).toContain('More.');
    await waitFor(() => expect(lastPending()).toBe(false));
    expect(F.setFdxScriptPending.mock.calls.every((c: any[]) => c[2] === holder)).toBe(true); // uma página, um dono da espera
    view.unmount();
    await sleep(50);
    const saves = A.saveSceneText.mock.calls.length;
    await holder.flush();
    expect(A.saveSceneText.mock.calls.length).toBe(saves);
  }, 30000);
});

describe('o pacote aquecido no hover de "Script →"', () => {
  it('com uma escrita do cowork depois da leitura dele, a página lê de novo; sem ela, usa o pacote', async () => {
    let t0 = Date.now();
    prefetchScriptData('s1', 'tok');
    F.fdxCoworkWroteSince.mockImplementation((_sid: string, ev: string, since: number) => ev === 'e1' && since <= t0 + 100);
    await sleep(200);
    const view = await mounted();
    await sleep(200);
    expect(A.listSceneTexts).toHaveBeenCalledTimes(2); // o aquecimento + a leitura da página
    view.unmount();
    await sleep(100);

    A.listSceneTexts.mockClear();
    F.fdxCoworkWroteSince.mockImplementation(() => false);
    t0 = Date.now();
    prefetchScriptData('s1', 'tok');
    await sleep(200);
    const view2 = await mounted();
    await sleep(200);
    expect(A.listSceneTexts).toHaveBeenCalledTimes(1); // só o aquecimento
    view2.unmount();
  }, 30000);
});
