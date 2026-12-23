// SharedCardSheet — a card of a shared board, opened on a phone (2026-12-15).
//
// On a desk a card opens where it is: the Sandbox's zoom, 560px wide, with its
// stickies around it. A phone has no room for that (the zoom ran off the right
// edge and there is no Esc to leave it), so on a narrow screen the card opens
// as a sheet from the bottom: what the card says, where it sits in the story
// (its sequence, its cast, its place, the scenes of a sequence or of a
// character), its stickies, and the previous and next scene to keep reading.
// Read-only like the rest of the link. `cardDetails` is the pure part.
import React, { useEffect, useMemo, useRef } from 'react';
import type { ProjectEntity } from '../../lib/freeformApi';
import type { SharedSandbox as SharedSandboxData } from '../../lib/shareLinks';
import type { StageItem } from '../Freeform/corkboard/sandboxBoard';
import { plainOf } from '../Freeform/corkboard/richText';
import { pairTies, tieLabel } from '../Freeform/corkboard/sandboxFocus';
import { getEntityColor } from '../Freeform/entityColors';

export type SheetLine = { text: string; id?: string };
export type SheetSection = { label: string; lines: SheetLine[]; stickies?: boolean };
export interface CardDetails {
  id: string;
  /** What the card is, as the board labels it: Scene, Sequence, Character, a world kind. */
  kind: string;
  type: string;
  title: string;
  /** INT. / EXT. on a scene. */
  tag?: string;
  body: string;
  sections: SheetSection[];
  prev?: string;
  next?: string;
}

const WORLD_GREEN = '#5f8a3a';
const FONT = 'system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
const KIND: Record<string, string> = { event: 'Scene', sequence: 'Sequence', character: 'Character', location: 'Location', arc: 'Arc' };
const nameOf = (e: ProjectEntity | undefined): string => String(e?.working_title || e?.working_name || '').trim();
const cap = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** The scenes on the board in story order: each chain of PRECEDES from its
 *  head, the loose ones after, in board order. Pure. */
