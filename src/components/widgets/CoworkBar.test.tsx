/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A faixa do cowork acima do roteiro (no lugar da trava): um estado por vez —
// conflitos, cópia velha salva por cima do envio, mudanças a mandar, envio
// parado (motivo), tudo igual — e a linha "Sent…" com Undo e Backups….
// Vincula o motor quando o roteiro abre sem o board.
jest.mock('../../lib/fdxSync', () => ({
  bindFdxSync: jest.fn(),
  fdxCoworkFileFor: jest.fn(),
  getFdxOutgoing: jest.fn(() => null),
  listFdxBackups: jest.fn(async () => []),
  previewFdxSend: jest.fn(),
  probeFdxFile: jest.fn(async () => null),
  refreshFdxOutgoing: jest.fn(async () => null),
  resolveFdxConflict: jest.fn(async () => undefined),
  restoreFdxBackup: jest.fn(),
  revealFdxFile: jest.fn(),
  sendFdxChanges: jest.fn(),
  syncFdxNow: jest.fn(async () => undefined),
  undoLastFdxSend: jest.fn(),
}));
jest.mock('./useFdxSync', () => ({ useFdxSync: jest.fn() }));

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { bindFdxSync, fdxCoworkFileFor, listFdxBackups, probeFdxFile, refreshFdxOutgoing, syncFdxNow } from '../../lib/fdxSync';
import { useFdxSync } from './useFdxSync';
import { CoworkBar, coworkBarState, showSentLine, SENT_LINE_MS } from './CoworkBar';

const AUTH = { userId: 'u1', token: 't' };
const snapshot = (over: Record<string, unknown> = {}) => ({
  bound: true, storyId: 's1', active: true, fileName: 'pilot.fdx', conflicts: [], resolvingConflictIds: [], sending: false,
  outgoing: { ready: 0, blocked: 0, conflicts: 0 }, ...over,
});
const bar = () => screen.getByTestId('cowork-bar');

beforeEach(() => {
  jest.clearAllMocks();
  (useFdxSync as jest.Mock).mockReturnValue(snapshot());
  (fdxCoworkFileFor as jest.Mock).mockReturnValue('pilot.fdx');
  (refreshFdxOutgoing as jest.Mock).mockResolvedValue(null);
  (listFdxBackups as jest.Mock).mockResolvedValue([]);
  (probeFdxFile as jest.Mock).mockResolvedValue(null);
});

describe('CoworkBar — os estados, na ordem', () => {
  it('sem cowork nesta story: nada', () => {
    (fdxCoworkFileFor as jest.Mock).mockReturnValue(null);
    const { container } = render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(container).toBeEmptyDOMElement();
    expect(bindFdxSync).not.toHaveBeenCalled();
  });

  it('tudo igual: "Coworking with X. This screenplay and the file match."', () => {
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveAttribute('data-state', 'match');
    expect(bar()).toHaveTextContent('Coworking with pilot.fdx. This screenplay and the file match.');
    expect(screen.queryByRole('button')).toBeNull(); // nada a fazer: o roteiro é editável
  });

  it('mudanças a mandar: "N changes here aren\'t in X yet" com Review & send…, que abre a revisão', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 3, blocked: 1, conflicts: 0 } }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="light" />);
    expect(bar()).toHaveAttribute('data-state', 'outgoing');
    expect(bar()).toHaveTextContent('3 changes here aren’t in pilot.fdx yet');
    fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
    expect(screen.getByRole('dialog', { name: 'Send to pilot.fdx' })).toBeInTheDocument();
    await waitFor(() => expect(refreshFdxOutgoing).toHaveBeenCalled());
    // O mock da lista devolve null (motor fora): o diálogo diz isso.
    expect(await screen.findByRole('alert')).toHaveTextContent('The cowork isn\'t running for this story.');
  });

  it('uma mudança: singular', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 1, blocked: 0, conflicts: 0 } }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveTextContent('1 change here isn’t in pilot.fdx yet');
  });

  it('conflitos passam na frente: vermelho "N scenes changed here and in Final Draft." com Resolve…', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({
      conflicts: [{ eventId: 'e1', heading: 'h', since: 'x' }, { eventId: 'e2', heading: 'h', since: 'x' }, { eventId: 'e3', heading: 'h', since: 'x', kind: 'reverted' }],
      outgoing: { ready: 3, blocked: 0, conflicts: 2 },
    }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveAttribute('data-state', 'conflict');
    expect(bar()).toHaveTextContent('2 scenes changed here and in Final Draft.');
    expect(screen.getByRole('button', { name: 'Resolve…' })).toBeInTheDocument();
  });

  it('cópia velha por cima do envio: âmbar, o texto daqui está a salvo, com Review…', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({
      conflicts: [{ eventId: 'e3', heading: 'h', since: 'x', kind: 'reverted' }],
      outgoing: { ready: 2, blocked: 0, conflicts: 1 },
    }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveAttribute('data-state', 'reverted');
    expect(bar()).toHaveTextContent('Final Draft saved an older copy over 1 scene you sent. Your text is still here.');
    expect(screen.getByRole('button', { name: 'Review…' })).toBeInTheDocument();
  });

  it('envio parado: cinza "X can\'t be updated from here: <motivo>"', () => {
    const reason = 'pilot.fdx has locked pages — sending is off for locked drafts';
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 0, blocked: 0, conflicts: 0, blockedReason: reason } }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveAttribute('data-state', 'blocked');
    expect(bar()).toHaveTextContent(`pilot.fdx can’t be updated from here: ${reason}`);
  });

  it('um .fountain: o motivo da fase 1 (envio a .fountain vem depois)', () => {
    const reason = 'Sending to .fountain files comes later — make this change in your Fountain editor.';
    (fdxCoworkFileFor as jest.Mock).mockReturnValue('tide.fountain');
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ fileName: 'tide.fountain', outgoing: { ready: 0, blocked: 0, conflicts: 0, blockedReason: reason } }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveTextContent(`tide.fountain can’t be updated from here: ${reason}`);
  });

  it('só cenas paradas (sem motivo do arquivo inteiro): cinza com Review…', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 0, blocked: 2, conflicts: 0 } }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveAttribute('data-state', 'held');
    expect(bar()).toHaveTextContent('2 changes here can’t go to pilot.fdx from here.');
  });
});

