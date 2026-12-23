/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A página de um link compartilhado: mostra só o que o escopo trouxe, sem nada
// editável, e explica quando o link não abre. `craco test`.
jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn() }));
jest.mock('../../lib/ipcClient', () => ({ isDesktop: jest.fn(() => false), openExternal: jest.fn(async () => undefined) }));
jest.mock('../../lib/shareLinks', () => ({
  ...jest.requireActual('../../lib/shareLinks'),
  fetchSharedStory: jest.fn(),
  listShareFeedback: jest.fn(),
}));

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fetchAuthSession } from 'aws-amplify/auth';
import { SharedStoryError, fetchSharedStory, listShareFeedback } from '../../lib/shareLinks';
import { isDesktop, openExternal } from '../../lib/ipcClient';
import { rememberReturnPath } from '../../lib/returnPath';
import SharedStory from './shared-story';

const BOARD = {
  sections: [
    { id: 'loose_0', title: '', scenes: [{ id: 'e1', number: 1, title: 'Empty crate', summary: 'Voss finds nothing.', characters: ['Voss'], location: 'Harbor warehouse' }] },
    { id: 's1', title: 'Act II', summary: 'The net closes.', scenes: [{ id: 'e2', number: 2, title: 'The pier', summary: '', characters: [] }] },
  ],
  characters: [{ name: 'Voss', description: 'A tired detective.', scenes: 1 }],
  locations: [{ name: 'Harbor warehouse', description: '' }],
};
const SCRIPT = { scenes: [{ id: 'e1', title: 'Empty crate', blocks: [{ type: 'scene', text: 'INT. WAREHOUSE - NIGHT' }, { type: 'character', text: 'VOSS' }, { type: 'dialogue', text: 'Empty.' }] }] };
const story = (snapshot: Record<string, unknown>, scope = 'both') => ({ token: 'tok', scope, title: 'My Story', createdAt: '2026-11-17T12:00:00.000Z', snapshot: { v: 1, ...snapshot } });

const show = (path = '/share/tok') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/share/:token" element={<SharedStory />} />
        <Route path="/login" element={<div>login page</div>} />
      </Routes>
    </MemoryRouter>,
  );

/** O palco no retrato (links novos): onde cada card está e o que os liga. */
const CANVAS = {
  cards: [{ id: 'e1', kind: 'scene', x: 400, y: 20 }, { id: 'e2', kind: 'scene', x: 400, y: 260 }],
  thread: [['e1', 's1']], boxes: [{ id: 's1', members: ['e2'] }], involves: [], bonds: [],
};
const width = window.innerWidth;

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  (fetchAuthSession as jest.Mock).mockResolvedValue({});
  (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: BOARD, script: SCRIPT }));
});