export function sceneOrder(items: StageItem[], precedes: Array<{ from: string; to: string }>): string[] {
  const scenes = items.filter((i) => i.kind === 'card' && i.entity.type === 'event').map((i) => i.id);
  const isScene = new Set(scenes);
  const next = new Map<string, string>();
  const hasPrev = new Set<string>();
  for (const p of precedes) {
    if (!isScene.has(p.from) || !isScene.has(p.to) || next.has(p.from)) continue;
    next.set(p.from, p.to);
    hasPrev.add(p.to);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (id: string): void => {
    let cur: string | undefined = id;
    while (cur && !seen.has(cur)) { seen.add(cur); out.push(cur); cur = next.get(cur); }
  };
  for (const id of scenes) if (!hasPrev.has(id)) walk(id);
  for (const id of scenes) walk(id); // a ring has no head
  return out;
}

/** What the sheet shows for a card. Null for anything that does not open. Pure. */
export function cardDetails(sb: SharedSandboxData, items: StageItem[], id: string): CardDetails | null {
  const it = items.find((i) => i.id === id);
  if (!it || (it.kind !== 'card' && it.kind !== 'world')) return null;
  const byId = new Map((sb.entities ?? []).map((e) => [e.id, e]));
  const edges = sb.edges ?? {};
  const onBoard = new Set(items.map((i) => i.id));
  const order = sceneOrder(items, edges.precedes ?? []);
  const rank = new Map(order.map((s, i) => [s, i]));
  const inOrder = (ids: string[]): string[] => [...new Set(ids)].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9));
  const line = (eid: string): SheetLine => ({ text: nameOf(byId.get(eid)) || 'Untitled', id: onBoard.has(eid) ? eid : undefined });
  const stickies: SheetSection | null = it.attached.length
    ? { label: 'Stickies', stickies: true, lines: it.attached.map((f) => ({ text: plainOf(f.text) })).filter((l) => l.text.trim()) }
    : null;
  const sections: SheetSection[] = [];
  const push = (label: string, lines: SheetLine[]): void => { if (lines.length) sections.push({ label, lines }); };

  if (it.kind === 'world') {
    const e = it.entry;
    push('Touches', it.touchTitles.map((t) => ({ text: t })));
    if (stickies) sections.push(stickies);
    return { id, kind: `World · ${cap(String(e.kind || 'entry'))}`, type: 'world', title: e.title || 'Untitled', body: plainOf(e.text || ''), sections };
  }

  const e = it.entity;
  const type = String(e.type);
  // The beat each scene wears: sandboxStage put it on the card (beat_id).
  const beats = new Map<string, string>();
  for (const i of items) if (i.kind === 'card') { const b = (i.entity as ProjectEntity & { beat_id?: string }).beat_id; if (b) beats.set(i.id, b); }
  const beatOf = (sid: string): string => beats.get(sid) ?? '';
  let prev: string | undefined;
  let next: string | undefined;
  if (type === 'event') {
    const beat = beatOf(id);
    if (beat) push('Sequence', [line(beat)]);
    push('Cast', (edges.involves ?? []).filter((x) => x.from === id && byId.has(x.to)).map((x) => line(x.to)));
    push('Location', (edges.occurs_in ?? []).filter((x) => x.from === id && byId.has(x.to)).map((x) => ({ text: nameOf(byId.get(x.to)) })));
    const at = rank.get(id);
    if (at != null) { prev = order[at - 1]; next = order[at + 1]; }
  } else if (type === 'sequence') {
    push('Scenes', order.filter((s) => beatOf(s) === id).map(line));
  } else if (type === 'character') {
    push('Scenes', inOrder((edges.involves ?? []).filter((x) => x.to === id).map((x) => x.from)).filter((s) => byId.has(s)).map(line));
    // The ties as the board draws them (one per pair), read from this side. A
    // tie is worded in its `from`'s voice: from the other side, with no
    // inverse wording, it is said whole ("Deckhand fears Pell"), never "fears ·
    // Deckhand", which reads backwards.
    const ties = pairTies(sb.entities ?? [], (edges.structural ?? []) as Parameters<typeof pairTies>[1]).filter((t) => t.a === id || t.b === id);
    push('Ties', ties.map((t) => {
      const other = t.a === id ? t.b : t.a;
      const otherName = nameOf(byId.get(other)) || 'someone';
      const text = t.source === 'rel' || t.from === id || t.inverse
        ? `${tieLabel(t, id)} · ${otherName}`
        : `${otherName} ${tieLabel(t)} ${nameOf(e) || 'them'}`;
      return { text, id: onBoard.has(other) ? other : undefined };
    }));
  }
  if (stickies) sections.push(stickies);
  const intExt = String(e.int_ext || '').trim().toUpperCase();
  return {
    id, kind: KIND[type] ?? cap(type), type, title: nameOf(e) || 'Untitled',
    tag: type === 'event' && intExt ? `${intExt.replace(/\.$/, '')}.` : undefined,
    body: plainOf(String(e.summary || e.description || '')), sections, prev, next,
  };
}

