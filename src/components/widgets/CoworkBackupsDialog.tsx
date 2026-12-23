// CoworkBackupsDialog — as cópias do arquivo do cowork que o shell guardou
// (userData/cowork/<pasta do arquivo>): a original (fixa, nunca sai), a de
// antes e a de depois de cada envio, a de antes de cada restauração. Cada uma
// com "Restore…" (confirma, com o passo do fechar: o Final Draft aberto salva
// a cópia dele por cima) e "Show in folder".
//
// Restaurar troca o ARQUIVO; o board fica com o texto dele (a diferença aparece
// como mudança a mandar) — o motor trata o eco como escrita do app
// (restoreFdxBackup). O Undo do último envio é a mesma restauração, com a cópia
// de antes dele (undoLastFdxSend): UndoSendDialog.
import React, { useEffect, useRef, useState } from 'react';
import { listFdxBackups, restoreFdxBackup, revealFdxFile, undoLastFdxSend } from '../../lib/fdxSync';
import { isFountainFile } from '../../lib/fountainCowork';
import { baseName, CoworkModal, coworkBtnPrimary, coworkBtnSmall, shortWhen, useCloseFirst } from './SendToFinalDraftDialog';
import { useFdxSync } from './useFdxSync';

/** O nome de uma cópia na lista ("Before sending 2 changes"). O rótulo do
 *  envio vem do motor ("Sent 2 changes"). */
export function backupLabel(e: Pick<FdxBackupEntry, 'kind' | 'label'>): string {
  const label = (e.label ?? '').trim();
  const what = /^sent\s+/i.test(label) ? label.replace(/^sent\s+/i, 'sending ') : '';
  switch (e.kind) {
    case 'original': return 'Original';
    case 'earliest': return 'Earliest copy';
    case 'before': return what ? `Before ${what}` : 'Before sending';
    case 'after': return what ? `After ${what}` : 'After sending';
    // com rótulo: o que outro programa gravou no instante do envio (o shell o nomeia, e o aviso do envio também)
    case 'before-restore': return label || 'Before restoring';
    default: return label || 'Copy';
  }
}

const RED = '#f87171';

/** A confirmação de uma restauração (Restore… ou o Undo do envio), com o passo
 *  do fechar antes; falha = a mensagem do shell/motor ali mesmo. */
function RestoreConfirmModal({ title, question, confirmLabel, run, onCancel, onDone }: {
  title: string;
  question: React.ReactNode;
  confirmLabel: string;
  run: (confirmedClosed: boolean) => Promise<FdxSendResult>;
  onCancel: () => void;
  onDone: (res: FdxSendResult) => void;
}): JSX.Element {
  const snap = useFdxSync();
  const fileName = snap.fileName ?? 'the file';
  const closeFirst = useCloseFirst(fileName, isFountainFile(snap.fileName));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const go = async (): Promise<void> => {
    setBusy(true);
    setFailure(null);
    let res: FdxSendResult;
    try {
      res = await run(closeFirst.confirmedClosed);
    } catch (e) {
      res = { ok: false, refusal: 'io', message: `Restore failed: ${(e as Error)?.message || String(e)}`, scenes: [] };
    }
    if (!alive.current) return;
    setBusy(false);
    if (res.ok) { onDone(res); return; }
    setFailure(res.message || 'Restore failed. Nothing was written.');
    if (res.refusal === 'open-elsewhere' || res.refusal === 'not-confirmed-closed') void closeFirst.check();
  };
  const can = !busy && !snap.sending && closeFirst.ready;
  return (
    <CoworkModal
      title={title}
      onClose={onCancel}
      testId="cowork-restore-confirm"
      actions={(
        <>
          <button type="button" style={coworkBtnSmall} onClick={onCancel}>Cancel</button>
          <button
            type="button"
            disabled={!can}
            onClick={() => { void go(); }}
            style={{ ...coworkBtnPrimary, opacity: can ? 1 : 0.5, cursor: can ? 'pointer' : 'not-allowed' }}
          >
            {busy ? 'Restoring…' : confirmLabel}
          </button>
        </>
      )}
    >
      <p style={{ margin: '0 0 10px' }} data-testid="cowork-restore-question">{question}</p>
      {closeFirst.node}
      {failure ? <div role="alert" style={{ marginTop: 10, color: RED, fontSize: 12.5 }}>{failure}</div> : null}
    </CoworkModal>
  );
}

export interface CoworkBackupsDialogProps {
  onClose: () => void;
  /** Uma cópia foi restaurada por cima do arquivo. */
  onRestored?: (res: FdxSendResult) => void;
}

