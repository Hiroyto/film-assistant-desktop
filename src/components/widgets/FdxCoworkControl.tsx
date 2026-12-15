// FdxCoworkControl — controle do cowork (.fdx ou .fountain) DENTRO do corkboard.
// Vincula o motor headless (lib/fdxSync) à story aberta e expõe o mesmo
// vocabulário do auto-sync do editor de roteiro: Auto-sync on/off, "Sync now",
// status. Com o watch ativo, cada save do arquivo vira save + extração por
// cena no board real — o FdxBoard read-only deixa de ser necessário aqui.
//
// A janela também é o DOCKET do cowork: as perguntas que as páginas levantaram
// (o strip do Placement Control, "Things to confirm…") aparecem aqui com as
// mesmas linhas e as mesmas lanes de resposta do painel direito, para o
// roteirista que está no Final Draft responder sem abrir o painel.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { flushPushNow } from '../../data/desktop-lifecycle';
import {
  bindFdxSync, chooseFdxCandidate, confirmFdxCandidate, discardFdxCandidate, dismissFdxUndo, fdxEditUnlocked, openFdxSync,
  resolveMissingScene, setFdxAuto, stopFdxSync, syncFdxNow, undoFdxResync,
} from '../../lib/fdxSync';
import { coworkExt, isFountainFile } from '../../lib/fountainCowork';
import type { BraindumpLogEntry } from '../../lib/freeformApi';
import { BD_ORANGE, StagedRow, type StagedStripRow } from '../Freeform/corkboard/panels';
import { useFdxSync } from './useFdxSync';

/** O strip do board, emprestado à janela do cowork: as MESMAS linhas (já
 *  ordenadas) e as MESMAS lanes de resposta que o painel direito recebe. A
 *  janela filtra sozinha o que é do cowork (ver `coworkRows`). */
export interface CoworkStrip {
  rows: StagedStripRow[];
  /** Log de braindumps com a prose — o pin "In your words" de cada linha. */
  braindumps: BraindumpLogEntry[] | null;
  onAnswer: (cardId: string, answer: 'merge' | 'keep' | 'convert' | 'replace') => void;
  /** Expandir uma linha foca o alvo dela no board (a wall); (null, null) solta. */
  onSpotlight: (cardId: string | null, targetId: string | null) => void;
  /** false enquanto o painel direito é dono do spotlight (ele cobre esta janela). */
  spotlight: boolean;
  /** Spine drop: arrastar uma linha "Where does it go?" abre a grade de
   *  posicionamento no board; a janela some (montada) até o dragend. */
  onPlaceDragStart?: (cardId: string) => void;
  onPlaceDragEnd?: () => void;
  /** Order ask: confirmar o slot em que a cena já aparece na sequência. */
  onConfirmSlot?: (cardId: string) => void;
  onOpenCard: (cardId: string) => void;
  /** Montada mas invisível durante um spine drop (a origem do drag precisa
   *  sobreviver para entregar o dragend). */
  hidden?: boolean;
}

interface Props {
  storyId: string;
  auth: { userId: string; token: string } | null;
  /** Uma rodada de sync terminou (cards novos/salvos) — o board deve refetchar. */
  onSynced?: () => void;
  /** O motor enfileirou um job de IA (braindump) — o board mostra o MESMO
   *  loading/meter de um braindump próprio (trackExternalBraindump). */
  onAiJob?: (braindumpId: string, proseLength: number) => void;
  /** As perguntas do strip + lanes de resposta (o board é quem as tem). */
  strip?: CoworkStrip;
}

/** Abre o seletor de roteiro (.fdx ou .fountain) e liga o cowork na story
 *  vinculada. Chamado pelo botão "Cowork with a .fdx" do empty state do board
 *  (ao lado do import one-shot); em board que já tem cards, a entrada é o menu
 *  File → Open Screenplay (.fdx, .fountain)…, que vai direto ao openFdxSync
 *  (FdxCoworkPanel). */