describe('CoworkBar — o roteiro aberto sem o board', () => {
  it('o motor está em outra story (ou em nenhuma): a faixa vincula esta, com a auth da página', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ storyId: null, bound: false, active: false, outgoing: undefined }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bindFdxSync).toHaveBeenCalledWith('s1', AUTH);
    expect(bar()).toHaveAttribute('data-state', 'waiting');
    expect(bar()).toHaveTextContent('Coworking with pilot.fdx in Final Draft.');
  });

  it('sem auth ainda: espera (não vincula sem ela)', () => {
    render(<CoworkBar storyId="s1" auth={null} theme="dark" />);
    expect(bindFdxSync).not.toHaveBeenCalled();
  });

  it('vinculado sem lista de saída ainda: pede o cálculo uma vez', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: undefined }));
    const { rerender } = render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(refreshFdxOutgoing).toHaveBeenCalledTimes(1);
    rerender(<CoworkBar storyId="s1" auth={{ ...AUTH }} theme="dark" />);
    expect(refreshFdxOutgoing).toHaveBeenCalledTimes(1);
  });

  it('arquivo perdido na reconexão: cinza, com o caminho para escolher de novo', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ active: false, fileMissing: 'pilot.fdx' }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveTextContent('pilot.fdx can’t be updated from here: it isn\'t where it was. Choose it again in the cowork window on the board.');
  });
});

describe('CoworkBar — depois de um envio', () => {
  const lastSend = (over: Record<string, unknown> = {}) => ({
    sendId: 'send1', at: new Date().toISOString(), scenes: 2, sha256After: 'a', canUndo: true, ...over,
  });

  it('"Sent N changes to X. Reopen it in Final Draft to see them." com Undo e Backups…', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ lastSend: lastSend({ visibleCopy: 'C:/s/pilot (before FilmAssistant).fdx' }) }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    const line = screen.getByTestId('cowork-sent');
    expect(line).toHaveTextContent('Sent 2 changes to pilot.fdx. Reopen it in Final Draft to see them.');
    expect(line).toHaveTextContent('The original is also next to it: pilot (before FilmAssistant).fdx.');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('dialog', { name: 'Undo the last send?' })).toBeInTheDocument();
    await screen.findByTestId('close-first-confirm');
  });

  it('Backups… abre as cópias', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ lastSend: lastSend() }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    fireEvent.click(screen.getByRole('button', { name: 'Backups…' }));
    expect(screen.getByRole('dialog', { name: 'Copies of pilot.fdx' })).toBeInTheDocument();
    await screen.findByTestId('cowork-backups-empty');
  });

  it('sem Undo à mão: a linha fica sem o botão (e some depois de um tempo); ✕ dispensa', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ lastSend: lastSend({ canUndo: false }) }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(screen.getByTestId('cowork-sent')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('cowork-sent')).toBeNull();
  });

  it('showSentLine: com Undo sempre; sem Undo, só nos minutos depois do envio', () => {
    const now = Date.parse('2026-12-18T12:00:00.000Z');
    const ls = { sendId: 'x', at: '2026-12-18T11:59:00.000Z', scenes: 1, sha256After: 'a', canUndo: false };
    expect(showSentLine(ls, null, now)).toBe(true);
    expect(showSentLine({ ...ls, at: new Date(now - SENT_LINE_MS - 1).toISOString() }, null, now)).toBe(false);
    expect(showSentLine({ ...ls, at: '2020-01-01T00:00:00.000Z', canUndo: true }, null, now)).toBe(true);
    expect(showSentLine({ ...ls, canUndo: true }, 'x', now)).toBe(false);
    expect(showSentLine(undefined, null, now)).toBe(false);
  });
});

