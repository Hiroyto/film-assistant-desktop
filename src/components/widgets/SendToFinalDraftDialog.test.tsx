/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A revisão do "Send to Final Draft": abre recalculando a lista e conferindo no
// shell (dry run); as prontas vêm marcadas, as paradas cinza com o motivo; o
// passo do fechar desliga o envio (aberto no Final Draft) ou pede a marca
// (sonda que não detecta); conflitos no topo; falhas com "Review again".
jest.mock('../../lib/fdxSync', () => ({
  getFdxOutgoing: jest.fn(),
  listFdxBackups: jest.fn(),
  previewFdxSend: jest.fn(),
  probeFdxFile: jest.fn(),
  refreshFdxOutgoing: jest.fn(),
  resolveFdxConflict: jest.fn(),
  sendFdxChanges: jest.fn(),
}));
jest.mock('./useFdxSync', () => ({ useFdxSync: jest.fn() }));

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  getFdxOutgoing, listFdxBackups, previewFdxSend, probeFdxFile, refreshFdxOutgoing, resolveFdxConflict, sendFdxChanges,
} from '../../lib/fdxSync';
import { useFdxSync } from './useFdxSync';
import { SendToFinalDraftDialog, shortWhen, visibleCopyName } from './SendToFinalDraftDialog';

const snapshot = (over: Record<string, unknown> = {}) => ({
  bound: true, storyId: 's1', active: true, fileName: 'pilot.fdx', conflicts: [], resolvingConflictIds: [], sending: false, ...over,
});

const DUAL = 'Has dual dialogue the app doesn\'t show — edit this scene in Final Draft';
const outgoing = (over: Record<string, unknown> = {}) => ({
  scenes: [
    {
      key: 'e1#0', eventId: 'e1', sceneIndex: 0, heading: '1. INT. KITCHEN - DAY', cardTitle: 'Breakfast', status: 'ready',
      lines: [
        { kind: 'edit', type: 'description', before: 'She pours the coffee.', after: 'She pours the cold coffee.' },
        { kind: 'insert', type: 'dialogue', after: 'Morning.' },
        { kind: 'retype', type: 'dialogue', beforeType: 'description', before: 'Hello.', after: 'Hello.' },
        { kind: 'delete', type: 'description', before: 'A beat.' },
      ],
    },
    {
      key: 'e2#0', eventId: 'e2', sceneIndex: 0, heading: '2. EXT. STREET - NIGHT', cardTitle: 'Chase', status: 'ready',
      lines: [{ kind: 'edit', type: 'description', before: 'They run.', after: 'They sprint.' }],
    },
    {
      key: 'e3#0', eventId: 'e3', sceneIndex: 0, heading: '3. INT. CAR - NIGHT', cardTitle: 'Getaway', status: 'blocked', reason: DUAL,
      lines: [{ kind: 'edit', type: 'dialogue', before: 'Go.', after: 'Go now.' }],
    },
  ],
  ready: 2, blocked: 1, conflicts: 0, computedAt: '2026-12-18T10:00:00.000Z', baseSha256: 'sha-base',
  ...over,
});

const CLOSED = { exists: true, openElsewhere: false, detectable: true, readOnly: false, sha256: 'sha-base' };
const OPEN = { ...CLOSED, openElsewhere: true };
const UNDETECTABLE = { ...CLOSED, detectable: false };
const thisYear = (m: number, d: number, h: number, min: number) => new Date(new Date().getFullYear(), m, d, h, min).toISOString();

const sendButton = () => screen.getByRole('button', { name: /^Send \d+ changes? to pilot\.fdx$/ });

beforeEach(() => {
  jest.clearAllMocks();
  (useFdxSync as jest.Mock).mockReturnValue(snapshot());
  const o = outgoing();
  (refreshFdxOutgoing as jest.Mock).mockResolvedValue(o);
  (getFdxOutgoing as jest.Mock).mockReturnValue(o);
  (previewFdxSend as jest.Mock).mockResolvedValue({ ok: true, scenes: [{ key: 'e1#0', ok: true }, { key: 'e2#0', ok: true }] });
  (probeFdxFile as jest.Mock).mockResolvedValue(CLOSED);
  (listFdxBackups as jest.Mock).mockResolvedValue([
    { kind: 'original', at: thisYear(11, 15, 14, 2), sha256: 'o', size: 10, path: 'C:/cowork/original.fdx' },
  ]);
  (sendFdxChanges as jest.Mock).mockResolvedValue({ ok: true, scenes: [], sha256After: 'sha-after', sendId: 'send1' });
  (resolveFdxConflict as jest.Mock).mockResolvedValue(undefined);
});