export async function startFdxCowork(): Promise<void> {
  try {
    await flushPushNow(); // o freeform nega escrita de story ainda não registrada no /works
  } catch { /* best-effort */ }
  await openFdxSync();
}

function hhmmss(iso?: string): string {
  if (!iso) return '';
  try { return new Date(iso).toLocaleTimeString(); } catch { return iso; }
}

/** Uma linha do strip é DO COWORK quando o braindump que a levantou foi um
 *  job do motor (`fdx_…`) ou quando o card em questão é composto por alguma
 *  cena do arquivo (perguntas da extração por cena sobre um card mapeado). */
export function isCoworkStripRow(row: StagedStripRow, mappedEventIds: ReadonlySet<string>): boolean {
  return String(row.sourceBraindumpId ?? '').startsWith('fdx_') || mappedEventIds.has(row.cardId);
}

/** O card que uma linha expandida foca no board — o mesmo cálculo do painel:
 *  o alvo da comparação; senão, para altitude/ordem em card VIVO, o próprio
 *  card (uma pergunta sobre a forma dele). Cards retidos não estão na wall. */
function spotlightTargetOf(row: StagedStripRow | undefined): string | null {
  if (!row) return null;
  if (row.target?.id) return row.target.id;
  const selfFocus = (row.questionType === 'altitude' || row.questionType === 'unplaced') && !row.held;
  return selfFocus ? row.cardId : null;
}

const FONT = 'ui-sans-serif, system-ui, sans-serif';
const btnPrimary: React.CSSProperties = {
  background: '#e67e22', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px',
  fontWeight: 600, cursor: 'pointer', boxShadow: '0 6px 18px rgba(0,0,0,0.35)', fontSize: 13,
};
const btnSmall: React.CSSProperties = {
  background: 'rgba(255,255,255,0.06)', color: 'rgba(255,255,255,0.85)', border: '1px solid rgba(255,255,255,0.12)',
  borderRadius: 6, padding: '5px 9px', cursor: 'pointer', fontSize: 12, fontWeight: 600,
};

/** Diálogo modal do cowork (arquivo perdido / confirmar arquivo novo): escuro
 *  como a janela, por cima do board e da wall. */
function CoworkDialog({ title, children, actions }: { title: string; children: React.ReactNode; actions: React.ReactNode }): JSX.Element {
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      style={{
        position: 'fixed', inset: 0, zIndex: 400, display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'rgba(0,0,0,0.55)', fontFamily: FONT,
      }}
    >
      <div
        style={{
          width: 440, maxWidth: 'calc(100vw - 32px)', background: '#1f1f22', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 12,
          padding: 18, color: 'rgba(255,255,255,0.9)', fontSize: 13, boxShadow: '0 12px 40px rgba(0,0,0,0.5)',
        }}
      >
        <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>{title}</div>
        <div style={{ lineHeight: 1.5, color: 'rgba(255,255,255,0.75)' }}>{children}</div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16, flexWrap: 'wrap' }}>{actions}</div>
      </div>
    </div>
  );
}

