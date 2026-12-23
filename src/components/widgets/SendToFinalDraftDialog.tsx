// SendToFinalDraftDialog — a revisão do "Send to Final Draft" (fase 1).
//
// O roteiro do app é editável durante o cowork; o que ele tem de diferente do
// arquivo é a lista de saída do motor (lib/fdxSync: refreshFdxOutgoing). Este
// diálogo mostra essa lista cena a cena — os conflitos presos no topo, com os
// mesmos botões da janela do cowork; depois uma linha por cena, com a caixa de
// marcar (as prontas vêm marcadas) e o diff por palavra "No arquivo agora |
// Aqui" de cada linha mudada; as paradas ficam cinza com o motivo — e manda as
// marcadas (sendFdxChanges). Ao abrir: recalcula a lista e confere no shell sem
// gravar (previewFdxSend), então o que aparece pronto é o que o shell aceita.
//
// Antes de gravar, o PASSO DO FECHAR: o Final Draft segura o arquivo aberto e
// salva a cópia dele por cima. A sonda (probeFdxFile) diz se ele está aberto
// (win32); onde ela não detecta (macOS), o roteirista marca "X is closed in
// Final Draft" — sem "não perguntar de novo".
//
// Também moram aqui as peças que a janela do cowork e as cópias (Backups…)
// usam: o diálogo escuro (CoworkModal), os botões de conflito e o passo do
// fechar (useCloseFirst).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  getFdxOutgoing, listFdxBackups, previewFdxSend, probeFdxFile, refreshFdxOutgoing, resolveFdxConflict, sendFdxChanges,
  type FdxFileUnavailable, type FdxOutgoing, type FdxOutgoingLine, type FdxOutgoingScene, type FdxSyncSnapshot,
} from '../../lib/fdxSync';
import { isFountainFile } from '../../lib/fountainCowork';
import { computeWordDiff, type DiffSegment } from '../Scripts/wordDiff';
import { useFdxSync } from './useFdxSync';

// ---- Estilo (o das janelas do cowork: escuro, por cima do board) ------------

export const COWORK_FONT = 'ui-sans-serif, system-ui, sans-serif';
export const coworkBtnPrimary: React.CSSProperties = {
  background: '#e67e22', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px',
  fontWeight: 600, cursor: 'pointer', boxShadow: '0 6px 18px rgba(0,0,0,0.35)', fontSize: 13, fontFamily: COWORK_FONT,
};
export const coworkBtnSmall: React.CSSProperties = {
  background: 'rgba(255,255,255,0.06)', color: 'rgba(255,255,255,0.85)', border: '1px solid rgba(255,255,255,0.12)',
  borderRadius: 6, padding: '5px 9px', cursor: 'pointer', fontSize: 12, fontWeight: 600, fontFamily: COWORK_FONT,
};
const AMBER = '#eab308';
const RED = '#f87171';
const TEAL = '#5dd4c8';

/** Diálogo modal escuro do cowork (o mesmo da janela), num portal: por cima do
 *  board, da wall e do roteiro. Esc fecha. */
export function CoworkModal({ title, children, actions, onClose, width = 440, testId }: {
  title: string;
  children: React.ReactNode;
  actions: React.ReactNode;
  onClose?: () => void;
  width?: number;
  testId?: string;
}): JSX.Element {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') closeRef.current?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const node = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={testId}
      style={{
        position: 'fixed', inset: 0, zIndex: 400, display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(0,0,0,0.55)', fontFamily: COWORK_FONT,
      }}
    >
      <div
        style={{
          width, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 48px)', display: 'flex', flexDirection: 'column',
          background: '#1f1f22', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 12,
          padding: 18, color: 'rgba(255,255,255,0.9)', fontSize: 13, boxShadow: '0 12px 40px rgba(0,0,0,0.5)',
        }}
      >
        <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8, flexShrink: 0 }}>{title}</div>
        <div style={{ lineHeight: 1.5, color: 'rgba(255,255,255,0.75)', overflowY: 'auto', minHeight: 0, flex: '1 1 auto' }}>{children}</div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center', marginTop: 16, flexWrap: 'wrap', flexShrink: 0 }}>{actions}</div>
      </div>
    </div>
  );
  return typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node;
}

