/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// A janela do cowork nasce minimizada (um chip); o chip abre a janela; "–"
// minimiza de volta; "stop" fica discreto no rodapé da janela aberta. `craco test`.
jest.mock('../../lib/fdxSync', () => ({
  bindFdxSync: jest.fn(),
  chooseFdxCandidate: jest.fn(async () => null),
  confirmFdxCandidate: jest.fn(async () => true),
  discardFdxCandidate: jest.fn(async () => undefined),
  dismissFdxSharedWith: jest.fn(),
  dismissFdxUndo: jest.fn(),
  deleteFdxJournalEntry: jest.fn(() => true),
  JOURNAL_KIND_LABEL: { 'unknown-base': 'first sync', 'use-file': 'file\'s version', restore: 'before restore' },
  moveFdxCoworkHere: jest.fn(async () => true),
  undoFdxResync: jest.fn(async () => undefined),
  openFdxSync: jest.fn(async () => true),
  resolveFdxConflict: jest.fn(async () => undefined),
  resolveMissingScene: jest.fn(async () => undefined),
  restoreFdxJournalEntry: jest.fn(async () => true),
  setFdxAuto: jest.fn(),
  stopFdxSync: jest.fn(async () => undefined),
  syncFdxNow: jest.fn(async () => undefined),
  // O caminho de volta (Send to Final Draft): a revisão, as cópias, o Undo.
  getFdxOutgoing: jest.fn(() => null),
  listFdxBackups: jest.fn(async () => []),
  previewFdxSend: jest.fn(),
  probeFdxFile: jest.fn(async () => null),
  refreshFdxOutgoing: jest.fn(async () => null),
  restoreFdxBackup: jest.fn(),
  revealFdxFile: jest.fn(),
  sendFdxChanges: jest.fn(),
  undoLastFdxSend: jest.fn(),
}));
jest.mock('../../data/desktop-lifecycle', () => ({ flushPushNow: jest.fn(async () => undefined) }));
jest.mock('./useFdxSync', () => ({ useFdxSync: jest.fn() }));
jest.mock('../Freeform/corkboard/panels', () => ({ BD_ORANGE: '#ff8c42', StagedRow: () => null }));

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { useFdxSync } from './useFdxSync';
import {
  chooseFdxCandidate, confirmFdxCandidate, deleteFdxJournalEntry, discardFdxCandidate, dismissFdxSharedWith, dismissFdxUndo, moveFdxCoworkHere, resolveFdxConflict,
  listFdxBackups, probeFdxFile, refreshFdxOutgoing, restoreFdxJournalEntry, stopFdxSync, syncFdxNow, undoFdxResync,
} from '../../lib/fdxSync';
import { FdxCoworkControl } from './FdxCoworkControl';

const AUTH = { token: 't', userId: 'u1' } as never;

const snapshot = (over: Record<string, unknown> = {}) => ({
  bound: true,
  storyId: 's1',
  active: true,
  fileName: 'pilot.fdx',
  title: 'Pilot',
  auto: true,
  status: 'idle',
  dirty: false,
  sceneCount: 12,
  mappedCount: 12,
  cardCount: 12,
  mappedEventIds: [],
  missing: [],
  resolving: [],
  conflicts: [],
  resolvingConflictIds: [],
  lastSyncAt: '2026-10-14T12:00:00.000Z',
  ...over,
});

// Uma pergunta levantada por um job do motor (`fdx_…`) é do cowork.
const fdxRow = (cardId: string) =>
  ({ cardId, sourceBraindumpId: 'fdx_job1', questionType: 'altitude', held: false, target: null }) as never;
const strip = (rows: unknown[]) =>
  ({ rows, braindumps: null, onAnswer: jest.fn(), onSpotlight: jest.fn(), spotlight: false, onOpenCard: jest.fn() }) as never;

const openChip = () => fireEvent.click(screen.getByRole('button', { name: /open the cowork window/i }));

beforeEach(() => {
  jest.clearAllMocks();
  (useFdxSync as jest.Mock).mockReturnValue(snapshot());
  // O CRA reseta as implementações dos mocks entre testes; estes os botões encadeiam (.then).
  (resolveFdxConflict as jest.Mock).mockResolvedValue(undefined);
  (moveFdxCoworkHere as jest.Mock).mockResolvedValue(true);
  (restoreFdxJournalEntry as jest.Mock).mockResolvedValue(true);
  // Os diálogos do envio (revisão, cópias, Undo) leem a lista, as cópias e a sonda ao abrir.
  (refreshFdxOutgoing as jest.Mock).mockResolvedValue(null);
  (listFdxBackups as jest.Mock).mockResolvedValue([]);
  (probeFdxFile as jest.Mock).mockResolvedValue(null);
});