async function openDialog(props: Partial<React.ComponentProps<typeof SendToFinalDraftDialog>> = {}) {
  const onClose = jest.fn();
  const onSent = jest.fn();
  const utils = render(<SendToFinalDraftDialog onClose={onClose} onSent={onSent} {...props} />);
  await screen.findByTestId('send-scene-e1#0');
  return { ...utils, onClose, onSent };
}

describe('SendToFinalDraftDialog — revisão e envio', () => {
  it('ao abrir: recalcula a lista e confere as prontas no shell; as prontas vêm marcadas, a parada fica cinza com o motivo', async () => {
    await openDialog();
    expect(refreshFdxOutgoing).toHaveBeenCalledTimes(1);
    expect(previewFdxSend).toHaveBeenCalledWith(['e1#0', 'e2#0']);
    expect(screen.getByRole('checkbox', { name: 'Send 1. INT. KITCHEN - DAY' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Send 2. EXT. STREET - NIGHT' })).toBeChecked();
    const blocked = screen.getByTestId('send-scene-e3#0');
    expect(blocked).toHaveAttribute('data-status', 'blocked');
    expect(within(blocked).getByTestId('send-scene-reason')).toHaveTextContent(DUAL);
    expect(within(blocked).getByRole('checkbox')).toBeDisabled();
    expect(within(blocked).getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByTestId('send-scene-e1#0')).toHaveTextContent('Breakfast');
  });

  it('o diff por palavra: "In X now | Here" por linha; inserida sem o lado do arquivo; retype mostra a troca de tipo', async () => {
    await openDialog();
    const scene = screen.getByTestId('send-scene-e1#0');
    expect(scene).toHaveTextContent('In pilot.fdx now');
    expect(scene).toHaveTextContent('Here');
    const [edit, insert, retype, del] = within(scene).getAllByTestId('send-line');
    expect(within(edit).getByTestId('send-line-file')).toHaveTextContent('She pours the coffee.');
    const here = within(edit).getByTestId('send-line-here');
    expect(here).toHaveTextContent('She pours the cold coffee.');
    expect(within(here).getByText('cold').tagName).toBe('MARK'); // só a palavra nova marcada
    expect(within(here).getByText('She pours the').tagName).toBe('SPAN');
    expect(within(insert).getByTestId('send-line-file')).toHaveTextContent('—');
    expect(within(insert).getByTestId('send-line-here')).toHaveTextContent('Morning.');
    expect(insert).toHaveTextContent('Dialogue · new');
    expect(retype).toHaveTextContent('Action → Dialogue');
    expect(within(del).getByTestId('send-line-here')).toHaveTextContent('—');
    expect(del).toHaveTextContent('Action · removed');
  });

  it('envio: manda as marcadas, sem confirmedClosed quando a sonda conferiu; ok fecha o diálogo', async () => {
    const { onClose, onSent } = await openDialog();
    expect(await screen.findByTestId('close-first-ok')).toHaveTextContent('pilot.fdx is closed in Final Draft.');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Send 2. EXT. STREET - NIGHT' }));
    expect(sendButton()).toHaveTextContent('Send 1 change to pilot.fdx');
    fireEvent.click(sendButton());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sendFdxChanges).toHaveBeenCalledWith(['e1#0'], undefined);
    expect(onSent).toHaveBeenCalledWith(expect.objectContaining({ ok: true, sendId: 'send1' }));
  });

  it('aberto no Final Draft: aviso âmbar com "Check again" e o envio desligado; fechado, liga', async () => {
    (probeFdxFile as jest.Mock).mockResolvedValue(OPEN);
    await openDialog();
    expect(await screen.findByTestId('close-first-open')).toHaveTextContent('Close pilot.fdx in Final Draft first (File › Close) — it keeps its own copy open.');
    expect(sendButton()).toBeDisabled();
    (probeFdxFile as jest.Mock).mockResolvedValue(CLOSED);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await screen.findByTestId('close-first-ok');
    expect(probeFdxFile).toHaveBeenCalledTimes(2);
    expect(sendButton()).not.toBeDisabled();
  });

  it('sonda que não detecta (macOS): a marca "X is closed in Final Draft" é obrigatória e vai como confirmedClosed', async () => {
    (probeFdxFile as jest.Mock).mockResolvedValue(UNDETECTABLE);
    await openDialog();
    const mark = await screen.findByTestId('close-first-confirm');
    expect(mark).toHaveTextContent('pilot.fdx is closed in Final Draft');
    expect(sendButton()).toBeDisabled();
    fireEvent.click(within(mark).getByRole('checkbox'));
    expect(sendButton()).not.toBeDisabled();
    fireEvent.click(sendButton());
    await waitFor(() => expect(sendFdxChanges).toHaveBeenCalledWith(['e1#0', 'e2#0'], { confirmedClosed: true }));
  });

  it('o dry run recusa uma cena: ela fica parada (motivo do motor) e sai do envio', async () => {
    const after = outgoing();
    after.scenes[1] = { ...after.scenes[1], status: 'blocked', reason: 'A line here mixes formatting' } as never;
    (previewFdxSend as jest.Mock).mockResolvedValue({ ok: false, refusal: 'scenes', scenes: [{ key: 'e2#0', ok: false, refusal: 'mixed-formatting' }] });
    (getFdxOutgoing as jest.Mock).mockReturnValue(after);
    await openDialog();
    expect(screen.getByTestId('send-scene-e2#0')).toHaveAttribute('data-status', 'blocked');
    expect(screen.getByTestId('send-scene-e2#0')).toHaveTextContent('A line here mixes formatting');
    await screen.findByTestId('close-first-ok');
    expect(sendButton()).toHaveTextContent('Send 1 change to pilot.fdx');
    expect(screen.queryByRole('alert')).toBeNull(); // a recusa por cena não é um erro do diálogo
  });

  it('falha "mudou enquanto revisava": a mensagem no diálogo com "Review again", que recalcula e confere de novo', async () => {
    (sendFdxChanges as jest.Mock).mockResolvedValue({
      ok: false, refusal: 'base-changed', message: 'Something changed while you were reviewing — review again.', scenes: [],
    });
    const { onClose } = await openDialog();
    await screen.findByTestId('close-first-ok');
    fireEvent.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Something changed while you were reviewing — review again.');
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review again' }));
    await waitFor(() => expect(refreshFdxOutgoing).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(previewFdxSend).toHaveBeenCalledTimes(2));
  });

  it('o shell diz "aberto em outro lugar" no envio: a mensagem, sem "Review again", e a sonda roda de novo', async () => {
    (sendFdxChanges as jest.Mock).mockResolvedValue({
      ok: false, refusal: 'open-elsewhere', message: 'Close pilot.fdx in Final Draft first (File › Close), then send again.', scenes: [],
    });
    await openDialog();
    await screen.findByTestId('close-first-ok');
    fireEvent.click(sendButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Close pilot.fdx in Final Draft first');
    expect(screen.queryByRole('button', { name: 'Review again' })).toBeNull();
    await waitFor(() => expect(probeFdxFile).toHaveBeenCalledTimes(2));
  });

  it('rodapé: a cópia de antes e a original (data das cópias); no 1º envio, a cópia ao lado do arquivo', async () => {
    await openDialog();
    const footer = await screen.findByTestId('send-footer');
    await waitFor(() => expect(footer).toHaveTextContent(`The original from ${shortWhen(thisYear(11, 15, 14, 2))} is kept.`));
    expect(footer).toHaveTextContent('A copy of pilot.fdx is saved before writing.');
    expect(footer).toHaveTextContent('A copy is also placed next to it: pilot (before FilmAssistant).fdx');
  });

  it('rodapé depois de um envio anterior: sem a cópia ao lado (ela só nasce uma vez)', async () => {
    (listFdxBackups as jest.Mock).mockResolvedValue([
      { kind: 'before', at: thisYear(11, 17, 10, 41), sha256: 'b', size: 10, path: 'C:/cowork/b.fdx', sendId: 'x' },
      { kind: 'original', at: thisYear(11, 15, 14, 2), sha256: 'o', size: 10, path: 'C:/cowork/original.fdx' },
    ]);
    await openDialog();
    const footer = await screen.findByTestId('send-footer');
    await waitFor(() => expect(footer).toHaveTextContent('is kept.'));
    expect(footer).not.toHaveTextContent('before FilmAssistant');
  });

  it('o arquivo inteiro parado: o motivo e nada a mandar', async () => {
    const reason = 'Final Draft is in revision mode for pilot.fdx — sending would mix with your revisions, so it\'s off until revision mode is off';
    const o = { scenes: [], ready: 0, blocked: 0, conflicts: 0, computedAt: 'x', blockedReason: reason };
    (refreshFdxOutgoing as jest.Mock).mockResolvedValue(o);
    (getFdxOutgoing as jest.Mock).mockReturnValue(o);
    render(<SendToFinalDraftDialog onClose={jest.fn()} />);
    expect(await screen.findByTestId('send-blocked-reason')).toHaveTextContent(`pilot.fdx can't be updated from here: ${reason}`);
    expect(previewFdxSend).not.toHaveBeenCalled();
    expect(sendButton()).toBeDisabled();
  });
});

describe('SendToFinalDraftDialog — conflitos no topo', () => {
  it('os botões da janela do cowork; o "reverted" diz que o texto daqui está a salvo; decidir recalcula a lista', async () => {
    const onSynced = jest.fn();
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({
      conflicts: [
        { eventId: 'e7', heading: '7. INT. HALL - DAY', since: 'x' },
        { eventId: 'e9', heading: '9. INT. ROOF - NIGHT', since: 'x', kind: 'reverted' },
      ],
    }));
    await openDialog({ onSynced });
    const plain = screen.getByTestId('send-conflict-e7');
    expect(plain).toHaveTextContent('Final Draft saved this scene while it had edits here. Nothing was overwritten.');
    const reverted = screen.getByTestId('send-conflict-e9');
    expect(reverted).toHaveTextContent('Final Draft saved an older copy over the text you sent. Your text is still here.');
    const keepMine = within(reverted).getByRole('button', { name: 'Keep mine' });
    expect(keepMine).toHaveAttribute('title', 'Keep the text here. It shows again as a change to send to Final Draft.');
    fireEvent.click(keepMine);
    expect(resolveFdxConflict).toHaveBeenCalledWith('e9', 'mine');
    await waitFor(() => expect(refreshFdxOutgoing).toHaveBeenCalledTimes(2));
    expect(onSynced).toHaveBeenCalled();
    fireEvent.click(within(plain).getByRole('button', { name: 'Use Final Draft\'s' }));
    expect(resolveFdxConflict).toHaveBeenCalledWith('e7', 'file');
    await waitFor(() => expect(previewFdxSend).toHaveBeenCalledTimes(3));
    await screen.findByTestId('send-scene-e1#0'); // a lista recalculada de novo
  });

  it('a mesma regra de desabilitar: sem a versão do arquivo, "Use Final Draft\'s" desliga e diz por quê', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({
      conflicts: [{ eventId: 'e7', heading: '7. INT. HALL - DAY', since: 'x', fileUnavailable: 'waiting' }],
      resolvingConflictIds: [],
    }));
    await openDialog();
    const useFile = within(screen.getByTestId('send-conflict-e7')).getByRole('button', { name: 'Use Final Draft\'s' });
    expect(useFile).toBeDisabled();
    expect(useFile).toHaveAttribute('title', expect.stringMatching(/first read of the file/));
  });
});

