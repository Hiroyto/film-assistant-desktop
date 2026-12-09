// components/Freeform/corkboard/sandboxImport.tsx
//
// SCRIPT IMPORT ON THE SANDBOX (Ben, 2026-11-13: the sandbox replaces the
// corkboard, "add the import script function and have the sandbox build off
// of the script the same way"). The same backend job as the corkboard's
// import builds the board; this is the file reading and the meter.
//
// Reads PDF, Final Draft (.fdx), Fade In (.fadein) and Fountain (.fountain,
// .spmd). The typed formats send typed layout, so nothing is guessed from
// indents.

import React, { useEffect, useState } from 'react';

export const SCRIPT_ACCEPT = '.pdf,application/pdf,.fdx,.fadein,.fountain,.spmd';
/** Above this many characters the backend reads the script in windows (lib/extraction.mjs). */
export const WINDOWED_SCRIPT_CHARS = 18000;

export function isScriptFile(file: File): boolean {
  const n = file.name.toLowerCase();
  return file.type === 'application/pdf' || /\.(pdf|fdx|fadein|fountain|spmd)$/.test(n);
}

/** The script as the import sends it: its text, and whether it is in typed layout. */
export async function readScriptFile(file: File, onPage?: (p: number, total: number) => void): Promise<{ prose: string; typed: boolean }> {
  const n = file.name.toLowerCase();
  const isFdx = n.endsWith('.fdx');
  const isFadeIn = n.endsWith('.fadein');
  const isFountain = n.endsWith('.fountain') || n.endsWith('.spmd');
  const kind = isFdx ? 'Final Draft file' : isFadeIn ? 'Fade In file' : isFountain ? 'Fountain file' : 'PDF';
  if (!isScriptFile(file)) throw new Error('That is not a script file. Import a PDF, Final Draft (.fdx), Fade In (.fadein) or Fountain (.fountain) screenplay.');
  let text: string;
  if (isFdx || isFadeIn || isFountain) {
    const { fdxToBlocks, fadeInFileToBlocks, blocksToIndentedText } = await import('../../../lib/screenplayExport');
    const blocks = isFdx ? fdxToBlocks(await file.text())
      : isFadeIn ? await fadeInFileToBlocks(await file.arrayBuffer())
        : (await import('../../../lib/fountain')).fountainToBlocks(await file.text());
    text = blocksToIndentedText(blocks);
  } else {
    const { parsePdfToText } = await import('../../../lib/pdfText');
    text = await parsePdfToText(file, (p, total) => onPage?.(p, total));
  }
  const prose = text.trim();
  if (prose.length < 40) throw new Error(isFdx || isFadeIn || isFountain ? `That ${kind} has no script text in it.` : 'No text could be read from that PDF (is it a scanned image?).');
  return { prose, typed: !(file.type === 'application/pdf' || n.endsWith('.pdf')) };
}

export type ImportRun = {
  name: string;
  startedAt: number;
  /** Set once the job is queued. */
  braindumpId?: string;
  windowed?: boolean;
  /** 'file' while the file is read; then the backend's phase. */
  phase: string;
  /** Reading a PDF: the page it is on. */
  page?: { p: number; total: number };
  /** Scenes the backend found in the script, once it has counted them. */
  found?: number;
  /** Scenes and characters on the board when it started. */
  before?: { scenes: number; characters: number };
  done?: { scenes: number; characters: number };
  error?: string;
};

/** A RUN READ BACK AFTER A RELOAD. A run is remembered on this browser so a
 *  refresh picks it up, and a live run locks the board. One that never got as
 *  far as the server (the file was still being read) has no job to follow and
 *  the file itself is gone, so it can never finish: it comes back stopped,
 *  which unlocks the board and says to pick the script again. */
export function resumeImportRun(saved: ImportRun | null | undefined): ImportRun | null {
  if (!saved || typeof saved !== 'object' || typeof saved.name !== 'string') return null;
  if (saved.done || saved.error || saved.braindumpId) return saved;
  return { ...saved, error: 'The import was interrupted before the script was sent. Nothing was changed; pick the script again.' };
}

/** How long a live run goes before the meter offers a way out of the lock. */
/** WHEN THE WALK ROUND AN IMPORT MAY START: its scenes are on the board.
 *  That is the job's end, or the backend saying the scenes are all down
 *  ('wiring', a minute before the end), or a run that was sent and then
 *  stopped: the writer hit Stop waiting, or it failed part way (Ben,
 *  2026-11-18: "we hit stop waiting the tour does not trigger"). A run that
 *  never reached the server made nothing, so it starts no walk; and the page
 *  still checks there is a scene to show before it begins. */
export function importWalkReady(run: ImportRun | null | undefined): boolean {
  if (!run) return false;
  if (run.done) return true;
  if (run.error) return !!run.braindumpId;
  return run.phase === 'wiring';
}

export const STOP_WAITING_AFTER_MS = { file: 3 * 60 * 1000, short: 4 * 60 * 1000, windowed: 12 * 60 * 1000 };
export function canStopWaiting(run: ImportRun, nowMs: number): boolean {
  if (run.done || run.error) return false;
  const limit = !run.braindumpId ? STOP_WAITING_AFTER_MS.file : run.windowed ? STOP_WAITING_AFTER_MS.windowed : STOP_WAITING_AFTER_MS.short;
  return nowMs - run.startedAt > limit;
}

const STEPS: Array<[string, string]> = [['reading', 'Reading the script'], ['structuring', 'Finding the structure'], ['processing', 'Making the cards'], ['wiring', 'Connecting them']];

/** THE IMPORT METER: what the import is doing, how long it has run, and what
 *  it made. Bottom centre of the board. */
