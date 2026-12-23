// CoworkBar — a faixa acima do roteiro enquanto um arquivo (.fdx ou .fountain)
// cowork a story. Substitui a trava (FdxCoworkLockBar): o roteiro do app é
// editável e segue o board; o que ele tem de diferente do arquivo vai ao
// arquivo pelo "Send to Final Draft" (SendToFinalDraftDialog).
//
// Um estado por vez, nesta ordem: conflitos (mudou aqui e no Final Draft) →
// o Final Draft salvou uma cópia velha por cima do que foi enviado → mudanças
// a mandar → o arquivo não recebe envio agora (o motivo) → tudo igual. Depois
// de um envio, a linha "Sent…" com Undo (enquanto o arquivo ainda é o que o
// envio gravou) e Backups….
//
// O roteiro pode abrir sem o board (rota /script): sem o board, ninguém
// vinculou o motor a esta story — a faixa vincula do mesmo jeito que a janela
// do cowork (bindFdxSync), o que não mexe na vinculação do board quando ele
// está montado (mesma story: só renova a auth).
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { bindFdxSync, fdxCoworkFileFor, refreshFdxOutgoing, syncFdxNow, type FdxSyncSnapshot } from '../../lib/fdxSync';
import { isFountainFile } from '../../lib/fountainCowork';
import { CoworkBackupsDialog, UndoSendDialog } from './CoworkBackupsDialog';
import { baseName, plural, SendToFinalDraftDialog } from './SendToFinalDraftDialog';
import { useFdxSync } from './useFdxSync';

const FONT = 'system-ui, sans-serif';
/** Quanto tempo a linha "Sent…" fica sem Undo à mão (com Undo, fica até ele sair). */
export const SENT_LINE_MS = 30 * 60 * 1000;

type Tone = 'red' | 'amber' | 'teal' | 'gray';
const TONES: Record<'dark' | 'light', Record<Tone, { bg: string; fg: string; accent: string }>> = {
  dark: {
    red: { bg: 'rgba(239,68,68,0.1)', fg: '#fca5a5', accent: '#f87171' },
    amber: { bg: 'rgba(234,179,8,0.1)', fg: '#eab308', accent: '#eab308' },
    teal: { bg: 'rgba(93,212,200,0.08)', fg: '#c9c9d1', accent: '#5dd4c8' },
    gray: { bg: 'rgba(255,255,255,0.04)', fg: '#9a9aa4', accent: '#9a9aa4' },
  },
  light: {
    red: { bg: 'rgba(185,28,28,0.07)', fg: '#991b1b', accent: '#b91c1c' },
    amber: { bg: 'rgba(194,65,12,0.08)', fg: '#9a3412', accent: '#c2410c' },
    teal: { bg: 'rgba(15,127,159,0.08)', fg: '#2c2c28', accent: '#0f7f9f' },
    gray: { bg: 'rgba(0,0,0,0.03)', fg: '#5a5a52', accent: '#5a5a52' },
  },
};

export type CoworkBarState =
  | { kind: 'conflict'; count: number }
  | { kind: 'reverted'; count: number }
  | { kind: 'outgoing'; count: number }
  | { kind: 'blocked'; reason: string }
  | { kind: 'held'; count: number }
  | { kind: 'unsent'; count: number }
  | { kind: 'match' }
  | { kind: 'waiting' };

/** O estado da faixa (puro): a prioridade de cima para baixo. `live` = o motor
 *  está vinculado a esta story com o cowork rodando. */
export function coworkBarState(snap: FdxSyncSnapshot, live: boolean): CoworkBarState {
  if (!live) return snap.fileMissing ? { kind: 'blocked', reason: 'it isn\'t where it was. Choose it again in the cowork window on the board.' } : { kind: 'waiting' };
  const conflicts = snap.conflicts ?? [];
  const reverted = conflicts.filter((c) => c.kind === 'reverted').length;
  const plain = conflicts.length - reverted;
  if (plain) return { kind: 'conflict', count: plain };
  if (reverted) return { kind: 'reverted', count: reverted };
  const o = snap.outgoing;
  if (!o) return { kind: 'waiting' };
  if (o.ready) return { kind: 'outgoing', count: o.ready };
  if (o.blockedReason) return { kind: 'blocked', reason: o.blockedReason };
  if (o.blocked) return { kind: 'held', count: o.blocked };
  // Cenas criadas, esvaziadas ou no Trash daqui não entram na lista da fase 1:
  // com elas, dizer que a tela e o arquivo batem seria mentira.
  if (o.unsent) return { kind: 'unsent', count: o.unsent };
  return { kind: 'match' };
}