describe('FdxCoworkControl — janela minimizada por padrão', () => {
  it('ativo: nasce como chip, sem a janela', () => {
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByRole('button', { name: /open the cowork window/i })).toBeInTheDocument();
    expect(screen.getByText('.fdx cowork')).toBeInTheDocument();
    expect(screen.queryByText('Sync now')).toBeNull();
    expect(screen.queryByRole('button', { name: /minimize the cowork window/i })).toBeNull();
  });

  it('inativo: nada, nem o chip', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ active: false }));
    const { container } = render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('Sync now: um clique por vez, até o motor (que pede o save do editor embutido antes) responder', async () => {
    let release: () => void = () => undefined;
    (syncFdxNow as jest.Mock).mockImplementation(() => new Promise<void>((r) => { release = r; }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    const btn = screen.getByRole('button', { name: 'Sync now' });
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(syncFdxNow).toHaveBeenCalledTimes(1);
    expect(btn).toBeDisabled();
    release();
    await waitFor(() => expect(btn).not.toBeDisabled());
  });

  it('chip → janela (Sync now, Auto-sync, stop discreto) → "–" volta ao chip', () => {
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.getByText('Sync now')).toBeInTheDocument();
    expect(screen.getByText('Auto-sync on')).toBeInTheDocument();
    expect(screen.getByText('stop')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /open the cowork window/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /minimize the cowork window/i }));
    expect(screen.getByRole('button', { name: /open the cowork window/i })).toBeInTheDocument();
    expect(screen.queryByText('Sync now')).toBeNull();
  });

  it('o chip diz em que pé está: Synced, Syncing (com progresso), Extracting, File changed, Error', () => {
    const { rerender } = render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByText('Synced')).toBeInTheDocument();

    // Elemento NOVO a cada rerender: com o mesmo objeto o React faz bail-out e
    // o componente nem roda de novo.
    const show = (over: Record<string, unknown>) => {
      (useFdxSync as jest.Mock).mockReturnValue(snapshot(over));
      rerender(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    };
    show({ status: 'syncing' });
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
    show({ status: 'syncing', progress: { done: 3, total: 12 } });
    expect(screen.getByText('Syncing 3/12')).toBeInTheDocument();
    show({ pending: { count: 2, since: '2026-10-14T12:01:00.000Z', braindumpId: 'fdx_job2', proseLength: 100 } });
    expect(screen.getByText('Extracting…')).toBeInTheDocument();
    // O board já viu o braindump_complete: a IA terminou, os cards ainda não pousaram.
    show({ pending: { count: 2, since: '2026-10-14T12:01:00.000Z', braindumpId: 'fdx_job2', proseLength: 100, completedAt: '2026-10-14T12:03:00.000Z' } });
    expect(screen.getByText('Landing…')).toBeInTheDocument();
    show({ dirty: true, auto: false });
    expect(screen.getByText('File changed')).toBeInTheDocument();
    show({ status: 'error', lastError: 'boom' });
    expect(screen.getByText('Error')).toBeInTheDocument();
    show({ lastSyncAt: undefined });
    expect(screen.getByText('Waiting')).toBeInTheDocument();
  });

  it('o chip mostra quantas perguntas do cowork esperam resposta', () => {
    render(<FdxCoworkControl storyId="s1" auth={AUTH} strip={strip([fdxRow('c1'), fdxRow('c2')])} />);
    expect(screen.getByText('2 to confirm')).toBeInTheDocument();
  });

  it('minimizar NÃO para o cowork; o stop do rodapé para', () => {
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    fireEvent.click(screen.getByRole('button', { name: /minimize the cowork window/i }));
    expect(stopFdxSync).not.toHaveBeenCalled();
    openChip();
    fireEvent.click(screen.getByText('stop'));
    expect(stopFdxSync).toHaveBeenCalledTimes(1);
  });
});