// ---- Textos -----------------------------------------------------------------

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "15 Dec 14:02" (hora local; o ano só quando não é o de agora). */
export function shortWhen(iso?: string, now: Date = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const year = d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : '';
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year} ${hh}:${mm}`;
}

/** O nome da cópia visível que o 1º envio deixa ao lado do arquivo. */
export function visibleCopyName(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '.fdx';
  return `${base} (before FilmAssistant)${ext}`;
}

/** O nome do arquivo de um caminho (barras dos dois sistemas). */
export const baseName = (p: string): string => p.split(/[\\/]/).pop() || p;

const TYPE_LABEL: Record<FdxParaType, string> = {
  scene: 'Scene heading', description: 'Action', character: 'Character', parenthetical: 'Parenthetical', dialogue: 'Dialogue', transition: 'Transition',
};

// ---- Conflitos: os botões da janela do cowork --------------------------------

/** Por que "Use Final Draft's" está desabilitado num conflito (o snapshot diz;
 *  "Keep mine" funciona sempre). */
export const FILE_UNAVAILABLE_TITLE: Record<FdxFileUnavailable, string> = {
  'not-found': 'The file wasn\'t found, so its version of this scene isn\'t available. Choose the file again, or keep yours.',
  waiting: 'Waiting for the first read of the file. Its version of this scene is available right after.',
  'missing-scene': 'A scene of this card is missing from the file. Decide Keep or Trash for it first (in this window); then the file\'s version is available.',
  changed: 'The file changed since this was flagged. The next sync refreshes this scene.',
};

type SnapConflict = FdxSyncSnapshot['conflicts'][number];

/** "Use Final Draft's" / "Keep mine" de um conflito — os mesmos textos, dicas
 *  e regras de desabilitar da janela do cowork. Num conflito de envio
 *  ('reverted'/'both'), "Keep mine" fica com o texto daqui, que volta a ser
 *  mudança a mandar. `historyWhere`: onde fica a cópia do texto daqui. */
export function ConflictResolveButtons({ conflict, fountain, resolving, onResolved, historyWhere = 'in this window' }: {
  conflict: SnapConflict;
  fountain: boolean;
  resolving: boolean;
  onResolved?: () => void;
  historyWhere?: string;
}): JSX.Element {
  const fileSide = fountain ? 'the file' : 'Final Draft';
  const noFileVersion = conflict.fileUnavailable;
  return (
    <div style={{ display: 'flex', gap: 6 }}>
      <button
        type="button"
        disabled={resolving || !!noFileVersion}
        onClick={() => { void resolveFdxConflict(conflict.eventId, 'file').then(() => onResolved?.()); }}
        title={noFileVersion
          ? FILE_UNAVAILABLE_TITLE[noFileVersion]
          : `Replace the text here with the file's version. A copy of yours goes to History ${historyWhere}, where you can restore it.`}
        style={{ ...coworkBtnSmall, padding: '3px 7px', opacity: resolving || noFileVersion ? 0.5 : 1, cursor: noFileVersion ? 'not-allowed' : 'pointer' }}
      >
        {fountain ? 'Use the file\'s' : 'Use Final Draft\'s'}
      </button>
      <button
        type="button"
        disabled={resolving}
        onClick={() => { void resolveFdxConflict(conflict.eventId, 'mine').then(() => onResolved?.()); }}
        title={conflict.kind
          ? `Keep the text here. It shows again as a change to send to ${fountain ? 'the file' : 'Final Draft'}.`
          // Fora do .fountain, o texto mantido vira mudança a mandar (pronta e marcada na revisão).
          : `Keep the text here. This change from ${fileSide} is not applied${fountain ? '.' : ', and your text shows as a change to send to it.'}`}
        style={{ ...coworkBtnSmall, padding: '3px 7px', opacity: resolving ? 0.5 : 1 }}
      >
        Keep mine
      </button>
    </div>
  );
}