export function CoworkBackupsDialog({ onClose, onRestored }: CoworkBackupsDialogProps): JSX.Element {
  const snap = useFdxSync();
  const fileName = snap.fileName ?? snap.fileMissing ?? 'the file';
  // O arquivo sumiu (apagado, movido): as cópias ficam à mão (Show in folder),
  // mas não há arquivo por cima do qual restaurar até ele ser escolhido de novo.
  const missing = !snap.active && !!snap.fileMissing;
  const [list, setList] = useState<FdxBackupEntry[] | null>(null);
  const [confirming, setConfirming] = useState<FdxBackupEntry | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const load = (): void => {
    void listFdxBackups()
      .then((l) => { if (alive.current) setList(Array.isArray(l) ? l : []); })
      .catch(() => { if (alive.current) setList([]); });
  };
  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps -- uma vez, ao abrir

  const reveal = (path: string): void => {
    setNote(null);
    void revealFdxFile(path).then((ok) => { if (!ok && alive.current) setNote('Couldn\'t show that copy in its folder.'); });
  };

  if (confirming) {
    const entry = confirming;
    return (
      <RestoreConfirmModal
        title="Restore this copy?"
        question={(
          <>
            Restore this copy over {fileName}? The current file is saved first. The board keeps its text; differences will show as changes to send.
            <span style={{ display: 'block', marginTop: 6, opacity: 0.7 }}>{backupLabel(entry)} · {shortWhen(entry.at)}</span>
          </>
        )}
        confirmLabel="Restore"
        run={(confirmedClosed) => restoreFdxBackup(entry, confirmedClosed ? { confirmedClosed: true } : undefined)}
        onCancel={() => setConfirming(null)}
        onDone={(res) => {
          setConfirming(null);
          setNote(`Restored the copy from ${shortWhen(entry.at)}. Reopen ${fileName} in Final Draft to see it.`);
          load();
          onRestored?.(res);
        }}
      />
    );
  }

  const visibleCopy = snap.lastSend?.visibleCopy;
  return (
    <CoworkModal
      title={`Copies of ${fileName}`}
      width={520}
      onClose={onClose}
      testId="cowork-backups"
      actions={<button type="button" style={coworkBtnSmall} onClick={onClose}>Close</button>}
    >
      <p style={{ margin: '0 0 10px', fontSize: 12 }}>
        The app keeps a copy of {fileName} before and after every send, and the original from when the cowork started.
        Restoring one replaces the file; the board keeps its text.
      </p>
      {note ? <p role="status" style={{ margin: '0 0 10px', fontSize: 12, color: '#5dd4c8' }}>{note}</p> : null}
      {missing ? (
        <p data-testid="cowork-backups-missing" style={{ margin: '0 0 10px', fontSize: 12, color: '#eab308' }}>
          {fileName} isn&rsquo;t where it was, so no copy can be restored over it. Show in folder opens a copy; to restore one, choose the file again in the cowork window.
        </p>
      ) : null}
      {list === null ? (
        <p style={{ margin: 0, opacity: 0.7 }}>Loading the copies…</p>
      ) : !list.length ? (
        <p style={{ margin: 0, opacity: 0.7 }} data-testid="cowork-backups-empty">No copies yet.</p>
      ) : (
        <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {list.map((e) => (
            <li key={e.path} data-testid="cowork-backup" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'rgba(255,255,255,0.88)' }} title={e.path}>
                {backupLabel(e)} · {shortWhen(e.at)}
              </span>
              <button
                type="button"
                style={{ ...coworkBtnSmall, padding: '3px 8px', ...(missing ? { opacity: 0.5, cursor: 'not-allowed' } : {}) }}
                disabled={snap.sending || missing}
                onClick={() => { setNote(null); setConfirming(e); }}
              >
                Restore…
              </button>
              <button type="button" style={{ ...coworkBtnSmall, padding: '3px 8px', background: 'transparent' }} onClick={() => reveal(e.path)}>
                Show in folder
              </button>
            </li>
          ))}
        </ul>
      )}
      {visibleCopy ? (
        // A cópia visível do 1º envio, ao lado do arquivo (fora da lista do shell).
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, paddingTop: 8, borderTop: '1px solid rgba(255,255,255,0.08)' }}>
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.75 }} title={visibleCopy}>
            Next to the file · {baseName(visibleCopy)}
          </span>
          <button type="button" style={{ ...coworkBtnSmall, padding: '3px 8px', background: 'transparent' }} onClick={() => reveal(visibleCopy)}>
            Show in folder
          </button>
        </div>
      ) : null}
    </CoworkModal>
  );
}

/** O Undo do último envio: restaura a cópia de antes dele (o motor confere que
 *  o arquivo ainda é o que o envio gravou). */
export function UndoSendDialog({ onClose, onDone }: { onClose: () => void; onDone?: (res: FdxSendResult) => void }): JSX.Element {
  const snap = useFdxSync();
  const fileName = snap.fileName ?? 'the file';
  return (
    <RestoreConfirmModal
      title="Undo the last send?"
      question={`Put back the copy of ${fileName} from before the send? The current file is saved first. The board keeps its text; what you sent shows again as changes to send.`}
      confirmLabel="Undo the send"
      run={(confirmedClosed) => undoLastFdxSend(confirmedClosed ? { confirmedClosed: true } : undefined)}
      onCancel={onClose}
      onDone={(res) => { onDone?.(res); onClose(); }}
    />
  );
}

export default CoworkBackupsDialog;
