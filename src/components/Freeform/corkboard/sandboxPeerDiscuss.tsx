// components/Freeform/corkboard/sandboxPeerDiscuss.tsx
//
// DISCUSS A PEER QUESTION (Ben, 2026-11-13; FIL-705, FIL-721). A Peer
// question sticky has two ways in: Answer, on the sticky itself, or Discuss:
// the sticky grows into this window, over everything, to talk it through
// first. The discussion is saved on the question (peer-discuss) and picked up
// again from the sticky. Nothing in it changes the board until the writer
// chooses "Add it to the card": then only the writer's own turns go through
// the answer read. The Peer never writes story material (the backend holds
// back a reply that does).

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PeerTurn, SandboxFragment } from '../../../lib/freeformApi';
import { PEER_BLUE, PEER_BLUE_INK, PEER_BLUE_LIGHT } from '../tokens';
import { PAPER } from './sandbox';
import { Tip } from './storylineLabels';

// A backstop, never shown (Ben, 2026-11-14: a visible counter feels cheap).
export const DISCUSS_TURNS = 12;
const SERIF = "'Iowan Old Style','Palatino Linotype',Palatino,'Book Antiqua',Georgia,serif";
const EASE = 'cubic-bezier(.2,.7,.2,1)';

type Box = { left: number; top: number; width: number; height: number };