describe('SharedStory (/share/:token)', () => {
  it('abre o link pelo token, sem sessão, e mostra o título com o selo de somente leitura', async () => {
    show();
    expect(await screen.findByRole('heading', { name: 'My Story' })).toBeInTheDocument();
    expect(fetchSharedStory).toHaveBeenCalledWith('tok', null);
    expect(screen.getByTestId('shared-readonly')).toHaveTextContent('Read-only preview');
  });

  it('com sessão, manda o token dela junto (links só para logados)', async () => {
    (fetchAuthSession as jest.Mock).mockResolvedValue({ tokens: { idToken: { toString: () => 'jwt' } } });
    show();
    await screen.findByRole('heading', { name: 'My Story' });
    expect(fetchSharedStory).toHaveBeenCalledWith('tok', 'jwt');
  });

  it('roteiro e board: abre no board, com cenas, sequência, elenco e locais; a aba Script mostra as páginas', async () => {
    show();
    expect(await screen.findByTestId('shared-board')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Beats' }));
    expect(screen.getAllByTestId('shared-scene').map((el) => el.textContent)).toEqual([
      expect.stringContaining('SC 01Empty crate'), expect.stringContaining('SC 02The pier'),
    ]);
    expect(screen.getByRole('heading', { name: 'Act II' })).toBeInTheDocument();
    expect(screen.getByText('A tired detective.')).toBeInTheDocument();
    expect(screen.queryByTestId('shared-script')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(screen.getByTestId('shared-script')).toHaveTextContent('INT. WAREHOUSE - NIGHT');
    expect(screen.getByTestId('shared-script')).toHaveTextContent('Empty.');
    expect(screen.queryByTestId('shared-board')).toBeNull();
  });

  it('só o board: sem abas e sem roteiro', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: BOARD }, 'board'));
    show();
    expect(await screen.findByTestId('shared-board')).toBeInTheDocument();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByTestId('shared-script')).toBeNull();
  });

  it('só o roteiro: abre direto nas páginas, sem board', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ script: SCRIPT }, 'script'));
    show();
    expect(await screen.findByTestId('shared-script')).toHaveTextContent('VOSS');
    expect(screen.queryByTestId('shared-board')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('nada na página é editável', async () => {
    const editable = () => ['textbox', 'combobox', 'listbox', 'checkbox', 'spinbutton', 'slider', 'switch'].flatMap((role) => screen.queryAllByRole(role));
    show();
    await screen.findByTestId('shared-board');
    expect(editable()).toEqual([]);
    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(editable()).toEqual([]);
  });

  it('com o palco no retrato o board abre em Master (os cards onde o roteirista os deixou); Beats troca para a grade', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: { ...BOARD, canvas: CANVAS } }, 'board'));
    show();
    expect(await screen.findByTestId('shared-canvas')).toBeInTheDocument();
    expect(screen.getAllByTestId('canvas-scene')).toHaveLength(2);
    expect(screen.queryByTestId('shared-beats')).toBeNull();
    expect(screen.getByRole('button', { name: 'Master' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Beats' }));
    expect(screen.getByTestId('shared-beats')).toBeInTheDocument();
    expect(screen.queryByTestId('shared-canvas')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Master' }));
    expect(screen.getByTestId('shared-canvas')).toBeInTheDocument();
  });

  it('numa tela estreita a leitura começa pelos Beats, com o Master a um toque', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 375, configurable: true, writable: true });
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: { ...BOARD, canvas: CANVAS } }, 'board'));
    show();
    expect(await screen.findByTestId('shared-beats')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Master' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('link antigo (sem o palco no retrato): o palco é montado na hora, e também dá para arrumar', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: BOARD }, 'board'));
    show();
    expect(await screen.findByTestId('shared-canvas')).toBeInTheDocument();
    expect(screen.getAllByTestId('canvas-scene')).toHaveLength(2);
    expect(screen.getAllByTestId('canvas-character')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Beats' })).toBeInTheDocument();
  });

  it('o que o visitante arruma fica guardado por link, no navegador dele', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: { ...BOARD, canvas: CANVAS } }, 'board'));
    show();
    const crate = await screen.findByRole('button', { name: /SC 01 Empty crate/ });
    const pointer = (target: Element | Window, type: string, x: number, y: number) =>
      act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 })); });
    pointer(crate, 'pointerdown', 10, 10);
    pointer(window, 'pointermove', 60, 40);
    pointer(window, 'pointerup', 60, 40);
    expect(JSON.parse(localStorage.getItem('ff-share-stage:tok') ?? 'null')).toEqual({ e1: { x: 450, y: 50 } });
  });

  describe('link ao vivo', () => {
    const live = (over: Record<string, unknown> = {}) => ({ ...story({ board: BOARD, script: SCRIPT }), mode: 'live', asOf: '2026-11-18T15:04:00.000Z', ...over });
    const renamed = { ...BOARD, sections: [{ ...BOARD.sections[0], scenes: [{ ...BOARD.sections[0].scenes[0], title: 'Empty crate (rewritten)' }] }, BOARD.sections[1]] };

    it('diz que é ao vivo e de quando é a leitura; um link de retrato não tem selo nem botão de atualizar', async () => {
      (fetchSharedStory as jest.Mock).mockResolvedValue(live());
      const { unmount } = show();
      expect(await screen.findByTestId('shared-live')).toHaveTextContent('Live');
      expect(screen.getByText(/A read-only preview of the story as it is now \(read at \d{1,2}:04 [AP]M\)\./)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
      unmount();

      (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: BOARD, script: SCRIPT }));
      show();
      await screen.findByTestId('shared-board');
      expect(screen.queryByTestId('shared-live')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
      expect(screen.getByText(/Later changes are not shown here\./)).toBeInTheDocument();
    });

    it('Refresh relê a história e o leitor fica onde estava (a aba e a vista)', async () => {
      (fetchSharedStory as jest.Mock).mockResolvedValueOnce(live()).mockResolvedValueOnce(live({ snapshot: { v: 1, board: renamed, script: SCRIPT }, asOf: '2026-11-18T15:09:00.000Z' }));
      show();
      await screen.findByTestId('shared-board');
      fireEvent.click(screen.getByRole('button', { name: 'Beats' }));
      expect(screen.queryByText('Empty crate (rewritten)')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expect(await screen.findByText('Empty crate (rewritten)')).toBeInTheDocument();
      expect(fetchSharedStory).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('shared-beats')).toBeInTheDocument(); // não voltou para o Master
      expect(screen.getByText(/read at \d{1,2}:09 [AP]M/)).toBeInTheDocument();
    });

    it('se a releitura falha, o que estava na tela fica e a página avisa; se o link foi revogado, a página diz', async () => {
      (fetchSharedStory as jest.Mock)
        .mockResolvedValueOnce(live())
        .mockRejectedValueOnce(new SharedStoryError('failed', 'Could not open this link.'))
        .mockRejectedValueOnce(new SharedStoryError('not-found', 'This link is not available.'));
      show();
      await screen.findByTestId('shared-board');
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expect(await screen.findByText(/Could not refresh just now\./)).toBeInTheDocument();
      expect(screen.getByTestId('shared-board')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('This link is no longer available');
    });

    it('voltar para a aba relê sozinho, mas só se a leitura já tiver mais de meio minuto', async () => {
      (fetchSharedStory as jest.Mock).mockResolvedValue(live());
      const clock = jest.spyOn(Date, 'now');
      const t0 = 1_800_000_000_000;
      clock.mockReturnValue(t0);
      show();
      await screen.findByTestId('shared-board');
      const back = () => act(() => { document.dispatchEvent(new Event('visibilitychange')); });

      clock.mockReturnValue(t0 + 10_000);
      back();
      expect(fetchSharedStory).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(t0 + 31_000);
      back();
      await waitFor(() => expect(fetchSharedStory).toHaveBeenCalledTimes(2));
      clock.mockRestore();
    });
  });

  it('o roteiro sai em folhas', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ script: SCRIPT }, 'script'));
    show();
    await screen.findByTestId('shared-script');
    expect(screen.getAllByTestId('shared-page')).toHaveLength(1);
    expect(screen.getByText('INT. WAREHOUSE - NIGHT')).toHaveStyle({ fontWeight: 700 });
  });

  it('o botão de tema troca claro/escuro e guarda a escolha, a mesma do board (ff-theme)', async () => {
    show();
    await screen.findByTestId('shared-board');
    const toggle = screen.getByTestId('shared-theme-toggle');
    expect(toggle).toHaveAccessibleName('Switch to dark mode');
    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName('Switch to light mode');
    expect(localStorage.getItem('ff-theme')).toBe('dark');
    fireEvent.click(toggle);
    expect(toggle).toHaveAccessibleName('Switch to dark mode');
    expect(localStorage.getItem('ff-theme')).toBe('light');
  });

  it('quem já usa o tema escuro no app abre o link no escuro; o botão existe também na tela de erro', async () => {
    localStorage.setItem('ff-theme', 'dark');
    (fetchSharedStory as jest.Mock).mockRejectedValue(new SharedStoryError('not-found', 'This link is not available.'));
    show();
    await screen.findByRole('alert');
    expect(screen.getByTestId('shared-theme-toggle')).toHaveAccessibleName('Switch to light mode');
  });

  it('link revogado ou inexistente: explica, sem botão de tentar de novo', async () => {
    (fetchSharedStory as jest.Mock).mockRejectedValue(new SharedStoryError('not-found', 'This link is not available.'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('This link is no longer available');
    expect(screen.queryByText('Try again')).toBeNull();
  });

  it('link só para logados: pede o sign-in', async () => {
    (fetchSharedStory as jest.Mock).mockRejectedValue(new SharedStoryError('sign-in', 'Sign in to open this link.'));
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign in to open this link');
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('falha de rede: "Try again" refaz a leitura', async () => {
    (fetchSharedStory as jest.Mock).mockRejectedValueOnce(new SharedStoryError('failed', 'Could not open this link. Check your connection and try again.'));
    show();
    fireEvent.click(await screen.findByText('Try again'));
    expect(await screen.findByTestId('shared-board')).toBeInTheDocument();
    expect(fetchSharedStory).toHaveBeenCalledTimes(2);
  });
});

/* eslint-disable testing-library/no-node-access -- o board do Sandbox é lido pelos seus data-attributes, como no teste dele */
describe('board do Sandbox (links de 26/nov/2026 em diante)', () => {
  const SANDBOX = {
    entities: [
      { id: 'e1', type: 'event', state: 'parked', working_title: 'Empty crate', summary: 'Voss finds nothing.' },
      { id: 'e2', type: 'event', state: 'parked', working_title: 'The pier' },
      { id: 's1', type: 'sequence', state: 'parked', working_title: 'Act II' },
      { id: 'c1', type: 'character', state: 'parked', working_name: 'Voss', description: 'A tired detective.' },
    ],
    edges: { precedes: [{ from: 'e1', to: 'e2' }], contains: [{ from: 's1', to: 'e2' }], involves: [{ from: 'e1', to: 'c1' }] },
    fragments: [{ id: 'f1', kind: 'idea', author: 'extractor', text: 'The chalk marks are wiped.', source: '', label: '', about: '', open: true, dumpId: '', attachedTo: null, clusterId: null, createdAt: '2026-11-01T00:00:00Z' }],
    world: [],
    positions: { e1: { x: 100, y: 120 } },
  };
  const views = () => Array.from(document.querySelectorAll('[data-view-switcher] [data-view]')).map((b) => b.getAttribute('data-view'));

  it('abre no board do Sandbox, com as vistas dele no lugar de Master/Beats; os cards estão onde o roteirista os deixou e nada é campo', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: { ...BOARD, sandbox: SANDBOX }, script: SCRIPT }));
    show();
    expect(await screen.findByTestId('shared-sandbox')).toBeInTheDocument();
    expect(views()).toEqual(['board', 'scenes', 'characters', 'world']);
    expect(screen.queryByRole('group', { name: 'Board view' })).toBeNull();
    expect(screen.getAllByText(/Empty crate/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Act II/).length).toBeGreaterThan(0);
    expect(screen.getByText('The chalk marks are wiped.')).toBeInTheDocument();
    expect((document.querySelector('[data-stage-item="e1"]') as HTMLElement).style.transform).toContain('translate(100px, 120px)');
    expect(document.querySelectorAll('input, textarea, [contenteditable]').length).toBe(0);
    // O roteiro continua a um clique, e volta.
    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(screen.getByText('INT. WAREHOUSE - NIGHT')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Board' }));
    expect(screen.getByTestId('shared-sandbox')).toBeInTheDocument();
  });

  it('o que o visitante arrasta fica guardado por link; "Reset cards" devolve', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: { ...BOARD, sandbox: SANDBOX } }, 'board'));
    show();
    await screen.findByTestId('shared-sandbox');
    const card = document.querySelector('[data-stage-item="e2"]') as HTMLElement;
    const pointer = (target: Element | Window, type: string, x: number, y: number) =>
      act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 })); });
    pointer(card, 'pointerdown', 300, 300);
    pointer(card, 'pointermove', 360, 340);
    pointer(card, 'pointerup', 360, 340);
    const kept = JSON.parse(localStorage.getItem('ff-share-sandbox:tok') ?? '{}');
    expect(kept.e2).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Reset cards' }));
    expect(localStorage.getItem('ff-share-sandbox:tok')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset cards' })).toBeNull();
  });
});

