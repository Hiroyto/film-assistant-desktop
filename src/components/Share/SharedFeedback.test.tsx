/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// O painel de feedback de um link: exige login, o autor lê todos, um leitor só
// os seus, e o que se escreveu não se perde. `craco test`.
jest.mock('aws-amplify/auth', () => ({ fetchAuthSession: jest.fn() }));
jest.mock('../Login/AuthModal', () => ({
  __esModule: true,
  default: ({ onClose }: { onClose: () => void }) => <div>sign-in form<button type="button" onClick={onClose}>close sign-in</button></div>,
}));
jest.mock('../../lib/shareLinks', () => ({
  ...jest.requireActual('../../lib/shareLinks'),
  addShareFeedback: jest.fn(), listShareFeedback: jest.fn(), deleteShareFeedback: jest.fn(),
}));

import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fetchAuthSession } from 'aws-amplify/auth';
import { Hub } from 'aws-amplify/utils';
import { addShareFeedback, deleteShareFeedback, listShareFeedback, type FeedbackTarget, type ShareFeedback } from '../../lib/shareLinks';
import { clearReturnPath, rememberReturnPath, returnNote, returnPath } from '../../lib/returnPath';
import { FeedbackPanel } from './SharedFeedback';
import { feedbackMarks, useShareFeedback } from './useShareFeedback';
import { feedbackMarksCss } from './feedbackMotion';

const CRATE: FeedbackTarget = { kind: 'scene', id: 'e1', title: 'Empty crate' };
const VOSS: FeedbackTarget = { kind: 'character', id: 'c1', title: 'Voss' };
const note = (over: Partial<ShareFeedback> = {}): ShareFeedback => ({ id: '1766318400000-a', name: 'Bia', text: 'Loved it.', createdAt: '2026-12-21T12:00:00.000Z', mine: true, ...over });
const signedIn = (payload: Record<string, unknown> = { preferred_username: 'Bia' }, jwt = 'jwt') =>
  (fetchAuthSession as jest.Mock).mockResolvedValue({ tokens: { idToken: { toString: () => jwt, payload } } });
const signedOut = () => (fetchAuthSession as jest.Mock).mockResolvedValue({});

const onClose = jest.fn();
const onSignIn = jest.fn();
/** A página em volta: guarda o rascunho e o assunto. */
function Page({ opened = null, start = null, narrow = false, shown = true, parts = { board: true, script: true } }: { opened?: FeedbackTarget | null; start?: FeedbackTarget | null; narrow?: boolean; shown?: boolean; parts?: { board: boolean; script: boolean } }) {
  const [draft, setDraft] = useState('');
  const [about, setAbout] = useState<FeedbackTarget | null>(start);
  const store = useShareFeedback('tok_1', true);
  if (!shown) return null;
  return (
    <FeedbackPanel
      store={store} dark={false} narrow={narrow} draft={draft} onDraft={setDraft} about={about} onAbout={setAbout} opened={opened}
      onSent={() => { setDraft(''); setAbout(opened); }} onSignIn={onSignIn} parts={parts} onClose={onClose}
    />
  );
}
const field = async (): Promise<HTMLTextAreaElement> => (await screen.findByRole('textbox', { name: 'Your feedback' })) as HTMLTextAreaElement;
const write = async (text: string) => { fireEvent.change(await field(), { target: { value: text } }); };
const sendButton = () => screen.getByRole('button', { name: /^(send feedback|sending…|sent)$/i });

beforeEach(() => {
  sessionStorage.clear();
  onClose.mockReset();
  onSignIn.mockReset();
  signedIn();
  (listShareFeedback as jest.Mock).mockReset().mockResolvedValue({ owner: false, feedback: [] });
  (addShareFeedback as jest.Mock).mockReset().mockImplementation(async (r: { text: string; target?: FeedbackTarget }) => note({ id: '1766318500000-b', text: r.text, target: r.target }));
  (deleteShareFeedback as jest.Mock).mockReset().mockResolvedValue(undefined);
});