export function FdxCoworkControl({ storyId, auth, onSynced, onAiJob, strip }: Props): JSX.Element | null {
  const snap = useFdxSync();
  const lastSyncSeen = useRef<string | undefined>(undefined);
  const lastAiJobSeen = useRef<string | undefined>(undefined);

  // Job de IA novo (ou já em voo ao montar o board) → liga o loading do board.
  useEffect(() => {
    const id = snap.pending?.braindumpId;
    if (id && id !== lastAiJobSeen.current) {
      lastAiJobSeen.current = id;
      onAiJob?.(id, snap.pending?.proseLength ?? 0);
    }
  }, [snap.pending?.braindumpId, snap.pending?.proseLength, onAiJob]);

  // Vincula o motor à story deste corkboard (auth renovada a cada mudança).
  useEffect(() => { bindFdxSync(storyId, auth); }, [storyId, auth]);

  // Rodada terminou → o board refetcha (cards novos aparecem sem esperar o poll).
  useEffect(() => {
    if (snap.lastSyncAt && snap.lastSyncAt !== lastSyncSeen.current) {
      lastSyncSeen.current = snap.lastSyncAt;
      onSynced?.();
    }
  }, [snap.lastSyncAt, onSynced]);

  // ---- O docket do cowork -------------------------------------------------
  // As linhas do strip que as páginas levantaram, na ordem do board. Chegam
  // FECHADAS (uma linha por pergunta): a janela anuncia, o roteirista escolhe
  // quando responder — a wall só toma o board quando ele expande uma linha
  // (a regra do receipt, Ben 2026-09-09: nada abre sozinho sobre o board).
  const stripRows = strip?.rows;
  const coworkRows = useMemo(() => {
    if (!stripRows || !snap.active) return [] as StagedStripRow[];
    const mapped = new Set(snap.mappedEventIds);
    return stripRows.filter((r) => isCoworkStripRow(r, mapped));
  }, [stripRows, snap.mappedEventIds, snap.active]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // A janela nasce MINIMIZADA: um chip com o status e a contagem de perguntas.
  // O roteirista está no Final Draft e, quando volta, quer ver o board, não a
  // janela. Expandir é um clique no chip; minimizar solta a linha focada (e o
  // spotlight dela) antes de esconder.
  const [minimized, setMinimized] = useState(true);
  const minimize = (): void => { setExpandedId(null); setMinimized(true); };
  // Linha respondida em outro lugar (o painel, um drop) some do docket: fecha.
  useEffect(() => {
    if (expandedId && !coworkRows.some((r) => r.cardId === expandedId)) setExpandedId(null);
  }, [coworkRows, expandedId]);
  // Responder avança para a próxima pergunta (a gramática do painel): o
  // roteirista está engajado, a fila anda.
  const answerAndAdvance = (cardId: string, answer: 'merge' | 'keep' | 'convert' | 'replace'): void => {
    const i = coworkRows.findIndex((r) => r.cardId === cardId);
    const next = coworkRows.find((r, j) => j > i && r.cardId !== cardId) ?? coworkRows.find((r) => r.cardId !== cardId) ?? null;
    setExpandedId(next ? next.cardId : null);
    strip?.onAnswer(cardId, answer);
  };
  // Spotlight: a linha expandida foca o alvo dela no board, como no painel —
  // e aqui o board está VISÍVEL ao lado da janela, então a comparação é real.
  const expandedRow = expandedId ? coworkRows.find((r) => r.cardId === expandedId) : undefined;
  const spotlightTargetId = spotlightTargetOf(expandedRow);
  const spotlightOn = !!strip?.spotlight && !strip?.hidden;
  const spotlightLive = spotlightOn && !!expandedId && !!spotlightTargetId;
  const onSpotlight = strip?.onSpotlight;
  useEffect(() => {
    if (!onSpotlight) return;
    onSpotlight(spotlightLive ? expandedId : null, spotlightLive ? spotlightTargetId : null);
  }, [onSpotlight, spotlightLive, expandedId, spotlightTargetId]);
  // Solta o spotlight ao desmontar (o cowork parou / o board saiu de cena).
  // Ref-held para o cleanup rodar uma vez, não a cada identidade do callback.
  const spotlightRef = useRef(onSpotlight);
  useEffect(() => { spotlightRef.current = onSpotlight; }, [onSpotlight]);
  useEffect(() => () => { spotlightRef.current?.(null, null); }, []);

  // A JANELA do cowork (ativo) fica à ESQUERDA, para não disputar espaço com
  // o zoom à direita. Com uma linha focada, a wall (z 130–150) toma o board:
  // a janela sobe para ficar clicável em cima dela (abaixo do painel, z 180).
  const wrapPanel: React.CSSProperties = {
    position: 'fixed', left: 20, bottom: 66, zIndex: spotlightLive ? 160 : 129, display: 'flex', flexDirection: 'column',
    alignItems: 'flex-start', gap: 6, fontFamily: FONT,
    // Spine drop em andamento: invisível e intocável, mas montada (a origem
    // do drag precisa sobreviver para entregar o dragend).
    ...(strip?.hidden ? { visibility: 'hidden' as const, pointerEvents: 'none' as const } : {}),
  };

  // ---- Arquivo perdido na reconexão / arquivo novo à espera de confirmação /
  // desfazer disponível: o chip fica e os diálogos abrem (ver `dialogs`).
  const fileMissing = !snap.active && !!snap.fileMissing;
  const [missingDismissed, setMissingDismissed] = useState(false);
  useEffect(() => { if (!snap.fileMissing) setMissingDismissed(false); }, [snap.fileMissing]);
  const showMissingDialog = fileMissing && !snap.candidate && !missingDismissed;

  // ---- Inativo: nada flutuando — o "Open .fdx" vive no empty state do board
  // (startFdxCowork). Os effects acima continuam vinculando o motor à story.
  if (!snap.active && !fileMissing && !snap.candidate && !snap.undo) return null;

  // Os textos seguem o formato do arquivo da story: um .fountain não é "o
  // arquivo do Final Draft", e o auto-sync dele espera o arquivo sossegar.
  const coworkFileName = snap.fileName ?? snap.fileMissing;
  const fountain = isFountainFile(coworkFileName);
  const coworkLabel = `${coworkExt(coworkFileName)} cowork`;
  const sourceApp = fountain ? 'Fountain' : 'Final Draft';

  // ---- Ativo: painel de status + controles -------------------------------
  const dotColor = fileMissing ? '#ef4444' : snap.status === 'syncing' || snap.pending ? '#5dd4c8' : snap.status === 'error' ? '#ef4444' : snap.dirty ? '#eab308' : '#4ecdc4';
  const liveLine = snap.status === 'syncing'
    ? `Syncing…${snap.progress ? ` ${snap.progress.done}/${snap.progress.total}` : ''}`
    : snap.status === 'error'
      ? `Error: ${snap.lastError || 'sync run failed'}`
      : snap.pending
        ? (snap.pending.completedAt
          ? `AI finished; waiting for the cards of ${snap.pending.count} scene(s) to land… since ${hhmmss(snap.pending.completedAt)}`
          : `AI extracting ${snap.pending.count} new scene(s)… since ${hhmmss(snap.pending.since)}`)
        : snap.dirty
          ? 'File changed — waiting for Sync'
          : snap.lastSyncAt
            ? `Synced ${hhmmss(snap.lastSyncAt)}`
            : 'Waiting for the first sync';
  const statusLine = fileMissing ? `File not found: ${snap.fileMissing}` : liveLine;
  // O chip (janela minimizada) diz em UMA palavra em que pé o cowork está, na
  // mesma ordem de prioridade do statusLine; `busy` pulsa o ponto enquanto há
  // trabalho em voo (rodada de sync ou job de IA).
  const busy = !fileMissing && (snap.status === 'syncing' || !!snap.pending);
  const liveChip = snap.status === 'syncing'
    ? (snap.progress ? `Syncing ${snap.progress.done}/${snap.progress.total}` : 'Syncing…')
    : snap.status === 'error'
      ? 'Error'
      : snap.pending
        ? (snap.pending.completedAt ? 'Landing…' : 'Extracting…')
        : snap.dirty
          ? 'File changed'
          : snap.lastSyncAt
            ? 'Synced'
            : 'Waiting';
  const chipStatus = fileMissing ? 'File not found' : liveChip;
  const chipTone = fileMissing || snap.status === 'error' ? '#f87171' : busy ? '#5dd4c8' : snap.dirty ? '#eab308' : 'rgba(255,255,255,0.5)';
  const run = snap.lastRun;
  // A prose do braindump que mintou a linha (o pin "In your words"): o id da
  // própria linha, senão a entrada de proveniência cujo id embute o card.
  const proseFor = (row: StagedStripRow): string | undefined => (
    strip?.braindumps?.find((b) => b.braindumpId === row.sourceBraindumpId)
      ?? strip?.braindumps?.find((b) => b.braindumpId.includes(row.cardId))
  )?.prose;
  const placeDragStart = strip?.onPlaceDragStart;
  const confirmSlot = strip?.onConfirmSlot;

  // ---- Diálogos da reconexão -----------------------------------------------
  // 1. O arquivo sumiu: alerta com "Choose the file…" (ou parar / depois).
  // 2. Arquivo escolhido: o relatório do que a sync faria ao board, e a
  //    confirmação — um arquivo errado mandaria o roteiro inteiro para a IA.
  // 3. Confirmado: "Undo" por perto, até o roteirista dispensar.
  const report = snap.candidate?.report;
  const dialogs = (
    <>
      {showMissingDialog ? (
        <CoworkDialog
          title={`${sourceApp} file not found`}
          actions={(
            <>
              <button type="button" style={btnSmall} onClick={() => setMissingDismissed(true)}>Later</button>
              <button type="button" style={btnSmall} onClick={() => void stopFdxSync()} title="Stop the cowork. The board keeps everything already synced.">Stop the cowork</button>
              <button type="button" style={btnPrimary} onClick={() => void chooseFdxCandidate()}>Choose the file…</button>
            </>
          )}
        >
          <p style={{ margin: '0 0 8px' }}>
            The board was coworking with <strong>{snap.fileMissing}</strong>, but the file isn't where it was.
            It may have been moved, renamed or deleted, or it lives on another computer.
          </p>
          <p style={{ margin: 0 }}>Choose it again to keep the board in sync. Nothing on the board changes until you confirm the file.</p>
        </CoworkDialog>
      ) : null}
      {snap.candidate && report ? (
        <CoworkDialog
          title={`Sync with ${snap.candidate.fileName}?`}
          actions={(
            <>
              <button type="button" style={btnSmall} onClick={() => void discardFdxCandidate()}>Cancel</button>
              <button type="button" style={btnSmall} onClick={() => void chooseFdxCandidate()}>Choose another…</button>
              <button
                type="button"
                style={{ ...btnPrimary, ...(report.sameScript ? {} : { background: '#b91c1c' }) }}
                onClick={() => void confirmFdxCandidate()}
              >
                {report.sameScript ? 'Sync with this file' : 'Sync anyway'}
              </button>
            </>
          )}
        >
          <p style={{ margin: '0 0 8px' }} data-testid="cowork-candidate-report">
            <strong>{report.scenes}</strong> scene{report.scenes === 1 ? '' : 's'} in the file. <strong>{report.matched}</strong> match the board
            {report.changed ? ` (${report.changed} changed since the last sync)` : ''}, <strong>{report.added}</strong> new
            {report.missing ? <>, <strong>{report.missing}</strong> board scene{report.missing === 1 ? '' : 's'} not in this file</> : null}.
          </p>
          {!report.sameScript ? (
            <p style={{ margin: '0 0 8px', color: '#f87171' }}>
              This doesn't look like the same screenplay: only {report.matched} of the {report.mapped} scenes on the board are in this file.
              Syncing would send {report.added} scene{report.added === 1 ? '' : 's'} to the AI as new cards and flag {report.missing} board scene{report.missing === 1 ? '' : 's'} as missing.
            </p>
          ) : null}
          <p style={{ margin: 0, opacity: 0.7 }}>
            You can undo right after syncing: the board's scene map goes back, the file is released and the cards this file created are trashed.
          </p>
        </CoworkDialog>
      ) : null}
      {snap.undo ? (
        <div
          role="status"
          style={{
            position: 'fixed', left: 20, bottom: 110, zIndex: 161, display: 'flex', gap: 10, alignItems: 'center',
            background: '#1f1f22', border: '1px solid rgba(255,255,255,0.1)', borderRadius: 10, padding: '10px 12px',
            color: 'rgba(255,255,255,0.9)', fontSize: 12, boxShadow: '0 8px 24px rgba(0,0,0,0.4)', fontFamily: FONT,
          }}
        >
          <span>
            Now syncing with <strong>{snap.undo.fileName}</strong>{snap.undo.previousFileName && snap.undo.previousFileName !== snap.undo.fileName ? ` (was ${snap.undo.previousFileName})` : ''}. Wrong file?
          </span>
          <button type="button" style={btnSmall} onClick={() => void undoFdxResync()} title="Release this file, restore the board's scene map and trash the cards it created">Undo</button>
          <button type="button" aria-label="Dismiss" style={{ ...btnSmall, background: 'transparent', border: '1px solid transparent', color: 'rgba(255,255,255,0.5)' }} onClick={() => dismissFdxUndo()}>✕</button>
        </div>
      ) : null}
    </>
  );

  // ---- Minimizada: o chip ------------------------------------------------
  // Mesmo ponto de ancoragem da janela. Carrega o que a janela tem de mais
  // urgente: o ponto de status e quantas perguntas esperam resposta.
  if (minimized) {
    return (
      <div style={wrapPanel}>
        {dialogs}
        <style>{'@keyframes fdxchip-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(0.7); } }'}</style>
        <button
          type="button"
          onClick={() => setMinimized(false)}
          title={`${statusLine} — click to open the cowork window`}
          aria-label="Open the cowork window"
          data-tour="cowork-chip"
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 11px', borderRadius: 999,
            background: '#1f1f22', border: '1px solid rgba(255,255,255,0.1)', color: 'rgba(255,255,255,0.85)',
            fontSize: 12, fontWeight: 600, fontFamily: FONT, cursor: 'pointer', boxShadow: '0 6px 18px rgba(0,0,0,0.35)',
          }}
        >
          <span
            style={{
              display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: dotColor, transition: 'background 200ms',
              animation: busy ? 'fdxchip-pulse 1.1s ease-in-out infinite' : 'none',
            }}
          />
          {coworkLabel}
          <span style={{ fontWeight: 500, color: chipTone, transition: 'color 200ms', fontVariantNumeric: 'tabular-nums' }}>{chipStatus}</span>
          {coworkRows.length ? (
            <span style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 7px', borderRadius: 999, background: 'rgba(230,126,34,0.18)', color: BD_ORANGE, border: '1px solid rgba(230,126,34,0.45)' }}>
              {coworkRows.length} to confirm
            </span>
          ) : null}
          <span aria-hidden style={{ opacity: 0.5, fontSize: 10 }}>▴</span>
        </button>
      </div>
    );
  }

  return (
    <div style={wrapPanel}>
      {dialogs}
      <div
        style={{
          // As linhas do strip foram desenhadas para a gaveta do painel (~384px
          // úteis): a janela alarga enquanto houver perguntas.
          width: coworkRows.length ? 380 : 320,
          background: '#1f1f22', border: '1px solid rgba(255,255,255,0.08)', borderRadius: 10,
          padding: 12, color: 'rgba(255,255,255,0.9)', fontSize: 12, boxShadow: '0 8px 24px rgba(0,0,0,0.4)',
          transition: 'width 160ms ease-out',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
          <strong style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: '50%', background: dotColor, transition: 'background 200ms' }} />
            {coworkLabel}
          </strong>
          <button
            type="button"
            onClick={minimize}
            title="Minimize: the chip keeps the status and the questions count"
            aria-label="Minimize the cowork window"
            style={{ background: 'transparent', color: 'rgba(255,255,255,0.6)', border: 'none', cursor: 'pointer', padding: '0 4px', fontSize: 14, lineHeight: 1 }}
          >
            –
          </button>
        </div>

        <div style={{ opacity: 0.7, marginBottom: 4, wordBreak: 'break-all' }}>
          {fileMissing ? snap.fileMissing : snap.fileName}{!fileMissing && snap.title ? ` · “${snap.title}”` : ''}
        </div>
        {fileMissing ? null : (
          <div style={{ marginBottom: 6 }}>
            <strong>{snap.sceneCount}</strong> scenes in file · {snap.mappedCount} on board
            {snap.cardCount && snap.cardCount !== snap.mappedCount ? ` (${snap.cardCount} cards)` : ''}
            {snap.missing.length ? <> · <span style={{ color: '#eab308' }}>{snap.missing.length} missing</span></> : null}
            {coworkRows.length ? <> · <span style={{ color: BD_ORANGE }}>{coworkRows.length} to confirm</span></> : null}
          </div>
        )}
        <div style={{ marginBottom: 8, color: fileMissing || snap.status === 'error' ? '#f87171' : 'rgba(255,255,255,0.8)' }}>{statusLine}</div>
        {fileMissing ? null : (
          // A trava do cowork (FdxCoworkLockBar): o arquivo é o roteiro. Dito
          // aqui também, onde o roteirista mexe nos cards.
          <div style={{ marginBottom: 8, opacity: 0.7, lineHeight: 1.45 }} data-testid="cowork-follows">
            {fdxEditUnlocked(storyId)
              ? 'Script editing is unlocked: the screenplay follows the board’s card order again.'
              : 'The screenplay follows this file: its text, scenes and order. Moving or trashing cards here doesn’t change it.'}
            {run?.trashedKept && !fdxEditUnlocked(storyId)
              ?` ${run.trashedKept} trashed card(s) still have their scene in the file, so the screenplay keeps them. Restore them from the Trash to see them here.`
              : ''}
          </div>
        )}
        {fileMissing ? (
          <div style={{ marginBottom: 8, opacity: 0.7, lineHeight: 1.45 }}>
            Moved, renamed, deleted or on another computer. Choose it again — the board and its scene map stay as they are until you confirm.
          </div>
        ) : null}
        {snap.status !== 'error' && snap.lastError ? (
          // Aviso não-fatal (job de IA expirou / cooldown): a rodada terminou, mas há cenas esperando.
          <div style={{ marginBottom: 8, color: '#eab308' }}>{snap.lastError}</div>
        ) : null}
        {run ? (
          <div style={{ opacity: 0.6, marginBottom: 8 }}>
            last run: {run.enqueuedForAi ? `${run.enqueuedForAi} sent to AI · ` : ''}
            {run.adoptedFromAi ? `${run.adoptedFromAi} from AI · ` : ''}
            {run.attached ? `${run.attached} merged into AI cards · ` : ''}
            {run.adopted ? `${run.adopted} adopted · ` : ''}
            {run.saved} saved · {run.extracted} extracted
            {run.renamed ? ` · ${run.renamed} renamed` : ''}
            {run.errors ? ` · ${run.errors} errors` : ''}
          </div>
        ) : null}

        {strip && coworkRows.length ? (
          // O strip do Placement Control, aqui: as perguntas que as páginas
          // levantaram e que só o roteirista resolve. Mesma linha, mesmas
          // respostas do painel direito; responder aqui É responder lá.
          <details open style={{ marginBottom: 10 }} data-tour="cowork-staged">
            <summary style={{ cursor: 'pointer' }}>
              <span style={{ fontSize: 10, letterSpacing: 0.6, textTransform: 'uppercase', color: BD_ORANGE, fontWeight: 700 }}>
                Things to confirm from your last sync
              </span>
              <span style={{ fontSize: 12, color: 'rgba(255,255,255,0.45)', marginLeft: 8 }}>{coworkRows.length}</span>
            </summary>
            <div style={{ fontSize: 11, lineHeight: 1.5, color: 'rgba(255,255,255,0.5)', margin: '4px 0 2px' }}>
              Questions your pages raised that only you can settle: a beat that looks like one already on the board,
              a scene that might be a sequence, a card with no obvious place. Nothing changes until you answer.
              There is no deadline.
            </div>
            <div style={{ maxHeight: '46vh', overflowY: 'auto', paddingRight: 2 }}>
              {coworkRows.map((row) => (
                <StagedRow
                  key={row.cardId}
                  row={row}
                  expanded={expandedId === row.cardId}
                  onToggle={() => setExpandedId((cur) => (cur === row.cardId ? null : row.cardId))}
                  onAnswer={(answer) => answerAndAdvance(row.cardId, answer)}
                  onOpenCard={strip.onOpenCard}
                  onPlaceDragStart={placeDragStart ? () => placeDragStart(row.cardId) : undefined}
                  onConfirmSlot={confirmSlot ? () => confirmSlot(row.cardId) : undefined}
                  onPlaceDragEnd={strip.onPlaceDragEnd}
                  sourceProse={proseFor(row)}
                  dark
                />
              ))}
            </div>
          </details>
        ) : null}

        {snap.missing.length ? (
          // O fluxo do editor para cena apagada: Keep (slot não-escrito) ou Trash
          // (soft-delete). Nada automático — o roteirista decide, cena a cena.
          <details open style={{ marginBottom: 8 }}>
            <summary style={{ cursor: 'pointer', color: '#eab308' }}>
              {snap.missing.length} scene(s) missing from the file — keep or trash?
            </summary>
            <ul style={{ margin: '6px 0 0 0', padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4 }}>
              {snap.missing.map((m) => {
                const busy = snap.resolvingIds.includes(m.recordId);
                return (
                  <li key={m.recordId} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.85 }} title={m.sharedCard ? `${m.heading} — part of a card shared with other scenes` : m.heading}>
                      {m.heading}{m.sharedCard ? ' (shared card)' : ''}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => { void resolveMissingScene(m.recordId, 'keep').then(() => onSynced?.()); }}
                      title={m.sharedCard
                        ? 'Keep the card; this scene\'s text leaves its pages'
                        : 'Keep the card as an unwritten outline slot (its pages are cleared, like deleting a scene\'s text in the script editor)'}
                      style={{ ...btnSmall, padding: '3px 7px', opacity: busy ? 0.5 : 1 }}
                    >
                      Keep
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => { void resolveMissingScene(m.recordId, 'trash').then(() => onSynced?.()); }}
                      title={m.sharedCard
                        ? 'Drop this scene from the shared card (the card stays)'
                        : 'Move the card to the board\'s Trash (soft-delete, recoverable)'}
                      style={{ ...btnSmall, padding: '3px 7px', color: '#f87171', opacity: busy ? 0.5 : 1 }}
                    >
                      Trash
                    </button>
                  </li>
                );
              })}
            </ul>
          </details>
        ) : null}

        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {fileMissing ? (
            <button
              type="button"
              onClick={() => void chooseFdxCandidate()}
              title={`Pick the ${sourceApp} file again. You confirm before anything syncs.`}
              style={{ ...btnPrimary, padding: '5px 10px', fontSize: 12, boxShadow: 'none' }}
            >
              Choose the file…
            </button>
          ) : (
          <>
          <button
            type="button"
            onClick={() => setFdxAuto(!snap.auto)}
            title={snap.auto
              ? (fountain
                ? 'Auto-sync is on: the board updates a few seconds after the file stops changing. Click to switch to manual.'
                : 'Auto-sync is on: every Final Draft save updates the board. Click to switch to manual.')
              : 'Auto-sync is off: the board only updates on Sync now. Click to turn it back on.'}
            style={{ ...btnSmall, color: snap.auto ? 'rgba(255,255,255,0.85)' : '#eab308' }}
          >
            {snap.auto ? 'Auto-sync on' : 'Auto-sync off'}
          </button>
          <button
            type="button"
            onClick={() => void syncFdxNow()}
            disabled={snap.status === 'syncing'}
            title="Run a sync now with the latest snapshot of the file"
            style={{ ...btnPrimary, padding: '5px 10px', fontSize: 12, boxShadow: 'none', opacity: snap.status === 'syncing' ? 0.6 : 1 }}
          >
            {snap.status === 'syncing' ? 'Syncing…' : 'Sync now'}
          </button>
          </>
          )}
          {/* Parar vive aqui, discreto: a janela some para minimizar, não para
              parar — e parar é raro (o board mantém tudo o que já sincronizou). */}
          <button
            type="button"
            onClick={() => void stopFdxSync()}
            title="Stop watching the file. The board keeps everything already synced."
            style={{ ...btnSmall, marginLeft: 'auto', background: 'transparent', border: '1px solid transparent', color: 'rgba(255,255,255,0.45)', fontWeight: 500 }}
          >
            stop
          </button>
        </div>
      </div>
    </div>
  );
}

export default FdxCoworkControl;