describe('a logo no cabeçalho (01/dez/2026)', () => {
  it('é a logo da Home, como link para o site; na web é um link comum', async () => {
    show();
    await screen.findByRole('heading', { name: 'My Story' });
    const link = screen.getByTestId('shared-logo');
    expect(link).toHaveAttribute('href', 'https://filmassistant.io');
    expect(link.querySelector('img')).toHaveAttribute('alt', 'FilmAssistant');
    expect(screen.queryByText('FilmAssistant')).toBeNull(); // a palavra saiu; só a imagem
    fireEvent.click(link);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('no app desktop abre o site no navegador de fora, sem levar a janela do app', async () => {
    (isDesktop as jest.Mock).mockReturnValue(true);
    try {
      show();
      await screen.findByRole('heading', { name: 'My Story' });
      const link = screen.getByTestId('shared-logo');
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
      link.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(openExternal).toHaveBeenCalledWith('https://filmassistant.io');
    } finally {
      (isDesktop as jest.Mock).mockReturnValue(false);
    }
  });

  it('um arquivo por tema (04/dez/2026): o lockup preto no claro, solto; a logo branca da nav no escuro', async () => {
    show();
    await screen.findByRole('heading', { name: 'My Story' });
    const link = screen.getByTestId('shared-logo');
    const img = () => link.querySelector('img') as HTMLImageElement;
    expect(img().getAttribute('src')).toBe('lockup_FilmAssistant_black.png');
    expect(link.style.background).toBe(''); // sem o pill escuro de antes
    fireEvent.click(screen.getByTestId('shared-theme-toggle'));
    expect(img().getAttribute('src')).toBe('fa-logo-nav.png');
    expect(link.style.background).toBe('');
  });

  it('a logo também está na tela de erro e na de carregamento', async () => {
    (fetchSharedStory as jest.Mock).mockRejectedValue(new SharedStoryError('not-found', 'gone'));
    show();
    await screen.findByRole('alert');
    expect(screen.getByTestId('shared-logo')).toHaveAttribute('href', 'https://filmassistant.io');
  });
});

describe('SharedStory — barras de rolagem', () => {
  it('as da história: o board e os dois rolos do roteiro usam a classe, e a página traz as regras dela no tema', async () => {
    const sandbox = { entities: [{ id: 'e1', type: 'event', state: 'parked', working_title: 'Empty crate' }], edges: {}, fragments: [], world: [], positions: {} };
    (fetchSharedStory as jest.Mock).mockResolvedValue(story({ board: { ...BOARD, sandbox }, script: SCRIPT }));
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true, writable: true }); // com o painel de cenas aberto
    show();
    expect(await screen.findByTestId('shared-sandbox-stage')).toHaveClass('cb-scroll');
    expect(screen.getByTestId('shared-scroll-css')).toHaveTextContent('scrollbar-color:rgba(0,0,0,0.18) transparent');
    fireEvent.click(screen.getByTestId('shared-theme-toggle'));
    expect(screen.getByTestId('shared-scroll-css')).toHaveTextContent('scrollbar-color:rgba(255,255,255,0.14) transparent');
    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(screen.getByTestId('shared-script-scroll')).toHaveClass('cb-scroll');
    // eslint-disable-next-line testing-library/no-node-access -- o rolo do painel não tem papel próprio
    expect(screen.getByTestId('script-nav').querySelector('.cb-scroll')).not.toBeNull();
  });
});

