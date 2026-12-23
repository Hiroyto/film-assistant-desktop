// FeedbackList — the notes readers left on a shared link (2026-12-21).
//
// Shown in two places: the link's own page (SharedFeedback) and, for the
// writer, under each link of the Share dialog (widgets/ShareStoryDialog).
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion, type TargetAndTransition } from 'framer-motion';
import type { FeedbackKind, FeedbackTarget, ShareFeedback } from '../../lib/shareLinks';
import { dropIntoList } from './feedbackMotion';

export const FEEDBACK_FONT = 'system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
const KIND_LABEL: Record<FeedbackKind, string> = { scene: 'Scene', sequence: 'Sequence', character: 'Character', location: 'Location', world: 'World', card: 'Card' };
export const targetText = (t: FeedbackTarget): string => `${KIND_LABEL[t.kind] ?? 'Card'}: ${t.title || 'Untitled'}`;

export const sameTarget = (a: FeedbackTarget | null, b: FeedbackTarget | null): boolean => (a && b ? a.id === b.id && a.kind === b.kind : a === b);

export const feedbackColors = (dark: boolean) => (dark
  ? { panel: '#141417', field: '#1c1c21', ink: '#ededf1', mute: '#9a9aa4', hair: '#2a2a30', accent: '#ff8c42', accentWash: 'rgba(255,140,66,0.12)', danger: '#f87171' }
  : { panel: '#fffdf8', field: '#ffffff', ink: '#1d2230', mute: '#736b5e', hair: '#e6dfd2', accent: '#c2410c', accentWash: 'rgba(194,65,12,0.07)', danger: '#b91c1c' });

const sentAt = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
};

export const FeedbackIcon = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ display: 'block' }}>
    <path d="M21 12a8 8 0 0 1-8 8H4l2.2-3A8 8 0 1 1 21 12z" />
  </svg>
);

/** A deleted note slides off to the left and fades, then its room closes and the
 *  ones under it move up. To the left: the panel scrolls, and going right would
 *  give it a sideways scrollbar for a moment. -8px takes the list's gap along. */
const LEAVE: TargetAndTransition = {
  x: -28, opacity: 0, height: 0, marginBottom: -8,
  transition: { duration: 0.34, ease: [0.4, 0, 0.2, 1], x: { duration: 0.24, ease: [0.4, 0, 1, 1] }, opacity: { duration: 0.22 }, height: { delay: 0.12, duration: 0.34 }, marginBottom: { delay: 0.12, duration: 0.34 } },
};

/** One note. With `from`, where the text box it was written in is, it arrives
 *  from there (feedbackMotion dropIntoList); the rest of the time it just is. */
function Note({ f, dark, names, armed, busy, locked, from, onRemove }: {
  f: ShareFeedback; dark: boolean; names: boolean; armed: boolean; busy: boolean; locked: boolean; from?: { top: number; height: number }; onRemove: () => void;
}): JSX.Element {
  const c = feedbackColors(dark);
  const ref = useRef<HTMLLIElement>(null);
  const start = useRef(from);
  const still = useReducedMotion();
  // Deleted, and only here to be seen leaving: nothing to read out or press.
  const leaving = !useIsPresent();
  useLayoutEffect(() => {
    if (ref.current && start.current) dropIntoList(ref.current, start.current, c.accentWash);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on arrival
  }, []);
  return (
    <motion.li
      ref={ref} data-testid="feedback-item" data-leaving={leaving ? '' : undefined} aria-hidden={leaving || undefined}
      exit={still ? undefined : LEAVE} style={leaving ? { overflow: 'hidden', pointerEvents: 'none' } : undefined}
    >
      <div data-note-box style={{ boxSizing: 'border-box', border: `1px solid ${c.hair}`, borderRadius: 9, padding: '9px 11px', background: c.field, color: c.ink, fontFamily: FEEDBACK_FONT }}>
        <div data-note-extra style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: 12, color: c.mute }}>
          {names ? <strong style={{ color: c.ink, fontSize: 13, overflowWrap: 'anywhere' }}>{f.mine ? 'You' : f.name}</strong> : null}
          <span>{sentAt(f.createdAt)}</span>
        </div>
        {f.target ? <div data-note-extra style={{ marginTop: 4, fontSize: 12, fontWeight: 600, color: c.accent, overflowWrap: 'anywhere' }}>{targetText(f.target)}</div> : null}
        <p data-note-text style={{ margin: '5px 0 0', fontSize: 13.5, lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{f.text}</p>
        <div data-note-extra style={{ marginTop: 4, textAlign: 'right' }}>
          <button
            type="button"
            disabled={locked}
            onClick={onRemove}
            style={{
              border: 'none', borderRadius: 6, padding: '3px 8px', fontFamily: 'inherit', fontSize: 12, fontWeight: 600, cursor: 'pointer',
              background: armed ? '#b91c1c' : 'transparent', color: armed ? '#fff' : c.mute,
            }}
          >
            {busy ? 'Deleting…' : armed ? 'Delete for good?' : 'Delete'}
          </button>
        </div>
      </div>
    </motion.li>
  );
}

/** The notes, newest first. Deleting has no way back, so the first click arms
 *  the button and the second deletes. `names` shows who wrote each one. */
export function FeedbackList({ items, dark, names, arriving, empty, onDelete }: {
  items: ShareFeedback[]; dark: boolean; names: boolean;
  /** The note just sent, and where the text box it came from is on screen. */
  arriving?: { id: string; from: { top: number; height: number } } | null;
  /** What to say when there is nothing. The list says it, not the page around
   *  it, so the last note to be deleted is still seen leaving. */
  empty?: React.ReactNode;
  /** Takes the note out of `items` when it is really gone; one that could not be deleted stays. */
  onDelete: (id: string) => Promise<void>;
}): JSX.Element {
  const still = useReducedMotion();
  const [arming, setArming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    if (!arming) return undefined;
    const t = window.setTimeout(() => setArming(null), 5000);
    return () => window.clearTimeout(t);
  }, [arming]);
  const remove = async (id: string): Promise<void> => {
    if (arming !== id) { setArming(id); return; }
    setArming(null);
    setBusy(id);
    try { await onDelete(id); } finally { setBusy(null); }
  };
  return (
    <>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8 }}>
        <AnimatePresence initial={false}>
          {items.map((f) => (
            <Note
              key={f.id} f={f} dark={dark} names={names} armed={arming === f.id} busy={busy === f.id} locked={busy !== null}
              from={arriving?.id === f.id ? arriving.from : undefined} onRemove={() => void remove(f.id)}
            />
          ))}
        </AnimatePresence>
      </ul>
      {items.length === 0 && empty ? (
        <motion.div initial={still ? false : { opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.25 }}>{empty}</motion.div>
      ) : null}
    </>
  );
}
