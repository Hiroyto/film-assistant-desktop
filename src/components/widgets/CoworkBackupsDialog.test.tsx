/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// As cópias do arquivo do cowork: a lista com os nomes ("Original",
// "Before sending 2 changes"…), Restore… com a confirmação e o passo do
// fechar, Show in folder; e o Undo do último envio (a mesma restauração).
jest.mock('../../lib/fdxSync', () => ({
  listFdxBackups: jest.fn(),
  probeFdxFile: jest.fn(),
  restoreFdxBackup: jest.fn(),
  revealFdxFile: jest.fn(),
  undoLastFdxSend: jest.fn(),
}));
jest.mock('./useFdxSync', () => ({ useFdxSync: jest.fn() }));

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { listFdxBackups, probeFdxFile, restoreFdxBackup, revealFdxFile, undoLastFdxSend } from '../../lib/fdxSync';
import { useFdxSync } from './useFdxSync';
import { backupLabel, CoworkBackupsDialog, UndoSendDialog } from './CoworkBackupsDialog';
import { shortWhen } from './SendToFinalDraftDialog';

const thisYear = (m: number, d: number, h: number, min: number) => new Date(new Date().getFullYear(), m, d, h, min).toISOString();
const ENTRIES = [
  { kind: 'after', at: thisYear(11, 17, 10, 42), sha256: 'a', size: 9, path: 'C:/cowork/after.fdx', sendId: 's1', label: 'Sent 2 changes' },
  { kind: 'before', at: thisYear(11, 17, 10, 41), sha256: 'b', size: 9, path: 'C:/cowork/before.fdx', sendId: 's1', label: 'Sent 2 changes' },
  { kind: 'before-restore', at: thisYear(11, 16, 9, 0), sha256: 'r', size: 9, path: 'C:/cowork/before-restore.fdx' },
  { kind: 'original', at: thisYear(11, 15, 14, 2), sha256: 'o', size: 9, path: 'C:/cowork/original.fdx' },
];
const CLOSED = { exists: true, openElsewhere: false, detectable: true, readOnly: false, sha256: 'x' };

beforeEach(() => {
  jest.clearAllMocks();
  (useFdxSync as jest.Mock).mockReturnValue({ storyId: 's1', active: true, fileName: 'pilot.fdx', sending: false, conflicts: [] });
  (listFdxBackups as jest.Mock).mockResolvedValue(ENTRIES);
  (probeFdxFile as jest.Mock).mockResolvedValue(CLOSED);
  (restoreFdxBackup as jest.Mock).mockResolvedValue({ ok: true, scenes: [], sha256After: 'b' });
  (revealFdxFile as jest.Mock).mockResolvedValue(true);
  (undoLastFdxSend as jest.Mock).mockResolvedValue({ ok: true, scenes: [], sha256After: 'b' });
});