export function PeerDiscussion({ q, about, from, dark, pending, sending, onSend, onAdd, onClose }: {
  q: SandboxFragment;
  /** The card it is about, by name. */
  about: string;
  /** Where the sticky was: the window grows out of it and shrinks back into it. */
  from: Box | null;
  dark: boolean;
  /** The writer's turn on its way, shown at once. */
  pending?: string | null;
  sending?: boolean;
  onSend: (text: string) => void;
  /** Add the writer's turns to the card (the answer read). */
  onAdd: () => void;
  onClose: () => void;
}) {
  const turns: PeerTurn[] = q.peer?.discussion ?? [];
  const spoken = turns.filter((t) => t.who === 'writer').length + (pending ? 1 : 0);
  const left = Math.max(0, DISCUSS_TURNS - spoken);
  const state = q.peer?.state ?? 'open';
  const answered = state === 'answering' || state === 'answered';
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState(false);
  const [box, setBox] = useState<Box | null>(from);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const closing = useRef(false);

  const big = (): Box => {
    const w = Math.min(760, window.innerWidth - 48), h = Math.min(680, window.innerHeight - 48);
    return { left: (window.innerWidth - w) / 2, top: (window.innerHeight - h) / 2, width: w, height: h };
  };
  // It grows out of the sticky: one frame at the sticky's box, then the big one.
  useLayoutEffect(() => {
    if (!from) { setBox(big()); setOpen(true); return undefined; }
    const t = window.setTimeout(() => { setBox(big()); setOpen(true); }, 16);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { const r = () => { if (!closing.current) setBox(big()); }; window.addEventListener('resize', r); return () => window.removeEventListener('resize', r); }, []);
  // Always on the latest turn.
  useEffect(() => { const el = threadRef.current; if (el) el.scrollTop = el.scrollHeight; }, [turns.length, pending, sending, open]);
  useEffect(() => { if (open) window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 300); }, [open]);
  const close = () => {
    if (closing.current) return;
    closing.current = true;
    setOpen(false);
    if (from) setBox(from);
    window.setTimeout(onClose, from ? 300 : 0);
  };
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const send = () => { const t = draft.trim(); if (!t || sending || left <= 0) return; setDraft(''); onSend(t); };

  const p = PAPER.question;
  const peerInk = dark ? PEER_BLUE_LIGHT : PEER_BLUE_INK;
  const ink = dark ? '#ececf0' : '#1d2230';
  const muted = dark ? '#8a8a93' : '#8a8578';
  const peerPaper = dark ? p.dark : p.light;
  const peerText = dark ? '#f2f8fa' : '#20363d';
  const writerPaper = dark ? '#3a3220' : '#fff4d6';
  const writerEdge = '#e8c46a';
  const btn: React.CSSProperties = { font: 'inherit', fontSize: 13, fontWeight: 600, padding: '8px 14px', borderRadius: 999, cursor: 'pointer', border: `1px solid ${dark ? '#3a3a42' : '#ddd8cc'}`, background: 'transparent', color: ink };
  const canAdd = !answered && turns.some((t) => t.who === 'writer') && !sending;
  const bubble = (who: 'writer' | 'peer', text: string, key: string, first = false) => (
    <div key={key} data-discuss-turn={who} style={{ maxWidth: '78%', margin: who === 'writer' ? '0 0 12px auto' : '0 0 12px', padding: '10px 14px', fontFamily: SERIF, fontSize: 14, lineHeight: 1.5, borderRadius: 2, whiteSpace: 'pre-wrap',
      boxShadow: '0 2px 6px rgba(60,40,10,.08)', background: who === 'writer' ? writerPaper : peerPaper, color: who === 'writer' ? ink : peerText,
      borderLeft: who === 'writer' ? `3px solid ${writerEdge}` : undefined, border: first ? `1.5px solid ${PEER_BLUE}` : undefined }}>
      <span style={{ display: 'block', fontFamily: 'system-ui, sans-serif', fontSize: 9.5, fontWeight: 800, letterSpacing: '.6px', textTransform: 'uppercase', marginBottom: 4, color: who === 'writer' ? '#a16207' : peerInk }}>{who === 'writer' ? 'You' : 'Peer'}</span>
      {text}
    </div>
  );

  return createPortal(
    <>
      <div data-discuss-scrim onClick={close} style={{ position: 'fixed', inset: 0, zIndex: 1200, background: dark ? 'rgba(0,0,0,.55)' : 'rgba(30,24,14,.38)', backdropFilter: 'blur(2px)', opacity: open ? 1 : 0, transition: 'opacity 250ms ease' }} />
      <div data-discuss={q.id} role="dialog" aria-label="Discuss with the Peer"
        style={{ position: 'fixed', zIndex: 1201, left: box?.left ?? 0, top: box?.top ?? 0, width: box?.width ?? 300, height: box?.height ?? 200, display: 'flex', flexDirection: 'column', overflow: 'hidden',
          borderRadius: open ? 14 : 2, background: dark ? '#1e1e22' : '#fff', boxShadow: '0 30px 80px rgba(30,24,14,.35)', fontFamily: 'system-ui, sans-serif', color: ink,
          transition: `left 320ms ${EASE}, top 320ms ${EASE}, width 320ms ${EASE}, height 320ms ${EASE}, border-radius 320ms ease` }}>
        <div style={{ display: 'flex', flexDirection: 'column', height: '100%', opacity: open ? 1 : 0, transition: 'opacity 180ms ease 140ms' }}>
          <div style={{ padding: '12px 18px', background: peerPaper, borderBottom: `1px solid ${dark ? 'rgba(255,255,255,.12)' : '#bfe2ec'}` }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: '.7px', textTransform: 'uppercase', color: peerInk }}>Discuss with the Peer</span>
              {about && <span data-discuss-about style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600, padding: '3px 10px', borderRadius: 999, background: dark ? '#1e1e22' : '#fff', border: `1px solid ${dark ? 'rgba(255,255,255,.15)' : '#bfe2ec'}`, color: ink, maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{about}</span>}
            </div>
            <div style={{ marginTop: 8, fontSize: 12.5, lineHeight: 1.5, color: peerText }}>
              Think out loud. The Peer reads your board and asks; it won't write scenes, dialogue or story for you. The discussion saves on this sticky. When you've worked something out, add it to the card: only your words go onto it.
            </div>
          </div>
          <div ref={threadRef} data-discuss-thread style={{ flex: 1, overflowY: 'auto', padding: '18px 20px 8px', background: dark ? '#17171a' : '#fbf8f2' }}>
            {bubble('peer', q.text, 'q', true)}
            {turns.map((t, i) => bubble(t.who, t.text, `t${i}`))}
            {pending && bubble('writer', pending, 'pending')}
            {sending && (
              <div data-discuss-typing style={{ display: 'inline-flex', gap: 4, padding: '12px 14px', background: peerPaper, borderRadius: 2, marginBottom: 12 }}>
                {[0, 1, 2].map((i) => <span key={i} style={{ width: 6, height: 6, borderRadius: '50%', background: peerInk, opacity: .4, animation: `ffDiscussDot 1.2s ${i * 0.2}s infinite` }} />)}
              </div>
            )}
            <style>{'@keyframes ffDiscussDot{0%,100%{opacity:.25}50%{opacity:.9}}'}</style>
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', padding: '12px 16px', borderTop: `1px solid ${dark ? '#2e2e35' : '#ece5d7'}` }}>
            <textarea ref={inputRef} data-discuss-input value={draft} rows={1} disabled={left <= 0}
              placeholder={left <= 0 ? 'That is all the turns for this question. Add it to the card, or close.' : 'Answer, push back, or ask what it sees'}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
              style={{ flex: 1, resize: 'none', minHeight: 44, maxHeight: 120, padding: '10px 12px', font: 'inherit', fontFamily: SERIF, fontSize: 14, border: `1px solid ${dark ? '#3a3a42' : '#e3dbcb'}`, borderRadius: 10, outline: 'none', background: writerPaper, color: ink }} />
            <button type="button" data-discuss-send onClick={send} disabled={!draft.trim() || sending || left <= 0}
              style={{ font: 'inherit', fontSize: 13, fontWeight: 700, padding: '10px 16px', borderRadius: 10, border: 'none', background: PEER_BLUE_INK, color: '#fff', cursor: 'pointer', opacity: !draft.trim() || sending || left <= 0 ? .5 : 1 }}>Send</button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px 14px' }}>
            <span data-discuss-meta style={{ fontSize: 12, color: muted }}>
              {answered ? 'Answered. The discussion is kept here.' : 'Saved on the sticky'}
            </span>
            <span style={{ flex: 1 }} />
            <Tip label="The discussion stays on the sticky. Pick it up from Discuss any time." dark={dark}>
              <button type="button" data-discuss-close onClick={close} style={btn}>Close</button>
            </Tip>
            {!answered && (
              <Tip label="Adds what you said here to the card and the people in it. The Peer's words are never added." dark={dark}>
                <button type="button" data-discuss-add onClick={() => { if (canAdd) { onAdd(); close(); } }} disabled={!canAdd}
                  style={{ ...btn, border: 'none', fontWeight: 700, background: '#ea580c', color: '#fff', opacity: canAdd ? 1 : .5, cursor: canAdd ? 'pointer' : 'default' }}>Add it to the card</button>
              </Tip>
            )}
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
}