describe('FdxCoworkControl — arquivo perdido, confirmação do arquivo novo e desfazer', () => {
  it('fileMissing: chip "File not found" e o alerta com "Choose the file…" (chooseFdxCandidate); "Later" fecha só o alerta', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ active: false, fileMissing: 'pilot.fdx', lastSyncAt: undefined }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByText('File not found')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /file not found/i })).toHaveTextContent('pilot.fdx');
    fireEvent.click(screen.getByText('Choose the file…'));
    expect(chooseFdxCandidate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Later'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('File not found')).toBeInTheDocument(); // o chip fica
  });

  it('fileMissing: a janela do cowork mantém Backups… (as cópias de um arquivo apagado são o caminho de volta)', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ active: false, fileMissing: 'pilot.fdx', fileName: 'pilot.fdx', lastSyncAt: undefined }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    fireEvent.click(screen.getByText('Later'));
    openChip();
    fireEvent.click(screen.getByRole('button', { name: 'Backups…' }));
    expect(screen.getByRole('dialog', { name: 'Copies of pilot.fdx' })).toBeInTheDocument();
    await waitFor(() => expect(listFdxBackups).toHaveBeenCalled());
    await screen.findByTestId('cowork-backups-empty');
  });

  it('candidato: relatório + "Sync with this file" (confirm) / "Cancel" (discard); roteiro diferente vira "Sync anyway" com o aviso', () => {
    const report = { scenes: 3, matched: 2, changed: 1, added: 1, missing: 0, mapped: 2, sameScript: true };
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({
      active: false, fileMissing: 'pilot.fdx', candidate: { fileName: 'pilot.fdx', path: 'C:/p.fdx', report },
    }));
    const { rerender } = render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByTestId('cowork-candidate-report')).toHaveTextContent('3 scenes in the file. 2 match the board (1 changed since the last sync), 1 new.');
    fireEvent.click(screen.getByText('Sync with this file'));
    expect(confirmFdxCandidate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Cancel'));
    expect(discardFdxCandidate).toHaveBeenCalledTimes(1);

    (useFdxSync as jest.Mock).mockReturnValue(snapshot({
      active: false, fileMissing: 'pilot.fdx',
      candidate: { fileName: 'other.fdx', path: 'D:/o.fdx', report: { ...report, matched: 0, added: 3, missing: 2, sameScript: false } },
    }));
    rerender(<FdxCoworkControl key="2" storyId="s1" auth={AUTH} />);
    expect(screen.getByText('Sync anyway')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent(/doesn't look like the same screenplay/);
  });

  it('depois de confirmar: faixa "Wrong file?" com Undo (undoFdxResync) e dispensar (dismissFdxUndo)', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ undo: { fileName: 'other.fdx', previousFileName: 'pilot.fdx', at: 'x' } }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByRole('status')).toHaveTextContent('Now syncing with other.fdx (was pilot.fdx). Wrong file?');
    fireEvent.click(screen.getByText('Undo'));
    expect(undoFdxResync).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(dismissFdxUndo).toHaveBeenCalledTimes(1);
  });
});

describe('FdxCoworkControl — conflitos (mudou aqui e no Final Draft)', () => {
  const conflict = { eventId: 'e1', heading: '1. INT. KITCHEN - DAY', since: '2026-12-17T12:00:00.000Z' };

  it('o chip conta os conflitos; a janela abre com a seção no topo e os dois botões chamam resolveFdxConflict', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ conflicts: [conflict] }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByText('1 to resolve')).toBeInTheDocument();
    openChip();
    const section = screen.getByTestId('cowork-conflicts');
    expect(section).toHaveTextContent('Changed here and in Final Draft');
    expect(section).toHaveTextContent('1. INT. KITCHEN - DAY');
    expect(section).toHaveTextContent('Final Draft saved this scene while it had edits here. Nothing was overwritten.');
    const useFile = screen.getByRole('button', { name: 'Use Final Draft\'s' });
    const keepMine = screen.getByRole('button', { name: 'Keep mine' });
    expect(useFile).toHaveAttribute('title', 'Replace the text here with the file\'s version. A copy of yours goes to History in this window, where you can restore it.');
    expect(keepMine).toHaveAttribute('title', 'Keep the text here. This change from Final Draft is not applied, and your text shows as a change to send to it.');
    fireEvent.click(useFile);
    expect(resolveFdxConflict).toHaveBeenCalledWith('e1', 'file');
    fireEvent.click(keepMine);
    expect(resolveFdxConflict).toHaveBeenCalledWith('e1', 'mine');
    expect(screen.getByText(/1 to resolve/)).toBeInTheDocument(); // a contagem também na linha de status
  });

  it('decisão em andamento: os botões ficam desabilitados', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ conflicts: [conflict], resolvingConflictIds: ['e1'] }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.getByRole('button', { name: 'Use Final Draft\'s' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Keep mine' })).toBeDisabled();
  });

  it('sem conflitos: nem a seção nem a contagem', () => {
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.queryByText(/to resolve/)).toBeNull();
    openChip();
    expect(screen.queryByTestId('cowork-conflicts')).toBeNull();
  });

  it('um .fountain não fala em Final Draft', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ fileName: 'tide.fountain', conflicts: [conflict] }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.getByTestId('cowork-conflicts')).toHaveTextContent('Changed here and in the file');
    expect(screen.getByRole('button', { name: 'Use the file\'s' })).toBeInTheDocument();
    expect(screen.queryByText(/Final Draft/)).toBeNull();
  });
});