describe('CoworkBackupsDialog', () => {
  it('lista as cópias com o nome e a data, da mais nova à mais antiga', async () => {
    render(<CoworkBackupsDialog onClose={jest.fn()} />);
    const rows = await screen.findAllByTestId('cowork-backup');
    expect(rows).toHaveLength(4);
    expect(within(rows[0]).getByText(`After sending 2 changes · ${shortWhen(ENTRIES[0].at)}`)).toBeInTheDocument();
    expect(within(rows[1]).getByText(`Before sending 2 changes · ${shortWhen(ENTRIES[1].at)}`)).toBeInTheDocument();
    expect(within(rows[2]).getByText(`Before restoring · ${shortWhen(ENTRIES[2].at)}`)).toBeInTheDocument();
    expect(within(rows[3]).getByText(`Original · ${shortWhen(ENTRIES[3].at)}`)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Copies of pilot.fdx' })).toBeInTheDocument();
  });

  it('Restore… pede confirmação (com o passo do fechar) e restaura a cópia; a lista recarrega', async () => {
    const onRestored = jest.fn();
    render(<CoworkBackupsDialog onClose={jest.fn()} onRestored={onRestored} />);
    const rows = await screen.findAllByTestId('cowork-backup');
    fireEvent.click(within(rows[3]).getByRole('button', { name: 'Restore…' }));
    expect(restoreFdxBackup).not.toHaveBeenCalled();
    expect(screen.getByTestId('cowork-restore-question')).toHaveTextContent(
      'Restore this copy over pilot.fdx? The current file is saved first. The board keeps its text; differences will show as changes to send.',
    );
    await screen.findByTestId('close-first-ok');
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(onRestored).toHaveBeenCalled());
    expect(restoreFdxBackup).toHaveBeenCalledWith(ENTRIES[3], undefined);
    expect(await screen.findByRole('status')).toHaveTextContent(`Restored the copy from ${shortWhen(ENTRIES[3].at)}.`);
    await waitFor(() => expect(listFdxBackups).toHaveBeenCalledTimes(2));
  });

  it('Restore com o Final Draft aberto: desligado até fechar; sem sonda, a marca vai como confirmedClosed', async () => {
    (probeFdxFile as jest.Mock).mockResolvedValue({ ...CLOSED, openElsewhere: true });
    const { unmount } = render(<CoworkBackupsDialog onClose={jest.fn()} />);
    fireEvent.click(within((await screen.findAllByTestId('cowork-backup'))[1]).getByRole('button', { name: 'Restore…' }));
    await screen.findByTestId('close-first-open');
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
    unmount();

    (probeFdxFile as jest.Mock).mockResolvedValue({ ...CLOSED, detectable: false });
    render(<CoworkBackupsDialog onClose={jest.fn()} />);
    fireEvent.click(within((await screen.findAllByTestId('cowork-backup'))[1]).getByRole('button', { name: 'Restore…' }));
    fireEvent.click(within(await screen.findByTestId('close-first-confirm')).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(restoreFdxBackup).toHaveBeenCalledWith(ENTRIES[1], { confirmedClosed: true }));
    await screen.findByRole('status');
  });

  it('Restore recusado: a mensagem fica no diálogo de confirmação; Cancel volta à lista', async () => {
    (restoreFdxBackup as jest.Mock).mockResolvedValue({ ok: false, refusal: 'base-changed', message: 'pilot.fdx changed since you reviewed — review again.', scenes: [] });
    render(<CoworkBackupsDialog onClose={jest.fn()} />);
    fireEvent.click(within((await screen.findAllByTestId('cowork-backup'))[0]).getByRole('button', { name: 'Restore…' }));
    await screen.findByTestId('close-first-ok');
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('pilot.fdx changed since you reviewed — review again.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findAllByTestId('cowork-backup')).toHaveLength(4);
  });

  it('Show in folder chama revealFdxFile com o caminho da cópia', async () => {
    render(<CoworkBackupsDialog onClose={jest.fn()} />);
    const rows = await screen.findAllByTestId('cowork-backup');
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Show in folder' }));
    expect(revealFdxFile).toHaveBeenCalledWith('C:/cowork/before.fdx');
    await waitFor(() => expect(revealFdxFile).toHaveBeenCalledTimes(1));
  });

  it('a cópia ao lado do arquivo (1º envio) aparece com Show in folder', async () => {
    (useFdxSync as jest.Mock).mockReturnValue({
      storyId: 's1', active: true, fileName: 'pilot.fdx', sending: false, conflicts: [],
      lastSend: { sendId: 's1', at: 'x', scenes: 1, sha256After: 'a', canUndo: true, visibleCopy: 'C:/scripts/pilot (before FilmAssistant).fdx' },
    });
    render(<CoworkBackupsDialog onClose={jest.fn()} />);
    await screen.findAllByTestId('cowork-backup');
    expect(screen.getByText(/Next to the file · pilot \(before FilmAssistant\)\.fdx/)).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Show in folder' });
    fireEvent.click(buttons[buttons.length - 1]);
    expect(revealFdxFile).toHaveBeenCalledWith('C:/scripts/pilot (before FilmAssistant).fdx');
    await waitFor(() => expect(revealFdxFile).toHaveBeenCalledTimes(1));
  });

  it('o arquivo sumiu (apagado, movido): as cópias seguem na lista com Show in folder; Restore… fica desligado, com o porquê', async () => {
    (useFdxSync as jest.Mock).mockReturnValue({ storyId: 's1', active: false, fileMissing: 'pilot.fdx', sending: false, conflicts: [] });
    render(<CoworkBackupsDialog onClose={jest.fn()} />);
    const rows = await screen.findAllByTestId('cowork-backup');
    expect(rows).toHaveLength(4);
    expect(screen.getByRole('dialog', { name: 'Copies of pilot.fdx' })).toBeInTheDocument();
    for (const row of rows) expect(within(row).getByRole('button', { name: 'Restore…' })).toBeDisabled();
    expect(screen.getByTestId('cowork-backups-missing')).toHaveTextContent('pilot.fdx isn’t where it was');
    fireEvent.click(within(rows[3]).getByRole('button', { name: 'Show in folder' }));
    expect(revealFdxFile).toHaveBeenCalledWith('C:/cowork/original.fdx');
    await waitFor(() => expect(revealFdxFile).toHaveBeenCalledTimes(1));
  });

  it('backupLabel', () => {
    expect(backupLabel({ kind: 'original' })).toBe('Original');
    expect(backupLabel({ kind: 'earliest' })).toBe('Earliest copy');
    expect(backupLabel({ kind: 'before', label: 'Sent 1 change' })).toBe('Before sending 1 change');
    expect(backupLabel({ kind: 'before' })).toBe('Before sending');
    expect(backupLabel({ kind: 'after', label: 'Sent 3 changes' })).toBe('After sending 3 changes');
    expect(backupLabel({ kind: 'before-restore' })).toBe('Before restoring');
    // o que outro programa gravou no instante do envio: a mensagem do envio aponta a linha por este nome
    expect(backupLabel({ kind: 'before-restore', label: 'Another program\'s version' })).toBe('Another program\'s version');
  });
});

describe('UndoSendDialog', () => {
  it('confirma com o passo do fechar e desfaz o envio (undoLastFdxSend); ok fecha', async () => {
    const onClose = jest.fn();
    const onDone = jest.fn();
    render(<UndoSendDialog onClose={onClose} onDone={onDone} />);
    expect(screen.getByTestId('cowork-restore-question')).toHaveTextContent('Put back the copy of pilot.fdx from before the send?');
    await screen.findByTestId('close-first-ok');
    fireEvent.click(screen.getByRole('button', { name: 'Undo the send' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(undoLastFdxSend).toHaveBeenCalledWith(undefined);
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
  });

  it('recusado (o arquivo mudou desde o envio): a mensagem, sem fechar', async () => {
    (undoLastFdxSend as jest.Mock).mockResolvedValue({
      ok: false, refusal: 'base-changed', message: 'pilot.fdx changed since the send, so it can\'t be undone here — use Backups… to restore an older copy.', scenes: [],
    });
    const onClose = jest.fn();
    render(<UndoSendDialog onClose={onClose} />);
    await screen.findByTestId('close-first-ok');
    fireEvent.click(screen.getByRole('button', { name: 'Undo the send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('changed since the send');
    expect(onClose).not.toHaveBeenCalled();
  });
});