describe('SendToFinalDraftDialog — revisão da fase 1', () => {
  it('"Review again" mantém desmarcada a cena que o roteirista desmarcou (e o envio seguinte não a leva)', async () => {
    (sendFdxChanges as jest.Mock)
      .mockResolvedValueOnce({ ok: false, refusal: 'base-changed', message: 'Something changed while you were reviewing — review again.', scenes: [] })
      .mockResolvedValueOnce({ ok: true, scenes: [], sha256After: 'x', sendId: 's' });
    await openDialog();
    await screen.findByTestId('close-first-ok');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Send 2. EXT. STREET - NIGHT' }));
    fireEvent.click(sendButton());
    await screen.findByRole('alert');
    expect((sendFdxChanges as jest.Mock).mock.calls[0][0]).toEqual(['e1#0']);
    fireEvent.click(screen.getByRole('button', { name: 'Review again' }));
    await waitFor(() => expect(previewFdxSend).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Send 1. INT. KITCHEN - DAY' })).toBeEnabled());
    expect(screen.getByRole('checkbox', { name: 'Send 2. EXT. STREET - NIGHT' })).not.toBeChecked();
    expect(sendButton()).toHaveTextContent('Send 1 change to pilot.fdx');
    fireEvent.click(sendButton());
    await waitFor(() => expect(sendFdxChanges).toHaveBeenCalledTimes(2));
    expect((sendFdxChanges as jest.Mock).mock.calls[1][0]).toEqual(['e1#0']);
  });

  it('decidir um conflito recalcula a lista sem remarcar o que foi desmarcado; a cena que entra agora vem marcada', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ conflicts: [{ eventId: 'e7', heading: '7. INT. HALL - DAY', since: 'x' }] }));
    await openDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Send 2. EXT. STREET - NIGHT' }));
    const more = outgoing();
    more.scenes.push({
      key: 'e7#0', eventId: 'e7', sceneIndex: 0, heading: '7. INT. HALL - DAY', cardTitle: 'Hall', status: 'ready',
      lines: [{ kind: 'edit', type: 'description', before: 'a', after: 'b' }],
    });
    (refreshFdxOutgoing as jest.Mock).mockResolvedValue(more);
    (getFdxOutgoing as jest.Mock).mockReturnValue(more);
    fireEvent.click(within(screen.getByTestId('send-conflict-e7')).getByRole('button', { name: 'Keep mine' }));
    await screen.findByTestId('send-scene-e7#0');
    expect(screen.getByRole('checkbox', { name: 'Send 2. EXT. STREET - NIGHT' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Send 7. INT. HALL - DAY' })).toBeChecked();
  });

  it('"Keep mine" num conflito comum diz que o texto daqui vira mudança a mandar', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ conflicts: [{ eventId: 'e7', heading: '7. INT. HALL - DAY', since: 'x' }] }));
    await openDialog();
    expect(within(screen.getByTestId('send-conflict-e7')).getByRole('button', { name: 'Keep mine' }))
      .toHaveAttribute('title', 'Keep the text here. This change from Final Draft is not applied, and your text shows as a change to send to it.');
  });

  it('nada a mandar, mas há cenas daqui que o envio não cobre: não diz que batem', async () => {
    const o = { scenes: [], ready: 0, blocked: 0, conflicts: 0, computedAt: 'x', baseSha256: 'b', unsent: 1 };
    (refreshFdxOutgoing as jest.Mock).mockResolvedValue(o);
    (getFdxOutgoing as jest.Mock).mockReturnValue(o);
    render(<SendToFinalDraftDialog onClose={jest.fn()} />);
    const note = await screen.findByTestId('send-nothing');
    expect(note).not.toHaveTextContent('match');
    expect(note).toHaveTextContent('Nothing here can be sent to pilot.fdx yet: 1 scene added, emptied or trashed here stays here for now — make those changes in Final Draft.');
  });

  it('só leitura ou protegido pelo Windows: o envio desliga e não manda fechar no Final Draft', async () => {
    (probeFdxFile as jest.Mock).mockResolvedValue({ ...CLOSED, readOnly: true });
    await openDialog();
    expect(await screen.findByTestId('close-first-readonly')).toHaveTextContent('pilot.fdx is read-only or protected by Windows');
    expect(sendButton()).toBeDisabled();
  });
});

describe('SendToFinalDraftDialog — textos', () => {
  it('visibleCopyName e shortWhen', () => {
    expect(visibleCopyName('pilot.fdx')).toBe('pilot (before FilmAssistant).fdx');
    expect(visibleCopyName('my.draft.fdx')).toBe('my.draft (before FilmAssistant).fdx');
    const now = new Date(2026, 11, 18, 9, 0);
    expect(shortWhen(new Date(2026, 11, 15, 14, 2).toISOString(), now)).toBe('15 Dec 14:02');
    expect(shortWhen(new Date(2025, 0, 3, 8, 5).toISOString(), now)).toBe('3 Jan 2025 08:05');
  });
});