describe('FdxCoworkControl — um arquivo, uma story', () => {
  it('recusa (sem cowork ligado): o diálogo com o texto da recusa e "Move it here" (moveFdxCoworkHere); "Cancel" dispensa', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({
      active: false, lastSyncAt: undefined, sharedWith: { storyId: 's2', fileName: 'pilot.fdx' },
      lastError: 'This file is already coworking with another story. Stop it there, or move it here.',
    }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByRole('dialog', { name: /pilot\.fdx is coworking with another story/ })).toBeInTheDocument();
    expect(screen.getByTestId('cowork-shared-with')).toHaveTextContent('This file is already coworking with another story. Stop it there, or move it here.');
    expect(screen.queryByRole('button', { name: /open the cowork window/i })).toBeNull(); // sem chip: o cowork não começou
    fireEvent.click(screen.getByText('Move it here'));
    expect(moveFdxCoworkHere).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Cancel'));
    expect(dismissFdxSharedWith).toHaveBeenCalledTimes(1);
  });

  it('recusa na reconexão (arquivo perdido): a recusa passa na frente do alerta de arquivo perdido', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({
      active: false, fileMissing: 'pilot.fdx', lastSyncAt: undefined, sharedWith: { storyId: 's2', fileName: 'pilot.fdx' },
    }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: /coworking with another story/ })).toBeInTheDocument();
    expect(screen.getByText('File not found')).toBeInTheDocument(); // o chip do arquivo perdido fica
  });
});

describe('FdxCoworkControl — cowork com um .fountain', () => {
  it('o chip e a janela nomeiam o formato do arquivo, e o auto-sync explica a espera', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ fileName: 'tide.fountain' }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByText('.fountain cowork')).toBeInTheDocument();
    expect(screen.queryByText('.fdx cowork')).toBeNull();
    openChip();
    expect(screen.getByText('.fountain cowork')).toBeInTheDocument();
    expect(screen.getByText('Auto-sync on')).toHaveAttribute('title', expect.stringMatching(/after the file stops changing/));
  });

  it('arquivo perdido: o alerta não fala em Final Draft', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ active: false, fileName: 'tide.fountain', fileMissing: 'tide.fountain', lastSyncAt: undefined }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByRole('dialog', { name: 'Fountain file not found' })).toHaveTextContent('tide.fountain');
    expect(screen.queryByText(/Final Draft/)).toBeNull();
  });

  it('um .fdx continua com os textos do Final Draft', () => {
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.getByText('Auto-sync on')).toHaveAttribute('title', expect.stringMatching(/every Final Draft save/));
  });
});

