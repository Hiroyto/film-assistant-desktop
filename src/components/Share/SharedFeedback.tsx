// SharedFeedback — the feedback panel of a shared link (2026-12-21).
//
// Whoever opens a link can tell the writer what they think: about the whole
// story, a card of the board (the one that is open) or a scene of the script.
// It takes a signed-in account; reading the link still does not. Each link has
// its own feedback (backend/share-links keeps it under the link's token), the
// writer reads all of it, and a reader only sees what they sent themselves.
// Nothing here touches the story: a note is stored next to the link.
//
// On a desk the panel sits beside the story, so a card can be opened while
// writing; on a phone it is a sheet from the bottom, like a card's.
//
// What moves: the panel comes in from its side, the send button flies its plane
// and ends on a check, and the text box itself drops down the panel and becomes
// the note in the list (feedbackMotion).
import React, { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { Hub } from 'aws-amplify/utils';
import AuthModal from '../Login/AuthModal';
import { FEEDBACK_MAX_CHARS, type FeedbackTarget } from '../../lib/shareLinks';
import { clearReturnPath } from '../../lib/returnPath';
import { FEEDBACK_FONT, FeedbackList, feedbackColors, sameTarget, targetText } from './FeedbackList';
import { FEEDBACK_CSS } from './feedbackMotion';
import { currentSession, type ShareFeedbackStore } from './useShareFeedback';

/** How long the button says it went through. */
const SENT_MS = 1900;

export function FeedbackPanel({ store, dark, narrow, draft, onDraft, about, onAbout, opened, onSent, onSignIn, parts, onClose }: {
  /** The link's feedback, held by the page (useShareFeedback). */
  store: ShareFeedbackStore;
  dark: boolean;
  /** A phone: a sheet from the bottom instead of a column beside the story. */
  narrow: boolean;
  /** What is being written. The page keeps it, so closing the panel loses nothing. */
  draft: string;
  onDraft: (text: string) => void;
  /** What the note is about; null is the whole story. */
  about: FeedbackTarget | null;
  onAbout: (t: FeedbackTarget | null) => void;
  /** The card open on the board right now, offered as a subject. */
  opened: FeedbackTarget | null;
  /** The note about `about` was stored: the page clears the draft and picks the next subject. */
  onSent: (about: FeedbackTarget | null) => void;
  /** The sign-in is about to open: the page remembers where to come back to (lib/returnPath). */
  onSignIn: () => void;
  /** Where in this link a part of the story can be picked. */
  parts: { board: boolean; script: boolean };
  onClose: () => void;
}): JSX.Element {
  const c = feedbackColors(dark);
  const { session, items, owner, loadError, sending, load } = store;
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  // The note just sent, and where the text box it leaves from is.
  const [arriving, setArriving] = useState<{ id: string; from: { top: number; height: number } } | null>(null);
  // Once: the note took it as it mounted. Left here, it would drop again whenever
  // the list is drawn anew (a phone turned on its side, another sign-in).
  useEffect(() => { if (arriving) setArriving(null); }, [arriving]);
  const panelRef = useRef<HTMLElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const still = useReducedMotion();

  // The page read the list when it opened; opening the panel later reads it again.
  const early = useRef(session === undefined && !loadError);
  useEffect(() => { if (!early.current) void load(); }, [load]);
  // Signing in happens over this page: when it goes through, the panel is ready to write.
  useEffect(() => Hub.listen('auth', ({ payload }) => {
    if (payload.event === 'signedIn') { setAuthOpen(false); clearReturnPath(); }
  }), []);
  useEffect(() => { panelRef.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (!sent) return undefined;
    const t = window.setTimeout(() => setSent(false), SENT_MS);
    return () => window.clearTimeout(t);
  }, [sent]);

  const signIn = async (): Promise<void> => {
    setError(null);
    try {
      // Already in (from another tab): Amplify refuses a second sign-in, so just go on.
      if (await currentSession()) { void load(); return; }
    } catch (e) { setError((e as Error).message); return; }
    onSignIn();
    setAuthOpen(true);
  };
  const closeSignIn = (): void => { setAuthOpen(false); clearReturnPath(); };

  const text = draft.trim();
  const send = async (): Promise<void> => {
    if (!text || sending) return;
    setError(null);
    setSent(false);
    try {
      // False is the session having ended: the draft stays, the panel asks to sign in.
      await store.send(text, about, (item) => {
        const box = fieldRef.current?.getBoundingClientRect();
        setArriving(box ? { id: item.id, from: { top: box.top, height: box.height } } : null);
        setSent(true);
        onSent(about);
      });
    } catch (e) {
      setError((e as Error).message || 'Could not send your feedback.');
    }
  };
  const remove = async (id: string): Promise<void> => {
    setError(null);
    try { await store.remove(id); } catch (e) { setError((e as Error).message || 'Could not delete the feedback.'); }
  };

  // What the note can be about: the story, the one already picked, and the card that is open.
  const subjects: Array<FeedbackTarget | null> = [null];
  for (const t of [about, opened]) if (t && !subjects.some((s) => sameTarget(s, t))) subjects.push(t);
  const primary: React.CSSProperties = {
    height: narrow ? 42 : 36, padding: '0 16px', border: 'none', borderRadius: 8, background: '#c2410c', color: '#fff', fontFamily: 'inherit', fontSize: 13.5, fontWeight: 600, cursor: 'pointer',
  };
  const small: React.CSSProperties = { fontSize: 12, lineHeight: 1.45, color: c.mute };
  const pick = [parts.board ? 'open its card on the board' : '', parts.script ? 'use the button beside a scene in the script' : ''].filter(Boolean).join(', or ');
  const retry = (
    <p role="alert" style={{ ...small, margin: '0 0 8px' }}>
      {loadError}{' '}
      <button type="button" onClick={() => void load()} style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', fontWeight: 700, color: c.accent, cursor: 'pointer' }}>Try again</button>
    </p>
  );

  const phase = sending ? 'sending' : sent ? 'sent' : 'idle';
  const away = narrow ? { y: '100%' } : { x: '100%' };
  const body = (
    <motion.aside
      ref={panelRef}
      initial={still ? false : away}
      animate={{ x: 0, y: 0 }}
      exit={still ? undefined : { ...away, transition: { duration: 0.2, ease: [0.4, 0, 1, 1] } }}
      transition={{ duration: 0.38, ease: [0.22, 0.8, 0.24, 1] }}
      tabIndex={-1}
      data-testid="feedback-panel"
      aria-label="Feedback"
      {...(narrow ? { role: 'dialog', 'aria-modal': true } : {})}
      // The board listens on the window: the arrows page an open card, Esc
      // closes it. Neither is meant while someone writes here.
      onKeyDown={(e) => { e.stopPropagation(); if (narrow && e.key === 'Escape') onClose(); }}
      style={{
        display: 'flex', flexDirection: 'column', outline: 'none', background: c.panel, color: c.ink, fontFamily: FEEDBACK_FONT, boxSizing: 'border-box',
        ...(narrow
          // The cookie banner sits on the bottom of a first visit (ConsentBanner):
          // a short sheet would be all behind it, the sign-in button included.
          ? { position: 'relative', minHeight: 'min(380px, 88%)', maxHeight: '88%', borderRadius: '16px 16px 0 0', borderTop: `3px solid ${c.accent}`, boxShadow: '0 -12px 40px rgba(0,0,0,.28)' }
          : { width: '100%', height: '100%', minHeight: 0, borderLeft: `1px solid ${c.hair}` }),
      }}
    >
      <style>{FEEDBACK_CSS}</style>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 10px 10px 16px', borderBottom: `1px solid ${c.hair}` }}>
        <h2 style={{ flex: 1, margin: 0, fontSize: 15, fontWeight: 700 }}>Feedback</h2>
        <button type="button" aria-label="Close feedback" onClick={onClose} style={{ width: narrow ? 40 : 30, height: narrow ? 40 : 30, border: 'none', borderRadius: 8, background: 'transparent', color: c.mute, fontSize: 20, lineHeight: 1, cursor: 'pointer' }}>×</button>
      </div>
      <div className="cb-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', colorScheme: dark ? 'dark' : 'light', padding: '14px 16px calc(20px + env(safe-area-inset-bottom, 0px))' }}>
        {session === undefined ? (loadError ? retry : <p role="status" style={{ ...small, margin: 0 }}>Loading…</p>) : null}
        {session === null ? (
          <div data-testid="feedback-signed-out">
            <p style={{ margin: '0 0 12px', fontSize: 14, lineHeight: 1.5 }}>
              {text ? 'You are signed out. Sign in again to send what you wrote.' : 'Tell the writer what you think. You need an account, so they know who it comes from.'}
            </p>
            <button type="button" onClick={() => void signIn()} style={primary}>Sign in to leave feedback</button>
          </div>
        ) : null}
        {session ? (
          <form onSubmit={(e) => { e.preventDefault(); void send(); }}>
            <div role="group" aria-label="What it is about" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
              {subjects.map((t) => {
                const on = sameTarget(about, t);
                const label = t ? targetText(t) : 'The whole story';
                return (
                  <button
                    key={t ? `${t.kind}:${t.id}` : 'story'}
                    type="button"
                    aria-pressed={on}
                    title={label}
                    onClick={() => onAbout(t)}
                    style={{
                      maxWidth: '100%', minHeight: narrow ? 34 : 28, padding: '3px 10px', borderRadius: 14, border: `1px solid ${on ? c.accent : c.hair}`, background: on ? c.accentWash : 'transparent', color: on ? c.accent : c.ink,
                      fontFamily: 'inherit', fontSize: 12.5, fontWeight: 600, cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    }}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <textarea
              ref={fieldRef}
              className="ff-fb-field"
              data-fresh={sent && !draft ? '' : undefined} // the box that was here has just left for the list
              aria-label="Your feedback"
              value={draft}
              maxLength={FEEDBACK_MAX_CHARS}
              readOnly={sending} // what is typed now would not be in the note
              rows={5}
              placeholder={about ? 'What do you think of it?' : 'What works? What lost you?'}
              onChange={(e) => { onDraft(e.target.value); setSent(false); }}
              // 16px on a phone: below that iOS zooms the page into the field.
              style={{ display: 'block', width: '100%', boxSizing: 'border-box', resize: 'vertical', minHeight: 96, padding: '9px 11px', borderRadius: 9, border: `1px solid ${c.hair}`, background: c.field, color: c.ink, fontFamily: 'inherit', fontSize: narrow ? 16 : 13.5, lineHeight: 1.5 }}
            />
            {draft.length > FEEDBACK_MAX_CHARS - 300 ? <div style={{ ...small, textAlign: 'right' }}>{draft.length} / {FEEDBACK_MAX_CHARS}</div> : null}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
              <button
                type="submit"
                className="ff-fb-send"
                data-phase={phase}
                disabled={!text || sending}
                style={{
                  ...primary, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 8, minWidth: 154, overflow: 'hidden', cursor: !text || sending ? 'default' : 'pointer',
                  ...(phase === 'sent' ? { background: '#15803d' } : { opacity: phase === 'idle' && !text ? 0.5 : 1 }),
                }}
              >
                {phase === 'sent' ? (
                  <svg className="ff-fb-check" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5 10 17.5 19 7" /></svg>
                ) : (
                  <span className="ff-fb-plane">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 3 10 14M21 3l-7 18-4-7-7-4z" /></svg>
                  </span>
                )}
                {phase === 'sending' ? 'Sending…' : phase === 'sent' ? 'Sent' : 'Send feedback'}
              </button>
              {/* The button shows it; this says it. */}
              <span role="status" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }}>{sent ? 'Your feedback was sent.' : ''}</span>
            </div>
            <p style={{ ...small, margin: '8px 0 0' }}>
              {owner
                ? 'This is your link: you see everything readers leave on it. They only see their own.'
                : `Only the writer reads this${session.name ? `, signed “${session.name}”` : ''}.`}
              {opened || about || !pick ? '' : ` To write about one part, ${pick}.`}
            </p>
          </form>
        ) : null}
        {error ? <p role="alert" style={{ margin: '10px 0 0', fontSize: 13, lineHeight: 1.45, color: c.danger }}>{error}</p> : null}
        {session ? (
          <section style={{ marginTop: 20 }}>
            <h3 style={{ margin: '0 0 8px', fontSize: 11, fontWeight: 700, letterSpacing: 0.6, textTransform: 'uppercase', color: c.mute }}>
              {owner ? 'On this link' : 'What you sent'}{items?.length ? ` · ${items.length}` : ''}
            </h3>
            {loadError ? retry : items === null ? <p role="status" style={{ ...small, margin: 0 }}>Loading…</p> : null}
            {items ? (
              <FeedbackList
                items={items} dark={dark} names={owner} arriving={arriving} onDelete={remove}
                empty={loadError ? null : <p style={{ ...small, margin: 0 }}>{owner ? 'Nobody has left feedback yet.' : 'Nothing yet.'}</p>}
              />
            ) : null}
          </section>
        ) : null}
      </div>
    </motion.aside>
  );

  return (
    <>
      {narrow ? (
        <div style={{ position: 'fixed', inset: 0, zIndex: 410, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
          <motion.div
            aria-hidden data-feedback-backdrop onClick={onClose} style={{ position: 'absolute', inset: 0, background: 'rgba(10,10,12,.42)' }}
            initial={still ? false : { opacity: 0 }} animate={{ opacity: 1 }} exit={still ? undefined : { opacity: 0, transition: { duration: 0.2 } }} transition={{ duration: 0.25 }}
          />
          {body}
        </div>
      ) : (
        // The column takes its room at once and the panel slides into it: the
        // board and the pages are laid out once, not at every frame.
        <div style={{ width: 'min(340px, 42vw)', flexShrink: 0, minHeight: 0, overflow: 'hidden' }}>{body}</div>
      )}
      {/* The app's own sign-in, over the page: its overlay is z-50, under this
          page's header, so it gets a layer of its own. */}
      {authOpen ? <div data-testid="feedback-sign-in" style={{ position: 'relative', zIndex: 1000 }}><AuthModal isOpen onClose={closeSignIn} /></div> : null}
    </>
  );
}

export default FeedbackPanel;