describe('SharedStory — feedback', () => {
  const withFeedback = (snapshot: Record<string, unknown>) => ({ ...story(snapshot), feedback: true });
  beforeEach(() => {
    (fetchAuthSession as jest.Mock).mockResolvedValue({ tokens: { idToken: { toString: () => 'jwt', payload: { preferred_username: 'Bia' } } } });
    (listShareFeedback as jest.Mock).mockResolvedValue({ owner: false, feedback: [] });
  });

  it('o botão só existe quando o serviço recebe feedback', async () => {
    show();
    await screen.findByRole('heading', { name: 'My Story' });
    expect(screen.queryByTestId('shared-feedback-toggle')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(screen.queryByTestId('script-feedback')).toBeNull();
  });

  it('abre e fecha o painel; fechar não perde o que foi escrito', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(withFeedback({ board: BOARD, script: SCRIPT }));
    show();
    fireEvent.click(await screen.findByTestId('shared-feedback-toggle'));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Your feedback' }), { target: { value: 'So far so good' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close feedback' }));
    await waitFor(() => expect(screen.queryByTestId('feedback-panel')).toBeNull()); // depois de sair deslizando
    fireEvent.click(screen.getByTestId('shared-feedback-toggle'));
    expect(await screen.findByRole('textbox', { name: 'Your feedback' })).toHaveValue('So far so good');
  });

  it('de volta do login do Google, o painel já está aberto, e a volta vale uma vez só', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(withFeedback({ board: BOARD }));
    rememberReturnPath('/share/tok');
    const { unmount } = show();
    expect(await screen.findByTestId('feedback-panel')).toBeInTheDocument();
    unmount();
    show();
    await screen.findByRole('heading', { name: 'My Story' });
    expect(screen.queryByTestId('feedback-panel')).toBeNull();
  });

  it('com o painel fechado, a carta e a cena com feedback já aparecem marcadas; sem login, nada', async () => {
    const sandbox = { entities: [{ id: 'e1', type: 'event', state: 'parked', working_title: 'Empty crate' }], edges: {}, fragments: [], world: [], positions: {} };
    (fetchSharedStory as jest.Mock).mockResolvedValue(withFeedback({ board: { ...BOARD, sandbox }, script: SCRIPT }));
    const f = (id: string) => ({ id, name: 'Bia', text: 'x', createdAt: '2026-12-21T12:00:00.000Z', mine: true, target: { kind: 'scene', id: 'e1', title: 'Empty crate' } });
    (listShareFeedback as jest.Mock).mockResolvedValue({ owner: false, feedback: [f('1'), f('2')] });
    const { unmount } = show();
    expect(await screen.findByTestId('feedback-marks')).toHaveTextContent('[data-stage-item="e1"]::after{content:"2"');
    expect(screen.queryByTestId('feedback-panel')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Script' }));
    expect(screen.getByRole('button', { name: 'Give feedback on Empty crate, 2 already here' })).toHaveTextContent('2');
    unmount();

    (fetchAuthSession as jest.Mock).mockResolvedValue({});
    (listShareFeedback as jest.Mock).mockClear();
    show();
    fireEvent.click(await screen.findByRole('tab', { name: 'Script' }));
    expect(screen.getByRole('button', { name: 'Give feedback on Empty crate' })).toBeInTheDocument();
    expect(listShareFeedback).not.toHaveBeenCalled();
  });

  it('a volta do Google traz o rascunho, o assunto e a aba do roteiro', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(withFeedback({ board: BOARD, script: SCRIPT }));
    rememberReturnPath('/share/tok', { draft: 'Half a thought', about: { kind: 'scene', id: 'e1', title: 'Empty crate' }, tab: 'script' });
    show();
    expect(await screen.findByRole('textbox', { name: 'Your feedback' })).toHaveValue('Half a thought');
    expect(screen.getByRole('button', { name: 'Scene: Empty crate' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('shared-script')).toBeInTheDocument();
  });

  it('de volta ao Sandbox sem rascunho, o assunto não se perde quando o board monta', async () => {
    const sandbox = { entities: [{ id: 'e1', type: 'event', state: 'parked', working_title: 'Empty crate' }], edges: {}, fragments: [], world: [], positions: {} };
    (fetchSharedStory as jest.Mock).mockResolvedValue(withFeedback({ board: { ...BOARD, sandbox } }));
    rememberReturnPath('/share/tok', { draft: '', about: { kind: 'scene', id: 'e1', title: 'Empty crate' }, tab: 'board' });
    show();
    expect(await screen.findByTestId('shared-sandbox')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Scene: Empty crate' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('o botão ao lado da cena, no roteiro, abre o painel já com ela como assunto', async () => {
    (fetchSharedStory as jest.Mock).mockResolvedValue(withFeedback({ board: BOARD, script: SCRIPT }));
    show();
    fireEvent.click(await screen.findByRole('tab', { name: 'Script' }));
    fireEvent.click(screen.getByRole('button', { name: 'Give feedback on Empty crate' }));
    expect(await screen.findByRole('button', { name: 'Scene: Empty crate' })).toHaveAttribute('aria-pressed', 'true');
  });
});