describe('FdxCoworkControl — o histórico (History)', () => {
  const journal = [
    { id: 'j2', eventId: 'e1', heading: '1. INT. KITCHEN - DAY', at: '2026-12-17T12:05:00.000Z', reason: 'use-file' },
    { id: 'j1', eventId: 'e2', heading: '2. EXT. STREET - NIGHT', at: '2026-12-16T09:00:00.000Z', reason: 'unknown-base' },
  ];

  it('lista o texto daqui que o cowork substituiu; Restore chama restoreFdxJournalEntry e avisa o board', async () => {
    const onSynced = jest.fn();
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ journal }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} onSynced={onSynced} />);
    openChip();
    const history = screen.getByTestId('cowork-history');
    expect(history).toHaveTextContent('History2');
    expect(screen.getByTestId('cowork-history-j2')).toHaveTextContent('1. INT. KITCHEN - DAY');
    // O tipo de cada cópia à vista: a mensagem do histórico cheio aponta as cópias por ele.
    expect(screen.getByTestId('cowork-history-kind-j2')).toHaveTextContent('file\'s version');
    expect(screen.getByTestId('cowork-history-kind-j1')).toHaveTextContent('first sync');
    const [restoreNewest, restoreOldest] = screen.getAllByRole('button', { name: 'Restore' });
    expect(restoreNewest).toHaveAttribute('title', expect.stringMatching(/^Replaced with Final Draft's version\. Restore puts/));
    expect(restoreOldest).toHaveAttribute('title', expect.stringMatching(/^Replaced when the file was first synced here/));
    fireEvent.click(restoreNewest);
    expect(restoreFdxJournalEntry).toHaveBeenCalledWith('s1', 'j2');
    expect(restoreNewest).toBeDisabled(); // em andamento
    await waitFor(() => expect(restoreNewest).not.toBeDisabled()); // terminou
    expect(onSynced).toHaveBeenCalled();
  });

  it('sem histórico: nada', () => {
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.queryByTestId('cowork-history')).toBeNull();
  });
});

describe('FdxCoworkControl — o histórico cheio tem saída: cópia restaurada e Delete', () => {
  const journal = [
    { id: 'j2', eventId: 'e1', heading: '1. INT. KITCHEN - DAY', at: '2026-12-17T12:05:00.000Z', reason: 'use-file', restoredAt: '2026-12-17T12:06:00.000Z' },
    { id: 'j1', eventId: 'e2', heading: '2. EXT. STREET - NIGHT', at: '2026-12-16T09:00:00.000Z', reason: 'restore' },
  ];

  it('uma cópia restaurada diz que foi restaurada; a cópia de um Restore diz de onde veio', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ journal }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.getByTestId('cowork-history-restored-j2')).toHaveTextContent('restored');
    expect(screen.queryByTestId('cowork-history-restored-j1')).toBeNull();
    const [, restoreOldest] = screen.getAllByRole('button', { name: 'Restore' });
    expect(restoreOldest).toHaveAttribute('title', expect.stringMatching(/^Replaced when you restored another copy/));
  });

  it('Delete pede confirmação (apaga uma cópia do texto do roteirista): confirmar chama deleteFdxJournalEntry; cancelar não', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ journal }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    fireEvent.click(within(screen.getByTestId('cowork-history-j2')).getByRole('button', { name: 'Delete' }));
    expect(deleteFdxJournalEntry).not.toHaveBeenCalled();
    expect(screen.getByTestId('cowork-history-j2')).toHaveTextContent('Delete this copy of your text?');
    fireEvent.click(within(screen.getByTestId('cowork-history-j2')).getByRole('button', { name: 'Cancel' }));
    expect(deleteFdxJournalEntry).not.toHaveBeenCalled();
    expect(screen.getByTestId('cowork-history-j2')).not.toHaveTextContent('Delete this copy');
    fireEvent.click(within(screen.getByTestId('cowork-history-j2')).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(screen.getByTestId('cowork-history-j2')).getByRole('button', { name: 'Yes, delete' }));
    expect(deleteFdxJournalEntry).toHaveBeenCalledWith('s1', 'j2');
  });
});

describe('FdxCoworkControl — "Use Final Draft\'s" sem a versão do arquivo', () => {
  const conflict = { eventId: 'e1', heading: '1. INT. KITCHEN - DAY', since: '2026-12-17T12:00:00.000Z' };
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['not-found', { active: false, fileMissing: 'pilot.fdx' }, /wasn't found/],
    ['waiting', {}, /first read of the file/],
    ['missing-scene', {}, /missing from the file\. Decide Keep or Trash for it first/],
    ['changed', {}, /changed since this was flagged/],
  ];

  it.each(cases)('%s: o botão fica desabilitado e diz por quê; "Keep mine" segue funcionando', (why, over, tooltip) => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ ...over, conflicts: [{ ...conflict, fileUnavailable: why }] }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    const useFile = screen.getByRole('button', { name: 'Use Final Draft\'s' });
    expect(useFile).toBeDisabled();
    expect(useFile).toHaveAttribute('title', expect.stringMatching(tooltip));
    const keepMine = screen.getByRole('button', { name: 'Keep mine' });
    expect(keepMine).not.toBeDisabled();
    fireEvent.click(keepMine);
    expect(resolveFdxConflict).toHaveBeenCalledWith('e1', 'mine');
  });
});