export function ImportMeter({ run, dark, now, onClose, onOpenScript, onStopWaiting }: { run: ImportRun; dark: boolean; now: { scenes: number; characters: number }; onClose: () => void; onOpenScript?: () => void;
  /** The way out of the board's lock when a run has gone on far too long. */
  onStopWaiting?: () => void }) {
  const [, tick] = useState(0);
  const live = !run.done && !run.error;
  useEffect(() => { if (!live) return undefined; const t = window.setInterval(() => tick((n) => n + 1), 1000); return () => window.clearInterval(t); }, [live]);
  const secs = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000));
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  const ink = dark ? '#e8e8ec' : '#1d2230';
  const muted = dark ? '#8a8a93' : '#7a7466';
  const accent = '#ea580c';
  const at = STEPS.findIndex(([k]) => k === run.phase);
  const made = run.before ? { scenes: Math.max(0, now.scenes - run.before.scenes), characters: Math.max(0, now.characters - run.before.characters) } : { scenes: 0, characters: 0 };
  const btn: React.CSSProperties = { font: 'inherit', fontSize: 12, fontWeight: 650, padding: '5px 12px', borderRadius: 999, cursor: 'pointer', border: `1px solid ${dark ? '#3a3a42' : '#ddd8cc'}`, background: 'transparent', color: ink };
  return (
    <div data-import-meter role="status" aria-live="polite" style={{ position: 'fixed', left: '50%', bottom: 24, transform: 'translateX(-50%)', zIndex: 160, width: 380, boxSizing: 'border-box', padding: '12px 14px', borderRadius: 12, fontFamily: 'system-ui, sans-serif',
      background: dark ? '#1e1e22' : '#fff', border: `1px solid ${dark ? '#2e2e35' : '#e6e0d2'}`, boxShadow: dark ? '0 14px 40px rgba(0,0,0,.5)' : '0 14px 40px rgba(60,40,10,.16)', color: ink }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: '.7px', textTransform: 'uppercase', color: run.error ? '#be123c' : accent }}>{run.error ? 'Import stopped' : run.done ? 'Imported' : 'Importing'}</span>
        <span style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{run.name}</span>
        {live && <span style={{ fontSize: 12, color: muted, fontVariantNumeric: 'tabular-nums' }}>{clock}</span>}
      </div>
      {run.error ? (
        <div style={{ fontSize: 12.5, color: muted, marginTop: 6, lineHeight: 1.45 }}>{run.error}</div>
      ) : run.done ? (
        <div style={{ fontSize: 12.5, color: muted, marginTop: 6, lineHeight: 1.45 }}>
          {run.done.scenes} scene{run.done.scenes === 1 ? '' : 's'} and {run.done.characters} character{run.done.characters === 1 ? '' : 's'} on the board, in story order.
        </div>
      ) : run.phase === 'file' ? (
        <div style={{ fontSize: 12.5, color: muted, marginTop: 6 }}>{run.page ? `Reading the file, page ${run.page.p} of ${run.page.total}` : 'Reading the file'}</div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
            {STEPS.map(([k, label], i) => {
              const state = at < 0 ? (i === 0 ? 'now' : 'next') : i < at ? 'done' : i === at ? 'now' : 'next';
              return (
                <div key={k} data-import-step={k} data-state={state} title={label} style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ height: 4, borderRadius: 2, background: state === 'next' ? (dark ? '#2e2e35' : '#eee8dc') : accent, opacity: state === 'now' ? 0.55 : 1, animation: state === 'now' ? 'ffImportPulse 1.4s ease-in-out infinite' : undefined }} />
                </div>
              );
            })}
          </div>
          {/* The step in words, whole (Ben, 2026-11-14: four labels under four
              bars were all cut off). */}
          <div data-import-now style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 7 }}>
            <span style={{ fontSize: 12.5, fontWeight: 700, color: ink }}>{STEPS[Math.max(0, at)][1]}</span>
            <span style={{ fontSize: 11.5, color: muted, fontVariantNumeric: 'tabular-nums' }}>{Math.max(0, at) + 1} of {STEPS.length}</span>
          </div>
          <style>{'@keyframes ffImportPulse{0%,100%{opacity:.35}50%{opacity:.9}}'}</style>
          <div style={{ fontSize: 12, color: muted, marginTop: 4, lineHeight: 1.45 }}>
            {made.scenes || made.characters
              ? `${made.scenes} scene${made.scenes === 1 ? '' : 's'}${run.found && run.found >= made.scenes ? ` of ${run.found}` : ''}, ${made.characters} character${made.characters === 1 ? '' : 's'} so far. `
              : run.found ? `${run.found} scene${run.found === 1 ? '' : 's'} found in your script; the first cards land in about a minute. ` : ''}
            {run.windowed ? 'A long script: it lands part by part over a few minutes.' : 'Usually under a minute.'} The board opens up when it is done.
          </div>
        </>
      )}
      {live && onStopWaiting && canStopWaiting(run, Date.now()) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
          <span style={{ flex: 1, fontSize: 12, color: muted, lineHeight: 1.4 }}>This is taking longer than it should.</span>
          <button type="button" data-import-stop-waiting onClick={onStopWaiting} style={btn}>Stop waiting</button>
        </div>
      )}
      {!live && (
        <div style={{ display: 'flex', gap: 8, marginTop: 10, justifyContent: 'flex-end' }}>
          {run.done && onOpenScript && <button type="button" data-import-open-script onClick={onOpenScript} style={btn}>Open the script</button>}
          <button type="button" data-import-close onClick={onClose} style={{ ...btn, background: accent, borderColor: accent, color: '#fff' }}>{run.error ? 'Close' : 'Done'}</button>
        </div>
      )}
    </div>
  );
}