/** A linha depois de um envio: "Sent N changes to X." + Undo + Backups…. */
export function SentLine({ lastSend, fileName, onUndo, onBackups, onDismiss, dark = true }: {
  lastSend: NonNullable<FdxSyncSnapshot['lastSend']>;
  fileName: string;
  onUndo: () => void;
  onBackups: () => void;
  onDismiss?: () => void;
  dark?: boolean;
}): JSX.Element {
  const btn: React.CSSProperties = {
    border: `1px solid ${dark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.18)'}`, background: 'transparent', color: 'inherit',
    borderRadius: 7, padding: '3px 9px', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap',
  };
  const fountain = isFountainFile(fileName);
  return (
    <div role="status" data-testid="cowork-sent" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <span>
        Sent {plural(lastSend.scenes, 'change')} to <strong>{fileName}</strong>. Reopen it in {fountain ? 'your Fountain editor' : 'Final Draft'} to see them.
        {lastSend.visibleCopy ? <span style={{ opacity: 0.75 }}> The original is also next to it: {baseName(lastSend.visibleCopy)}.</span> : null}
      </span>
      <span style={{ display: 'inline-flex', gap: 6, marginLeft: 'auto' }}>
        {lastSend.canUndo ? <button type="button" style={btn} onClick={onUndo}>Undo</button> : null}
        <button type="button" style={btn} onClick={onBackups}>Backups…</button>
        {onDismiss ? (
          <button type="button" aria-label="Dismiss" style={{ ...btn, border: '1px solid transparent', opacity: 0.6 }} onClick={onDismiss}>✕</button>
        ) : null}
      </span>
    </div>
  );
}

/** A linha "Sent…" está à vista: com Undo à mão, ou nos minutos depois do envio. */
export function showSentLine(lastSend: FdxSyncSnapshot['lastSend'], dismissedId: string | null, now: number = Date.now()): boolean {
  if (!lastSend || lastSend.sendId === dismissedId) return false;
  if (lastSend.canUndo) return true;
  const at = Date.parse(lastSend.at);
  return Number.isFinite(at) && now - at < SENT_LINE_MS;
}

export interface CoworkBarProps {
  storyId: string | undefined;
  auth: { userId: string; token: string } | null;
  theme: 'dark' | 'light';
  /** Um conflito decidido ou uma cópia restaurada (a página recarrega se quiser). */
  onSynced?: () => void;
  /** Antes de abrir a revisão: a página grava o que o editor ainda não gravou (o
   *  save com folga de 3 s, ou um que falhou). A revisão compara as páginas do
   *  SERVIDOR: sem isto, a última edição faltava nela e o envio era recusado
   *  logo depois. (O Sync now pede o mesmo pelo motor: FdxScriptHolder.) */
  beforeReview?: () => Promise<void> | void;
  /** Um diálogo da faixa abriu (true) ou fechou (false): a página não se
   *  reconstrói com ele aberto (o diálogo mora na faixa, que sairia com ela). */
  onDialogChange?: (open: boolean) => void;
}