describe('FdxCoworkControl — o caminho de volta (Send to Final Draft)', () => {
  it('sem trava: a janela não fala mais em "follows the file" nem em destravar', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ lastRun: { at: 'x', enqueuedForAi: 0, adoptedFromAi: 0, attached: 0, adopted: 0, renamed: 0, saved: 1, extracted: 1, missing: 0, errors: 0, trashedKept: 2 } }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.queryByText(/follows (this|the) file/)).toBeNull();
    expect(screen.queryByText(/unlocked/i)).toBeNull();
    expect(screen.getByTestId('cowork-trashed-kept')).toHaveTextContent(
      '2 trashed card(s) still have their scene in the file; the cowork makes no new cards for them. Restore them from the Trash to see them here.',
    );
  });

  it('mudanças do board a mandar: o chip soma " · N to send" e a janela tem a linha com Review & send…', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 2, blocked: 0, conflicts: 0 } }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByText('Synced · 2 to send')).toBeInTheDocument();
    openChip();
    const line = screen.getByTestId('cowork-outgoing');
    expect(line).toHaveTextContent('2 board changes aren’t in the file yet');
    fireEvent.click(within(line).getByRole('button', { name: 'Review & send…' }));
    expect(screen.getByRole('dialog', { name: 'Send to pilot.fdx' })).toBeInTheDocument();
    await waitFor(() => expect(refreshFdxOutgoing).toHaveBeenCalled());
    await screen.findByRole('alert'); // o mock devolve null: "The cowork isn't running…"
  });

  it('sem mudanças: nem a contagem no chip nem a linha; Backups… fica, e abre as cópias', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 0, blocked: 0, conflicts: 0 } }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.queryByText(/to send/)).toBeNull();
    openChip();
    expect(screen.getByTestId('cowork-outgoing')).not.toHaveTextContent('aren’t in the file yet');
    fireEvent.click(screen.getByRole('button', { name: 'Backups…' }));
    expect(screen.getByRole('dialog', { name: 'Copies of pilot.fdx' })).toBeInTheDocument();
    await waitFor(() => expect(listFdxBackups).toHaveBeenCalled());
    await screen.findByTestId('cowork-backups-empty');
  });

  it('o envio parado diz por quê', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ outgoing: { ready: 0, blocked: 0, conflicts: 0, blockedReason: 'pilot.fdx has locked pages — sending is off for locked drafts' } }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.getByTestId('cowork-outgoing')).toHaveTextContent('Sending to the file is off: pilot.fdx has locked pages — sending is off for locked drafts');
  });

  it('um .fountain: sem a linha do envio (vem depois)', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ fileName: 'tide.fountain', outgoing: { ready: 0, blocked: 0, conflicts: 0 } }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.queryByTestId('cowork-outgoing')).toBeNull();
  });

  it('depois de um envio: a linha "Sent…" com Undo (abre a confirmação)', async () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ lastSend: { sendId: 'send1', at: new Date().toISOString(), scenes: 1, sha256After: 'a', canUndo: true } }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    openChip();
    expect(screen.getByTestId('cowork-sent')).toHaveTextContent('Sent 1 change to pilot.fdx. Reopen it in Final Draft to see them.');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('dialog', { name: 'Undo the last send?' })).toBeInTheDocument();
    await screen.findByTestId('close-first-confirm'); // sonda (mock: null) = a marca
  });

  it('conflito "reverted": o texto âmbar no lugar de "Changed here and in Final Draft"', () => {
    (useFdxSync as jest.Mock).mockReturnValue(snapshot({ conflicts: [{ eventId: 'e5', heading: '5. INT. ROOF - NIGHT', since: 'x', kind: 'reverted' }] }));
    render(<FdxCoworkControl storyId="s1" auth={AUTH} />);
    expect(screen.getByText('1 to resolve')).toBeInTheDocument();
    openChip();
    expect(screen.queryByTestId('cowork-conflicts')).toBeNull();
    const group = screen.getByTestId('cowork-conflicts-reverted');
    expect(group).not.toHaveTextContent('Changed here and in Final Draft');
    expect(screen.getByTestId('cowork-conflict-e5')).toHaveTextContent('Final Draft saved an older copy over the text you sent. Your text is still here.');
    fireEvent.click(within(group).getByRole('button', { name: 'Keep mine' }));
    expect(resolveFdxConflict).toHaveBeenCalledWith('e5', 'mine');
  });
});