describe('FeedbackPanel', () => {
  it('sem login: não há onde escrever nem leitura dos feedbacks, só o convite para entrar', async () => {
    signedOut();
    render(<Page />);
    expect(await screen.findByRole('button', { name: 'Sign in to leave feedback' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(listShareFeedback).not.toHaveBeenCalled();
  });

  it('entrar abre o login por cima da página, com a volta guardada antes; fechar esquece a volta', async () => {
    signedOut();
    onSignIn.mockImplementation(() => rememberReturnPath('/share/tok_1'));
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to leave feedback' }));
    expect(await screen.findByText('sign-in form')).toBeInTheDocument();
    expect(returnPath()).toBe('/share/tok_1');
    fireEvent.click(screen.getByText('close sign-in'));
    expect(screen.queryByText('sign-in form')).toBeNull();
    expect(returnPath()).toBeNull();
  });

  it('quando o login passa, o formulário aparece sem recarregar a página', async () => {
    signedOut();
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in to leave feedback' }));
    await screen.findByText('sign-in form');
    signedIn();
    act(() => { Hub.dispatch('auth', { event: 'signedIn' } as never); });
    expect(await field()).toBeInTheDocument();
    expect(screen.queryByText('sign-in form')).toBeNull();
    expect(returnPath()).toBeNull();
    expect(listShareFeedback).toHaveBeenCalledWith({ token: 'tok_1' }, 'jwt');
  });

  it('quem já entrou por outra aba não vê o login (o Amplify recusaria): o painel segue', async () => {
    signedOut();
    render(<Page />);
    const button = await screen.findByRole('button', { name: 'Sign in to leave feedback' });
    signedIn();
    fireEvent.click(button);
    expect(await field()).toBeInTheDocument();
    expect(screen.queryByText('sign-in form')).toBeNull();
    expect(onSignIn).not.toHaveBeenCalled();
  });

  it('sem rede para renovar a sessão não é "sem login": diz o que houve, deixa tentar de novo e não perde o texto', async () => {
    (fetchAuthSession as jest.Mock).mockRejectedValue(new TypeError('Failed to fetch'));
    render(<Page />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check your sign-in.');
    expect(screen.queryByTestId('feedback-signed-out')).toBeNull();
    signedIn();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await write('Long thoughts');
    (fetchAuthSession as jest.Mock).mockRejectedValue(new TypeError('Failed to fetch'));
    fireEvent.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check your sign-in.');
    expect(await field()).toHaveValue('Long thoughts');
  });

  it('enquanto envia o campo trava; fechar e reabrir o painel não deixa mandar duas vezes, e o enviado entra na lista', async () => {
    let done: (f: ShareFeedback) => void = () => undefined;
    (addShareFeedback as jest.Mock).mockImplementation(() => new Promise((r) => { done = r; }));
    const { rerender } = render(<Page />);
    await write('One note');
    fireEvent.click(sendButton());
    await waitFor(() => expect(addShareFeedback).toHaveBeenCalledTimes(1));
    expect(await field()).toHaveAttribute('readonly');
    rerender(<Page shown={false} />);
    rerender(<Page />);
    await field();
    expect(sendButton()).toBeDisabled();
    (listShareFeedback as jest.Mock).mockResolvedValue({ owner: false, feedback: [note({ text: 'One note' })] });
    await act(async () => { done(note({ text: 'One note' })); });
    expect(await screen.findByTestId('feedback-item')).toHaveTextContent('One note');
    expect(await field()).toHaveValue('');
    expect(addShareFeedback).toHaveBeenCalledTimes(1);
  });

  it('a dica só fala do que o link tem', async () => {
    const { unmount } = render(<Page parts={{ board: true, script: false }} />);
    await field();
    expect(screen.getByText(/open its card on the board\.$/)).toBeInTheDocument();
    unmount();
    render(<Page parts={{ board: false, script: false }} />);
    await field();
    expect(screen.queryByText(/To write about one part/)).toBeNull();
  });

  it('manda sobre a história inteira, assina com o nome da conta, limpa o campo e mostra o enviado', async () => {
    render(<Page />);
    await field();
    expect(screen.getByText(/Only the writer reads this, signed “Bia”/)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    await write('  The ending drags.  ');
    fireEvent.click(sendButton());
    expect(await screen.findByTestId('feedback-item')).toHaveTextContent('The ending drags.');
    expect(addShareFeedback).toHaveBeenCalledWith({ token: 'tok_1', text: 'The ending drags.' }, 'jwt'); // sem alvo
    expect(await field()).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Sent' })).toHaveAttribute('data-phase', 'sent');
    expect(screen.getByText('Your feedback was sent.')).toBeInTheDocument();
  });

  it('o botão passa por enviando e enviado, e volta ao normal quando se escreve de novo', async () => {
    let done: (f: ShareFeedback) => void = () => undefined;
    (addShareFeedback as jest.Mock).mockImplementation(() => new Promise((r) => { done = r; }));
    render(<Page />);
    await write('One');
    expect(sendButton()).toHaveAttribute('data-phase', 'idle');
    fireEvent.click(sendButton());
    expect(await screen.findByRole('button', { name: 'Sending…' })).toHaveAttribute('data-phase', 'sending');
    await waitFor(() => expect(addShareFeedback).toHaveBeenCalled());
    await act(async () => { done(note({ text: 'One' })); });
    expect(screen.getByRole('button', { name: 'Sent' })).toBeInTheDocument();
    await write('Two');
    expect(sendButton()).toHaveAttribute('data-phase', 'idle');
    expect(sendButton()).toBeEnabled();
  });

  it('a caixa de texto vira o feedback: a nota nova sai de onde a caixa estava; as que já estavam não se animam', async () => {
    (listShareFeedback as jest.Mock).mockResolvedValue({ owner: false, feedback: [note({ text: 'Old' })] });
    const animate = jest.fn((_frames: Keyframe[]) => ({}));
    const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function box(this: HTMLElement) {
      const [top, height] = this.tagName === 'TEXTAREA' ? [100, 120] : [400, 90];
      return { top, height, left: 0, width: 300, right: 300, bottom: top + height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    });
    Object.defineProperty(HTMLElement.prototype, 'animate', { value: function run(this: HTMLElement, f: Keyframe[]) { return this.hasAttribute('data-note-box') ? animate(f) : {}; }, configurable: true, writable: true });
    try {
      const { rerender } = render(<Page />);
      await screen.findByTestId('feedback-item');
      expect(animate).not.toHaveBeenCalled();
      await write('New');
      fireEvent.click(sendButton());
      await waitFor(() => expect(screen.getAllByTestId('feedback-item')).toHaveLength(2));
      expect(animate).toHaveBeenCalledTimes(1);
      expect(animate.mock.calls[0][0][0]).toMatchObject({ transform: 'translateY(-300px)', height: '120px' });
      // O celular girou: a lista é desenhada de novo, e a nota já entregue não cai outra vez.
      rerender(<Page narrow />);
      expect(screen.getAllByTestId('feedback-item')).toHaveLength(2);
      expect(animate).toHaveBeenCalledTimes(1);
    } finally {
      rect.mockRestore();
      delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
    }
  });

  it('o assunto: a carta escolhida vai junto; dá para voltar à história inteira; a carta aberta é oferecida', async () => {
    render(<Page start={CRATE} opened={VOSS} />);
    await write('Why empty?');
    expect(screen.getByRole('button', { name: 'Scene: Empty crate' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Character: Voss' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(sendButton());
    await waitFor(() => expect(addShareFeedback).toHaveBeenCalledWith({ token: 'tok_1', text: 'Why empty?', target: CRATE }, 'jwt'));
    await screen.findByRole('button', { name: 'Sent' });
    fireEvent.click(screen.getByRole('button', { name: 'The whole story' }));
    await write('All good.');
    fireEvent.click(sendButton());
    await waitFor(() => expect(addShareFeedback).toHaveBeenLastCalledWith({ token: 'tok_1', text: 'All good.' }, 'jwt'));
  });

  it('falha ao mandar: o motivo aparece e o texto fica', async () => {
    (addShareFeedback as jest.Mock).mockRejectedValue(new Error('This link is not available.'));
    render(<Page />);
    await write('Long thoughts');
    fireEvent.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('This link is not available.');
    expect(await field()).toHaveValue('Long thoughts');
  });

  it('a sessão acabou no meio: pede login de novo e, na volta, o texto ainda está lá', async () => {
    render(<Page />);
    await write('Long thoughts');
    signedOut();
    fireEvent.click(sendButton());
    expect(await screen.findByText(/You are signed out/)).toBeInTheDocument();
    expect(addShareFeedback).not.toHaveBeenCalled();
    signedIn();
    act(() => { Hub.dispatch('auth', { event: 'signedIn' } as never); });
    expect(await field()).toHaveValue('Long thoughts');
  });

  it('o autor vê todos, com o nome de cada um; o leitor vê os seus, sem nome', async () => {
    (listShareFeedback as jest.Mock).mockResolvedValue({ owner: true, feedback: [note({ mine: false }), note({ id: '1766318400000-c', name: 'Ana', mine: true, text: 'Mine.', target: CRATE })] });
    const { unmount } = render(<Page />);
    const rows = await screen.findAllByTestId('feedback-item');
    expect(rows[0]).toHaveTextContent(/Bia.*Loved it\./);
    expect(rows[1]).toHaveTextContent(/You.*Scene: Empty crate.*Mine\./);
    expect(screen.getByRole('heading', { name: 'On this link · 2' })).toBeInTheDocument();
    unmount();

    (listShareFeedback as jest.Mock).mockResolvedValue({ owner: false, feedback: [note()] });
    render(<Page />);
    expect(await screen.findByRole('heading', { name: 'What you sent · 1' })).toBeInTheDocument();
    expect(screen.getByTestId('feedback-item')).not.toHaveTextContent('Bia');
  });

  it('apagar pede um segundo clique', async () => {
    (listShareFeedback as jest.Mock).mockResolvedValue({ owner: false, feedback: [note()] });
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    expect(deleteShareFeedback).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete for good?' }));
    await waitFor(() => expect(screen.queryByTestId('feedback-item')).toBeNull());
    expect(deleteShareFeedback).toHaveBeenCalledWith({ token: 'tok_1', id: '1766318400000-a' }, 'jwt');
  });

  it('se a lista não carrega ainda dá para escrever, e para tentar de novo', async () => {
    (listShareFeedback as jest.Mock).mockRejectedValueOnce(new Error('Network Error'));
    render(<Page />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Network Error');
    expect(await field()).toBeInTheDocument();
    (listShareFeedback as jest.Mock).mockResolvedValue({ owner: false, feedback: [note()] });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('feedback-item')).toBeInTheDocument();
  });

  it('as teclas de quem escreve não chegam ao board (setas trocam de slide, Esc fecha a carta)', async () => {
    const heard = jest.fn();
    window.addEventListener('keydown', heard);
    render(<Page />);
    fireEvent.keyDown(await field(), { key: 'ArrowLeft' });
    fireEvent.keyDown(await field(), { key: 'Escape' });
    window.removeEventListener('keydown', heard);
    expect(heard).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled(); // ao lado da história, o Esc não fecha o painel
  });

  it('no celular é uma folha: Esc e o fundo fecham', async () => {
    render(<Page narrow />);
    fireEvent.keyDown(await field(), { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Feedback' })).toBeInTheDocument();
    // eslint-disable-next-line testing-library/no-node-access -- o fundo é aria-hidden
    fireEvent.click(document.querySelector('[data-feedback-backdrop]') as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('as marcas de feedback', () => {
  it('conta por carta; um feedback sobre a história inteira não marca nenhuma', () => {
    const marks = feedbackMarks([note({ target: CRATE }), note({ id: 'b', target: CRATE }), note({ id: 'c', target: VOSS }), note({ id: 'd' })]);
    expect([...marks]).toEqual([['e1', 2], ['c1', 1]]);
    expect(feedbackMarks(null).size).toBe(0);
  });
  it('uma regra por carta; um id estranho não escapa do seletor', () => {
    expect(feedbackMarksCss(new Map(), false)).toBe('');
    const css = feedbackMarksCss(new Map([['e1', 2], ['x"]{}</style>', 120]]), false);
    expect(css).toContain('[data-stage-item="e1"]::after{content:"2"');
    expect(css).toContain('content:"99+"');
    expect(css).not.toContain('</style>');
    expect(css).not.toContain('x"]');
  });
  it('uma leitura que começou antes do envio não esconde o que acabou de ser enviado', async () => {
    let answer: (r: unknown) => void = () => undefined;
    (listShareFeedback as jest.Mock).mockImplementation(() => new Promise((r) => { answer = r; }));
    render(<Page />);
    await write('Fast');
    fireEvent.click(sendButton());
    expect(await screen.findByTestId('feedback-item')).toHaveTextContent('Fast');
    await act(async () => { answer({ owner: false, feedback: [note({ text: 'Older' })] }); });
    expect(screen.getAllByTestId('feedback-item').map((el) => el.textContent)).toEqual([expect.stringContaining('Fast'), expect.stringContaining('Older')]);
  });
});

describe('returnPath — a volta do login', () => {
  it('só aceita o endereço de um link compartilhado', () => {
    for (const bad of ['https://evil.example/share/x', '//evil.example', '/dashboard', '/share/', '/share/a/b', '/share/a?next=//x']) {
      rememberReturnPath(bad);
      expect(returnPath()).toBeNull();
    }
    sessionStorage.setItem('fa.auth.returnTo', JSON.stringify({ path: '//evil.example', at: Date.now() }));
    expect(returnPath()).toBeNull();
    sessionStorage.setItem('fa.auth.returnTo', '{nope');
    expect(returnPath()).toBeNull();
  });
  it('leva o que estava sendo escrito, e esquece tudo junto', () => {
    rememberReturnPath('/share/tok_1', { draft: 'Half a', about: CRATE, tab: 'script' });
    expect(returnNote()).toEqual({ draft: 'Half a', about: CRATE, tab: 'script' });
    clearReturnPath();
    expect(returnNote()).toBeNull();
    rememberReturnPath('/share/tok_1');
    expect(returnNote()).toBeNull();
  });
  it('vence: um login abandonado não desvia o próximo', () => {
    rememberReturnPath('/share/tok_1', undefined, 1_000);
    expect(returnPath(1_000 + 60_000)).toBe('/share/tok_1');
    expect(returnPath(1_000 + 31 * 60_000)).toBeNull();
  });
});