describe('CoworkBar — revisão da fase 1', () => {
  it('cenas que o envio não cobre (novas, esvaziadas, no Trash): a faixa NÃO diz que bate', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 0, blocked: 0, conflicts: 0, unsent: 2 } }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    expect(bar()).toHaveAttribute('data-state', 'unsent');
    expect(bar()).not.toHaveTextContent('This screenplay and the file match');
    expect(bar()).toHaveTextContent('Coworking with pilot.fdx. The text of its scenes matches, but 2 scenes added, emptied or trashed here can’t be sent to it yet.');
  });

  it('parado à espera de uma rodada ("Sync now first"): a faixa tem o Sync now (o roteiro não tem outro)', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 0, blocked: 1, conflicts: 0, needsSync: true } }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" />);
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    expect(syncFdxNow).toHaveBeenCalledTimes(1);
  });

  it('Sync now: pedido na hora (o motor pede o save que a página segura, e confere a story), uma vez por vez', async () => {
    // nada fica para depois na faixa: um Sync now que esperava o save aqui rodava na story aberta em seguida
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 0, blocked: 1, conflicts: 0, needsSync: true } }));
    let release: () => void = () => undefined;
    (syncFdxNow as jest.Mock).mockImplementation(() => new Promise<void>((r) => { release = r; }));
    const beforeReview = jest.fn(() => new Promise<void>(() => undefined));
    const view = render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" beforeReview={beforeReview} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    expect(syncFdxNow).toHaveBeenCalledTimes(1);
    expect(beforeReview).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeDisabled();
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sync now' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    view.unmount();
    release();
    await Promise.resolve();
    expect(syncFdxNow).toHaveBeenCalledTimes(2); // sair não pede outro
  });

  it('Review & send… com a faixa já em outra story quando o save chega: o diálogo não abre nela', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 1, blocked: 0, conflicts: 0 } }));
    let release: () => void = () => undefined;
    const beforeReview = jest.fn(() => new Promise<void>((r) => { release = r; }));
    const view = render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" beforeReview={beforeReview} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ storyId: 's2', outgoing: { ready: 1, blocked: 0, conflicts: 0 } }));
    view.rerender(<CoworkBar storyId="s2" auth={AUTH} theme="dark" beforeReview={beforeReview} />);
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Review & send…' })).not.toBeDisabled());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Review & send… grava antes o que o editor ainda não gravou (beforeReview), e só então abre', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 1, blocked: 0, conflicts: 0 } }));
    let release: () => void = () => undefined;
    const beforeReview = jest.fn(() => new Promise<void>((r) => { release = r; }));
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" beforeReview={beforeReview} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
    expect(beforeReview).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull(); // ainda gravando
    release();
    expect(await screen.findByRole('dialog', { name: 'Send to pilot.fdx' })).toBeInTheDocument();
  });

  it('avisa a página quando um diálogo abre e fecha (a página não recarrega com ele aberto)', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 1, blocked: 0, conflicts: 0 } }));
    const onDialogChange = jest.fn();
    render(<CoworkBar storyId="s1" auth={AUTH} theme="dark" onDialogChange={onDialogChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review & send…' }));
    await screen.findByRole('dialog', { name: 'Send to pilot.fdx' });
    expect(onDialogChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(onDialogChange).toHaveBeenLastCalledWith(false));
  });
});

describe('coworkBarState (puro)', () => {
  it('a prioridade: conflito > reverted > a mandar > motivo > paradas > igual', () => {
    const s = (over: Record<string, unknown>) => snapshot(over) as never;
    expect(coworkBarState(s({ conflicts: [{ eventId: 'a', heading: '', since: '' }] }), true).kind).toBe('conflict');
    expect(coworkBarState(s({ conflicts: [{ eventId: 'a', heading: '', since: '', kind: 'reverted' }] }), true).kind).toBe('reverted');
    expect(coworkBarState(s({ outgoing: { ready: 1, blocked: 0, conflicts: 0, blockedReason: 'r' } }), true).kind).toBe('outgoing');
    expect(coworkBarState(s({ outgoing: { ready: 0, blocked: 2, conflicts: 0, blockedReason: 'r' } }), true)).toEqual({ kind: 'blocked', reason: 'r' });
    expect(coworkBarState(s({ outgoing: { ready: 0, blocked: 2, conflicts: 0 } }), true)).toEqual({ kind: 'held', count: 2 });
    expect(coworkBarState(s({}), true).kind).toBe('match');
    expect(coworkBarState(s({ outgoing: undefined }), true).kind).toBe('waiting');
    expect(coworkBarState(s({}), false).kind).toBe('waiting');
  });
});