/** O texto de um conflito, pelo tipo: o do envio desfeito pelo Final Draft
 *  ('reverted') é âmbar e diz que o texto daqui está a salvo. */
export function conflictText(c: Pick<SnapConflict, 'kind'>, fountain: boolean): string {
  if (c.kind === 'reverted') {
    return `${fountain ? 'An older copy of the file was saved' : 'Final Draft saved an older copy'} over the text you sent. Your text is still here.`;
  }
  return `${fountain ? 'The file changed' : 'Final Draft saved'} this scene while it had edits here. Nothing was overwritten.`;
}

// ---- O passo do fechar --------------------------------------------------------

export interface CloseFirst {
  /** Pode gravar agora: a sonda disse fechado, ou o roteirista marcou. */
  ready: boolean;
  /** Vai ao motor como `confirmedClosed` (só onde a sonda não detecta). */
  confirmedClosed: boolean;
  checking: boolean;
  check: () => Promise<void>;
  node: React.ReactNode;
}

/** Sonda o arquivo do cowork ao montar e diz se dá para gravar. Win32: aberto
 *  no Final Draft = âmbar com "Check again" (o envio fica desligado). Sem sonda
 *  (macOS) ou sonda que falhou: a marca obrigatória "X is closed in Final Draft". */
export function useCloseFirst(fileName: string, fountain = false): CloseFirst {
  const [probe, setProbe] = useState<FdxProbeResult | null | undefined>(undefined);
  const [checking, setChecking] = useState(true);
  const [marked, setMarked] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const check = useCallback(async () => {
    setChecking(true);
    let p: FdxProbeResult | null = null;
    try { p = await probeFdxFile(); } catch { p = null; }
    if (!alive.current) return;
    setProbe(p);
    setChecking(false);
  }, []);
  useEffect(() => { void check(); }, [check]);

  const app = fountain ? 'your Fountain editor' : 'Final Draft';
  const muted: React.CSSProperties = { fontSize: 12, lineHeight: 1.45 };
  const again = (
    <button type="button" onClick={() => { void check(); }} disabled={checking} style={{ ...coworkBtnSmall, padding: '3px 8px', marginLeft: 8, opacity: checking ? 0.5 : 1 }}>
      Check again
    </button>
  );
  const needsMark = probe === null || (!!probe && !probe.detectable);
  let ready = false;
  let node: React.ReactNode;
  if (probe === undefined) {
    node = <div style={{ ...muted, opacity: 0.7 }}>Checking whether {fileName} is open in {app}…</div>;
  } else if (probe && !probe.exists) {
    node = <div style={{ ...muted, color: RED }}>{fileName} isn&apos;t where it was: it may have been moved, renamed or deleted.{again}</div>;
  } else if (probe && probe.detectable && probe.openElsewhere) {
    node = (
      <div data-testid="close-first-open" style={{ ...muted, color: AMBER }}>
        Close {fileName} in {app} first (File › Close) — it keeps its own copy open.{again}
      </div>
    );
  } else if (probe && probe.readOnly) {
    // Só leitura, ou o Windows negando a escrita (permissões, Controlled folder
    // access): não é o Final Draft, fechar o arquivo não resolve.
    node = <div data-testid="close-first-readonly" style={{ ...muted, color: AMBER }}>{fileName} is read-only or protected by Windows, so the app can&apos;t write to it.{again}</div>;
  } else if (needsMark) {
    ready = marked;
    node = (
      <label data-testid="close-first-confirm" style={{ ...muted, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', color: 'rgba(255,255,255,0.85)' }}>
        <input type="checkbox" checked={marked} onChange={(e) => setMarked(e.target.checked)} />
        {fileName} is closed in {app}
      </label>
    );
  } else {
    ready = true;
    node = <div data-testid="close-first-ok" style={{ ...muted, color: TEAL }}>{fileName} is closed in {app}.</div>;
  }
  return { ready: ready && !checking, confirmedClosed: needsMark && marked, checking, check, node };
}

// ---- O diff de uma linha ----------------------------------------------------------

function Segments({ segments, mark }: { segments: DiffSegment[]; mark: React.CSSProperties }): JSX.Element {
  return (
    <>
      {segments.map((s, i) => (s.type === 'changed' && s.text.trim()
        ? <mark key={i} style={{ color: 'inherit', borderRadius: 3, padding: '0 1px', ...mark }}>{s.text}</mark>
        : <span key={i}>{s.text}</span>))}
    </>
  );
}

const MARK_GONE: React.CSSProperties = { background: 'rgba(248,113,113,0.22)', textDecoration: 'line-through' };
const MARK_NEW: React.CSSProperties = { background: 'rgba(93,212,200,0.22)' };
const NONE = <span style={{ opacity: 0.35 }}>—</span>;

/** Uma linha mudada: o tipo (e a troca de tipo) e o texto nas duas colunas. */
function LineDiff({ line }: { line: FdxOutgoingLine }): JSX.Element {
  const before = line.before ?? '';
  const after = line.after ?? '';
  let left: React.ReactNode;
  let right: React.ReactNode;
  if (line.kind === 'insert') {
    left = NONE;
    right = <Segments segments={[{ type: 'changed', text: after }]} mark={MARK_NEW} />;
  } else if (line.kind === 'delete') {
    left = <Segments segments={[{ type: 'changed', text: before }]} mark={MARK_GONE} />;
    right = NONE;
  } else {
    left = <Segments segments={computeWordDiff(after, before)} mark={MARK_GONE} />;
    right = <Segments segments={computeWordDiff(before, after)} mark={MARK_NEW} />;
  }
  const tag = line.kind === 'retype' && line.beforeType
    ? `${TYPE_LABEL[line.beforeType] ?? line.beforeType} → ${TYPE_LABEL[line.type] ?? line.type}`
    : `${TYPE_LABEL[line.type] ?? line.type}${line.kind === 'insert' ? ' · new' : line.kind === 'delete' ? ' · removed' : ''}`;
  return (
    <div data-testid="send-line" data-kind={line.kind} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 12px', padding: '5px 0', borderTop: '1px solid rgba(255,255,255,0.05)' }}>
      <div style={{ gridColumn: '1 / -1', fontSize: 10, letterSpacing: 0.5, textTransform: 'uppercase', color: 'rgba(255,255,255,0.4)', fontWeight: 700 }}>{tag}</div>
      <div data-testid="send-line-file" style={{ fontSize: 12, lineHeight: 1.45, color: 'rgba(255,255,255,0.7)', wordBreak: 'break-word' }}>{left}</div>
      <div data-testid="send-line-here" style={{ fontSize: 12, lineHeight: 1.45, color: 'rgba(255,255,255,0.92)', wordBreak: 'break-word' }}>{right}</div>
    </div>
  );
}

// ---- O diálogo ------------------------------------------------------------------

const readyKeysOf = (o: FdxOutgoing | null): string[] => (o ? o.scenes.filter((s) => s.status === 'ready').map((s) => s.key) : []);
/** Cópia rasa: o motor marca as recusas do dry run no próprio objeto da lista. */
const copyOutgoing = (o: FdxOutgoing | null): FdxOutgoing | null => (o ? { ...o, scenes: o.scenes.map((s) => ({ ...s })) } : null);

type Failure = { message: string; refusal?: FdxSendRefusal };
const REVIEW_AGAIN: ReadonlySet<FdxSendRefusal> = new Set<FdxSendRefusal>(['base-changed', 'scenes', 'verify-failed']);

export interface SendToFinalDraftDialogProps {
  onClose: () => void;
  /** Gravado: o diálogo fecha e a barra mostra a linha "Sent…". */
  onSent?: (result: FdxSendResult) => void;
  /** Um conflito foi decidido aqui (o board refetcha). */
  onSynced?: () => void;
}

export function SendToFinalDraftDialog({ onClose, onSent, onSynced }: SendToFinalDraftDialogProps): JSX.Element {
  const snap = useFdxSync();
  const fileName = snap.fileName ?? 'the file';
  const fountain = isFountainFile(snap.fileName);
  const appName = fountain ? 'your Fountain editor' : 'Final Draft';
  const [phase, setPhase] = useState<'loading' | 'ready' | 'sending'>('loading');
  const [outgoing, setOutgoing] = useState<FdxOutgoing | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  /** As cenas que o roteirista DESMARCOU: recalcular a lista ("Review again", um
   *  conflito decidido aqui) não as marca de novo. As que entram na lista agora
   *  vêm marcadas, como ao abrir. */
  const unchecked = useRef<Set<string>>(new Set());
  const [failure, setFailure] = useState<Failure | null>(null);
  const [backups, setBackups] = useState<FdxBackupEntry[] | null>(null);
  const closeFirst = useCloseFirst(fileName, fountain);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);
  const gen = useRef(0);

  /** Recalcula a lista e confere as prontas no shell (sem gravar). */
  const load = useCallback(async () => {
    const my = ++gen.current;
    setPhase('loading');
    setFailure(null);
    let o: FdxOutgoing | null = null;
    let fail: Failure | null = null;
    try {
      o = await refreshFdxOutgoing();
      const ready = readyKeysOf(o);
      if (ready.length) {
        const res = await previewFdxSend(ready);
        if (!res.ok && res.refusal !== 'scenes') fail = { message: res.message || 'Could not check the changes.', refusal: res.refusal };
        o = getFdxOutgoing() ?? o; // as recusas do dry run já marcadas na lista
      }
    } catch (e) {
      fail = { message: `Could not compare with ${fileName}: ${(e as Error)?.message || String(e)}` };
    }
    if (!alive.current || my !== gen.current) return;
    const copy = copyOutgoing(o);
    setOutgoing(copy);
    setChecked(new Set(readyKeysOf(copy).filter((k) => !unchecked.current.has(k))));
    setFailure(fail ?? (o ? null : { message: 'The cowork isn\'t running for this story.' }));
    setPhase('ready');
  }, [fileName]);

  useEffect(() => {
    void load();
    void listFdxBackups().then((list) => { if (alive.current) setBackups(Array.isArray(list) ? list : []); }).catch(() => { if (alive.current) setBackups([]); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- uma vez, ao abrir

  const scenes = outgoing?.scenes ?? [];
  const readyKeys = readyKeysOf(outgoing);
  const selected = readyKeys.filter((k) => checked.has(k));
  const conflicts = snap.conflicts ?? [];
  const resolvingIds = snap.resolvingConflictIds ?? [];

  const toggle = (key: string, on: boolean): void => {
    if (on) unchecked.current.delete(key); else unchecked.current.add(key);
    setChecked((cur) => {
      const next = new Set(cur);
      if (on) next.add(key); else next.delete(key);
      return next;
    });
  };

  const send = async (): Promise<void> => {
    if (!selected.length) return;
    setPhase('sending');
    setFailure(null);
    let res: FdxSendResult;
    try {
      res = await sendFdxChanges(selected, closeFirst.confirmedClosed ? { confirmedClosed: true } : undefined);
    } catch (e) {
      res = { ok: false, refusal: 'io', message: `Sending failed: ${(e as Error)?.message || String(e)}`, scenes: [] };
    }
    if (!alive.current) return;
    if (res.ok) {
      onSent?.(res);
      onClose();
      return;
    }
    setFailure({ message: res.message || 'Sending failed. Nothing was written.', refusal: res.refusal });
    if (res.refusal === 'scenes') {
      // As cenas recusadas ficam paradas na lista do motor, com o motivo.
      const copy = copyOutgoing(getFdxOutgoing());
      if (copy) {
        setOutgoing(copy);
        const still = new Set(readyKeysOf(copy));
        setChecked((cur) => new Set([...cur].filter((k) => still.has(k))));
      }
    }
    if (res.refusal === 'open-elsewhere' || res.refusal === 'not-confirmed-closed') void closeFirst.check();
    setPhase('ready');
  };

  // O rodapé: a cópia de antes de gravar e a original (a data vem das cópias).
  const pinned = (backups ?? []).filter((b) => b.kind === 'original' || b.kind === 'earliest')
    .sort((a, b) => (a.kind === b.kind ? a.at.localeCompare(b.at) : a.kind === 'original' ? -1 : 1))[0];
  const firstSend = !!backups && !!pinned && !backups.some((b) => b.kind === 'before');
  const busy = phase !== 'ready' || snap.sending;
  const canSend = !busy && selected.length > 0 && closeFirst.ready;
  const sendLabel = `Send ${plural(selected.length, 'change')} to ${fileName}`;

  return (
    <CoworkModal
      title={`Send to ${fileName}`}
      width={640}
      onClose={onClose}
      testId="send-to-fd"
      actions={(
        <>
          <button type="button" style={coworkBtnSmall} onClick={onClose}>Cancel</button>
          <button
            type="button"
            disabled={!canSend}
            onClick={() => { void send(); }}
            style={{ ...coworkBtnPrimary, opacity: canSend ? 1 : 0.5, cursor: canSend ? 'pointer' : 'not-allowed' }}
          >
            {phase === 'sending' ? 'Sending…' : sendLabel}
          </button>
        </>
      )}
    >
      {conflicts.length ? (
        // Os conflitos primeiro: decididos aqui, a cena volta à lista (ou sai).
        <div
          data-testid="send-conflicts"
          style={{ marginBottom: 12, padding: '8px 10px', borderRadius: 8, background: 'rgba(234,179,8,0.08)', border: '1px solid rgba(234,179,8,0.35)' }}
        >
          <div style={{ fontSize: 10, letterSpacing: 0.6, textTransform: 'uppercase', color: AMBER, fontWeight: 700 }}>
            Decide these first
            <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.45)', marginLeft: 8, letterSpacing: 0, textTransform: 'none', fontWeight: 500 }}>{conflicts.length}</span>
          </div>
          <ul style={{ margin: '6px 0 0 0', padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 }}>
            {conflicts.map((c) => (
              <li key={c.eventId} data-testid={`send-conflict-${c.eventId}`}>
                <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600, color: 'rgba(255,255,255,0.9)' }} title={c.heading}>{c.heading}</div>
                <div style={{ fontSize: 11.5, lineHeight: 1.45, color: c.kind === 'reverted' ? AMBER : 'rgba(255,255,255,0.6)', margin: '2px 0 4px' }}>{conflictText(c, fountain)}</div>
                <ConflictResolveButtons
                  conflict={c}
                  fountain={fountain}
                  resolving={resolvingIds.includes(c.eventId)}
                  historyWhere="in the cowork window"
                  onResolved={() => { onSynced?.(); void load(); }}
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {phase === 'loading' ? (
        <p style={{ margin: '0 0 8px' }} data-testid="send-loading">Comparing this screenplay with {fileName}…</p>
      ) : (
        <>
          {outgoing?.blockedReason ? (
            <p data-testid="send-blocked-reason" style={{ margin: '0 0 10px', color: 'rgba(255,255,255,0.55)' }}>
              {fileName} can&apos;t be updated from here: {outgoing.blockedReason}
            </p>
          ) : null}
          {outgoing && !scenes.length && !outgoing.blockedReason ? (
            // "Batem" só quando nada daqui ficou de fora: cenas criadas,
            // esvaziadas ou no Trash daqui não entram na lista da fase 1.
            <p style={{ margin: '0 0 10px' }} data-testid="send-nothing">
              {outgoing.unsent
                ? <>Nothing here can be sent to {fileName} yet: {plural(outgoing.unsent, 'scene')} added, emptied or trashed here {outgoing.unsent === 1 ? 'stays' : 'stay'} here for now — make those changes in {appName}.</>
                : <>This screenplay and {fileName} match. Nothing to send.</>}
            </p>
          ) : null}
          {scenes.length ? (
            <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {scenes.map((s) => (
                <SceneRow
                  key={s.key}
                  scene={s}
                  fileName={fileName}
                  checked={checked.has(s.key)}
                  disabled={busy}
                  onToggle={(on) => toggle(s.key, on)}
                />
              ))}
            </ul>
          ) : null}
        </>
      )}

      {failure ? (
        <div role="alert" style={{ marginTop: 12, color: RED, fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span>{failure.message}</span>
          {failure.refusal && REVIEW_AGAIN.has(failure.refusal) ? (
            <button type="button" style={{ ...coworkBtnSmall, padding: '3px 8px' }} onClick={() => { void load(); }}>Review again</button>
          ) : null}
        </div>
      ) : null}

      {readyKeys.length ? (
        <div style={{ marginTop: 14, paddingTop: 10, borderTop: '1px solid rgba(255,255,255,0.08)' }}>
          {closeFirst.node}
          <p data-testid="send-footer" style={{ margin: '8px 0 0', fontSize: 11.5, color: 'rgba(255,255,255,0.5)', lineHeight: 1.45 }}>
            A copy of {fileName} is saved before writing.{pinned ? ` The original from ${shortWhen(pinned.at)} is kept.` : ''}
            {firstSend ? ` A copy is also placed next to it: ${visibleCopyName(fileName)}` : ''}
          </p>
          <p style={{ margin: '4px 0 0', fontSize: 11.5, color: 'rgba(255,255,255,0.4)', lineHeight: 1.45 }}>
            After sending, reopen {fileName} in {appName} to see the changes.
          </p>
        </div>
      ) : null}
    </CoworkModal>
  );
}

/** Uma cena da lista: caixa de marcar, heading + card, motivo (parada) e o diff. */
function SceneRow({ scene, fileName, checked, disabled, onToggle }: {
  scene: FdxOutgoingScene;
  fileName: string;
  checked: boolean;
  disabled: boolean;
  onToggle: (on: boolean) => void;
}): JSX.Element {
  const ready = scene.status === 'ready';
  return (
    <li
      data-testid={`send-scene-${scene.key}`}
      data-status={scene.status}
      style={{
        padding: '8px 10px', borderRadius: 8, border: '1px solid rgba(255,255,255,0.08)', background: 'rgba(255,255,255,0.02)',
        opacity: ready ? 1 : 0.55,
      }}
    >
      <label style={{ display: 'flex', alignItems: 'baseline', gap: 8, cursor: ready && !disabled ? 'pointer' : 'default' }}>
        <input
          type="checkbox"
          aria-label={`Send ${scene.heading}`}
          checked={ready && checked}
          disabled={!ready || disabled}
          onChange={(e) => onToggle(e.target.checked)}
          style={{ flexShrink: 0, transform: 'translateY(1px)' }}
        />
        <span style={{ minWidth: 0 }}>
          <strong style={{ color: 'rgba(255,255,255,0.92)' }}>{scene.heading}</strong>
          {scene.cardTitle ? <span style={{ opacity: 0.55 }}> · {scene.cardTitle}</span> : null}
        </span>
      </label>
      {!ready && scene.reason ? (
        <div data-testid="send-scene-reason" style={{ fontSize: 11.5, margin: '4px 0 0 22px', color: scene.status === 'conflict' ? AMBER : 'rgba(255,255,255,0.6)' }}>{scene.reason}</div>
      ) : null}
      {scene.lines.length ? (
        <div style={{ margin: '6px 0 0 22px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, fontSize: 10, letterSpacing: 0.5, textTransform: 'uppercase', color: 'rgba(255,255,255,0.35)', fontWeight: 700 }}>
            <span>In {fileName} now</span>
            <span>Here</span>
          </div>
          {scene.lines.map((l, i) => <LineDiff key={i} line={l} />)}
        </div>
      ) : null}
    </li>
  );
}

export default SendToFinalDraftDialog;