export function CoworkBar({ storyId, auth, theme, onSynced, beforeReview, onDialogChange }: CoworkBarProps): JSX.Element | null {
  const snap = useFdxSync();
  // `snap` entra para recomputar a cada emit do motor; a fonte é o motor, se
  // vinculado à story, senão o store persistido (o cowork ficou ligado).
  const coworkFile = useMemo(() => (storyId && snap ? fdxCoworkFileFor(storyId) : null), [storyId, snap]);
  // Sem o board montado, a faixa vincula o motor (com a auth da página).
  useEffect(() => {
    if (storyId && coworkFile && auth) bindFdxSync(storyId, auth);
  }, [storyId, auth, coworkFile]);
  const live = !!storyId && snap.storyId === storyId && snap.active;
  // A lista de saída ainda não calculada nesta vinculação: pede uma vez.
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!live || snap.outgoing || !storyId || asked.current === storyId) return;
    asked.current = storyId;
    void refreshFdxOutgoing();
  }, [live, snap.outgoing, storyId]);
  const [dialog, setDialog] = useState<null | 'send' | 'backups' | 'undo'>(null);
  const [dismissedSend, setDismissedSend] = useState<string | null>(null);
  /** Gravando o que o editor ainda não gravou (antes da revisão), ou um Sync now em curso. */
  const [preparing, setPreparing] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const storyNow = useRef(storyId);
  storyNow.current = storyId;
  const dialogChange = useRef(onDialogChange);
  dialogChange.current = onDialogChange;
  const wasOpen = useRef(false);
  useEffect(() => {
    const open = dialog !== null;
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    dialogChange.current?.(open);
  }, [dialog]);
  // Desmontada com um diálogo aberto: a página não fica esperando o fechar.
  useEffect(() => () => { if (wasOpen.current) dialogChange.current?.(false); }, []);

  if (!storyId || !coworkFile) return null;
  const fileName = (snap.storyId === storyId ? snap.fileName : undefined) ?? coworkFile;
  const fountain = isFountainFile(fileName);
  const fileSide = fountain ? 'the file' : 'Final Draft';
  const dark = theme === 'dark';
  const state = coworkBarState(snap, live);
  const tone: Tone = state.kind === 'conflict' ? 'red' : state.kind === 'reverted' ? 'amber'
    : state.kind === 'blocked' || state.kind === 'held' ? 'gray' : 'teal';
  const c = TONES[theme][tone];
  const bar: React.CSSProperties = {
    flexShrink: 0, display: 'flex', alignItems: 'center', gap: 12, padding: '7px 18px', fontSize: 12.5, fontFamily: FONT,
    borderBottom: `1px solid ${dark ? '#232328' : '#e8e0d2'}`, lineHeight: 1.4, background: c.bg, color: c.fg,
  };
  const btn: React.CSSProperties = {
    border: `1px solid ${dark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.18)'}`, background: 'transparent', color: 'inherit',
    borderRadius: 7, padding: '4px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap',
  };
  const name = <strong>{fileName}</strong>;
  let text: React.ReactNode;
  let action: React.ReactNode = null;
  // O diálogo compara as páginas do servidor: o que o editor segura vai antes —
  // com o save falhando também (a falha aparece na página). O save demora: se a
  // faixa saiu ou já é a de outra story, nada abre.
  const open = (): void => {
    if (preparing) return;
    if (!beforeReview) { setDialog('send'); return; }
    setPreparing(true);
    let flushed: Promise<void> | void;
    try { flushed = beforeReview(); } catch { flushed = undefined; }
    void Promise.resolve(flushed)
      .catch(() => undefined)
      .then(() => {
        if (!alive.current) return;
        setPreparing(false);
        if (storyNow.current === storyId) setDialog('send');
      });
  };
  // O motor pede antes o save que a página segura e só roda se a story ainda for
  // esta: nada do Sync now fica esperando aqui.
  const syncNow = (): void => {
    if (preparing) return;
    setPreparing(true);
    void Promise.resolve(syncFdxNow())
      .catch(() => undefined)
      .then(() => { if (alive.current) setPreparing(false); });
  };
  const reviewBtn = (label: string): React.ReactNode => (
    <button type="button" style={{ ...btn, opacity: preparing ? 0.6 : 1 }} disabled={preparing} onClick={open}>{label}</button>
  );
  // "Sync now first": o roteiro não tem outro botão de sync (o da janela do cowork fica no board).
  const syncBtn = live && snap.outgoing?.needsSync
    ? (
      <button type="button" style={{ ...btn, opacity: preparing ? 0.6 : 1 }} disabled={preparing} onClick={syncNow}>
        Sync now
      </button>
    )
    : null;
  switch (state.kind) {
    case 'conflict':
      text = <>{plural(state.count, 'scene')} changed here and in {fountain ? 'the file' : 'Final Draft'}.</>;
      action = reviewBtn('Resolve…');
      break;
    case 'reverted':
      text = <>{fountain ? 'An older copy of the file was saved' : 'Final Draft saved an older copy'} over {plural(state.count, 'scene')} you sent. Your text is still here.</>;
      action = reviewBtn('Review…');
      break;
    case 'outgoing':
      text = <>{plural(state.count, 'change')} here {state.count === 1 ? 'isn\u2019t' : 'aren\u2019t'} in {name} yet</>;
      action = reviewBtn('Review & send…');
      break;
    case 'blocked':
      text = <>{name} can&rsquo;t be updated from here: {state.reason}</>;
      action = syncBtn;
      break;
    case 'held':
      text = <>{plural(state.count, 'change')} here can&rsquo;t go to {name} from here.</>;
      action = <>{syncBtn}{reviewBtn('Review…')}</>;
      break;
    case 'unsent':
      text = (
        <>
          Coworking with {name}. The text of its scenes matches, but {plural(state.count, 'scene')} added, emptied or trashed here
          {' '}can&rsquo;t be sent to it yet.
        </>
      );
      break;
    case 'match':
      text = <>Coworking with {name}. This screenplay and the file match.</>;
      break;
    default:
      text = <>Coworking with {name}{fountain ? '' : ` in ${fileSide}`}.</>;
  }
  const lastSend = live ? snap.lastSend : undefined;
  const sentVisible = showSentLine(lastSend, dismissedSend);
  return (
    <>
      <div role="status" data-testid="cowork-bar" data-state={state.kind} style={bar}>
        <span>{text}</span>
        {action ? <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 8, flexShrink: 0 }}>{action}</span> : null}
      </div>
      {sentVisible && lastSend ? (
        <div style={{ ...bar, background: TONES[theme].teal.bg, color: TONES[theme].teal.fg, paddingTop: 5, paddingBottom: 5 }}>
          <SentLine
            lastSend={lastSend}
            fileName={fileName}
            dark={dark}
            onUndo={() => setDialog('undo')}
            onBackups={() => setDialog('backups')}
            onDismiss={() => setDismissedSend(lastSend.sendId)}
          />
        </div>
      ) : null}
      {dialog === 'send' ? <SendToFinalDraftDialog onClose={() => setDialog(null)} onSynced={onSynced} /> : null}
      {dialog === 'backups' ? <CoworkBackupsDialog onClose={() => setDialog(null)} onRestored={() => onSynced?.()} /> : null}
      {dialog === 'undo' ? <UndoSendDialog onClose={() => setDialog(null)} onDone={() => onSynced?.()} /> : null}
    </>
  );
}

export default CoworkBar;