export function SharedCardSheet({ sandbox, items, id, dark, onClose, onOpen, onFeedback }: {
  sandbox: SharedSandboxData;
  items: StageItem[];
  id: string;
  dark: boolean;
  onClose: () => void;
  /** Another card from this one: the next scene, a cast member on the board. */
  onOpen: (id: string) => void;
  /** Write to the writer about this card (SharedFeedback). Absent: the link takes no feedback. */
  onFeedback?: () => void;
}): JSX.Element | null {
  const d = useMemo(() => cardDetails(sandbox, items, id), [sandbox, items, id]);
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  // A new card reads from its top; the dialog takes the focus (for a screen
  // reader and the keyboard) without the ring a focused button would show.
  useEffect(() => { bodyRef.current?.scrollTo?.({ top: 0 }); dialogRef.current?.focus({ preventScroll: true }); }, [id]);
  if (!d) return null;

  const mode = dark ? 'dark' : 'light';
  const accent = d.type === 'world' ? WORLD_GREEN : getEntityColor((d.type || 'event') as any, mode) || '#888';
  const ink = dark ? '#ededf1' : '#1d2230';
  const mute = dark ? '#8a8a93' : '#736b5e';
  const hair = dark ? '#2a2a30' : '#ece5d7';
  const chip = (l: SheetLine, k: number): JSX.Element => {
    const style: React.CSSProperties = {
      display: 'inline-flex', alignItems: 'center', minHeight: 32, padding: '4px 11px', borderRadius: 8, fontSize: 14, fontFamily: FONT, lineHeight: 1.3,
      border: `1px solid ${hair}`, background: dark ? '#1c1c21' : '#fff', color: ink, textAlign: 'left',
    };
    return l.id
      ? <button key={k} type="button" data-sheet-open={l.id} onClick={() => onOpen(l.id!)} style={{ ...style, cursor: 'pointer', textDecoration: 'underline', textDecorationColor: hair, textUnderlineOffset: 3 }}>{l.text}</button>
      : <span key={k} style={style}>{l.text}</span>;
  };
  const stepBtn = (to: string | undefined, label: string, testId: string): JSX.Element => (
    <button type="button" data-testid={testId} disabled={!to} onClick={() => to && onOpen(to)}
      style={{ flex: 1, height: 42, borderRadius: 10, border: `1px solid ${hair}`, background: dark ? '#1c1c21' : '#fff', color: to ? ink : mute, opacity: to ? 1 : 0.45, fontFamily: FONT, fontSize: 14, fontWeight: 600, cursor: to ? 'pointer' : 'default' }}>
      {label}
    </button>
  );

  return (
    <div data-testid="shared-card-sheet" style={{ position: 'fixed', inset: 0, zIndex: 400, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
      <div aria-hidden data-sheet-backdrop onClick={onClose} style={{ position: 'absolute', inset: 0, background: 'rgba(10,10,12,.42)' }} />
      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="shared-sheet-title"
        style={{
          position: 'relative', maxHeight: '84%', outline: 'none', display: 'flex', flexDirection: 'column', fontFamily: FONT, color: ink,
          background: dark ? '#141417' : '#fffdf8', borderRadius: '16px 16px 0 0', borderTop: `3px solid ${accent}`,
          boxShadow: '0 -12px 40px rgba(0,0,0,.28)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '14px 12px 10px 18px', borderBottom: `1px solid ${hair}` }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: 'uppercase', color: accent }}>
              {d.kind}{d.tag ? <span style={{ marginLeft: 8, color: mute }}>{d.tag}</span> : null}
            </div>
            <h2 id="shared-sheet-title" style={{ margin: '4px 0 0', fontSize: 19, fontWeight: 700, lineHeight: 1.25, overflowWrap: 'anywhere' }}>{d.title}</h2>
          </div>
          <button type="button" aria-label="Close" data-testid="shared-sheet-close" onClick={onClose}
            style={{ flexShrink: 0, width: 40, height: 40, borderRadius: 10, border: `1px solid ${hair}`, background: 'transparent', color: ink, fontSize: 22, lineHeight: 1, cursor: 'pointer' }}>
            ×
          </button>
        </div>
        <div ref={bodyRef} className="cb-scroll" style={{ overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: '14px 18px 18px' } as React.CSSProperties}>
          {d.body ? <p style={{ margin: '0 0 14px', fontSize: 15.5, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{d.body}</p> : null}
          {d.sections.map((s) => (
            <section key={s.label} style={{ marginBottom: 14 }}>
              <h3 style={{ margin: '0 0 6px', fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: 'uppercase', color: mute }}>{s.label}</h3>
              {s.stickies ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {s.lines.map((l, k) => (
                    <p key={k} style={{ margin: 0, padding: '8px 11px', borderRadius: 6, fontSize: 14, lineHeight: 1.45, background: dark ? '#2a2618' : '#fff6c9', color: dark ? '#efe6c4' : '#3d3416', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{l.text}</p>
                  ))}
                </div>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{s.lines.map(chip)}</div>
              )}
            </section>
          ))}
          {!d.body && !d.sections.length ? <p style={{ margin: 0, fontSize: 14, color: mute }}>Nothing more on this card.</p> : null}
          {onFeedback ? (
            <button type="button" data-testid="shared-sheet-feedback" onClick={onFeedback}
              style={{ marginTop: d.body || d.sections.length ? 0 : 14, height: 40, padding: '0 14px', borderRadius: 10, border: `1px solid ${hair}`, background: dark ? '#1c1c21' : '#fff', color: ink, fontFamily: FONT, fontSize: 14, fontWeight: 600, cursor: 'pointer' }}>
              Give feedback on this
            </button>
          ) : null}
        </div>
        {d.type === 'event' ? (
          <div style={{ display: 'flex', gap: 8, padding: '10px 18px calc(12px + env(safe-area-inset-bottom, 0px))', borderTop: `1px solid ${hair}` }}>
            {stepBtn(d.prev, '‹ Previous scene', 'shared-sheet-prev')}
            {stepBtn(d.next, 'Next scene ›', 'shared-sheet-next')}
          </div>
        ) : <div style={{ height: 'env(safe-area-inset-bottom, 0px)' }} />}
      </div>
    </div>
  );
}

export default SharedCardSheet;
