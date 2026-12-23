// freeform-script.tsx — the freeform workflow's SCRIPT surface.
//
// This is THE screenwriting editor — the same ScriptEditor composition the
// outline workflow uses (paginated pages, screenplay toolbar, line types,
// slugline/character/transition autofill, AI rail), lifted wholesale. Only
// the host shell differs: a slim freeform bar (back to board, save state)
// instead of the outline page's beat sidebar, and region-scoped persistence
// into the graph instead of one S3 blob.
//
// Scene binding rides the editor's OWN mechanism: paragraphs tagged with
// data-scene-id (the same attribute the outline's scene machinery keys off).
// Each outlined scene's FIRST paragraph carries its Event vid; everything
// after it (until the next tagged paragraph) belongs to that scene, across
// page splits. Unwritten scenes render as a slugline-typed paragraph with the
// outline title — the script skeleton, editable in place, writable in any
// order. Saves walk all page editors, group paragraphs by scene id, and save
// only regions whose HTML changed (3s idle debounce + Ctrl+S/toolbar + tab
// hide). Extraction wiring is a later increment (design doc build step 4).

import { hoistTitlePage } from '../../lib/titlePageHoist';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { ScopedCardHead, ScopedCast, ScopedStickies, dotGrid, cardPaper, sceneBlue } from '../../components/Freeform/corkboard/scopedBand';
import { fetchAuthSession } from 'aws-amplify/auth';
import type { Editor } from '@tiptap/react';
import { Extension } from '@tiptap/core';
import { DOMSerializer } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import ScriptEditor from '../../components/Scripts/ScriptEditor';
import { CoworkBar } from '../../components/widgets/CoworkBar';
import { fdxCoworkWroteSince, rebaseFdxCardToScript, setFdxScriptPending, type FdxScriptHolder } from '../../lib/fdxSync';
import {
  carveVerdict, createScriptSaveTracker, openScriptPage, releaseAfterFinalSave, stateAfterLoad, stateAfterSave,
} from '../../lib/scriptCoworkSave';
import type { ScriptSaveState } from '../../lib/scriptCoworkSave';
import {
  listProjectEntities,
  listBraindumps,
  listSceneTexts,
  saveSceneText,
  enqueueSceneExtraction,
  enqueueExtractionJob,
  requestScreenplayNotes,
  requestDraftNotes,
  groundDraftNotes,
  listProjectNotes,
  setNoteState,
  noteDiscuss,
  getNoteThread,
  type NoteThreadTurn,
  type ScreenplayNote,
  createCard,
  ackSceneCleared,
  deleteCard,
  tagEventPrecedes,
  untagEventPrecedes,
  placeStagedCard,
  tagSequenceContains,
  updateCardNarrativeStatus,
  updateCardDescription,
  updateCardName,
  listStagedQuestions,
  type ProjectEntity,
  type ListProjectEntitiesResponse,
  type NarrativeStatus,
} from '../../lib/freeformApi';
import { takeScriptPrefetch } from '../../lib/scriptPrefetch';
import { playPageWipe } from '../../lib/pageWipe';
import { CorkboardLoading } from '../../components/Freeform/corkboard/shell';
import { toldOrderEvents } from '../../components/Freeform/corkboard/connectors';
import { SandboxCoach, markSandboxTourSeen, type CoachStep } from '../../components/Freeform/corkboard/sandboxTour';
import { ArcSheet, CharacterSheet, EventSheet, LocationSheet, RelationshipSheet, SequenceSheet } from '../../components/Freeform/corkboard/sheets';
import { THEME_STORE_KEY, ThemeCtx, storedTheme } from '../../components/Freeform/corkboard/theme';
import { loadStoredGraph, saveStoredGraph } from '../../lib/localGraphStore';
import { scriptTextToHtml, isTypedLayout } from '../../lib/screenplayParse';
import type { ExportBlock } from '../../lib/screenplayExport';
import { acquireStorySession, queueEditGlobal, pulseExtractionGlobal } from '../../lib/storySession';
import InternIcon from '../../components/Freeform/InternIcon';
import { PlacementGrid, type GridPick } from '../../components/Freeform/corkboard/placementGrid';
import { HoverTip } from '../../components/Freeform/corkboard/tooltip';
import '../../components/Scripts/scripts.css';
import '../../components/Scripts/filmassistant-screenplay.css';

// ---- Imported plain script text → screenplay-typed TipTap HTML --------------
// The per-line regex heuristic is RETIRED (it called caps intros in action
// character cues, shredded hard-wrapped paragraphs, and had no dialogue state
// at all). Classification lives in lib/screenplayParse.ts: an indent-aware
// Fountain-style state machine over the canonical (indent-encoded) text.
const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Focus mode's fold: one duration and curve for every piece that moves.
const FOCUS_MS = 320;
const FOCUS_EASE = 'cubic-bezier(0.32,0.72,0,1)';
// Popups that own Esc while open; focus mode's Esc waits for them to close.
const FOCUS_ESC_POPUPS = '.slugline-dropdown, .character-dropdown, .transition-dropdown, [data-ff-popup]';

export function importedTextToHtml(text: string, opts: { typed?: boolean } = {}): string {
  return scriptTextToHtml(text, opts.typed ? { typed: true } : {});
}

// Freeform-only paragraph attribute: the outline title as a PLACEHOLDER hint
// on an unwritten scene's empty anchor paragraph. Rendered by CSS ::before,
// vanishes on typing — never document content, never saved, never exported.
const SceneSkeletonAttrs = Extension.create({
  name: 'sceneSkeletonAttrs',
  addGlobalAttributes() {
    return [
      {
        types: ['paragraph'],
        attributes: {
          'data-scene-placeholder': {
            default: null,
            parseHTML: (el: HTMLElement) => el.getAttribute('data-scene-placeholder'),
            renderHTML: (attrs: Record<string, any>) =>
              attrs['data-scene-placeholder']
                ? { 'data-scene-placeholder': attrs['data-scene-placeholder'] }
                : {},
          },
        },
      },
    ];
  },
});

// ---- Block identity for the LEDGER (design doc §2a, build step 4b) ---------
// Every paragraph carries a data-block-id minted once and persisted in the
// saved HTML. Content hashes keyed by these ids form the per-scene ledger:
// the change-detection substrate for the open tail and the diff-listener.
// Freeform-only: rides extraExtensions, so the outline workflow's editors
// never register the attribute and its documents are untouched.
const mintBlockId = () =>
  `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const BlockIdAttrs = Extension.create({
  name: 'blockIdAttrs',
  addGlobalAttributes() {
    return [
      {
        types: ['paragraph'],
        attributes: {
          'data-block-id': {
            default: null,
            parseHTML: (el: HTMLElement) => el.getAttribute('data-block-id'),
            renderHTML: (attrs: Record<string, any>) =>
              attrs['data-block-id'] ? { 'data-block-id': attrs['data-block-id'] } : {},
          },
        },
      },
    ];
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('ffBlockIds'),
        // Mint ids for paragraphs missing one; re-mint duplicates (splitBlock
        // copies attrs to both halves — first occurrence keeps the id, so a
        // mid-paragraph Enter keeps identity on the text above the caret).
        appendTransaction: (trs, _oldState, state) => {
          if (!trs.some((tr) => tr.docChanged)) return null;
          const seen = new Set<string>();
          let tr: ReturnType<typeof state.tr.setNodeMarkup> | null = null;
          state.doc.descendants((node: any, pos: number) => {
            if (node.type?.name !== 'paragraph') return true;
            const id = node.attrs?.['data-block-id'];
            if (!id || seen.has(String(id))) {
              tr = (tr ?? state.tr).setNodeMarkup(pos, undefined, {
                ...node.attrs,
                'data-block-id': mintBlockId(),
              });
            } else {
              seen.add(String(id));
            }
            return false; // paragraphs are top-level; nothing to descend into
          });
          return tr;
        },
      }),
    ];
  },
});

// Stable extension array (module scope) so PaginatedEditor's page editors
// don't re-init on every host render.
const EXTRA_EXTENSIONS = [SceneSkeletonAttrs, BlockIdAttrs];

// Ledger block: { b: block id ('' until minted), h: content hash, l: length }.
// Array order is document order within the region.
type LedgerBlock = { b: string; h: string; l: number };

const normText = (s: string) => s.replace(/\s+/g, ' ').trim();
const strHash = (s: string): string => {
  let h = 0;
  for (let i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
  return String(h);
};
const ledgerBlockOf = (node: any): LedgerBlock => {
  const text = String(node.textContent ?? '');
  return {
    b: String(node.attrs?.['data-block-id'] ?? ''),
    h: strHash(normText(text)),
    l: text.length,
  };
};

// Carve slicing (§2a; live bug 2026-07-07): minted scenes must persist the
// writer's ACTUAL formatted blocks as their SceneText. Reloading through
// importedTextToHtml rederives line types by heuristic (manual character/
// dialogue assignments flatten to action) and silently drops span-less
// text. Blocks k..n-1 (after the continuation) map onto the generation's
// spans via the same arithmetic the backend used (prose = block texts
// joined '\n\n', so block j starts at sum(len)+2j); a block no span claims
// goes to the nearest preceding scene, never dropped.
function assignBlocksToScenes(
  texts: string[],
  htmls: string[],
  k: number,
  spans: Array<{ id: string; start: number; end: number }>,
): Map<string, string> {
  const out = new Map<string, string>();
  if (spans.length === 0) return out;
  const startOf = (j: number) => texts.slice(0, j).reduce((acc, t) => acc + t.length, 0) + 2 * j;
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  let cur: string | null = null;
  for (let j = k; j < texts.length; j++) {
    const s0 = startOf(j);
    const hit = ordered.find((s) => s0 >= s.start && s0 < s.end);
    if (hit) cur = hit.id;
    else if (!cur) cur = ordered[0].id;
    out.set(cur, (out.get(cur) ?? '') + htmls[j]);
  }
  return out;
}

// Span parsing off an entity's src_* properties; invalid/absent spans drop.
function validSpansOf(events: Array<{ id: string; src_start?: any; src_end?: any }>) {
  return events
    .map((e) => ({
      id: e.id,
      start: parseInt(String(e.src_start ?? ''), 10),
      end: parseInt(String(e.src_end ?? ''), 10),
    }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start);
}

/** Ensure a scene's FIRST paragraph carries its Event vid (the region tag). */
function tagFirstParagraph(html: string, eventId: string): string {
  if (!html.startsWith('<p')) return html;
  const firstTagEnd = html.indexOf('>');
  if (firstTagEnd === -1) return html;
  const firstTag = html.slice(0, firstTagEnd);
  if (firstTag.includes('data-scene-id')) {
    // Re-stamp: the region's identity is positional, first tag wins.
    return html.replace(/^(<p[^>]*?)\sdata-scene-id="[^"]*"/, `$1 data-scene-id="${escapeHtml(eventId)}"`);
  }
  return `<p data-scene-id="${escapeHtml(eventId)}"${html.slice(2)}`;
}

// ---- Left navigator model: the outline in shell form ------------------------
type NavScene = { eventId: string; scNo: number; title: string };
type NavSection = { seqId: string | null; title: string; color: string; scenes: NavScene[] };
// A sequence that exists on the board with NO scenes yet. The navigator used
// to build sections by walking the SPINE, so an empty sequence never appeared
// and had no writing surface at all: every surface (scratch tail, a scene's
// pages, "+ New scene", mid-document paste) is anchored RELATIVE to an
// existing scene, so an empty container was unreachable. These render as
// sections with a hover-revealed "+ Scene" (Ben, 2026-09-08).
// Navigator dot semantics (Ben, 2026-07-16): green = written and extraction
// current; grey = needs extraction (edited past the floor since the last
// extraction, extraction in flight, or imported/never-extracted); hollow =
// unwritten; red = cleared, keep-or-trash undecided. 'imported' merged into
// grey — there is no separate blue state.
type SceneStatus = 'written' | 'stale' | 'unwritten' | 'cleared';

const NAV_OPEN_KEY = 'ff-script-nav-open';
const NAV_WIDTH_KEY = 'ff-script-nav-width';
// First-run tour for the SCRIPT surface (navigator, pages, peer Read, Notes/
// Review). Per-browser, like the wow's ff-wow-seen; marked seen at LAUNCH so a
// broken anchor can never loop the tour on every visit.
const SCRIPT_TOUR_KEY = 'ff-script-tour-seen';
const NAV_W_MIN = 200;
const NAV_W_MAX = 520;

// Build stamp, logged at mount. Bump when editing this file. A long-lived
// tab with a dead HMR socket silently runs stale code (2026-07-08: a stale
// tab re-ran every already-fixed bug in one session — retire loop, missing
// verdict, double-run); this makes "which code is this tab running" a
// one-glance check in the console.
const FF_SCRIPT_BUILD = '2026-07-28a';

// Peer-note tier colors + the pin color rule (intent gap = orange). Module
// scope so both the in-canvas markers and the fixed hover card share them.
const NOTE_TIER_COLORS: Record<string, string> = {
  structure: '#60a5fa', // blue
  character: '#f472b6', // pink (was gold; gold read too close to the intent-gap orange)
  scene: '#34d399',     // green
  dialogue: '#a78bfa',  // purple
  concept: '#d4af37',   // gold (rarely rendered; folds into the Structure pass)
};
// A beat the writer has not colored is the board's beat purple (Ben,
// 2026-11-18: the outline still showed the old sequence green and name).
const BEAT_PURPLE = '#5b21b6';
const SHOW_AUTOMERGE = false;
const BEAT_PURPLE_DARK = '#a78bfa';
const PEER_BLUE = '#54bfdb'; // the peer persona color (matches the board's InternIcon glasses)
// Light-mode ink for the same persona (tokens.PEER_BLUE_INK — keep in sync): the
// bright blue is 2.1:1 on the cream stage; this clears 4.5:1 on white and on the cream note panel.
const PEER_BLUE_INK = '#0e7490';
// Note chrome color = the TIER (a stable identity). Intent-gap is a STATE shown
// separately (a mark / an accent), never by recoloring the whole note — that was
// making every gap note orange and erasing tier identity.
const noteColor = (n: { tier: string }) => (NOTE_TIER_COLORS[n.tier] ?? '#8a8a93');
/** Blend two #rrggbb colors: t of b into a. */
const mixHex = (a: string, b: string, t: number): string => {
  const p = (h: string) => { const m = /^#?([0-9a-f]{6})$/i.exec(h); const n = m ? parseInt(m[1], 16) : 0x8a8a93; return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
  const x = p(a), y = p(b);
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('')}`;
};
// Latest §5 progression entry (the peer read a rewrite: moved, still open).
// Only ever surface the LATEST line in compact surfaces; the full trajectory
// lives on the vertex for the future Discuss thread.
const latestProgressNote = (n: { progress_log?: string }): string | null => {
  try {
    const log = JSON.parse(n.progress_log || '[]');
    const last = log[log.length - 1];
    return last?.note ? String(last.note) : null;
  } catch { return null; }
};

// The writer-facing revision PASSES (Jack Epps Jr's Pass Method, simple 4,
// structure-first, dialogue last). The schema's 5 tiers fold in: concept rides
// the Structure pass (both are big-picture). Order IS the law (§4b).
const PASS_DEFS: Array<{ key: string; label: string; tiers: string[]; blurb: string }> = [
  { key: 'structure', label: 'Structure', tiers: ['concept', 'structure'], blurb: 'The scene\'s shape: does it turn, does it earn its place, is the premise sound.' },
  { key: 'character', label: 'Character', tiers: ['character'], blurb: 'Want, agency, voice, arc: is the person on the page doing what the story needs.' },
  { key: 'scene', label: 'Scene', tiers: ['scene'], blurb: 'Scene craft: staging, focus, economy, where the reading experience bumps.' },
  { key: 'dialogue', label: 'Dialogue', tiers: ['dialogue'], blurb: 'Line level: on-the-nose, subtext, differentiation. Last, so you polish what survives.' },
];
const TIER_TO_PASS: Record<string, number> = { concept: 0, structure: 0, character: 1, scene: 2, dialogue: 3 };

// Notes-surface design tokens (Hallmark redesign 2026-07-21). Three type roles:
// SANS for chrome/labels/buttons, SERIF for the peer's VOICE (the diagnosis —
// read like a colleague's written note), MONO for the script line it quotes.
const NOTE_FONT_SANS = "system-ui, -apple-system, 'Segoe UI', sans-serif";
const NOTE_FONT_SERIF = "'Iowan Old Style', 'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif";
const NOTE_FONT_MONO = "'SF Mono', ui-monospace, 'Menlo', Menlo, monospace";
// Per-theme surface colors so the three panels read as one calm system.
const noteSurface = (dark: boolean) => ({
  panel: dark ? '#0d0d0f' : '#fbf8f1',
  raise: dark ? '#151518' : '#ffffff',
  hair: dark ? '#1e1e23' : '#ece4d4',
  hairSoft: dark ? '#161619' : '#f0e8d8',
  voice: dark ? '#e7e7ec' : '#26262a',   // the diagnosis prose
  ink: dark ? '#ececef' : '#161618',     // headings
  quiet: dark ? '#9195a0' : '#736b5e',   // secondary (labels, quoted line)
  faint: dark ? '#63636d' : '#9a9082',   // tertiary / metadata
  quoteBg: dark ? '#121215' : '#f4eee2',
});

// SCENE-BOUNDARY GUARD (FIL-529 prevention). A scene's identity lives on its
// head paragraph's data-scene-id; ProseMirror's default Backspace-at-start
// merges that paragraph into the previous one and DESTROYS the tag — the
// "whole scene reads as deleted" / boundary-migration family. The guard:
//   - Backspace at the start of a tagged paragraph: if the paragraph above is
//     an empty line, delete THAT line (the writer's actual intent: pull the
//     scene up); if it has content, block the merge outright — two scenes
//     never fuse through a keystroke.
//   - Forward-Delete at the end of the paragraph above a tagged head: same
//     rule mirrored.
// Mid-scene editing is untouched (only head paragraphs carry tags).
const sceneBoundaryGuard = () => new Plugin({
  key: new PluginKey('ffSceneBoundaryGuard'),
  props: {
    handleKeyDown(view, event) {
      if (event.key !== 'Backspace' && event.key !== 'Delete') return false;
      const { state } = view;
      const sel = state.selection;
      if (!sel.empty) return false;
      const $pos = sel.$from;
      if ($pos.depth !== 1) return false; // screenplay paragraphs are top-level
      const doc = $pos.node(0);
      const idx = $pos.index(0);
      if (event.key === 'Backspace') {
        if ($pos.parentOffset !== 0) return false;
        if (!$pos.parent.attrs?.['data-scene-id']) return false;
        const before = idx > 0 ? doc.maybeChild(idx - 1) : null;
        if (before && before.isTextblock && before.textContent.trim() === '') {
          const beforeStart = $pos.before(1) - before.nodeSize;
          view.dispatch(state.tr.delete(beforeStart, beforeStart + before.nodeSize).scrollIntoView());
        }
        return true; // handled either way: the scene head survives
      }
      // Forward Delete: at the end of the paragraph directly above a tagged head.
      if ($pos.parentOffset !== $pos.parent.content.size) return false;
      const after = doc.maybeChild(idx + 1);
      if (!after?.attrs?.['data-scene-id']) return false;
      const cur = $pos.parent;
      if (cur.isTextblock && cur.textContent.trim() === '') {
        const curStart = $pos.before(1);
        view.dispatch(state.tr.delete(curStart, curStart + cur.nodeSize).scrollIntoView());
      }
      return true;
    },
  },
});
const boundaryGuardedEditors = new WeakSet<object>();

// Merge idempotency: a continuation may reach the merge point twice (a
// stale tab re-persisting old scratch, a reload racing a carve). If the
// text already lives in ANY bound scene, the merge is a no-op.
const textAlreadyBound = (contHtml: string, boundHtmls: Iterable<string>) => {
  const t = normText(contHtml.replace(/<[^>]+>/g, ' '));
  if (!t) return true;
  for (const h of boundHtmls) {
    if (h && normText(h.replace(/<[^>]+>/g, ' ')).includes(t)) return true;
  }
  return false;
};

// Region tags must never travel inside a region's BODY: appended scratch
// blocks carry the __scratch__ tag on their first paragraph, and a tag
// embedded mid-scene splits a phantom region on every load (observed live
// 2026-07-08). Strip before any merge; loads re-tag first paragraphs.
const stripSceneTags = (html: string) => html.replace(/\sdata-scene-id="[^"]*"/g, '');

// FIL-520 helpers — block identity from an html region string. `ids` and
// `hashes` feed the settled snapshot (settled = id OR content-hash match, so
// a remount that re-mints block ids cannot unsettle unchanged text);
// `keys` (id|hash pairs) feed the scratch-restore dedupe (only an EXACT
// captured twin — same id AND same content — is a double-capture artifact;
// hash-only matching would delete a writer's legitimately repeated lines,
// which screenplays are full of).
const blockKeysOf = (html: string): { ids: Set<string>; hashes: Set<string>; keys: Set<string> } => {
  const ids = new Set<string>();
  const hashes = new Set<string>();
  const keys = new Set<string>();
  if (!html) return { ids, hashes, keys };
  try {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return { ids, hashes, keys };
    for (const el of Array.from(root.children)) {
      const id = el.getAttribute('data-block-id') ?? '';
      const t = normText(String(el.textContent ?? ''));
      if (id) ids.add(id);
      if (t) hashes.add(strHash(t));
      if (id && t) keys.add(`${id}|${strHash(t)}`);
    }
  } catch { /* malformed html: no identity, callers degrade gracefully */ }
  return { ids, hashes, keys };
};

// Ordered ledger from a region's html (carve saves: the blocks were just
// extracted, so the save stamps them as the extracted snapshot too and the
// scene reads current instead of never-extracted grey).
const ledgerFromHtml = (html: string): Array<{ b: string; h: string; l: number }> => {
  const out: Array<{ b: string; h: string; l: number }> = [];
  try {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return out;
    for (const el of Array.from(root.children)) {
      const t = String(el.textContent ?? '');
      out.push({ b: el.getAttribute('data-block-id') ?? '', h: strHash(normText(t)), l: t.length });
    }
  } catch { /* malformed html: no ledger, staleness errs fresh */ }
  return out;
};

// Rebuild an html region keeping only blocks the predicate accepts.
const filterHtmlBlocks = (html: string, keep: (id: string, text: string) => boolean): string => {
  try {
    const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return html;
    let out = '';
    for (const el of Array.from(root.children)) {
      if (keep(el.getAttribute('data-block-id') ?? '', String(el.textContent ?? ''))) out += el.outerHTML;
    }
    return out;
  } catch {
    return html;
  }
};

/** EMBEDDED (Ben, 2026-10-08): the sandbox mounts this page inside the
 *  scene's own card, which morphs into the editor; no route change, no
 *  wipe. `sceneId` scopes the document the way ?scene= does; `onClose`
 *  replaces the back link; `onOpenCard` is the door from a cast card in
 *  the left margin back to the board. */
export default function FreeformScript({ embedded }: { embedded?: { sceneId: string; onClose: () => void; onOpenCard?: (id: string) => void; theme?: 'dark' | 'light' } } = {}) {
  const { storyId } = useParams<{ storyId: string }>();
  const routerNavigate = useNavigate();
  // FIL-641 (anchor section 9): `?scene=<id>` scopes this same editor to ONE
  // parked scene. The document holds that scene's pages and nothing else;
  // its saves and reads go through the per-scene paths unchanged. Without
  // the scope, parked scenes stay out of the document (their pages are off
  // the master until they are placed).
  const [searchParams] = useSearchParams();
  const scopeSceneId = embedded?.sceneId ?? searchParams.get('scene');
  const scoped = !!scopeSceneId;
  // ONE SCENE, ITS OWN PAGES (Ben, 2026-10-13: a scene's draft showed the
  // text typed into another scene's). The story's open tail (__scratch__) is
  // the master script's: a scoped editor never restores it, never routes
  // what is typed to it, never saves or carves it. Everything typed here is
  // this scene's. Read through a ref by the walker (stable per mount: the
  // sandbox keys the editor by scene).
  const scopeRef = useRef<string | null>(scopeSceneId);
  const [auth, setAuth] = useState<{ userId: string; token: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [initialContent, setInitialContent] = useState<string | null>(null);
  const [sceneCount, setSceneCount] = useState(0);
  const [characters, setCharacters] = useState<any[]>([]);
  // One light/dark choice across the board and the script (Ben, 2026-11-14):
  // the writer's stored theme (ff-theme), and the toggle here stores it too.
  const [theme, setTheme] = useState<'dark' | 'light'>(embedded?.theme ?? storedTheme());
  const tone = (c: string) => (c === BEAT_PURPLE && theme === 'dark' ? BEAT_PURPLE_DARK : c);
  // Embedded in a sandbox card, the pages follow the board's mode (Ben,
  // 2026-10-08: the editor colour in sync with light or dark on the board).
  useEffect(() => { if (embedded?.theme) setTheme(embedded.theme); }, [embedded?.theme]);
  // FOCUS MODE (the toolbar arrows; Philip 2026-09-22 found the old
  // fullscreen button did nothing visible): a script-only view. The bar, the
  // outline rail, the formatting toolbar and the margin notes fold away and
  // one collapse button stays in the corner; Esc comes back.
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Chrome is clipped while folded AND while it unfolds, so nothing paints
  // over the page mid-animation; released when the unfold transition ends.
  const [chromeClipped, setChromeClipped] = useState(false);
  useEffect(() => { if (isFullscreen) setChromeClipped(true); }, [isFullscreen]);
  useEffect(() => {
    if (!isFullscreen) return;
    // Capture phase on window, ahead of the editor: ProseMirror claims EVERY
    // Esc while it has focus (preventDefault in its key capture), so waiting
    // for an unhandled Esc never fired. An open popup keeps its Esc (the
    // slugline / cue / transition suggestions, the format palette); otherwise
    // Esc leaves the script-only view.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector(FOCUS_ESC_POPUPS)) return;
      setIsFullscreen(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isFullscreen]);
  const [saveState, setSaveState] = useState<ScriptSaveState>('idle');
  // The save state as of the last render, for callbacks that run outside one
  // (the cowork reload gate, the carve's hold on the cowork engine).
  const saveStateRef = useRef(saveState);
  saveStateRef.current = saveState;
  // Background-work indicator: TRUE while a scratch generation is in flight
  // (real signal, guard-tracked) or within the optimistic window after a
  // scene-extraction enqueue (that lane has no completion signal in this
  // view yet — WS wiring is step 9). Drives the Sync button's spinner.
  const [bgBusy, setBgBusy] = useState(false);
  const pendingScenesRef = useRef(0);
  const trackSceneExtraction = useCallback(() => {
    pendingScenesRef.current++;
    window.setTimeout(() => { pendingScenesRef.current = Math.max(0, pendingScenesRef.current - 1); }, 30000);
  }, []);
  // Bumped when the scratch carve completes: reloads data + remounts the
  // editor so unbound text rebuilds as bound scene regions.
  const [reloadTick, setReloadTick] = useState(0);

  // Left navigator: sequences as sections, scenes as rows.
  const [navSections, setNavSections] = useState<NavSection[]>([]);
  const [statusById, setStatusById] = useState<Map<string, SceneStatus>>(new Map());
  const statusByIdRef = useRef(statusById);
  statusByIdRef.current = statusById;
  // Saved scenes the SERVER says are behind their pages at load (ledger diff,
  // stale === true). The session baseline can't see edits made in an earlier
  // session (e.g. while sync was paused by usage limits, FIL-663/FIL-636),
  // so Sync board re-extracts these explicitly. Imported spans that were
  // never saved as pages are NOT in here: the import already built them.
  const serverStaleRef = useRef<Set<string>>(new Set());
  const [activeSceneId, setActiveSceneId] = useState<string | null>(null);
  const navOpenRef = useRef<boolean>(true);
  const [navOpen, setNavOpen] = useState<boolean>(() => {
    try { return localStorage.getItem(NAV_OPEN_KEY) !== '0'; } catch { return true; }
  });
  // Navigator UX: resizable rail width (persisted), hover reveal (rows grow
  // to their full title), and the proxy-card / full-card click semantics.
  const [navWidth, setNavWidth] = useState<number>(() => {
    try {
      const v = parseInt(localStorage.getItem(NAV_WIDTH_KEY) ?? '', 10);
      return Number.isFinite(v) ? Math.min(NAV_W_MAX, Math.max(NAV_W_MIN, v)) : 248;
    } catch { return 248; }
  });
  const [hoverSceneId, setHoverSceneId] = useState<string | null>(null);
  const [hoverSeqIdx, setHoverSeqIdx] = useState<number | null>(null);
  // Leaving a sequence is DELAYED; entering is immediate. A scene row grows on
  // hover (full title plus the Read button), so the row you just left shrinks
  // and the whole section jumps up under a pointer that has not moved. Chrome
  // re-evaluates hover after that layout change and fires mouseleave on the
  // section before the next row's mouseenter arrives, which read as the
  // sequence collapsing the moment you aimed at the scene below (Ben,
  // 2026-09-08). The grace window lets the real enter land first.
  // Which sequence's CARD is up. Separate from hoverSeqIdx, which marks the
  // section the pointer is in and unfurls every header inside it: the card is
  // header-only, so hovering a scene row hands the slot to that scene's card.
  const [seqCardIdx, setSeqCardIdx] = useState<number | null>(null);
  const [seqCardTop, setSeqCardTop] = useState(0);
  const seqCardTimer = useRef<number | null>(null);
  const openSeqCard = useCallback((si: number, top?: number) => {
    // The naming form owns the slot while it is open.
    if (pendingSceneRef.current) return;
    if (seqCardTimer.current) { window.clearTimeout(seqCardTimer.current); seqCardTimer.current = null; }
    // The sequence card and the scene card share one slot beside the rail.
    if (typeof top === 'number') { setProxyCard(null); setSeqCardTop(top); }
    setSeqCardIdx(si);
  }, []);
  const closeSeqCard = useCallback((si: number) => {
    if (seqCardTimer.current) window.clearTimeout(seqCardTimer.current);
    seqCardTimer.current = window.setTimeout(() => {
      seqCardTimer.current = null;
      setSeqCardIdx((c) => (c === si ? null : c));
    }, 140);
  }, []);
  const seqLeaveTimer = useRef<number | null>(null);
  const enterSeq = useCallback((si: number) => {
    if (seqLeaveTimer.current) { window.clearTimeout(seqLeaveTimer.current); seqLeaveTimer.current = null; }
    setHoverSeqIdx(si);
  }, []);
  const leaveSeq = useCallback((si: number) => {
    if (seqLeaveTimer.current) window.clearTimeout(seqLeaveTimer.current);
    seqLeaveTimer.current = window.setTimeout(() => {
      seqLeaveTimer.current = null;
      setHoverSeqIdx((c) => (c === si ? null : c));
    }, 140);
  }, []);
  useEffect(() => () => {
    if (seqLeaveTimer.current) window.clearTimeout(seqLeaveTimer.current);
    if (seqCardTimer.current) window.clearTimeout(seqCardTimer.current);
  }, []);
  // Second click on the active scene opens this (summary + cast + door to
  // the full card). { eventId, top } — top anchors the popover to the row.
  const [proxyCard, setProxyCard] = useState<{ eventId: string; top: number } | null>(null);
  // The corkboard's level-3 sheet, mounted here (same overlay, same data
  // shape — fed from graphData instead of the board's live state).
  const [fullCardId, setFullCardId] = useState<string | null>(null);
  // Step 8 (FIL-528) — the screenplay peer's notes. The DISPLAY is document-wide
  // (Pins): every open note across the draft pins to its line across the whole
  // scroll. Generation is still per-scene (Mode A): "Read this scene" runs the
  // peer on the active scene and merges the fresh notes into the project set.
  const [notesOpen, setNotesOpen] = useState<boolean>(true); // pins layer visible (hover-only)
  const [allNotes, setAllNotes] = useState<ScreenplayNote[]>([]); // document-wide, open notes
  const [notesBusy, setNotesBusy] = useState<boolean>(false);
  const [notesError, setNotesError] = useState<string>('');
  // The empty/error status toast is dismissible; a fresh read or arriving notes
  // re-arms it (reset alongside the actions that would show a new message).
  const [statusToastDismissed, setStatusToastDismissed] = useState(false);
  const [notesLoaded, setNotesLoaded] = useState<boolean>(false);
  const [readingScene, setReadingScene] = useState<string | null>(null); // scene id being (re)read
  // Peer discoverability (Marko 2026-08-23): the toolbar chip's scope menu +
  // the one-shot margin invitation on a board with no peer history.
  const [peerMenuOpen, setPeerMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [inviteDismissed, setInviteDismissed] = useState<boolean>(() => {
    try { return localStorage.getItem(`ff-peer-invite-${storyId}`) === '1'; } catch { return true; }
  });
  const [inviteGeom, setInviteGeom] = useState<{ top: number; x: number; w: number; eventId: string } | null>(null);
  // ---- First-run walk of the SCRIPT surface, on the board's own guide. The
  // Read button is hover-reveal, so its step force-shows it on the target row.
  const [scriptCoach, setScriptCoach] = useState<CoachStep[] | null>(null);
  const [tourReadSceneId, setTourReadSceneId] = useState<string | null>(null);
  const scriptTourFiredRef = useRef(false);
  useEffect(() => {
    if (loading || scriptTourFiredRef.current) return;
    try { if (localStorage.getItem(SCRIPT_TOUR_KEY) === 'true') return; } catch { /* ignore */ }
    scriptTourFiredRef.current = true;
    // Let the pages mount before spotlighting them; the engine's own retry
    // (25 x 120ms) covers slower targets after that.
    const t = window.setTimeout(() => {
      try { localStorage.setItem(SCRIPT_TOUR_KEY, 'true'); } catch { /* ignore */ }
      const q = (sel: string) => document.querySelector(sel);
      // The Read beat targets the first WRITTEN scene (its button is live);
      // falls back to the first row, where the button shows disabled with the
      // "write it first" hint. No scenes at all = skip the beat.
      const rows = navSections.flatMap((s) => s.scenes);
      const readTarget =
        rows.find((sc) => { const st = statusById.get(sc.eventId); return st === 'written' || st === 'stale'; })
        ?? rows[0];
      // ONE GUIDE, BOTH PAGES (Ben, 2026-11-18: "the script and board tour are
      // not connected, and in visual styles"). This walk now runs on the
      // board's own guide (SandboxCoach): the same card, ring and dim, Next
      // and Back, and "End the tour". It picks up where the board's walk
      // points at Script, and its last step hands back to the board.
      const steps: CoachStep[] = [
        {
          id: 'script-nav', target: () => q('[data-tour="script-nav"]'), prepare: () => { setNavOpen(true); setTourReadSceneId(null); },
          title: 'Your outline, beside your pages',
          body: 'Every scene from your board is a row here, in story order, grouped by beat. The dots show what is written, what changed since it was last read, and what is still empty. Click a row to write into that scene.',
        },
        {
          id: 'script-page', target: () => q('.ff-script-host .paginated-page-sheet'), prepare: () => setTourReadSceneId(null),
          title: 'Just write',
          body: 'Write into a scene you picked from the outline and it belongs to that scene. Keep writing past the last scene and new scenes are carved out of your pages and placed on the board.',
        },
        {
          id: 'script-new-scene', target: () => q('[data-tour="script-new-scene"]'), prepare: () => setTourReadSceneId(null),
          title: 'Or name a new scene first',
          body: 'A new scene makes a card, lets you place it on the board, and opens here for you to write. Inside an empty beat, + Scene does the same without the placing.',
        },
        ...(readTarget
          ? [{
              id: 'script-read', target: () => q(`[data-tour="script-scene-${readTarget.eventId}"]`), prepare: () => setTourReadSceneId(readTarget.eventId),
              title: 'The Peer reads pages',
              body: 'Hover a written scene and choose Read on its card: the Peer measures your pages against what the scene is meant to do. The Peer menu up top reads a whole beat or the whole draft.',
            } as CoachStep]
          : []),
        {
          id: 'script-notes', target: () => q('[data-tour="script-peer-seg"]'), prepare: () => setTourReadSceneId(null),
          title: 'Notes pin to your lines',
          body: 'Each note sits in the margin beside the line it is about; hover a pin to read it. Review gathers them into a docket you clear pass by pass, and a note clears itself when your rewrite answers it.',
        },
        {
          id: 'script-sync', target: () => q('[data-tour="script-sync"]'),
          title: 'Your pages reach the board on their own',
          body: 'What you write works itself into the outline as you pause. Sync board does it at once.',
        },
        {
          id: 'script-board', target: () => q('[data-tour="script-board"]'),
          title: 'The board and the pages are one story',
          body: 'Board takes you back. Whatever you wrote here is on its cards when you get there.',
          actions: [{ label: 'Start writing', primary: true, run: () => { setTourReadSceneId(null); setScriptCoach(null); } }],
        },
      ];
      setScriptCoach(steps);
    }, 700);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, navSections, statusById]);
  // Pins live INSIDE the editor's scroll container (.paginated-canvas) as
  // absolute children in CONTENT coordinates, so the browser scrolls them in
  // lockstep with the pages (no JS-per-frame, no shake). Each note is a marker
  // in the page's right margin; the note pops on hover. Geometry recomputes only
  // on content reflow / resize, never on scroll.
  const [canvasEl, setCanvasEl] = useState<HTMLElement | null>(null);
  type PinHL = { left: number; top: number; width: number; height: number };
  type PinG = { markerTop: number; markerX: number; cardX: number; lineTop: number; cardTop: number; found: boolean; hl: PinHL | null };
  const [pinGeom, setPinGeom] = useState<Map<string, PinG>>(new Map());
  const [focusNoteId, setFocusNoteId] = useState<string | null>(null); // brief highlight after jump
  const [hoverNoteId, setHoverNoteId] = useState<string | null>(null); // marker/card hover
  const hoverCloseRef = useRef<number | null>(null); // grace timer so moving marker->card doesn't close it
  const pinSigRef = useRef<string>(''); // last laid-out geometry signature (skip no-op re-renders)
  // PASSES review session. Reads allNotes; sorts by severity (altitude passes)
  // or by scene (spine order).
  const [reviewOpen, setReviewOpen] = useState<boolean>(false);
  // Review commandeers the layout: opening it closes the outline nav and the
  // editor recenters in the remaining space; closing restores the nav to
  // whatever the writer had. Ref (not state): it's a memo of their setting.
  const navBeforeReviewRef = useRef<boolean | null>(null);
  const [reviewSort, setReviewSort] = useState<'severity' | 'scene'>('severity');
  const [passIdx, setPassIdx] = useState<number>(0);
  // The DOCKET (Review v2): one row open at a time; rows the writer settles
  // this session STRIKE THROUGH and stay in place — the pass becomes its own
  // record (who cleared what). Session-scoped: a reload re-reads open notes
  // only, so the struck rows fall away; the durable state is on the vertex.
  const [openNoteId, setOpenNoteId] = useState<string | null>(null);
  const [settledLog, setSettledLog] = useState<Array<{ note: ScreenplayNote; state: 'resolved' | 'dismissed' }>>([]);
  // DISCUSS (§6): the review panel transforms into the note's chat. One
  // persistent thread per note; the peer opens with the note itself.
  const [discussNote, setDiscussNote] = useState<ScreenplayNote | null>(null);
  const [discussTurns, setDiscussTurns] = useState<NoteThreadTurn[]>([]);
  const [discussBusy, setDiscussBusy] = useState<boolean>(false);
  const [discussLoading, setDiscussLoading] = useState<boolean>(false);
  const [discussInput, setDiscussInput] = useState<string>('');
  const [discussError, setDiscussError] = useState<string>('');
  const discussScrollRef = useRef<HTMLDivElement | null>(null);
  // §5 VISIBILITY: scenes whose open notes are being re-judged server-side
  // (an extraction we fired is in flight + the judge runs at its tail). The
  // docket/pins show a "rereading" state until the note set changes or 100s.
  const [reviewingScenes, setReviewingScenes] = useState<Map<string, { at: number; sig: string }>>(new Map());
  const allNotesRef = useRef<ScreenplayNote[]>([]);
  // AUTO-RESOLVED records (§5 re-eval): notes the writer's REWRITE cleared,
  // server-side. Rendered struck in the docket with the peer's mark, distinct
  // from hand-addressed. Recent-window only; reopenable.
  const [autoLog, setAutoLog] = useState<ScreenplayNote[]>([]);
  // Full graph payload for the proxy/full cards. Seeded at load, refreshed
  // when a card opens (one read; freshness matters there, not for rows).
  const [graphData, setGraphData] = useState<ListProjectEntitiesResponse | null>(null);
  const emptyResponseIds = useMemo(() => new Set<string>(), []);
  const refreshGraph = useCallback(async () => {
    const a = authRef.current;
    if (!a || !storyId) return;
    try {
      const fresh = await listProjectEntities({ projectId: storyId }, a.token);
      setGraphData(fresh);
      void saveStoredGraph(storyId, { payload: fresh }); // FIL-518: keep the shelf warm
    } catch { /* best-effort */ }
  }, [storyId]);
  // Proxy card on HOVER (intent-delayed): the full card flashes beside the
  // rail while the pointer rests on a row; a grace timer bridges row -> card.
  // Click no longer opens it (click = jump), per 2026-07-24.
  const proxyOpenTimerRef = useRef<number | null>(null);
  const proxyCloseTimerRef = useRef<number | null>(null);
  const [proxyLeaving, setProxyLeaving] = useState(false);
  const proxyCardRef = useRef<typeof proxyCard>(null);
  useEffect(() => { proxyCardRef.current = proxyCard; }, [proxyCard]);
  const openProxyHover = useCallback((eventId: string, top: number) => {
    if (proxyCloseTimerRef.current) { window.clearTimeout(proxyCloseTimerRef.current); proxyCloseTimerRef.current = null; }
    if (proxyOpenTimerRef.current) window.clearTimeout(proxyOpenTimerRef.current);
    // Already showing a card: switching rows re-targets fast and the card
    // GLIDES to the new row (top transitions); fresh opens keep the longer
    // hover-intent delay.
    const delay = proxyCardRef.current ? 110 : 350;
    proxyOpenTimerRef.current = window.setTimeout(() => {
      proxyOpenTimerRef.current = null;
      setProxyLeaving(false);
      setProxyCard({ eventId, top });
      void refreshGraph();
    }, delay);
  }, [refreshGraph]);
  const scheduleProxyClose = useCallback(() => {
    if (proxyOpenTimerRef.current) { window.clearTimeout(proxyOpenTimerRef.current); proxyOpenTimerRef.current = null; }
    if (proxyCloseTimerRef.current) window.clearTimeout(proxyCloseTimerRef.current);
    // Two-phase close: grace (can still re-enter), then a short leave
    // animation before unmount.
    proxyCloseTimerRef.current = window.setTimeout(() => {
      setProxyLeaving(true);
      proxyCloseTimerRef.current = window.setTimeout(() => {
        setProxyCard(null);
        setProxyLeaving(false);
        proxyCloseTimerRef.current = null;
      }, 150);
    }, 200);
  }, []);
  const cancelProxyClose = useCallback(() => {
    if (proxyCloseTimerRef.current) { window.clearTimeout(proxyCloseTimerRef.current); proxyCloseTimerRef.current = null; }
    setProxyLeaving(false);
  }, []);

  // FIL-518 stage 3: hold the story session while the script view is
  // mounted — the session's WebSocket outlives board↔script switches, so a
  // graph_delta landing while the writer is HERE still reaches the local
  // copy and the shelf (FIL-524), and the writer-edit queue has auth.
  useEffect(() => {
    const a = auth;
    if (!storyId || !a) return;
    const session = acquireStorySession(storyId, { userId: a.userId, token: a.token });
    return () => session.release();
  }, [storyId, auth]);

  // Local-first card edit from the script surface: applies to graphData
  // instantly, queues the durable push (persisted, retried), never refetches
  // on the spot — the belt re-trues later.
  const queuedCardEdit = useCallback((cardId: string, field: 'working_name' | 'description', value: string) => {
    if (!storyId) return;
    queueEditGlobal(storyId, { cardId, field, value });
    setGraphData((cur) => {
      if (!cur) return cur;
      return {
        ...cur,
        entities: cur.entities.map((e: any) => {
          if (e.id !== cardId) return e;
          if (field === 'working_name') {
            return { ...e, working_name: value, working_title: e.working_title !== undefined ? value : e.working_title };
          }
          return { ...e, description: value, summary: e.summary !== undefined ? value : e.summary };
        }),
      };
    });
  }, [storyId]);

  const startNavResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = navWidth;
    const onMove = (ev: MouseEvent) => {
      setNavWidth(Math.min(NAV_W_MAX, Math.max(NAV_W_MIN, startW + (ev.clientX - startX))));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      setNavWidth((w) => { try { localStorage.setItem(NAV_WIDTH_KEY, String(w)); } catch { /* ignore */ } return w; });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, [navWidth]);
  useEffect(() => { navOpenRef.current = navOpen; }, [navOpen]);

  useEffect(() => {
    if (reviewOpen) {
      navBeforeReviewRef.current = navOpenRef.current;
      setNavOpen(false);
    } else if (navBeforeReviewRef.current != null) {
      setNavOpen(navBeforeReviewRef.current);
      navBeforeReviewRef.current = null;
    }
  }, [reviewOpen]);

  const toggleNav = useCallback(() => {
    setNavOpen((v) => {
      try { localStorage.setItem(NAV_OPEN_KEY, v ? '0' : '1'); } catch { /* ignore */ }
      return !v;
    });
  }, []);

  // Manual-only preference (design doc §3): all AUTO extraction triggers off,
  // per story. Sync + highlight-extract stay; the peer's stale-gate keeps
  // correctness just-in-time, which is what makes this mode safe. Saves are
  // unaffected — text always persists.
  const manualOnlyKey = `ff-manual-extract-${storyId ?? ''}`;
  const [manualOnly, setManualOnly] = useState<boolean>(() => {
    try { return localStorage.getItem(`ff-manual-extract-${storyId ?? ''}`) === '1'; } catch { return false; }
  });
  const manualOnlyRef = useRef(manualOnly);
  manualOnlyRef.current = manualOnly;
  const toggleManualOnly = useCallback(() => {
    setManualOnly((v) => {
      try { localStorage.setItem(manualOnlyKey, v ? '0' : '1'); } catch { /* ignore */ }
      return !v;
    });
  }, [manualOnlyKey]);

  // JUST WRITE (Ben, 2026-09-11). Script extraction only: with this on, the
  // questions a carve raises are answered at persist time the way the pages
  // would answer them (re-telling replaces, a confident same-beat call merges,
  // a tentative one keeps), and the board lists what was applied when the
  // writer returns, each with its reverse. Placement never needed an answer
  // here: the document order is the placement. Prose braindumps on the board
  // are untouched. Per story, in this browser, like auto-sync.
  const justWriteKey = `ff-just-write-${storyId ?? ''}`;
  const [justWrite, setJustWrite] = useState<boolean>(() => {
    // ON by default (Ben, 2026-09-12): off is the opt-out.
    try { return localStorage.getItem(`ff-just-write-${storyId ?? ''}`) !== '0'; } catch { return true; }
  });
  const justWriteRef = useRef(justWrite);
  justWriteRef.current = justWrite;
  const toggleJustWrite = useCallback(() => {
    setJustWrite((v) => {
      try { localStorage.setItem(justWriteKey, v ? '0' : '1'); } catch { /* ignore */ }
      return !v;
    });
  }, [justWriteKey]);

  // QUESTIONS WAITING ON THE BOARD. The script page has no listener for
  // extraction outcomes, so the count is fetched: on mount, when the tab
  // regains focus, and on a slow tick while the page is open (a carve lands
  // about a minute after the writer stops typing). The count is a door: it
  // sends the writer to the board's panel, where questions are answered.
  const [pendingQuestions, setPendingQuestions] = useState(0);
  useEffect(() => {
    if (!auth || !storyId) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await listStagedQuestions({ projectId: storyId }, auth.token);
        // Only what the board asks (2026-11-17): "same scene or new scene".
        // The rest update the card by default on the merged board, so a row
        // of another kind left from before is not a question to send the
        // writer after.
        if (!cancelled) setPendingQuestions((res.questions ?? []).filter((q) => q.status === 'pending' && (q.question_type === 'merge_suggestion' || q.question_type === 'compare')).length);
      } catch { /* keep the last count */ }
    };
    void tick();
    const onFocus = () => { void tick(); };
    window.addEventListener('focus', onFocus);
    const iv = window.setInterval(() => { if (document.visibilityState === 'visible') void tick(); }, 30000);
    return () => { cancelled = true; window.removeEventListener('focus', onFocus); window.clearInterval(iv); };
  }, [auth, storyId]);

  // eventId → last persisted region HTML (dirty-check baseline).
  const baselineRef = useRef<Map<string, string>>(new Map());
  // Spine order + titles — drives anchor INSERTION position for scenes that
  // aren't in the document yet (unwritten scenes render nowhere until chosen).
  const spineOrderRef = useRef<string[]>([]);
  const titleByIdRef = useRef<Map<string, string>>(new Map());
  // Graph edges kept for the "+ New scene" splice + sequence membership.
  const precedesRef = useRef<Array<{ from: string; to: string }>>([]);
  const seqOfEventRef = useRef<Map<string, string>>(new Map());
  const getAllHTMLRef = useRef<(() => string) | null>(null);
  const getAllEditorsRef = useRef<(() => Editor[]) | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  // Save freeze for the carve window: a queued debounced save walking the
  // PRE-reload document re-persists stale scratch right after the carve
  // clears it (observed live 2026-07-07: scratch left holding the carved
  // generation's text, re-carving on every load). Set when a carve starts
  // persisting; lifted by the load effect after the remount. 'flush' = the
  // pages are frozen and what was typed is being saved (the document is still
  // the truth, so leaving may save it); 'write' = the carve's own writes;
  // 'reload' = the rebuild after it is loading (the replaced document is still
  // mounted for a frame, and its last good walk is the old one).
  const carvingRef = useRef<false | 'flush' | 'write' | 'reload'>(false);
  // The header says so while the carve has the pages frozen.
  const [placing, setPlacing] = useState(false);
  // The cowork engine wrote pages of this story since the document was built
  // (see the ff-fdx-synced listener next to scheduleSave); every load clears it.
  const coworkWrotePagesRef = useRef(false);
  // Edits vs saves, and when each region's baseline was read or saved (see
  // lib/scriptCoworkSave): a save never reports 'saved' over text typed while
  // it ran, and a region saved over a cowork write tells the engine.
  const saveTrackerRef = useRef(createScriptSaveTracker());
  // A cowork dialog (Review & send, Backups, Undo) is open in the CoworkBar:
  // the page does not rebuild under it (the dialog lives in the bar).
  const coworkDialogOpenRef = useRef(false);
  const authRef = useRef<typeof auth>(null);
  authRef.current = auth;

  // ---- Load: entities + braindump prose + saved scene texts → one document.
  useEffect(() => {
    if (!storyId) { setError('No storyId in URL'); setLoading(false); return; }
    console.info('[freeform-script] build', FF_SCRIPT_BUILD);
    // A carve just rewrote the server's pages: nothing may save from the document
    // it replaced (a tab hidden during this load put the carved scratch back)
    // until the fresh one is in place, below.
    if (carvingRef.current) { carvingRef.current = 'reload'; lastGoodWalkRef.current = null; }
    setPlacing(false);
    coworkWrotePagesRef.current = false; // fresh document: built from the server's pages
    saveTrackerRef.current.loaded(Date.now()); // every region's baseline is read from now on
    // The editor must remount ONLY with fresh parts: the reloadTick key
    // change remounts it instantly, and without this gate the new instance
    // seeds from the PREVIOUS load's initialContent (PaginatedEditor ignores
    // later prop changes once page 1 has content) — the carve looked like it
    // erased the newest scene until a full board round-trip (live bug
    // 2026-07-09, the "dropped continuation").
    setInitialContent(null);
    setLoading(true);
    let cancelled = false;
    (async () => {
      try {
        // FIL-518 stage 2a — hydrate the graph copy from the local shelf so
        // proxy/full cards work instantly; the fetch below replaces it. The
        // DOCUMENT still builds from fresh reads (scene texts + braindumps
        // are not shelved), so this only pre-warms the graph surface.
        void loadStoredGraph(storyId).then((stored) => {
          if (stored && !cancelled) {
            setGraphData((cur) => cur ?? stored.payload);
          }
        });

        const session = await fetchAuthSession();
        const token = session.tokens?.idToken?.toString() ?? '';
        const userId = String(session.tokens?.idToken?.payload?.['cognito:username'] ?? '');
        if (!userId || !token) throw new Error('Not authenticated');
        if (cancelled) return;
        setAuth({ userId, token });

        // The board's Script button prefetches this trio on pointerenter
        // (scriptPrefetch): take the in-flight bundle when it's fresh, else
        // fetch here — all three CONCURRENTLY (they used to run serially
        // behind the entities retry loop, ~2x the warm wall-clock).
        let entities: Awaited<ReturnType<typeof listProjectEntities>>;
        let bds: { projectId: string; braindumps: any[] };
        let stexts: { projectId: string; sceneTexts: Array<{ eventId: string; html: string; updatedAt: string; stale?: boolean }> };
        const warmed = takeScriptPrefetch(storyId);
        let warmBundle = warmed ? await warmed.catch(() => null) : null;
        // The cowork engine wrote a scene's pages AFTER the warm read (a Final
        // Draft save landed between the hover and the click): this page would
        // show the old text, and nothing rebuilds it (the engine's ff-fdx-synced
        // fired before this page listened), so a carve extending that scene
        // waited for ever. Read again instead.
        if (warmBundle?.entities?.entities?.some((e: ProjectEntity) => e.type === 'event' && fdxCoworkWroteSince(storyId, e.id, warmBundle!.readAt))) {
          warmBundle = null;
        }
        // When this document's regions were read (set below, only if this load
        // is still the current one: a cancelled warm load dated them back).
        let readAt: number | null = null;
        if (warmBundle) {
          ({ entities, bds, stexts } = warmBundle);
          // The warm bundle was read up to 15 s before this mount: every
          // region's baseline dates from that read, so a cowork write in
          // between counts as after it (lib/scriptCoworkSave) and saving that
          // region turns into a conflict, never a silent replace.
          readAt = Math.min(Date.now(), warmBundle.readAt);
        } else {
          const RETRY_DELAYS = [1800, 4000];
          const entitiesWithRetry = (async () => {
            for (let attempt = 0; ; attempt++) {
              try {
                return await listProjectEntities({ projectId: storyId }, token);
              } catch (e) {
                if (attempt >= RETRY_DELAYS.length) throw e;
                await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
              }
            }
          })();
          [entities, bds, stexts] = await Promise.all([
            entitiesWithRetry,
            listBraindumps({ projectId: storyId }, token).catch(() => ({ projectId: storyId, braindumps: [] })),
            listSceneTexts({ projectId: storyId }, token).catch(() => ({ projectId: storyId, sceneTexts: [] })),
          ]);
        }
        if (cancelled || !entities) return;
        if (readAt !== null) saveTrackerRef.current.loaded(readAt);
        // Parked scenes are not in the script; a scoped editor holds only
        // its one scene (characters and the rest stay for autofill).
        entities = {
          ...entities,
          entities: entities.entities.filter((e: ProjectEntity) => scopeSceneId
            ? ((e.type !== 'event' && e.type !== 'sequence') || e.id === scopeSceneId)
            : (e as any).state !== 'parked'),
        };
        setGraphData(entities); // proxy/full cards read this; refreshed on open
        void saveStoredGraph(storyId, { payload: entities }); // FIL-518: keep the shelf warm

        const proseByBraindump = new Map(bds.braindumps.map((b) => [b.braindumpId, b.prose]));
        const savedByEvent = new Map(
          stexts.sceneTexts.filter((s) => s.eventId !== '__scratch__').map((s) => [s.eventId, s.html]),
        );
        // Per-scene staleness from the bulk read (ledger diff, server truth).
        // undefined (legacy rows without ledgers) errs fresh, matching the
        // backend verdict's fail direction.
        const staleByEvent = new Map(
          stexts.sceneTexts.filter((s) => s.eventId !== '__scratch__').map((s) => [s.eventId, s.stale === true]),
        );
        let scratchHtml = scopeSceneId ? '' : (stexts.sceneTexts.find((s) => s.eventId === '__scratch__')?.html ?? '');

        // ---- Scratch reconciliation (refresh-proof) ----
        // Seed the extracted-hash set from the STORED scratch braindump prose:
        // the server is the diff-recognition truth, so unchanged text never
        // re-extracts across sessions. Then: if the current scratch matches a
        // generation whose scenes landed, the carve completes right here
        // (scratch clears, regions render bound). Generations that do NOT
        // match the current scratch retire at load (Trash) so stale mints
        // never haunt the board.
        const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
        const htmlToText = (h: string) => norm(h.replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ''));
        const scratchBds = bds.braindumps.filter((b) => b.braindumpId.startsWith('scratch_'));
        const seedHashes = new Set<string>();
        for (const b of scratchBds) {
          let hs = 0;
          const nb = norm(b.prose);
          for (let i = 0; i < nb.length; i++) { hs = ((hs << 5) - hs + nb.charCodeAt(i)) | 0; }
          seedHashes.add(String(hs));
        }
        extractedScratchHashesRef.current = seedHashes;
        const retiredIds = new Set<string>();
        if (scratchHtml) {
          const scratchNorm = htmlToText(scratchHtml);
          const ents = entities;
          const mintedBy = (bdId: string) =>
            ents.entities.filter(
              (e: ProjectEntity) => e.type === 'event' && !e.deleted_at && String(e.src_braindump ?? '') === bdId,
            );
          const carved = scratchBds.find(
            (b) => norm(b.prose) === scratchNorm && (mintedBy(b.braindumpId).length > 0 || (b.continuationBlocks ?? 0) > 0),
          );
          if (carved) {
            // Carve completes at load: scenes render bound; scratch clears.
            // A continuation stamp (§2c) appends the generation's opening
            // blocks to the scene it extends before the scratch clears.
            const k = carved.continuationBlocks ?? 0;
            const contScene = carved.continuationScene ?? '';
            if (k > 0 && contScene) {
              const holder = document.createElement('div');
              holder.innerHTML = scratchHtml;
              const contHtml = stripSceneTags(Array.from(holder.children)
                .filter((el) => (el.textContent ?? '').trim() !== '')
                .slice(0, k)
                .map((el) => el.outerHTML)
                .join(''));
              const target = ents.entities.find(
                (e: ProjectEntity) => e.type === 'event' && !e.deleted_at && (e.working_title ?? '') === contScene,
              );
              if (target && contHtml && !textAlreadyBound(contHtml, savedByEvent.values())) {
                const merged = (savedByEvent.get(target.id) ?? '') + contHtml;
                savedByEvent.set(target.id, merged);
                saveSceneText({ projectId: storyId, eventId: target.id, html: merged }, token).catch(() => {});
              }
            }
            // Minted scenes get their real formatted blocks too (same fix as
            // the in-session carve): slice the stored scratch html by the
            // generation's spans. Strict text match guards the arithmetic;
            // on mismatch the span render remains the fallback.
            const mintedHere = mintedBy(carved.braindumpId);
            if (mintedHere.length) {
              const holder2 = document.createElement('div');
              holder2.innerHTML = scratchHtml;
              const els = Array.from(holder2.children).filter((el) => (el.textContent ?? '').trim() !== '');
              const texts2 = els.map((el) => String(el.textContent ?? ''));
              if (texts2.join('\n\n') === carved.prose) {
                const htmlByScene = assignBlocksToScenes(
                  texts2,
                  els.map((el) => el.outerHTML),
                  k,
                  validSpansOf(mintedHere),
                );
                for (const [evId, html] of htmlByScene) {
                  if (savedByEvent.has(evId)) continue; // writer's saved pages win
                  savedByEvent.set(evId, html);
                  saveSceneText(
                    { projectId: storyId, eventId: evId, html, ledger: ledgerFromHtml(html), stampExtracted: true },
                    token,
                  ).catch(() => {});
                }
              }
            }
            scratchHtml = '';
            saveSceneText({ projectId: storyId, eventId: '__scratch__', html: '' }, token).catch(() => {});
            // The generation is SETTLED: a persisted in-flight marker for it
            // must not restore below (a restored ghost's prefix check read
            // "settled" as "edited" and retired freshly carved scenes —
            // live bug 2026-07-08, deleted_at exactly one poll tick after
            // mint).
            try {
              const raw = localStorage.getItem(`ff-scratch-inflight-${storyId}`);
              if (raw && JSON.parse(raw)?.braindumpId === carved.braindumpId) {
                localStorage.removeItem(`ff-scratch-inflight-${storyId}`);
              }
            } catch { /* ignore */ }
          }
          // KEEP-BIAS (Ben's law, 2026-07-08): the pipeline NEVER deletes
          // cards. Only the writer's hand (Trash) or the writer's text
          // (step 5 contribution replacement) retires anything. The old
          // stale-generation retire loop lived here and misfired four
          // separate ways in two days; a wrongly kept card is one click of
          // clutter, a wrongly deleted scene is the writer's work vanishing.
          // Suspected-stale mints are kept and logged, never touched.
          for (const b of scratchBds) {
            if (carved && b.braindumpId === carved.braindumpId) continue;
            if (norm(b.prose) === scratchNorm && carved) continue;
            const strays = mintedBy(b.braindumpId).filter(
              (ev: ProjectEntity) => !savedByEvent.has(ev.id) && String((ev as any).has_script_text ?? '') !== '1',
            );
            if (strays.length) {
              console.warn('[freeform-script] possible stale-generation mints (kept, keep-bias)', {
                braindumpId: b.braindumpId, cards: strays.map((e: ProjectEntity) => e.id),
              });
            }
          }
        }

        // The autofill roster comes from the GRAPH's cast.
        setCharacters(
          entities.entities
            .filter((e: ProjectEntity) => e.type === 'character' && !e.deleted_at)
            .map((e: ProjectEntity) => ({ id: e.id, name: e.working_name ?? '' }))
            .filter((c: any) => c.name),
        );

        const events = entities.entities.filter(
          (e: ProjectEntity) => e.type === 'event' && !e.deleted_at && e.narrative_status !== 'backstory' && !retiredIds.has(e.id),
        );
        // Same told order as the board's spine + SC numbers (orderSpineUnits),
        // so the navigator can never disagree with the outline it mirrors.
        const spine = toldOrderEvents(
          entities.entities.filter((e: ProjectEntity) => !e.deleted_at && !retiredIds.has(e.id)
            && !(e.type === 'event' && e.narrative_status === 'backstory')),
          entities.edges?.precedes ?? [],
          entities.edges?.contains ?? [],
          (entities.edges as any)?.sequence_precedes ?? [],
          (entities.edges as any)?.cross_precedes ?? [],
        ).filter((e: ProjectEntity) => events.some((x: ProjectEntity) => x.id === e.id));

        // ---- Left navigator: sequences group their member scenes (one section
        // per sequence at its first occurrence in the spine, same semantics as
        // the board's grid view); loose runs are headerless sections.
        // Deleted beats are not sections (2026-11-14: a deleted beat lingered
        // in the outline as an empty "+ Scene" slot).
        const seqById = new Map(
          entities.entities.filter((e: ProjectEntity) => e.type === 'sequence' && !e.deleted_at && !retiredIds.has(e.id)).map((e: ProjectEntity) => [e.id, e]),
        );
        const seqOfEvent = new Map<string, string>();
        for (const c of entities.edges?.contains ?? []) if (seqById.has(c.from)) seqOfEvent.set(c.to, c.from);
        const sections: NavSection[] = [];
        const sectionBySeq = new Map<string, NavSection>();
        const statuses = new Map<string, SceneStatus>();
        spine.forEach((ev, i) => {
          const row: NavScene = { eventId: ev.id, scNo: i + 1, title: ev.working_title ?? 'Untitled scene' };
          const sid = seqOfEvent.get(ev.id) ?? null;
          if (sid) {
            const existing = sectionBySeq.get(sid);
            if (existing) { existing.scenes.push(row); }
            else {
              const seqEnt = seqById.get(sid);
              const sec: NavSection = {
                seqId: sid,
                title: seqEnt?.working_title ?? seqEnt?.working_name ?? 'Sequence',
                color: ((seqEnt?.color ?? '') as string).trim() || BEAT_PURPLE,
                scenes: [row],
              };
              sectionBySeq.set(sid, sec);
              sections.push(sec);
            }
          } else {
            const last = sections[sections.length - 1];
            if (last && last.seqId === null) last.scenes.push(row);
            else sections.push({ seqId: null, title: '', color: '', scenes: [row] });
          }
          statuses.set(
            ev.id,
            savedByEvent.has(ev.id)
              ? (staleByEvent.get(ev.id) ? 'stale' : 'written')
              // Cleared = the writer emptied this scene's pages and has not
              // yet decided keep-vs-trash (red dot, FIL-520 round 4). A
              // "keep" acknowledgment settles it back to plain unwritten —
              // and beats the imported-span fallback (no content = no blue).
              : ev.script_text_cleared_at
              ? ((ev as any).cleared_acknowledged_at ? 'unwritten' : 'cleared')
              : ev.src_start !== undefined && ev.src_start !== ''
              ? 'stale' // imported spans, never saved/extracted as pages: grey
              : 'unwritten',
          );
        });
        // EMPTY SEQUENCES (2026-09-08). The walk above only emits a section
        // where a scene occurs, so sequences with no scenes vanish. Insert
        // them at their own rank in the sequence chain, which is where the
        // writer sees them on the board.
        {
          const seqPre = ((entities.edges as any)?.sequence_precedes ?? []) as { from: string; to: string }[];
          const nextOf = new Map(seqPre.map((e) => [e.from, e.to]));
          const heads = new Set(seqById.keys());
          for (const e of seqPre) heads.delete(e.to);
          const rank = new Map<string, number>();
          let r = 0;
          for (const head of heads) {
            let cur: string | undefined = head;
            const seen = new Set<string>();
            while (cur && !seen.has(cur)) { seen.add(cur); rank.set(cur, r++); cur = nextOf.get(cur); }
          }
          // Unchained sequences sort last rather than being dropped.
          for (const id of seqById.keys()) if (!rank.has(id)) rank.set(id, r++);
          const present = new Set(sections.map((x) => x.seqId).filter(Boolean) as string[]);
          const empties = [...seqById.keys()].filter((id) => !present.has(id));
          for (const id of empties) {
            const ent = seqById.get(id);
            const sec: NavSection = {
              seqId: id,
              title: (ent?.working_title ?? ent?.working_name ?? 'Sequence') as string,
              color: (((ent?.color ?? '') as string).trim() || BEAT_PURPLE),
              scenes: [],
            };
            const myRank = rank.get(id) ?? Number.MAX_SAFE_INTEGER;
            const at = sections.findIndex((x) => x.seqId && (rank.get(x.seqId) ?? -1) > myRank);
            if (at < 0) sections.push(sec); else sections.splice(at, 0, sec);
          }
        }
        // CROSS-CHAIN (2026-09-08). A scene can be chained straight to a
        // SEQUENCE node rather than to another scene: placing a card after an
        // empty sequence writes Sequence -> Event, which the blob buckets as
        // cross_precedes. The walk above only reads the EVENT spine, so such a
        // scene sorted by whichever scene happened to precede it and the empty
        // sequence fell to the tail, so the board and the rail disagreed about
        // the same placement (Ben, 2026-09-08). Honour the cross edges here.
        {
          const cross = ((entities.edges as any)?.cross_precedes ?? []) as { from: string; to: string }[];
          const idxOfSeq = (id: string) => sections.findIndex((x) => x.seqId === id);
          const idxOfEventSec = (id: string) => sections.findIndex((x) => x.scenes.some((sc) => sc.eventId === id));
          const move = (from: number, to: number) => {
            if (from < 0 || to < 0 || from === to) return;
            const [x] = sections.splice(from, 1);
            sections.splice(from < to ? to - 1 : to, 0, x);
          };
          for (const e of cross) {
            if (seqById.has(e.from)) {
              // Sequence -> Event: that scene's section follows the sequence.
              // Only a LOOSE section moves; a scene that belongs to another
              // sequence is positioned by its own container, not by this edge.
              const si = idxOfSeq(e.from);
              const ei = idxOfEventSec(e.to);
              if (si >= 0 && ei >= 0 && sections[ei].seqId === null) move(ei, si + 1);
            } else if (seqById.has(e.to)) {
              // Event -> Sequence: the sequence follows that scene's section.
              move(idxOfSeq(e.to), idxOfEventSec(e.from) + 1);
            }
          }
        }
        setNavSections(sections);
        setStatusById(statuses);
        serverStaleRef.current = new Set(
          [...staleByEvent].filter(([id, stale]) => stale && savedByEvent.has(id)).map(([id]) => id),
        );

        const baseline = new Map<string, string>();
        const parts: string[] = [];
        spine.forEach((ev) => {
          const title = ev.working_title ?? 'Untitled scene';
          let regionHtml = '';
          let persisted = '';
          const saved = savedByEvent.get(ev.id);
          if (saved) {
            regionHtml = tagFirstParagraph(saved, ev.id);
            persisted = regionHtml;
          } else if (ev.script_text_cleared_at) {
            // The writer deliberately deleted this scene's pages (FIL-520):
            // a clear must not read as "never written" — skipping the span
            // fallback is what keeps the deleted text from rehydrating out
            // of the stored braindump prose. Writing pages again lifts the
            // stamp server-side.
          } else if (ev.src_braindump && ev.src_start !== undefined && ev.src_start !== '') {
            const prose = proseByBraindump.get(String(ev.src_braindump)) ?? '';
            const start = parseInt(String(ev.src_start), 10);
            const end = parseInt(String(ev.src_end), 10);
            if (prose && Number.isFinite(start) && Number.isFinite(end) && end > start) {
              // An FDX / Fade In import's prose is in the typed layout: read
              // its columns as the stated types, as the server sweep does.
              const converted = importedTextToHtml(prose.slice(start, Math.min(end, prose.length)), { typed: isTypedLayout(prose) });
              if (converted) {
                regionHtml = tagFirstParagraph(converted, ev.id);
                persisted = ''; // imported content is dirty against '' → first save persists it
              }
            }
          }
          // Unwritten scenes do NOT render in the document — a field of empty
          // anchor lines makes every stray click a false "chosen region" and
          // silently misbinds typed pages. The document holds only pages that
          // exist; starting an unwritten scene is an explicit act (panel click
          // → anchor inserted at spine position → caret placed).
          baseline.set(ev.id, persisted);
          if (regionHtml) parts.push(regionHtml);
        });

        // The title page is always first (FIL-749). It is stored at the head
        // of whichever scene was first when it was written, so a reorder
        // carries it mid-script; lift it back to the head of the document.
        // The two regions then differ from their baselines, so the next save
        // stores the title page with the new first scene.
        parts.splice(0, parts.length, ...hoistTitlePage(parts));

        // Settled snapshot for the OPEN TAIL (§2b, FIL-520 round 4): EVERY
        // rendered scene's blocks as loaded, keyed by scene. Content hashes
        // ride each entry so settled identity survives block-id churn. The
        // walker computes the tail dynamically from these, so a mid-session
        // whole-scene deletion retreats the tail instead of orphaning it.
        const byRegion = new Map<string, { ids: Set<string>; hashes: Set<string>; count: number }>();
        for (const ev of spine) {
          const p = parts.find((x) => x.includes(`data-scene-id="${ev.id}"`));
          if (!p) continue;
          const k = blockKeysOf(p);
          byRegion.set(ev.id, { ids: k.ids, hashes: k.hashes, count: (p.match(/<p\b/g) ?? []).length });
        }
        settledRef.current = { byRegion };
        walkTailRef.current = null;

        // Persisted scratch restores at the document BOTTOM, below every
        // region, carrying the '__scratch__' tag so the walker keeps it
        // unbound (it is the open tail awaiting its carve). With no regions
        // it is simply the whole document, as before.
        // FIL-520 dedupe: the double-capture class left scratch holding
        // COPIES of blocks that are bound in scenes (same block id, same
        // content). An exact twin is never writer content — drop it before
        // restore, and persist the cleaned scratch so a later writer
        // deletion in the scene cannot resurrect the copy. Hash-only
        // matches are kept (repeated lines are normal screenplay text).
        if (scratchHtml) {
          const boundKeys = new Set<string>();
          for (const p of parts) for (const k of blockKeysOf(p).keys) boundKeys.add(k);
          const cleaned = filterHtmlBlocks(scratchHtml, (id, text) => {
            const t = normText(text);
            if (!t) return false; // blank blocks carry nothing
            return !(id && boundKeys.has(`${id}|${strHash(t)}`));
          });
          if (cleaned !== scratchHtml) {
            console.warn('[freeform-script] scratch restore dropped double-capture twins (FIL-520)', {
              beforeChars: scratchHtml.length, afterChars: cleaned.length,
            });
            // Clean the stored buffer too ('' clears it server-side).
            void saveSceneText({ projectId: storyId, eventId: SCRATCH, html: cleaned }, token).catch(() => {});
          }
          if (cleaned) parts.push(tagFirstParagraph(cleaned, SCRATCH));
          scratchBaselineRef.current = cleaned;
        } else {
          scratchBaselineRef.current = scratchHtml;
        }

        baselineRef.current = baseline;
        carvingRef.current = false; // fresh document: saves resume
        spineOrderRef.current = spine.map((ev) => ev.id);
        titleByIdRef.current = new Map(spine.map((ev) => [ev.id, ev.working_title ?? 'Untitled scene']));
        precedesRef.current = [...(entities.edges?.precedes ?? [])];
        seqOfEventRef.current = seqOfEvent;
        // Reset per-document state (reloads remount the editor: the carve
        // rebuild and any future reloadTick bump).
        attachedRef.current = null;
        extractBaselineRef.current = new Map();
        for (const [, timer] of graceTimersRef.current) window.clearTimeout(timer);
        graceTimersRef.current.clear();
        // Restore a persisted in-flight generation (remount amnesia minted
        // sibling pairs): the guard survives the round trip and carve
        // polling resumes. Stale markers (>10 min) drop.
        try {
          const raw = scopeSceneId ? null : localStorage.getItem(`ff-scratch-inflight-${storyId}`);
          if (raw && !scratchEnqueuedRef.current) {
            const m = JSON.parse(raw);
            // A marker whose generation already LANDED is settled business:
            // the reconciliation above had its chance; restoring a ghost
            // here is what produced the settled-read-as-edited retire.
            const landed = m?.braindumpId && bds.braindumps.some((x) => x.braindumpId === m.braindumpId);
            if (landed) {
              localStorage.removeItem(`ff-scratch-inflight-${storyId}`);
            } else if (m?.braindumpId && Date.now() - (m.at ?? 0) < 10 * 60 * 1000) {
              scratchEnqueuedRef.current = {
                hash: String(m.hash ?? ''),
                braindumpId: String(m.braindumpId),
                tailSceneId: m.tailSceneId ?? null,
                blocks: Array.isArray(m.blocks)
                  ? m.blocks.map((x: any) => ({ b: String(x.b ?? ''), h: String(x.h ?? ''), l: Number(x.l ?? 0), html: '', t: '' }))
                  : [],
              };
              window.setTimeout(() => { void pollCarveRef.current(); }, 4000);
            } else {
              localStorage.removeItem(`ff-scratch-inflight-${storyId}`);
            }
          }
        } catch { /* ignore */ }
        setSceneCount(spine.length);
        setInitialContent(parts.join('') || '<p data-line-type="scene"></p>');
        // The new document IS the server's: a 'dirty'/'error' left by the one
        // that was replaced (a carve kills its armed save) no longer means
        // anything here, and stuck it held every cowork write for this story.
        if (!cancelled) setSaveState((s) => stateAfterLoad(s, !!saveTimerRef.current));
      } catch (e: any) {
        if (!cancelled) setError(e?.message ?? 'Failed to load');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [storyId, reloadTick]);

  // ---- The document walker: ONE pass shared by saves, extraction texts and
  // the scratch/tail routing, so every consumer agrees on what is bound and
  // what is scratch. Paragraphs group by last-seen data-scene-id; the
  // '__scratch__' tag marks persisted scratch (which now lives BELOW the
  // bound regions); and the OPEN TAIL (design doc §2b) routes: in the LAST
  // scene present at load, blocks after its last SETTLED block are unsettled
  // tail — they belong to scratch, and the carve (not the region save)
  // decides whether they extend the scene or become new scenes. Settled =
  // present at load or bound by a carve; every carve remounts, so the
  // settled snapshot is per mount. A scene STARTED from the panel after load
  // is not the settled last scene, so typing into it binds normally (the
  // §0a chosen-region act).
  // Export (Philip, 2026-09-22: a writer must always be able to take the
  // script out). The whole document as the writer sees it, every editor in
  // order, typed by its line type; empty paragraphs (skeleton anchors) drop.
  const exportScript = useCallback(async (format: 'pdf' | 'fdx') => {
    setExportMenuOpen(false);
    const blocks: ExportBlock[] = [];
    for (const ed of getAllEditorsRef.current?.() ?? []) {
      ed.state.doc.forEach((node: any) => {
        const text = String(node.textContent ?? '').trim();
        if (text) blocks.push({ type: (node.attrs?.lineType ?? 'description') as ExportBlock['type'], text });
      });
    }
    if (!blocks.length) return;
    const title = blocks.find((b) => b.type === 'title')?.text ?? 'screenplay';
    const mod = await import('../../lib/screenplayExport');
    if (format === 'pdf') await mod.exportScreenplayPdf(blocks, title);
    else mod.exportScreenplayFdx(blocks, title);
  }, []);

  type WalkBlock = { regionId: string | null; blockId: string; html: string; text: string };
  const walkDocument = useCallback((): WalkBlock[] => {
    const editors = getAllEditorsRef.current?.() ?? [];
    const out: WalkBlock[] = [];
    let currentId: string | null = null;
    for (const ed of editors) {
      const serializer = DOMSerializer.fromSchema(ed.schema);
      ed.state.doc.forEach((node: any) => {
        const tag = node.attrs?.['data-scene-id'];
        if (tag) currentId = String(tag);
        const el = document.createElement('div');
        el.appendChild(serializer.serializeNode(node));
        out.push({
          regionId: currentId,
          blockId: String(node.attrs?.['data-block-id'] ?? ''),
          html: el.innerHTML,
          text: String(node.textContent ?? ''),
        });
      });
    }
    if (scopeRef.current) {
      const own = scopeRef.current;
      walkTailRef.current = own;
      slotCandidatesRef.current = [];
      return out.map((w) => ({ ...w, regionId: own }));
    }
    const byRegion = settledRef.current.byRegion;
    const settledIn = (regionId: string, w: WalkBlock): boolean => {
      const s = byRegion.get(regionId);
      if (!s) return false;
      if (s.ids.has(w.blockId)) return true;
      if (s.hashes.size === 0) return false;
      const t = normText(w.text);
      return t !== '' && s.hashes.has(strHash(t));
    };
    // Reroute strips the residue scene tag from the html: a whole-scene
    // deletion leaves an EMPTY paragraph that keeps data-scene-id (FIL-520
    // fourth report), and that tag must not ride into scratch or a minted
    // scene's persisted blocks (phantom-region kindling).
    const toScratch = (w: WalkBlock, i: number) => {
      out[i] = { ...w, regionId: SCRATCH, html: w.html.replace(/\sdata-scene-id="[^"]*"/g, '') };
    };
    // Dynamic tail (FIL-520 round 4): the tail scene is the LAST region in
    // document order that still holds at least one settled CONTENT-bearing
    // block AND has persisted pages (non-empty baseline). Deleting the last
    // scene retreats the tail to the scene above; a cleared or unwritten
    // region past the tail owns nothing — everything typed there routes to
    // scratch and the carve decides bind-vs-mint (edge 35 amended: the
    // writer's click and the residue tag are evidence, never obligations).
    const regionOrder: string[] = [];
    const seen = new Set<string>();
    for (const b of out) {
      if (b.regionId && b.regionId !== SCRATCH && !seen.has(b.regionId)) {
        seen.add(b.regionId);
        regionOrder.push(b.regionId);
      }
    }
    let tailRegion: string | null = null;
    for (const rid of regionOrder) {
      const base = baselineRef.current.get(rid) ?? '';
      if (base === '') continue; // cleared/unwritten: cannot own the tail
      const hasSettledContent = out.some(
        (b) => b.regionId === rid && settledIn(rid, b) && normText(b.text) !== '',
      );
      if (hasSettledContent) tailRegion = rid;
    }
    walkTailRef.current = tailRegion;
    // Slot-candidate tracking: an unwritten/cleared region whose blocks get
    // rerouted below, and which holds actual typed text, is a slot the
    // writer navigated into and wrote — the prepass hint's candidate.
    const slotIds = new Set<string>();
    if (tailRegion) {
      const tailIdx = regionOrder.indexOf(tailRegion);
      // 1. The tail region itself: blocks past its last settled content
      //    block route to scratch (the open tail; empty settled blocks never
      //    seal it, FIL-520 third report).
      const own = out.map((b, i) => ({ b, i })).filter((x) => x.b.regionId === tailRegion);
      const s = byRegion.get(tailRegion);
      let lastSettled = -1;
      if (s && (s.ids.size || s.hashes.size)) {
        for (let j = 0; j < own.length; j++) {
          if (settledIn(tailRegion, own[j].b) && normText(own[j].b.text) !== '') lastSettled = j;
        }
      } else if (s) {
        // Pre-ledger content (no block ids at load): positional fallback.
        lastSettled = Math.min(s.count, own.length) - 1;
      }
      for (let j = lastSettled + 1; j < own.length; j++) {
        if (settledIn(tailRegion, own[j].b)) continue; // settled block moved late — stays bound
        toScratch(own[j].b, own[j].i);
      }
      // 2. Regions PAST the tail with no persisted pages (cleared residue,
      //    navigator anchors): all their blocks are unbound — typed content
      //    goes to the carve with the container as a binding candidate.
      for (let r = tailIdx + 1; r < regionOrder.length; r++) {
        const rid = regionOrder[r];
        if ((baselineRef.current.get(rid) ?? '') !== '') continue; // real pages: bound
        // DECLARED (Ben, 2026-09-08): the writer created this scene, placed it
        // on the wall and opened it from the rail. That is not the stray click
        // this reroute was written for, and it is not residue from a deleted
        // scene. It is an obligation, so the region owns what is typed in it
        // and gets a baseline on the first save. Without this a scene made
        // through the new placement flow could never receive its own pages:
        // binding required persisted pages, and pages required binding.
        if (declaredAnchorsRef.current.has(rid)) continue;
        for (let i = 0; i < out.length; i++) {
          if (out[i].regionId === rid) {
            if (normText(out[i].text) !== '') slotIds.add(rid);
            toScratch(out[i], i);
          }
        }
      }
    } else if (regionOrder.length > 0) {
      // No region owns settled content (every scene cleared/unwritten this
      // session): nothing is bound — the whole document is the open tail.
      for (let i = 0; i < out.length; i++) {
        const rid = out[i].regionId;
        if (rid && rid !== SCRATCH && (baselineRef.current.get(rid) ?? '') === '' && !declaredAnchorsRef.current.has(rid)) {
          if (normText(out[i].text) !== '') slotIds.add(rid);
          toScratch(out[i], i);
        }
      }
    }
    slotCandidatesRef.current = Array.from(slotIds);
    return out;
  }, []);

  const collectRegions = useCallback((): {
    regions: Map<string, string>;
    ledgers: Map<string, LedgerBlock[]>;
    unboundHtml: string;
    unboundText: string;
    scratchLedger: LedgerBlock[];
    scratchBlocks: Array<{ b: string; h: string; l: number; html: string; t: string }>;
  } => {
    const regions = new Map<string, string>();
    // The LEDGER rides the same walk: per region, the ordered block list
    // (id + content hash + length) — design doc §2a. Persisted alongside the
    // HTML so the backend holds current-vs-last-extracted versions.
    const ledgers = new Map<string, LedgerBlock[]>();
    const scratchBlocks: Array<{ b: string; h: string; l: number; html: string; t: string }> = [];
    let unboundHtml = '';
    let unboundText = '';
    for (const blk of walkDocument()) {
      const led: LedgerBlock = { b: blk.blockId, h: strHash(normText(blk.text)), l: blk.text.length };
      if (blk.regionId === null || blk.regionId === SCRATCH) {
        // Scratch keeps only content-bearing blocks: the block list is the
        // backend's numbered-line protocol AND the carve's reconstruction
        // source, and both need blocks == content (blank lines are not
        // content and would desync the arithmetic).
        if (blk.text.trim() === '') continue;
        unboundHtml += blk.html;
        unboundText += (unboundText ? '\n' : '') + blk.text;
        scratchBlocks.push({ ...led, html: blk.html, t: blk.text });
        continue;
      }
      regions.set(blk.regionId, (regions.get(blk.regionId) ?? '') + blk.html);
      const l = ledgers.get(blk.regionId);
      if (l) l.push(led);
      else ledgers.set(blk.regionId, [led]);
    }
    return {
      regions, ledgers, unboundHtml, unboundText,
      scratchLedger: scratchBlocks.map(({ b, h, l }) => ({ b, h, l })),
      scratchBlocks,
    };
  }, [walkDocument]);

  // Torn-down-walk guard (live bug 2026-07-07): navigating away unmounts the
  // page editors bottom-up, so an exit-time walk can see only the surviving
  // pages and CLOBBER good content with the truncation (observed: page 1 of
  // a two-page scene lost after returning from the board). A rolling
  // snapshot of the last good walk (refreshed shortly after every edit)
  // backs every exit-time consumer; a live walk that lost editors or half
  // its text is DEGRADED: saves fall back to the snapshot, enqueues and the
  // carve skip entirely (they retry on healthy walks / at next load).
  const lastGoodWalkRef = useRef<{ collected: ReturnType<typeof collectRegions>; editors: number; textLen: number } | null>(null);
  const snapTimerRef = useRef<number | null>(null);
  const totalTextOf = useCallback((c: ReturnType<typeof collectRegions>) => {
    let n = c.unboundText.length;
    for (const h of c.regions.values()) n += h.length;
    return n;
  }, []);
  const refreshWalkSnapshot = useCallback(() => {
    const editors = getAllEditorsRef.current?.()?.length ?? 0;
    if (!editors) return;
    const collected = collectRegions();
    lastGoodWalkRef.current = { collected, editors, textLen: totalTextOf(collected) };
  }, [collectRegions, totalTextOf]);
  const reliableCollect = useCallback((): { collected: ReturnType<typeof collectRegions>; degraded: boolean } => {
    let collected: ReturnType<typeof collectRegions>;
    try {
      collected = collectRegions();
    } catch (e) {
      // A destroyed editor threw mid-walk (teardown): the snapshot is all we
      // have; with no snapshot, an empty result marked degraded blocks every
      // consumer from writing.
      console.warn('[freeform-script] walk threw (teardown?); using last good snapshot', e);
      const snap = lastGoodWalkRef.current;
      return snap
        ? { collected: snap.collected, degraded: true }
        : {
            collected: { regions: new Map(), ledgers: new Map(), unboundHtml: '', unboundText: '', scratchLedger: [], scratchBlocks: [] },
            degraded: true,
          };
    }
    const editors = getAllEditorsRef.current?.()?.length ?? 0;
    const snap = lastGoodWalkRef.current;
    if (snap && (editors < snap.editors || totalTextOf(collected) < snap.textLen * 0.5)) {
      console.warn('[freeform-script] walk degraded (teardown?); using last good snapshot', {
        editors, snapEditors: snap.editors, textLen: totalTextOf(collected), snapTextLen: snap.textLen,
      });
      return { collected: snap.collected, degraded: true };
    }
    lastGoodWalkRef.current = { collected, editors, textLen: totalTextOf(collected) };
    return { collected, degraded: false };
  }, [collectRegions, totalTextOf]);

  // Unbound content is the SCRATCH buffer: persisted immediately (capture
  // never loses text) but bound to NO scene — the initial pages might be one
  // scene or four, and structure comes from the braindump-lane extraction
  // over the scratch, never from a premature single-scene mint. See
  // fireScratch / attemptScratchRebuild below for the carve.
  const SCRATCH = '__scratch__';
  const scratchBaselineRef = useRef<string>('');
  // In-flight generation: hash + the BLOCK SNAPSHOT it extracted (the
  // prefix-carve compares this against the live scratch — an unchanged
  // prefix carves, the rest stays as the next delta) + the scene the tail
  // followed (continuation target).
  const scratchEnqueuedRef = useRef<{
    hash: string;
    braindumpId: string;
    blocks: Array<{ b: string; h: string; l: number; html: string; t: string }>;
    tailSceneId: string | null;
  } | null>(null);
  // Settled blocks per scene (open tail, §2b + FIL-520 round 4): captured per
  // mount from EVERY loaded region's html. The TAIL is computed dynamically
  // at walk time (last region that still holds settled content with persisted
  // pages), so deleting the last scene mid-session retreats the tail instead
  // of leaving it aimed at a dead id. Blocks beyond the tail's settled
  // content, and ALL blocks in cleared/unwritten regions past the tail,
  // route to scratch for the carve.
  const settledRef = useRef<{ byRegion: Map<string, { ids: Set<string>; hashes: Set<string>; count: number }> }>({
    byRegion: new Map(),
  });
  // The tail scene id as of the LAST document walk (null = no tail scene).
  // Set by walkDocument; read by fireScratch (floor + tailContext).
  const walkTailRef = useRef<string | null>(null);
  // Slot candidates as of the LAST walk: unwritten/cleared outline slots
  // whose typed content was rerouted to scratch. The writer navigated there
  // and typed — that intent rides to the prepass as EVIDENCE (edge 35: never
  // a binding obligation; the carve still decides bind-vs-mint).
  const slotCandidatesRef = useRef<string[]>([]);
  // Diff recognition (server-anchored): normalized hashes of every scratch
  // snapshot that has EVER been extracted — seeded at load from the stored
  // scratch braindump prose, extended on each enqueue. Unchanged text can
  // never re-extract, across blurs, reloads, or retire cycles.
  const extractedScratchHashesRef = useRef<Set<string>>(new Set());
  // Settling: scratch extracts only after the text has been stable ~10s —
  // active writing defers, a real pause extracts once.
  const scratchSeenRef = useRef<{ hash: string; at: number } | null>(null);
  // In-flight generation marker, persisted per story: the one-generation-at-
  // a-time guard must survive remounts AND client-side enqueue errors whose
  // request actually landed (observed live 2026-07-07: a cleared guard
  // re-fired the same text 4.7s later and minted sibling scene pairs).
  const inflightKey = `ff-scratch-inflight-${storyId ?? ''}`;
  const persistInflight = useCallback((m: { braindumpId: string; hash: string; tailSceneId: string | null; blocks: Array<{ b: string; h: string; l: number }> }) => {
    try { localStorage.setItem(inflightKey, JSON.stringify({ ...m, at: Date.now() })); } catch { /* quota */ }
  }, [inflightKey]);
  const clearInflight = useCallback(() => {
    try { localStorage.removeItem(inflightKey); } catch { /* ignore */ }
  }, [inflightKey]);

  // true = everything this save saw reached the server. `carve`: the carve's
  // own flush of what was typed before it froze the saves (attemptScratchRebuild).
  // `leaving`: the page's last save. It sends every part AT ONCE, and it is the
  // only one a page that left may run: the writer may have the script open again
  // and saved more by now, so nothing here may send this document later.
  const runSaveOnce = useCallback(async (opts?: { carve?: boolean; leaving?: boolean }): Promise<boolean> => {
    const a = authRef.current;
    if (!a || !storyId) return false;
    const leaving = !!opts?.leaving;
    const left = (): boolean => !leaving && liveStoryRef.current !== storyId;
    if (left()) return false;
    // carve window: the document is mid-rebind
    if (carvingRef.current && !opts?.carve && !(leaving && carvingRef.current === 'flush')) return false;
    // This document's baselines: an answer that arrives after a reload (or a
    // story switch) must not land on the next document's.
    const baseline = baselineRef.current;
    const sent: Array<Promise<void>> = [];
    /** One part of the save. Leaving: sent now, without waiting for the one before. */
    const part = async (run: () => Promise<void>): Promise<void> => {
      const p = run();
      if (leaving) sent.push(p);
      else await p;
    };
    // A part that did not reach the server (the scratch, a whole-scene clear)
    // ends the save as 'error', never 'saved': with 'saved' the cowork engine
    // stops holding its page writes and this page rebuilds from the server over
    // the text that was not saved (stateAfterSave).
    let failed = false;
    // A scene's pages reached the server (a region saved or a whole scene
    // cleared): say so once per save, so the cowork engine (lib/fdxSync)
    // recounts the changes still to send to the screenplay file. The engine
    // throttles; nothing listens without a cowork.
    let pagesSaved = false;
    const announcePagesSaved = () => {
      if (!pagesSaved) return;
      try { window.dispatchEvent(new CustomEvent('ff-script-saved', { detail: { storyId } })); } catch { /* no window */ }
    };
    // What this save has seen: text typed while it runs keeps the state 'dirty'
    // (its own debounced save is already armed), never 'saved' over it.
    const tracker = saveTrackerRef.current;
    const editsSeen = tracker.begin();
    // Degraded walks still save — from the snapshot, never the truncation.
    const { collected, degraded } = reliableCollect();
    const { regions, ledgers, unboundHtml, unboundText, scratchLedger } = collected;
    // Unbound content persists as the scratch buffer — captured, unbound,
    // structure decided later by extraction (never a premature scene mint).
    if (!scopeRef.current && unboundText.trim() !== '' && unboundHtml !== scratchBaselineRef.current) {
      await part(async () => {
        try {
          await saveSceneText({ projectId: storyId, eventId: SCRATCH, html: unboundHtml, ledger: scratchLedger }, a.token);
          if (baselineRef.current === baseline) scratchBaselineRef.current = unboundHtml;
        } catch (e) {
          failed = true;
          console.warn('[freeform-script] scratch save failed', e);
        }
      });
      if (left()) return false; // the save of the exit sent the rest
    }
    const dirty: Array<{ eventId: string; html: string }> = [];
    for (const [eventId, html] of regions) {
      if (!baseline.has(eventId)) continue; // not one of ours
      const base = baseline.get(eventId);
      // A region that is still just the untouched skeleton line never persists.
      const textOnly = html.replace(/<[^>]*>/g, '').trim();
      if (!base && textOnly === '') continue;
      // ZERO-CONTENT region with persisted pages = whole-scene deletion,
      // even though a residue paragraph survives (FIL-520 fourth report:
      // select-and-delete keeps one empty block CARRYING THE SCENE TAG, so
      // the region never reads as absent and the old detector missed it).
      // Handled with the absent-region clears below.
      if (base && textOnly === '') continue;
      if (html !== base) dirty.push({ eventId, html });
    }
    // WHOLE-SCENE DELETION (FIL-520 second + fourth reports): a baselined
    // region that a HEALTHY walk shows as gone OR emptied is the writer's
    // hand: persist the clear ('' deletes the stored pages; the backend
    // stamps the scene cleared, retires its scene-anchored facts via the
    // sweep, and the load skips span rehydration). Degraded walks never
    // qualify — a teardown truncation losing regions is the clobber class
    // the snapshot guard exists for.
    // MASS-CLEAR GUARD (2026-07-21, after a reload-race wiped every scene at
    // once): if NO baselined region still holds content in this walk, the editor
    // failed to load its pages (a remount race), not the writer deleting the
    // whole script by hand. Keep-bias law: the pipeline never deletes, and the
    // writer never empties every scene simultaneously. Require at least one
    // written region to still have content before any clear may persist. This
    // blocks only the pathological all-empty walk; a normal single-scene delete
    // (other scenes still present) is untouched.
    const anyRegionHasContent = Array.from(baseline.entries()).some(([eid, b]) => {
      if (eid === SCRATCH || !b) return false;
      const cur = regions.get(eid);
      return cur !== undefined && cur.replace(/<[^>]*>/g, '').trim() !== '';
    });
    if (!degraded && !anyRegionHasContent) {
      console.warn('[freeform-script] mass-clear BLOCKED: the whole document read empty (likely a reload race); no scene text cleared.');
    }
    const clearScene = async (eventId: string, emptied: boolean): Promise<void> => {
      try {
        await saveSceneText({ projectId: storyId, eventId, html: '' }, a.token);
        pagesSaved = true;
        baseline.set(eventId, '');
        extractBaselineRef.current.delete(eventId);
        setStatusById((cur) => {
          const next = new Map(cur);
          next.set(eventId, 'cleared');
          return next;
        });
        console.info('[freeform-script] whole-scene deletion persisted (pages cleared)', { eventId, emptied });
      } catch (e) {
        failed = true;
        console.warn('[freeform-script] whole-scene clear failed (will retry next save)', e);
      }
    };
    if (!degraded && anyRegionHasContent) {
      for (const [eventId, base] of baseline) {
        if (eventId === SCRATCH || !base) continue;
        const cur = regions.get(eventId);
        const emptied = cur !== undefined && cur.replace(/<[^>]*>/g, '').trim() === '';
        if (cur !== undefined && !emptied) continue; // real pages present
        await part(() => clearScene(eventId, emptied));
        if (left()) { announcePagesSaved(); return false; }
      }
    }
    if (dirty.length === 0) {
      await Promise.all(sent);
      const settled = tracker.settle(editsSeen);
      setSaveState((s) => stateAfterSave(s, { failed, wrote: false, settled }));
      announcePagesSaved();
      return !failed;
    }
    setSaveState('saving');
    try {
      const saveRegion = async ({ eventId, html }: { eventId: string; html: string }): Promise<void> => {
        const wasDeclared = (baseline.get(eventId) ?? '') === '';
        // The cowork engine wrote this scene's pages after this region was read
        // (a Final Draft save landed while the writer was not typing, and they
        // typed here before the page rebuilt): this save goes over that write.
        // The engine takes this region's baseline as the card's base again, so
        // its next round sees a conflict instead of a silent overwrite.
        const regionBase = baseline.get(eventId) ?? '';
        const overCowork = fdxCoworkWroteSince(storyId, eventId, tracker.regionBaseAt(eventId));
        const saveStartedAt = Date.now();
        await saveSceneText({ projectId: storyId, eventId, html, ledger: ledgers.get(eventId) }, a.token);
        pagesSaved = true;
        baseline.set(eventId, html);
        if (baselineRef.current === baseline) tracker.regionSaved(eventId, saveStartedAt);
        // An EMPTY region base counts too (a scene cleared here, or not yet
        // written): the engine takes it as "no pages" and still sees the conflict.
        if (overCowork) void rebaseFdxCardToScript(storyId, eventId, regionBase);
        // PROMOTION. A declared region just received its first pages, so it
        // stops being provisional and becomes a region like any other: the
        // baseline above is what binds it from here on, and registering its
        // blocks as settled means no walk between now and the next remount
        // can re-route them to scratch. Same move the carve makes for a scene
        // it has just bound text to.
        if (wasDeclared && declaredAnchorsRef.current.has(eventId)) {
          const k = blockKeysOf(html);
          let reg = settledRef.current.byRegion.get(eventId);
          if (!reg) {
            reg = { ids: new Set(), hashes: new Set(), count: 0 };
            settledRef.current.byRegion.set(eventId, reg);
          }
          for (const id of k.ids) reg.ids.add(id);
          for (const h of k.hashes) reg.hashes.add(h);
          reg.count = (html.match(/<p\b/g) ?? []).length;
          declaredAnchorsRef.current.delete(eventId);
          console.info('[freeform-script] declared scene promoted to a real region', { eventId, chars: html.replace(/<[^>]*>/g, '').trim().length });
        }
      };
      for (const d of dirty) {
        await part(() => saveRegion(d));
        if (left()) return false;
      }
      await Promise.all(sent);
      setStatusById((cur) => {
        const next = new Map(cur);
        for (const { eventId, html } of dirty) {
          // Freshness follows the extraction baseline: material drift since
          // the last extraction reads grey; sub-floor edits keep their color
          // (the backend verdict uses the same ~50-char mass).
          const textOnly = html.replace(/<[^>]*>/g, '').trim();
          const base = extractBaselineRef.current.get(eventId) ?? '';
          if (textOnly === base) next.set(eventId, 'written');
          else if (Math.abs(textOnly.length - base.length) >= 50 || base === '') next.set(eventId, 'stale');
          else if (!next.has(eventId) || next.get(eventId) === 'unwritten' || next.get(eventId) === 'cleared') next.set(eventId, 'written');
        }
        return next;
      });
      const settled = tracker.settle(editsSeen);
      setSaveState((s) => stateAfterSave(s, { failed, wrote: true, settled }));
      return !failed;
    } catch (e) {
      console.warn('[freeform-script] save failed', e);
      setSaveState('error');
      return false;
    } finally {
      // Also after a partial failure: the scenes saved before it did land.
      announcePagesSaved();
    }
  }, [storyId, reliableCollect]);
  // Saves still in flight: the carve waits for them before it writes and
  // rebuilds (one that failed after the rebuild took its text with no
  // warning), and so does leaving the page before it releases the engine.
  const savesInFlightRef = useRef<Set<Promise<boolean>>>(new Set());
  const runSave = useCallback((opts?: { carve?: boolean; leaving?: boolean }): Promise<boolean> => {
    const run = runSaveOnce(opts);
    const inFlight = savesInFlightRef.current;
    inFlight.add(run);
    const done = (): void => { inFlight.delete(run); };
    run.then(done, done);
    return run;
  }, [runSaveOnce]);

  // ---- Scene-exit extraction trigger (design doc build step 4) --------------
  // A scene whose region text changed extracts when the writer's attention
  // moves on: caret leaves the region → 8s grace (re-entry cancels) → delta
  // floor (~50 chars vs last extraction) → enqueue. The backend re-checks with
  // a content hash and the cascade gate, so FE checks are optimizations, not
  // the contract. Tab-hide fires pending checks immediately.
  const extractBaselineRef = useRef<Map<string, string>>(new Map());
  const graceTimersRef = useRef<Map<string, number>>(new Map());
  const prevActiveRef = useRef<string | null>(null);

  const collectRegionTexts = useCallback((): Map<string, string> => {
    // Same walker as saves — the scene-exit lane must agree with the routing
    // (unsettled tail text is scratch's, never the scene's).
    const regions = new Map<string, string>();
    for (const blk of walkDocument()) {
      if (!blk.regionId || blk.regionId === SCRATCH) continue;
      regions.set(blk.regionId, (regions.get(blk.regionId) ?? '') + (regions.has(blk.regionId) ? '\n' : '') + blk.text);
    }
    return regions;
  }, [walkDocument]);

  // After an extraction lands (async, ~12-15s), the scene may have been NAMED
  // by it (placeholder titles) and its outline contributions changed. Refresh
  // panel titles in place shortly after each enqueue (v1 stand-in for WS
  // wiring in this view).
  const refreshTitles = useCallback(async () => {
    const a = authRef.current;
    if (!a || !storyId) return;
    try {
      const res = await listProjectEntities({ projectId: storyId }, a.token);
      const titles = new Map(
        res.entities
          .filter((e: ProjectEntity) => e.type === 'event' && !e.deleted_at)
          .map((e: ProjectEntity) => [e.id, e.working_title ?? '']),
      );
      let changed = false;
      for (const [id, t] of titles) {
        if (t && titleByIdRef.current.get(id) !== t) {
          titleByIdRef.current.set(id, t);
          changed = true;
        }
      }
      if (changed) {
        setNavSections((cur) =>
          cur.map((sec) => ({
            ...sec,
            scenes: sec.scenes.map((sc) => {
              const t = titles.get(sc.eventId);
              return t && t !== sc.title ? { ...sc, title: t } : sc;
            }),
          })),
        );
      }
    } catch { /* best-effort */ }
  }, [storyId]);

  // The cowork engine (lib/fdxSync) holds its page writes for this story while
  // text typed here waits to save — and while the carve writes pages itself:
  // an engine write to the scene the continuation extends would race it.
  const carveHoldRef = useRef(false);
  // The story this page is on screen for (null once it unmounts or switches
  // story). After that, a carve still finishing and a poll timer still firing
  // must neither hold the engine nor start anything: the unmount belt below
  // releases the engine after the last save, and nothing would release it
  // again (saveStateRef stays frozen at the last render, often 'dirty').
  // Declared before the flush and unmount effects: their cleanups run after
  // this one's.
  const liveStoryRef = useRef<string | null>(null);
  // No newer page of this story opened since this one did (openScriptPage).
  const newestPageRef = useRef<() => boolean>(() => true);
  // This page, for the engine: its hold is its own (a page that left and still
  // saves does not release the next one's), and the engine's Sync now asks it to
  // save what it holds first (flushScriptSave below; a save that failed was
  // never tried again, and every round held).
  const coworkHolderRef = useRef<FdxScriptHolder>({});
  useEffect(() => {
    liveStoryRef.current = storyId ?? null;
    if (storyId) newestPageRef.current = openScriptPage(storyId);
    return () => { liveStoryRef.current = null; carveHoldRef.current = false; };
  }, [storyId]);
  const syncCoworkPending = useCallback(() => {
    if (!storyId || liveStoryRef.current !== storyId) return; // gone: the unmount belt releases
    const st = saveStateRef.current;
    setFdxScriptPending(storyId, carveHoldRef.current || st === 'dirty' || st === 'saving' || st === 'error', coworkHolderRef.current);
  }, [storyId]);
  // The carve finished while a cowork dialog was open: its reload waits for
  // the dialog to close (the dialog lives in the bar, which the reload unmounts).
  const carveReloadPendingRef = useRef(false);
  // While the carve writes, the pages take no typing: what it saves comes from
  // ONE walk of the document, and the reload right after rebuilds the document
  // from the server, so text typed in between vanished without a warning.
  // Writer input only (no update event); the reload remounts editable pages.
  const setPagesEditable = useCallback((on: boolean) => {
    setPlacing(!on);
    for (const ed of getAllEditorsRef.current?.() ?? []) {
      try { if (!ed.isDestroyed) ed.setEditable(on, false); } catch { /* page tearing down */ }
    }
  }, []);
  // The carve running, per story (one at a time: attemptScratchRebuild). Leaving
  // the page waits for it before it releases the engine (the carve holds it
  // while it writes the scene it extends).
  const carveRunsRef = useRef<Map<string, Promise<'deferred' | void>>>(new Map());

  // ---- Scratch extraction: unbound writing past the ~200-char content floor
  // goes through the BRAINDUMP lane (screenplay mode) — the one context where
  // extraction decides structure. It mints however many scenes the pages
  // contain (plus cast/facts/knowledge), stamps source spans, and the view
  // then rebuilds the document with the text bound to the minted scenes.
  // 'deferred' = the generation landed but the carve waits for the cowork
  // (carveVerdict); the poll tries again without spending an attempt.
  const carveScratch = useCallback(async (): Promise<'deferred' | void> => {
    const a = authRef.current;
    const enq = scratchEnqueuedRef.current;
    // The page left (or switched story): no carve starts — the next load
    // finishes it (the in-flight marker stays) or keeps every block.
    const alive = (): boolean => !!storyId && liveStoryRef.current === storyId;
    if (!a || !storyId || !enq || !alive()) return;
    // Once its own writes began, a carve whose page left finishes them (half a
    // carve shows the text in two places) unless a newer page of the story
    // opened: they would go over what that one saved. The next load completes it.
    const mayWrite = newestPageRef.current;
    // A degraded walk must never drive the carve: the prefix-compare would
    // read truncation as "writer edited the snapshot" and wrongly retire
    // minted cards. Retry later / at next load instead.
    const { collected, degraded } = reliableCollect();
    if (degraded) return;
    let { scratchBlocks } = collected;
    // The carve gives up after it froze the pages: they take typing again,
    // the saves resume and the engine stops waiting for it.
    const resume = (): void => {
      if (!alive()) return; // the page left: the unmount belt releases the engine
      carvingRef.current = false;
      setPagesEditable(true);
      carveHoldRef.current = false;
      syncCoworkPending();
    };
    try {
      const [res, bds] = await Promise.all([
        listProjectEntities({ projectId: storyId }, a.token),
        listBraindumps({ projectId: storyId }, a.token).catch(() => ({ projectId: storyId, braindumps: [] })),
      ]);
      if (!alive()) return;
      const bd = bds.braindumps.find((b) => b.braindumpId === enq.braindumpId);
      const minted = res.entities.filter(
        (e: ProjectEntity) => e.type === 'event' && !e.deleted_at && String(e.src_braindump ?? '') === enq.braindumpId,
      );
      // Landed = the generation's Braindump vertex exists (a PURE
      // continuation mints no events at all — §2c).
      if (!bd && minted.length === 0) return; // not landed yet; the later timer retries
      // FAIL-SAFE (capture is sacred): a generation that landed with nothing
      // bindable — no continuation, no minted scenes we can find by
      // src_braindump — must NEVER consume the scratch (observed live
      // 2026-07-07: span-less mints made the carve clear scratch it could
      // not account for, erasing the writer's paste from the document).
      // Release the guard and keep the text; any cards it minted sit on the
      // board unbound, recoverable.
      if (minted.length === 0 && (bd?.continuationBlocks ?? 0) === 0) {
        console.warn('[freeform-script] generation landed with nothing bindable; keeping scratch', { braindumpId: enq.braindumpId });
        scratchEnqueuedRef.current = null;
        clearInflight();
        return;
      }
      // PREFIX-CARVE (§2c, delta-scoped always): the generation consumed the
      // block snapshot it was enqueued with. If those blocks are an UNCHANGED
      // PREFIX of the live scratch, carve them and keep the remainder as the
      // next delta — out-typing no longer retires anything.
      const pref = enq.blocks;
      const prefixIntactIn = (blocks: typeof scratchBlocks): boolean =>
        pref.length <= blocks.length &&
        pref.every((p, i) => blocks[i].b === p.b && blocks[i].h === p.h);
      if (!prefixIntactIn(scratchBlocks)) {
        // KEEP-BIAS (Ben's law, 2026-07-08): the pipeline never deletes.
        // A broken prefix means EITHER the writer edited inside the snapshot
        // OR this generation was already settled elsewhere (a reconciliation
        // consumed the scratch; a restored marker's ghost saw it empty —
        // the exact misread that trashed fresh scenes twice). Both cases:
        // release the guard, keep every card and every block. Re-extraction
        // reuses titles (known-outline feed) so upserts, not siblings; the
        // rare drift twin is visible clutter the writer can trash.
        console.warn('[freeform-script] generation prefix mismatch; releasing guard, keeping everything', {
          braindumpId: enq.braindumpId, minted: minted.length, liveBlocks: scratchBlocks.length, snapshotBlocks: pref.length,
        });
        scratchEnqueuedRef.current = null;
        clearInflight();
        return;
      }
      const k = bd?.continuationBlocks ?? 0;
      // COWORK (lib/fdxSync writes scene pages too). Hold its page writes
      // first, then wait if a cowork dialog is open (the reload would unmount
      // it), if the engine wrote pages this document does not show yet (the
      // rebuild comes first, and the load completes the carve against the new
      // text), or if it wrote the scene the continuation extends after that
      // region was read (merging onto the old baseline would put the old text
      // back over Final Draft's).
      carveHoldRef.current = true;
      syncCoworkPending();
      const tail = k > 0 ? enq.tailSceneId : null;
      const verdict = carveVerdict({
        dialogOpen: coworkDialogOpenRef.current,
        coworkWrotePages: coworkWrotePagesRef.current,
        tailWrittenByCowork: !!tail && fdxCoworkWroteSince(storyId, tail, saveTrackerRef.current.regionBaseAt(tail)),
      });
      if (verdict === 'wait') {
        carveHoldRef.current = false;
        syncCoworkPending();
        console.info('[freeform-script] carve waits for the cowork (dialog open or pages to rebuild)', { braindumpId: enq.braindumpId });
        return 'deferred';
      }
      // Carve persistence begins: freeze saves and kill any queued debounce —
      // a save walking the pre-reload document would resurrect stale scratch —
      // and freeze the pages (setPagesEditable). Then everything typed so far
      // reaches the server FIRST, the reload below rebuilds from it: a save
      // still in flight settles, and one more save (armed, dirty, failed, or
      // typed while the lists above were read) writes what is on screen now.
      // It failing: no carve now, nothing on screen is lost.
      carvingRef.current = 'flush';
      setPagesEditable(false);
      if (saveTimerRef.current) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
      await Promise.allSettled([...savesInFlightRef.current]);
      if (!(await runSave({ carve: true })) || !alive()) {
        resume();
        return;
      }
      // Everything below comes from the document as it is NOW (frozen): the
      // walk before the lists missed what was typed while they were read, and
      // writing its remainder put the old scratch back over the flushed one.
      const live = reliableCollect();
      if (live.degraded) { resume(); return; }
      scratchBlocks = live.collected.scratchBlocks;
      if (!prefixIntactIn(scratchBlocks)) {
        console.warn('[freeform-script] generation prefix changed while the carve read the lists; releasing guard, keeping everything', {
          braindumpId: enq.braindumpId,
        });
        scratchEnqueuedRef.current = null;
        clearInflight();
        resume();
        return;
      }
      carvingRef.current = 'write';
      // This document's, as in runSaveOnce: these writes may finish with another
      // story's document up (its next save would take this scene for a deleted one).
      const baseline = baselineRef.current;
      const settledRegions = settledRef.current.byRegion;
      // Continuation append (§2c): the generation's opening blocks extend the
      // scene the tail followed. Persist the merged scene html and dirty it —
      // the scene-pages lane extracts the appended facts with FULL scene
      // context (granularity enforcement lives there).
      // NOTE: html/text come from the LIVE scratch blocks, not the snapshot —
      // a marker restored from localStorage carries only {b,h,l}, and the
      // intact prefix guarantees identical content at the same indices.
      if (k > 0 && enq.tailSceneId) {
        const contHtml = stripSceneTags(scratchBlocks.slice(0, k).map((x) => x.html).join(''));
        if (textAlreadyBound(contHtml, baseline.values())) {
          console.warn('[freeform-script] continuation already bound; skipping merge');
        } else {
        const tailBase = baseline.get(enq.tailSceneId) ?? '';
        const merged = tailBase + contHtml;
        // read before the write: the page may be gone (no document) after it
        const sceneText =
          (collectRegionTexts().get(enq.tailSceneId) ?? '') + '\n' + scratchBlocks.slice(0, k).map((x) => x.t).join('\n');
        const writeAt = Date.now();
        await saveSceneText({ projectId: storyId, eventId: enq.tailSceneId, html: merged }, a.token);
        baseline.set(enq.tailSceneId, merged);
        // A cowork write to this scene that landed while this one was in
        // flight (a round already past the hold): the engine's base goes back
        // to the region the merge came from, so its next round sees a conflict
        // instead of either text vanishing (same rule as runSave).
        if (fdxCoworkWroteSince(storyId, enq.tailSceneId, saveTrackerRef.current.regionBaseAt(enq.tailSceneId))) {
          void rebaseFdxCardToScript(storyId, enq.tailSceneId, tailBase);
        }
        if (baselineRef.current === baseline) saveTrackerRef.current.regionSaved(enq.tailSceneId, writeAt);
        // FIL-520: the appended blocks are BOUND now (settled = bound by a
        // carve). Register them in the scene's settled snapshot immediately
        // so no walk between here and the remount re-routes them to scratch.
        {
          let reg = settledRegions.get(enq.tailSceneId);
          if (!reg) {
            reg = { ids: new Set(), hashes: new Set(), count: 0 };
            settledRegions.set(enq.tailSceneId, reg);
          }
          for (const x of scratchBlocks.slice(0, k)) {
            if (x.b) reg.ids.add(x.b);
            const t = normText(x.t);
            if (t) reg.hashes.add(strHash(t));
          }
        }
        trackSceneExtraction();
        if (storyId) pulseExtractionGlobal(storyId);
        enqueueSceneExtraction(
          { projectId: storyId, eventId: enq.tailSceneId, userId: a.userId, sceneText },
          a.token,
        ).catch((e) => console.warn('[freeform-script] continuation scene extraction enqueue failed', e));
        }
      }
      // Minted scenes persist their ACTUAL formatted blocks as SceneText
      // before the reload, so the rebuild renders the writer's real
      // paragraphs (line types, block ids) — never importedTextToHtml's
      // rederived guesses (live bug 2026-07-07: manual character/dialogue
      // assignments flattened to action after a carve).
      if (!mayWrite()) return;
      if (minted.length) {
        // Duplicate net: if an existing bound scene already carries this
        // exact text, the mint is a double-run artifact (enqueue retry,
        // remount amnesia) — trash it instead of binding a twin.
        const stripped = (h: string) => strHash(normText(h.replace(/<[^>]+>/g, ' ')));
        const existingNorm = new Set<string>();
        for (const html of baseline.values()) if (html) existingNorm.add(stripped(html));
        const carvedBlocks = scratchBlocks.slice(0, pref.length);
        const htmlByScene = assignBlocksToScenes(
          carvedBlocks.map((x) => x.t),
          carvedBlocks.map((x) => x.html),
          k,
          validSpansOf(minted),
        );
        for (const [evId, html] of htmlByScene) {
          if (!mayWrite()) return;
          if (existingNorm.has(stripped(html))) {
            // KEEP-BIAS: a twin mint stays on the board (unbound, visible,
            // one click to trash) — the pipeline never deletes.
            console.warn('[freeform-script] minted scene duplicates an existing bound scene; left unbound (keep-bias)', { evId });
            continue;
          }
          try {
            // Strip stale region tags (the blocks came from scratch and
            // carry __scratch__ on their first paragraph) — stored pages
            // must never embed another region's identity (FIL-520 forensics
            // found carve-persisted html tagged __scratch__; the load
            // re-tags, so it was cosmetic, but tags in stored html are how
            // phantom regions start).
            {
              const cleanHtml = stripSceneTags(html);
              await saveSceneText(
                { projectId: storyId, eventId: evId, html: cleanHtml, ledger: ledgerFromHtml(cleanHtml), stampExtracted: true },
                a.token,
              );
            }
          } catch (e) {
            console.warn('[freeform-script] carve slice save failed (reload falls back to spans)', e);
          }
        }
      }
      // Scratch keeps ONLY the remainder (typed after the snapshot): it is
      // the next delta. The reload rebinds carved text to its scenes.
      if (!mayWrite()) return;
      const remainderHtml = scratchBlocks.slice(pref.length).map((x) => x.html).join('');
      await saveSceneText({ projectId: storyId, eventId: SCRATCH, html: remainderHtml }, a.token);
      if (!alive()) { // finished after the page left: nothing here to rebuild
        if (mayWrite()) clearInflight();
        return;
      }
      scratchBaselineRef.current = remainderHtml;
      scratchEnqueuedRef.current = null;
      clearInflight();
      carveHoldRef.current = false;
      syncCoworkPending();
      // A cowork dialog opened during the carve: the reload waits for it to
      // close (onCoworkDialogChange); saves and pages stay frozen meanwhile.
      if (coworkDialogOpenRef.current) carveReloadPendingRef.current = true;
      else setReloadTick((t) => t + 1);
    } catch {
      resume(); // carve aborted: saves resume, later timer retries
    }
  }, [storyId, reliableCollect, collectRegionTexts, clearInflight, trackSceneExtraction, runSave, syncCoworkPending, setPagesEditable]);
  // ONE carve at a time: the Sync button, a hidden tab and the idle timers all
  // ask for one while the poll's runs. A second froze the document the first had
  // already replaced, wrote its whole scratch over the remainder, and gave the
  // frozen pages back when its lists failed. Whoever asks gets the one running.
  const attemptScratchRebuild = useCallback((): Promise<'deferred' | void> => {
    const key = storyId ?? '';
    const runs = carveRunsRef.current;
    const running = runs.get(key);
    if (running) return running;
    const run = carveScratch();
    runs.set(key, run);
    const done = (): void => { if (runs.get(key) === run) runs.delete(key); };
    run.then(done, done);
    return run;
  }, [storyId, carveScratch]);

  // Carve polling: keeps checking for the in-flight generation until it
  // lands (extractions can run past the old fixed 30/60s checks). After ~5
  // minutes without a landing the guard releases and the hash unblocks, so
  // the next settle may retry.
  const scratchPollRef = useRef<number | null>(null);
  const pollCarve = useCallback(async (attempt = 0) => {
    // A timer that outlived the page: the in-flight marker stays for the next load.
    if (!storyId || liveStoryRef.current !== storyId) return;
    if (!scratchEnqueuedRef.current) { clearInflight(); return; }
    const outcome = await attemptScratchRebuild();
    if (liveStoryRef.current !== storyId) return; // left while it ran: no new timer
    const still = scratchEnqueuedRef.current;
    if (!still) { clearInflight(); return; }
    // A carve waiting for the cowork (the generation DID land) spends no
    // attempt: giving up on it would let the same text extract twice.
    if (outcome === 'deferred') {
      if (scratchPollRef.current) window.clearTimeout(scratchPollRef.current);
      scratchPollRef.current = window.setTimeout(() => { void pollCarve(attempt); }, 15000);
      return;
    }
    if (attempt >= 12) {
      console.warn('[freeform-script] scratch generation never landed; releasing guard', { braindumpId: still.braindumpId });
      extractedScratchHashesRef.current.delete(still.hash);
      scratchEnqueuedRef.current = null;
      clearInflight();
      return;
    }
    if (scratchPollRef.current) window.clearTimeout(scratchPollRef.current);
    scratchPollRef.current = window.setTimeout(() => { void pollCarve(attempt + 1); }, attempt < 4 ? 15000 : 30000);
  }, [storyId, attemptScratchRebuild, clearInflight]);
  useEffect(() => () => {
    if (scratchPollRef.current) { window.clearTimeout(scratchPollRef.current); scratchPollRef.current = null; }
  }, [storyId]);
  const pollCarveRef = useRef(pollCarve);
  pollCarveRef.current = pollCarve;

  const fireScratch = useCallback((opts?: { immediate?: boolean }) => {
    if (scopeRef.current) return; // a scene's own pages: no open tail to carve
    console.info('[freeform-script] fireScratch', { immediate: !!opts?.immediate });
    const a = authRef.current;
    if (!a || !storyId) { console.info('[freeform-script] scratch gated: no auth/story'); return; }
    // One scratch generation at a time: while an extraction is in flight or
    // awaiting its carve, no new one may start (prevents sibling mints).
    if (scratchEnqueuedRef.current) {
      console.info('[freeform-script] scratch gated: generation in flight', { braindumpId: scratchEnqueuedRef.current.braindumpId });
      void attemptScratchRebuild();
      return;
    }
    // Cross-tab guard: the in-memory guard is per tab, so a second tab on
    // the same story can double-run the same paste (observed live
    // 2026-07-08: two tabs enqueued 2.5s apart → sibling pairs, and the
    // duplicate net missed because each tab carved against its own
    // baseline). A fresh marker we did not write means another tab owns the
    // in-flight generation: yield this round; the settle chain rechecks
    // after it clears.
    try {
      const raw = localStorage.getItem(inflightKey);
      if (raw) {
        const m = JSON.parse(raw);
        if (Date.now() - (m?.at ?? 0) < 10 * 60 * 1000) {
          console.warn('[freeform-script] in-flight generation held elsewhere; yielding', { braindumpId: m?.braindumpId });
          window.setTimeout(() => fireScratch(), 15000);
          return;
        }
        localStorage.removeItem(inflightKey);
      }
    } catch { /* ignore */ }
    // Never enqueue from a degraded walk (teardown truncation would extract
    // and mint against partial text). The next healthy settle covers it.
    const { collected, degraded } = reliableCollect();
    if (degraded) { console.info('[freeform-script] scratch gated: degraded walk'); return; }
    const { scratchBlocks } = collected;
    // Prose IS the blocks joined by blank lines — the backend's block-index
    // path verifies this equality before trusting the arithmetic (§2c-ii).
    const prose = scratchBlocks.map((x) => x.t).join('\n\n');
    // Unbound content floor (design doc): ~200 chars for auto triggers, so
    // scribbles never mint junk cards. HARD EXITS with a tail scene to fold
    // into drop to ~60 (FIL-520): a writer who extends their last scene by
    // a line or two and hits Sync/leaves is a CONTINUATION candidate — the
    // prepass verdict folds it into the scene for ~1c — and under the old
    // floor that text sat in scratch forever (observed live: a 196-char
    // tail never extracted, reading as "editing does nothing").
    const floor = opts?.immediate && walkTailRef.current ? 60 : 200;
    if (prose.trim().length < floor) {
      console.info('[freeform-script] scratch gated: under content floor', { chars: prose.trim().length, floor, blocks: scratchBlocks.length });
      return;
    }
    const hash = strHash(normText(prose));
    // Diff recognition: this exact text was already extracted (possibly in a
    // prior session — seeded from the stored braindump prose at load).
    if (extractedScratchHashesRef.current.has(hash)) {
      console.info('[freeform-script] scratch gated: hash already extracted', { chars: prose.length });
      return;
    }
    // Settling: defer while the text is still moving; re-check shortly.
    // HARD EXITS bypass this (immediate): leaving to the board, tab-hide,
    // and Sync mean the writer is done — the text cannot still be moving,
    // and the deferred rechecks would fire against a torn-down document
    // (degraded guard drops them) so the tail would wait for the NEXT
    // trigger instead. Floors, hash dedup, and the one-generation guard
    // above still apply.
    const now = Date.now();
    if (!opts?.immediate) {
      const seen = scratchSeenRef.current;
      if (!seen || seen.hash !== hash) {
        scratchSeenRef.current = { hash, at: now };
        window.setTimeout(() => fireScratch(), 12000);
        return;
      }
      if (now - seen.at < 10000) {
        window.setTimeout(() => fireScratch(), 12000);
        return;
      }
    }
    const braindumpId = `scratch_${Date.now()}`;
    // Tail context (§2c): the scene this tail follows, for the continuation
    // verdict. Blocks give the prepass its numbered lines (§2c-ii); both are
    // omitted for very large pastes (the windowed import owns those).
    const tailSceneId = walkTailRef.current;
    const tailTitle = tailSceneId ? titleByIdRef.current.get(tailSceneId) ?? '' : '';
    const tailText = tailSceneId ? (collectRegionTexts().get(tailSceneId) ?? '').slice(-300) : '';
    // Splice anchor (Ben's call, 2026-07-16): a Branch-B mint APPENDS after
    // the whole existing spine — a cleared scene keeps its number as an
    // unwritten outline slot instead of being displaced. The continuation
    // candidate above stays the last CONTENT scene; these are different
    // roles (anchoring the chain vs judging extend-vs-mint).
    const spliceAnchorId = spineOrderRef.current.length > 0
      ? spineOrderRef.current[spineOrderRef.current.length - 1]
      : tailSceneId;
    // Typed-into-slot candidates (edge 35): the writer navigated into these
    // unwritten/cleared outline slots and typed there. Evidence for the
    // prepass bind decision, never an obligation.
    const slotCandidates = slotCandidatesRef.current
      .map((id) => ({ sceneId: id, title: titleByIdRef.current.get(id) ?? '' }))
      .filter((c) => c.title)
      .slice(0, 3);
    const sendBlocks = prose.length <= 40000;
    scratchEnqueuedRef.current = { hash, braindumpId, blocks: scratchBlocks, tailSceneId };
    persistInflight({ braindumpId, hash, tailSceneId, blocks: scratchBlocks.map(({ b, h, l }) => ({ b, h, l })) });
    extractedScratchHashesRef.current.add(hash);
    pulseExtractionGlobal(storyId);
    enqueueExtractionJob(
      {
        jobType: 'extract-braindump', projectId: storyId, userId: a.userId, braindumpId,
        prose, sourceFormat: 'screenplay',
        // JUST WRITE rides the carve only; the board's prose dumps never see it.
        ...(justWriteRef.current ? { autoResolve: true } : {}),
        // Card-by-card reveal on an open board (entity_streamed): the tail
        // lane streams like typed braindumps do. Spans + the continuation
        // verdict are path-independent (stamped in common post-LLM code).
        streaming: true,
        ...(sendBlocks ? { blocks: scratchBlocks.map((x) => ({ b: x.b, t: x.t })) } : {}),
        ...(sendBlocks && tailTitle ? { tailContext: { sceneTitle: tailTitle, tailText } } : {}),
        ...(sendBlocks && slotCandidates.length ? { slotCandidates } : {}),
        // Spine anchor (§2c): the backend chains tailScene → minted scenes
        // in span order, so a tail mint can never float disconnected.
        ...(sendBlocks && tailSceneId ? { tailSceneId } : {}),
        // Append anchor: mints chain after the END of the spine (trailing
        // unwritten/cleared slots keep their numbers, Branch B).
        ...(sendBlocks && spliceAnchorId ? { spliceAnchorId } : {}),
      },
      a.token,
    ).then(() => {
      window.setTimeout(() => { void pollCarveRef.current(); }, 20000);
    }).catch((e) => {
      // The request may have LANDED despite the client-side error: the old
      // clear-and-retry here double-ran the same text 4.7s apart and minted
      // sibling scene pairs (observed live 2026-07-07). Keep the guard and
      // poll; pollCarve releases it after ~5 minutes if nothing ever lands.
      console.warn('[freeform-script] scratch enqueue errored; treating as possibly landed', e);
      window.setTimeout(() => { void pollCarveRef.current(); }, 20000);
    });
  }, [storyId, reliableCollect, collectRegionTexts, attemptScratchRebuild, persistInflight]);

  const fireExtract = useCallback((eventId: string, opts?: { manual?: boolean; attentionHint?: string; hard?: boolean }) => {
    if (eventId === SCRATCH) { fireScratch(opts?.hard ? { immediate: true } : undefined); return; }
    const a = authRef.current;
    if (!a || !storyId) return;
    if (!baselineRef.current.has(eventId)) return; // not one of our regions
    if (reliableCollect().degraded) return; // teardown walk: no enqueues
    const text = collectRegionTexts().get(eventId) ?? '';
    if (!text.trim()) return;
    const base = extractBaselineRef.current.get(eventId) ?? '';
    // Manual (highlight-extract) is writer intent: skip the session-baseline
    // and delta-floor checks — the backend hash (text + hint) still dedups a
    // true no-op for the cost of one read.
    if (!opts?.manual) {
      if (text === base) return;
      // Delta floor: typo-grade edits stay dirty for a later, bigger change (or
      // the backend's stale-gate catch-up when it matters).
      if (base !== '' && Math.abs(text.length - base.length) < 50) return;
    }
    extractBaselineRef.current.set(eventId, text);
    // Snapshot the region's ledger at enqueue: the worker stamps it as
    // ledger_extracted on success (the two-version anchor, design doc §2a).
    const ledger = collectRegions().ledgers.get(eventId);
    trackSceneExtraction();
    // §5 visibility: this scene's open notes are about to be re-judged at the
    // extraction tail; surface it. Sig snapshot marks what "settled" means.
    if (allNotesRef.current.some((n) => (n.event_id ?? '') === eventId)) {
      setReviewingScenes((cur) => new Map(cur).set(eventId, { at: Date.now(), sig: sceneNotesSig(eventId) }));
    }
    pulseExtractionGlobal(storyId);
    enqueueSceneExtraction(
      {
        projectId: storyId, eventId, userId: a.userId, sceneText: text, ledger,
        ...(opts?.attentionHint ? { attentionHint: opts.attentionHint } : {}),
      },
      a.token,
    ).then(() => {
      window.setTimeout(() => { void refreshTitles(); }, 20000);
      window.setTimeout(() => {
        void refreshTitles();
        // Freshness dot: the extraction has had its window; if the pages
        // haven't moved since the enqueue, the scene reads current again.
        // (Server truth re-asserts on every load via the bulk staleness.)
        if ((collectRegionTexts().get(eventId) ?? '') === extractBaselineRef.current.get(eventId)) {
          setStatusById((cur) => {
            const next = new Map(cur);
            if (next.get(eventId) === 'stale') next.set(eventId, 'written');
            return next;
          });
        }
      }, 45000);
    }).catch((e) => {
      console.warn('[freeform-script] scene extraction enqueue failed', e);
      // Still behind its pages (e.g. refused by a usage limit): keep it for
      // the next Sync board.
      if (opts?.manual) serverStaleRef.current.add(eventId);
      setReviewingScenes((cur) => { const next = new Map(cur); next.delete(eventId); return next; });
      extractBaselineRef.current.set(eventId, base); // retry on next exit
      pendingScenesRef.current = Math.max(0, pendingScenesRef.current - 1);
    });
  }, [storyId, collectRegionTexts, collectRegions, reliableCollect, refreshTitles, fireScratch, trackSceneExtraction]);

  const scheduleExtractCheck = useCallback((eventId: string) => {
    // Manual-only preference: no auto trigger ever schedules. Sync, the
    // highlight-extract, and the peer's stale-gate are the update paths —
    // safe because staleness is backend truth (design doc §3).
    if (manualOnlyRef.current) return;
    const existing = graceTimersRef.current.get(eventId);
    if (existing) window.clearTimeout(existing);
    graceTimersRef.current.set(
      eventId,
      window.setTimeout(() => {
        graceTimersRef.current.delete(eventId);
        fireExtract(eventId);
      }, 8000),
    );
  }, [fireExtract]);

  // Exit detection: the active scene changed → the previous one was exited
  // (grace starts); re-entering a scene cancels its pending check.
  useEffect(() => {
    const prev = prevActiveRef.current;
    prevActiveRef.current = activeSceneId;
    if (activeSceneId) {
      const pending = graceTimersRef.current.get(activeSceneId);
      if (pending) {
        window.clearTimeout(pending);
        graceTimersRef.current.delete(activeSceneId);
      }
    }
    if (prev && prev !== activeSceneId) {
      sweepAnchorRef.current?.(prev);
      scheduleExtractCheck(prev);
      // Scene jumps arm the TAIL's settle-watcher too: navigator deep links
      // re-focus the editor (no blur ever fires), so without this a writer
      // who adds tail text and hops to another scene never extracts it.
      scheduleExtractCheck(SCRATCH);
    }
  }, [activeSceneId, scheduleExtractCheck]);

  // Step 8 — DOCUMENT-WIDE notes: load + quiet refresh. includeResolved so
  // AUTO-RESOLVED notes (the §5 re-eval pass, which runs server-side after a
  // scene-pages extraction) come back as records: a note the rewrite cleared
  // leaves the open set and appears struck in the docket with the peer's mark.
  // The recent window keeps ancient history out of the record.
  const refreshNotes = useCallback(async (initial?: boolean) => {
    const a = authRef.current;
    if (!a || !storyId) return;
    if (initial) { setNotesBusy(true); setNotesError(''); setStatusToastDismissed(false); }
    try {
      const res = await listProjectNotes({ projectId: storyId, includeResolved: true }, a.token);
      const all = res.notes ?? [];
      const AUTO_LOG_WINDOW_MS = 72 * 3600 * 1000;
      const cutoff = Date.now() - AUTO_LOG_WINDOW_MS;
      setAllNotes(all.filter((n) => n.state === 'open'));
      setAutoLog(all.filter((n) => n.state === 'resolved' && n.settled_by === 'auto' && Date.parse(n.state_changed_at || '') > cutoff));
      setNotesLoaded(true);
    } catch (e: any) {
      if (initial) setNotesError(String(e?.message ?? e));
    } finally {
      if (initial) setNotesBusy(false);
    }
  }, [storyId]);

  // Initial load once the story is ready (not gated on the layer being open)
  // so the toolbar badge shows the count before the writer toggles notes on.
  // Depends on `auth` so it re-runs when auth resolves after mount.
  useEffect(() => {
    if (notesLoaded || !auth || !storyId) return;
    void refreshNotes(true);
  }, [notesLoaded, storyId, auth, refreshNotes]);

  // Quiet poll while notes exist: auto-resolve happens server-side after
  // extractions, and this is how the docket learns a rewrite cleared a note
  // (no WS lane for notes yet). Visible tab only.
  useEffect(() => {
    if (!notesLoaded) return;
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') void refreshNotes(); }, 45000);
    const onVis = () => { if (document.visibilityState === 'visible') void refreshNotes(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { window.clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [notesLoaded, refreshNotes]);

  // Reopen an AUTO-resolved note from its record row: back to open on the
  // vertex, back into the active set locally.
  const unsettleAutoNote = useCallback(async (noteId: string) => {
    const a = authRef.current;
    if (!a || !storyId) return;
    setAutoLog((log) => {
      const n = log.find((x) => x.id === noteId);
      if (n) setAllNotes((cur) => (cur.some((x) => x.id === noteId) ? cur : [...cur, { ...n, state: 'open' }]));
      return log.filter((x) => x.id !== noteId);
    });
    try {
      await setNoteState({ projectId: storyId, noteId, state: 'open' }, a.token);
    } catch (e) {
      console.warn('[freeform-script] reopen auto-resolved note failed', { noteId, error: e });
    }
  }, [storyId]);

  // Step 8 — GENERATE per scene (invoked from the navigator's peer button on a
  // scene row). Runs the screenplay peer on THAT scene, opens the Pins layer,
  // and merges the fresh notes into the document-wide set (the backend already
  // retired the scene's prior open notes, so we replace its slice wholesale).
  const readScene = useCallback(async (eventId: string) => {
    const a = authRef.current;
    if (!a || !storyId || !eventId || eventId === SCRATCH) return;
    const title = titleByIdRef.current.get(eventId) ?? '';
    if (!title) { setNotesError('This scene has no pages to note on yet.'); return; }
    setNotesOpen(true);
    setReadingScene(eventId);
    setNotesError(''); setStatusToastDismissed(false);
    try {
      const res = await requestScreenplayNotes(
        { projectId: storyId, cardId: eventId, focalId: title },
        a.token,
      );
      if (res.skipped) {
        setNotesError(res.reason ?? 'This scene has no pages to note on yet.');
      } else {
        const fresh = (res.notes ?? []).map((n) => ({ ...n, event_id: n.event_id || eventId }));
        setAllNotes((cur) => [...cur.filter((n) => (n.event_id ?? '') !== eventId), ...fresh]);
        setNotesLoaded(true);
      }
    } catch (e: any) {
      setNotesError(String(e?.message ?? e));
    } finally {
      setReadingScene((c) => (c === eventId ? null : c));
    }
  }, [storyId]);

  // Mode B — read a whole SEQUENCE with the peer: member pages in spine order
  // + sliceForSequence; notes anchor across members and land in the same
  // docket/pins surfaces (mode='sequence', SEQ chip).
  const [readingSeq, setReadingSeq] = useState<string | null>(null);
  const readSequence = useCallback(async (seqId: string, title: string) => {
    const a = authRef.current;
    if (!a || !storyId || !seqId || readingSeq) return;
    setReadingSeq(seqId);
    setNotesOpen(true);
    setNotesError(''); setStatusToastDismissed(false);
    try {
      const res = await requestScreenplayNotes({ projectId: storyId, cardId: seqId, focalId: title, focalType: 'sequence' }, a.token);
      if (res.skipped) {
        setNotesError(res.reason ?? 'This sequence has no pages to note on yet.');
      } else {
        const fresh = res.notes ?? [];
        setAllNotes((cur) => [...cur.filter((n) => !(n.mode === 'sequence' && n.seq_id === seqId)), ...fresh]);
        setNotesLoaded(true);
      }
    } catch (e: any) {
      setNotesError(String(e?.message ?? e));
    } finally {
      setReadingSeq((c) => (c === seqId ? null : c));
    }
  }, [storyId, readingSeq]);

  // Mode C — the DRAFT read (the professional read-through): 3 blind spine
  // reads over the story shape + 2-of-3 consensus commit. Two calls,
  // progressive: the committed notes render immediately (unanchored, pinned to
  // their primary scene), then the grounding pass lands verbatim anchors in
  // the background (pages-disproven notes retire and drop from the set).
  const [readingDraft, setReadingDraft] = useState(false);
  const [draftVerdict, setDraftVerdict] = useState<string>(''); // clean-bill toast copy
  const readDraft = useCallback(async () => {
    const a = authRef.current;
    if (!a || !storyId || readingDraft) return;
    setReadingDraft(true);
    setNotesOpen(true);
    setNotesError(''); setDraftVerdict(''); setStatusToastDismissed(false);
    try {
      const res = await requestDraftNotes({ projectId: storyId }, a.token);
      if (res.skipped) {
        setNotesError(res.reason ?? 'Not enough written scenes for a draft read yet.');
        return;
      }
      const fresh = res.notes ?? [];
      setAllNotes((cur) => [...cur.filter((n) => n.mode !== 'draft'), ...fresh]);
      setNotesLoaded(true);
      if (res.clean_bill) {
        setDraftVerdict(res.summary || 'The peer read the whole draft and has no big notes. It holds.');
        return;
      }
      // Ground in the background: anchors arrive as an update, never a wait.
      try {
        const g = await groundDraftNotes({ projectId: storyId, noteIds: fresh.map((n) => n.id) }, a.token);
        if (!g.skipped) {
          const updated = new Map((g.notes ?? []).map((n) => [n.id, n]));
          setAllNotes((cur) => cur
            .map((n) => (updated.has(n.id) ? { ...n, ...updated.get(n.id)! } : n))
            .filter((n) => n.state === 'open'));
        }
      } catch (e) {
        console.warn('[freeform-script] draft grounding failed; notes stay scene-level', e);
      }
    } catch (e: any) {
      setNotesError(String(e?.message ?? e));
    } finally {
      setReadingDraft(false);
    }
  }, [storyId, readingDraft]);

  // Step 8 — the writer settles a note by hand (resolved / dismissed). Keep-bias:
  // the note drops from the active view and the durable state stamps in the
  // background; RESOLVE != DELETE (recoverable). Optimistic: pull it locally now.
  const settleNote = useCallback(async (noteId: string, state: 'resolved' | 'dismissed') => {
    const a = authRef.current;
    if (!a || !storyId) return;
    setAllNotes((cur) => {
      const n = cur.find((x) => x.id === noteId);
      // Docket record: settled rows strike through and stay (idempotent append —
      // strict mode may run this updater twice).
      if (n) setSettledLog((log) => [...log.filter((e) => e.note.id !== noteId), { note: n, state }]);
      return cur.filter((x) => x.id !== noteId);
    });
    setFocusNoteId((c) => (c === noteId ? null : c));
    setOpenNoteId((c) => (c === noteId ? null : c));
    try {
      await setNoteState({ projectId: storyId, noteId, state }, a.token);
    } catch (e) {
      console.warn('[freeform-script] set-note-state failed; note will reappear on reload', { noteId, state, error: e });
    }
  }, [storyId]);

  // Un-strike: clicking a settled docket row reopens the note (keep-bias makes
  // this safe — the settle stamped state, never deleted).
  const unsettleNote = useCallback(async (noteId: string) => {
    const a = authRef.current;
    if (!a || !storyId) return;
    setSettledLog((log) => {
      const e = log.find((x) => x.note.id === noteId);
      if (e) setAllNotes((cur) => (cur.some((n) => n.id === noteId) ? cur : [...cur, e.note]));
      return log.filter((x) => x.note.id !== noteId);
    });
    try {
      await setNoteState({ projectId: storyId, noteId, state: 'open' }, a.token);
    } catch (e) {
      console.warn('[freeform-script] reopen note failed', { noteId, error: e });
    }
  }, [storyId]);

  // Hover bridge: a short grace timer keeps the card open while the pointer
  // crosses the small gap from the margin marker to its card in the rail.
  const openHover = useCallback((id: string) => {
    if (hoverCloseRef.current) { window.clearTimeout(hoverCloseRef.current); hoverCloseRef.current = null; }
    setHoverNoteId(id);
  }, []);
  const scheduleCloseHover = useCallback(() => {
    if (hoverCloseRef.current) window.clearTimeout(hoverCloseRef.current);
    hoverCloseRef.current = window.setTimeout(() => { setHoverNoteId(null); hoverCloseRef.current = null; }, 160);
  }, []);

  // Open note count per scene — badges the navigator rows and colors the peer
  // button so the writer sees which scenes carry notes.
  const noteCountByScene = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of allNotes) { const k = n.event_id ?? ''; if (k) m.set(k, (m.get(k) ?? 0) + 1); }
    return m;
  }, [allNotes]);

  // Scene label (SC number + title + spine index) per event, for the drawer /
  // passes scene grouping and location lines.
  const sceneLabelById = useMemo(() => {
    const m = new Map<string, { scNo: number; title: string; order: number }>();
    let order = 0;
    for (const sec of navSections) for (const sc of sec.scenes) m.set(sc.eventId, { scNo: sc.scNo, title: sc.title, order: order++ });
    return m;
  }, [navSections]);

  // Per-scene note-set signature: id + state + progress length. A rereading
  // marker clears when this changes (verdict landed) or times out.
  const sceneNotesSig = useCallback((eventId: string) => allNotesRef.current
    .filter((n) => (n.event_id ?? '') === eventId)
    .map((n) => `${n.id}:${n.state}:${(n.progress_log ?? '').length}`)
    .sort().join('|'), []);
  useEffect(() => {
    allNotesRef.current = allNotes;
    setReviewingScenes((cur) => {
      if (cur.size === 0) return cur;
      const next = new Map<string, { at: number; sig: string }>();
      let changed = false;
      for (const [eid, m] of cur) {
        if (sceneNotesSig(eid) === m.sig && Date.now() - m.at < 100000) next.set(eid, m);
        else changed = true;
      }
      return changed ? next : cur;
    });
  }, [allNotes, autoLog, sceneNotesSig]);
  // Fast poll while the peer is rereading (the 45s ambient poll is too slow
  // to feel causal); reverts to ambient cadence when nothing is in flight.
  useEffect(() => {
    if (reviewingScenes.size === 0) return;
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') void refreshNotes(); }, 8000);
    return () => window.clearInterval(t);
  }, [reviewingScenes.size, refreshNotes]);

  // §6 — open a note's thread (restore prior turns) / send a turn.
  const openDiscuss = useCallback((n: ScreenplayNote) => {
    setDiscussNote(n); setDiscussTurns([]); setDiscussError(''); setDiscussInput('');
    const a = authRef.current;
    if (!a || !storyId) return;
    setDiscussLoading(true);
    getNoteThread({ projectId: storyId, noteId: n.id }, a.token)
      .then((res) => setDiscussTurns(res.turns ?? []))
      .catch(() => { /* fresh thread */ })
      .finally(() => setDiscussLoading(false));
  }, [storyId]);
  const sendDiscuss = useCallback(async () => {
    const n = discussNote; const msg = discussInput.trim();
    const a = authRef.current;
    if (!n || !msg || !a || !storyId || discussBusy) return;
    setDiscussInput(''); setDiscussError('');
    setDiscussTurns((cur) => [...cur, { role: 'writer', content: msg }]);
    setDiscussBusy(true);
    try {
      const res = await noteDiscuss({ projectId: storyId, noteId: n.id, message: msg }, a.token);
      setDiscussTurns((cur) => [...cur, res.peerTurn]);
    } catch (e: any) {
      setDiscussError(String(e?.message ?? e));
    } finally {
      setDiscussBusy(false);
    }
  }, [discussNote, discussInput, discussBusy, storyId]);
  useEffect(() => {
    const el = discussScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [discussTurns, discussBusy, discussNote]);

  // ---- Pins layout engine. Positions are in the scroll container's CONTENT
  // coordinates (not viewport), and the markers render as absolute children of
  // .paginated-canvas, so the browser scrolls them with the pages: no per-frame
  // JS, no shake. For each note we match its verbatim anchor to a paragraph
  // (within its scene region), take that line's content-Y, and place a marker in
  // the page's right margin. Pages stay pristine (§0a): the mark lives in the
  // margin, never on the words; the note itself pops on hover.
  const normAnchor = useCallback((s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim(), []);
  const relayoutPins = useCallback(() => {
    const editors = getAllEditorsRef.current?.() ?? [];
    if (editors.length === 0) { setPinGeom(new Map()); return; }
    // The scroll container (.paginated-canvas) is our positioning context.
    const canvas = (editors[0].view.dom.closest('.paginated-canvas') as HTMLElement | null) ?? null;
    if (canvas !== canvasEl) setCanvasEl(canvas);
    if (!canvas || allNotes.length === 0) { if (allNotes.length === 0) setPinGeom(new Map()); return; }
    const canvasRect = canvas.getBoundingClientRect();
    const scrollTop = canvas.scrollTop;
    const scrollLeft = canvas.scrollLeft;
    // toContentY/X: viewport rect -> content coordinate inside the canvas.
    const toContentY = (top: number) => top - canvasRect.top + scrollTop;
    const toContentX = (right: number) => right - canvasRect.left + scrollLeft;
    // 1. CHEAP text walk (no layout reads): candidate paragraphs. Page right
    //    edge (content X) from each editor's content box.
    type Cand = { ed: Editor; pos: number; region: string | null; textNorm: string; head: boolean; blockId: string };
    const cands: Cand[] = [];
    // Text-column right edge = the ProseMirror box right MINUS its right padding
    // (the screenplay page margins are the editor's padding: 1in top/right/btm,
    // 1.5in left). Using the box right (or the page card) lands markers ~1in too
    // far, out at the page edge; subtracting the padding puts them in the actual
    // right margin, beside the text, on any scene regardless of line length.
    let pageRightX = 0;
    // Region persists ACROSS page editors: a scene's continuation paragraphs
    // on later pages carry no data-scene-id of their own (FIL-529 sibling bug:
    // resetting per page stuck every cross-page note at its scene head).
    let region: string | null = null;
    for (const ed of editors) {
      try {
        const dom = ed.view.dom as HTMLElement;
        const padR = parseFloat(getComputedStyle(dom).paddingRight) || 0;
        pageRightX = Math.max(pageRightX, toContentX(dom.getBoundingClientRect().right - padR));
      } catch { /* ignore */ }
      ed.state.doc.descendants((node: any, pos: number) => {
        if (node.type?.name !== 'paragraph') return true;
        const tag = node.attrs?.['data-scene-id'];
        if (tag) region = String(tag);
        cands.push({ ed, pos, region, textNorm: normAnchor(String(node.textContent ?? '')), head: !!tag, blockId: String(node.attrs?.['data-block-id'] ?? '') });
        return false; // don't descend into inline content
      });
    }
    if (cands.length === 0) { setPinGeom(new Map()); return; }
    // Marker gutter sits just right of the page's text column; cards sit just
    // right of the markers, filling whatever right-margin space the centered
    // page leaves (the page is NOT shifted — Ben's call). cardW is derived from
    // that space in the render.
    const gutterX = pageRightX + 12;
    const cardX = pageRightX + 30;
    // Read a candidate paragraph's content-coord rect (viewport rect converted).
    const rectOf = (p: Cand): { top: number; left: number; width: number; height: number } | null => {
      try {
        const r = (p.ed.view.nodeDOM(p.pos) as HTMLElement | null)?.getBoundingClientRect?.();
        if (r && r.height > 0) return { top: toContentY(r.top), left: toContentX(r.left), width: r.width, height: r.height };
      } catch { /* ignore */ }
      return null;
    };
    // 2. Match each note to a paragraph (or the whole scene for scene-level
    //    notes with no line anchor), reading rects only for what we need.
    const raw: Array<{ id: string; top: number; found: boolean; hl: PinHL | null }> = [];
    for (const n of allNotes) {
      const inRegion = cands.filter((p) => p.region === (n.event_id ?? ''));
      const pool = inRegion.length ? inRegion : cands;
      const a = normAnchor(n.anchor);
      const sceneLevel = !a; // empty anchor = a whole-scene note (schema §7)
      let hl: PinHL | null = null;
      let top: number | null = null;
      let found = false;
      if (sceneLevel && inRegion.length) {
        // Whole-scene highlight: from the scene head to the last paragraph.
        const firstP = inRegion.find((p) => p.head) ?? inRegion[0];
        const lastP = inRegion[inRegion.length - 1];
        const fr = rectOf(firstP);
        const lr = lastP === firstP ? fr : rectOf(lastP);
        if (fr) {
          top = fr.top;
          hl = { left: fr.left, top: fr.top, width: fr.width, height: Math.max(fr.height, (lr ? lr.top + lr.height : fr.top + fr.height) - fr.top) };
          found = true; // intentional scene-level note, not drift
        }
      } else {
        let target: Cand | undefined;
        // Block-id first: deterministic identity. Block present + anchor text
        // still in it = intact; block present + text changed = EDITED (found
        // false) but the marker FOLLOWS the line instead of the scene head.
        const bid = n.anchor_block_id || '';
        if (bid) {
          const byBlock = pool.find((p) => p.blockId === bid) ?? cands.find((p) => p.blockId === bid);
          if (byBlock) { target = byBlock; found = !!a && byBlock.textNorm.includes(a); }
        }
        if (!target && a) {
          target = pool.find((p) => p.textNorm && p.textNorm.includes(a))
            ?? pool.find((p) => p.textNorm.length > 8 && a.includes(p.textNorm));
          found = !!target;
        }
        if (!target) target = inRegion.find((p) => p.head) ?? inRegion[0] ?? pool[0];
        if (target) {
          const r = rectOf(target);
          if (r) { top = r.top; hl = r; }
          // Range anchor: the highlight runs start line through end line.
          const endBid = n.anchor_end_block_id || '';
          const ae = normAnchor(n.anchor_end ?? '');
          if (r && (endBid || ae)) {
            const startIdx = pool.indexOf(target);
            const tail = startIdx >= 0 ? pool.slice(startIdx + 1) : pool;
            const endTarget = (endBid ? (tail.find((p) => p.blockId === endBid) ?? cands.find((p) => p.blockId === endBid)) : undefined)
              ?? (ae ? tail.find((p) => p.textNorm && p.textNorm.includes(ae)) : undefined);
            const er = endTarget ? rectOf(endTarget) : null;
            if (er && er.top >= r.top) {
              hl = { left: Math.min(r.left, er.left), top: r.top, width: Math.max(r.width, er.width), height: (er.top + er.height) - r.top };
            }
          }
        }
      }
      if (top != null) raw.push({ id: n.id, top, found, hl });
    }
    // 3. Two stacked columns (sorted by content-Y): the small MARKERS (tight
    //    de-overlap so bullets on adjacent lines don't touch) and the taller
    //    CARDS in the rail (collision by estimated height, for the show-all
    //    mode). `lineTop` keeps the true line Y (marker + hover-card anchor);
    //    `hl` keeps the true line rect for the highlight.
    raw.sort((x, y) => x.top - y.top);
    const byId = new Map(allNotes.map((n) => [n.id, n]));
    // Cards fill the right margin the centered page leaves; estimate height from
    // that width so the show-all stack doesn't overlap.
    const cardW = Math.min(300, Math.max(150, canvasRect.width - cardX - 12));
    const charsPerLine = Math.max(16, Math.floor(cardW / 7));
    const estCardHeight = (n?: ScreenplayNote) => (n ? 56 + Math.ceil(Math.max(1, n.diagnosis.length) / charsPerLine) * 19 : 92);
    const geom = new Map<string, PinG>();
    let mCursor = -Infinity;
    let cCursor = -Infinity;
    for (const r of raw) {
      const markerTop = Math.max(r.top, mCursor + 24);
      mCursor = markerTop;
      const cardTop = Math.max(r.top - 6, cCursor + 10);
      cCursor = cardTop + estCardHeight(byId.get(r.id));
      geom.set(r.id, { markerTop, markerX: gutterX, cardX, lineTop: r.top, cardTop, found: r.found, hl: r.hl });
    }
    // Skip the state update (and re-render) when nothing moved: content-Y is
    // scroll-invariant, so this only changes on reflow/resize, not on scroll.
    const sig = Array.from(geom.entries()).map(([id, g]) => `${id}:${g.markerTop | 0}:${g.cardTop | 0}:${g.markerX | 0}:${g.found ? 1 : 0}:${g.hl ? (g.hl.top | 0) + 'x' + (g.hl.width | 0) : ''}`).join('|');
    if (sig === pinSigRef.current) return;
    pinSigRef.current = sig;
    setPinGeom(geom);
  }, [allNotes, normAnchor, canvasEl]);

  // Recompute pin content-positions whenever notes exist (independent of the
  // all/hover toggle — markers show in both): on resize and a light interval
  // that catches content reflow (typing above a note shifts its line, and the
  // editor mounts/remounts async so the first layout may need a retry). NOT on
  // scroll — the pins are inside the scroll container and move natively.
  const notesVisible = notesLoaded && allNotes.length > 0;
  // One-shot margin INVITATION (Marko 2026-08-23): on a story where the peer
  // has never left a note, anchor a quiet dashed card at the last block of
  // the first written scene — the same margin the pins will later occupy, at
  // the moment pages exist to read. Dies forever on dismiss or first read
  // (notes existing kills the eligibility). Geometry walk mirrors
  // relayoutPins' coordinate math but only needs one paragraph rect.
  // Not in the sandbox's draft (Ben, 2026-10-15): the Peer is not on the
  // sandbox, so it does not offer itself there.
  const inviteEligible = !embedded && notesLoaded && allNotes.length === 0 && !inviteDismissed && !readingScene && !readingDraft;
  useEffect(() => {
    if (!inviteEligible) { setInviteGeom(null); return; }
    let raf = 0;
    const compute = () => {
      const editors = getAllEditorsRef.current?.() ?? [];
      if (editors.length === 0) { setInviteGeom(null); return; }
      const canvas = (editors[0].view.dom.closest('.paginated-canvas') as HTMLElement | null) ?? null;
      if (canvas !== canvasEl) setCanvasEl(canvas);
      if (!canvas) { setInviteGeom(null); return; }
      // Target: the active scene if written, else the first written scene.
      const writable = (id: string) => { const st = statusById.get(id); return st === 'written' || st === 'stale'; };
      const rows = navSections.flatMap((sec) => sec.scenes);
      const target = (activeSceneId && writable(activeSceneId) ? activeSceneId : rows.find((sc) => writable(sc.eventId))?.eventId) ?? null;
      if (!target) { setInviteGeom(null); return; }
      const canvasRect = canvas.getBoundingClientRect();
      const scrollTop = canvas.scrollTop;
      const scrollLeft = canvas.scrollLeft;
      let region: string | null = null;
      let pageRightX = 0;
      let last = null as { ed: any; pos: number } | null;
      for (const ed of editors) {
        try {
          const dom = ed.view.dom as HTMLElement;
          const padR = parseFloat(getComputedStyle(dom).paddingRight) || 0;
          pageRightX = Math.max(pageRightX, dom.getBoundingClientRect().right - padR - canvasRect.left + scrollLeft);
        } catch { /* ignore */ }
        ed.state.doc.descendants((node: any, pos: number) => {
          if (node.type?.name !== 'paragraph') return true;
          const tag = node.attrs?.['data-scene-id'];
          if (tag) region = String(tag);
          if (region === target) last = { ed, pos };
          return false;
        });
      }
      if (!last) { setInviteGeom(null); return; }
      try {
        const r = (last.ed.view.nodeDOM(last.pos) as HTMLElement | null)?.getBoundingClientRect?.();
        if (!r || r.height === 0) { setInviteGeom(null); return; }
        const x = pageRightX + 24;
        const w = Math.max(150, Math.min(230, canvas.clientWidth - x - 14));
        setInviteGeom({ top: r.top - canvasRect.top + scrollTop, x, w, eventId: target });
      } catch { setInviteGeom(null); }
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; compute(); }); };
    schedule();
    window.addEventListener('resize', schedule);
    const iv = window.setInterval(schedule, 900);
    return () => { window.removeEventListener('resize', schedule); window.clearInterval(iv); if (raf) cancelAnimationFrame(raf); };
  }, [inviteEligible, navSections, statusById, activeSceneId, canvasEl]);
  const dismissInvite = useCallback(() => {
    setInviteDismissed(true);
    try { localStorage.setItem(`ff-peer-invite-${storyId}`, '1'); } catch { /* fine */ }
  }, [storyId]);
  useEffect(() => {
    if (!notesVisible) return;
    let raf = 0;
    const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; relayoutPins(); }); };
    schedule();
    window.addEventListener('resize', schedule);
    const iv = window.setInterval(schedule, 400);
    return () => {
      window.removeEventListener('resize', schedule);
      window.clearInterval(iv);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [notesVisible, relayoutPins]);

  // ---- Jump to a note's line: scroll the paragraph its anchor lives on into
  // view and focus it, and flag the note for a brief highlight.
  const jumpToNote = useCallback((n: ScreenplayNote) => {
    const eventId = n.event_id ?? '';
    const editors = getAllEditorsRef.current?.() ?? [];
    const a = normAnchor(n.anchor);
    let hit: { ed: Editor; pos: number } | null = null;
    let headHit: { ed: Editor; pos: number } | null = null;
    let region: string | null = null;
    for (const ed of editors) {
      ed.state.doc.descendants((node: any, pos: number) => {
        if (hit) return false;
        if (node.type?.name !== 'paragraph') return true;
        const tag = node.attrs?.['data-scene-id'];
        if (tag) region = String(tag);
        if (n.anchor_block_id && String(node.attrs?.['data-block-id'] ?? '') === n.anchor_block_id) { hit = { ed, pos }; return false; }
        if (region !== eventId) return false;
        if (!headHit && tag) headHit = { ed, pos };
        if (a) {
          const t = normAnchor(String(node.textContent ?? ''));
          if (t && t.includes(a)) { hit = { ed, pos }; return false; }
        }
        return false;
      });
      if (hit) break;
    }
    // hit/headHit are mutated inside the descendants closure, which TS's flow
    // analysis can't see (it narrows them to null); assert the runtime type.
    const loc = (hit ?? headHit) as { ed: Editor; pos: number } | null;
    if (!loc) return;
    try {
      const dom = loc.ed.view.nodeDOM(loc.pos) as HTMLElement | null;
      dom?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      loc.ed.chain().focus().setTextSelection(Math.min(loc.pos + 1, loc.ed.state.doc.content.size)).run();
      if (eventId) setActiveSceneId(eventId);
    } catch { /* ignore */ }
    setFocusNoteId(n.id);
    window.setTimeout(() => setFocusNoteId((c) => (c === n.id ? null : c)), 1600);
  }, [normAnchor]);

  // ---- Live CLIPPING for the Review docket. The excerpt is a WINDOW into the
  // current document, never stored text: walk the ProseMirror docs (state only,
  // no layout reads), find the note's anchor line inside its scene region, and
  // return it with a little context. Anchor states: intact (verbatim match in
  // the current pages), moved (scene present but the line no longer matches —
  // the writer edited it; the stored quote renders as "from an earlier draft"),
  // gone (the scene region is absent from the document). Deterministic
  // edited-detection (block id + hash stamped on the Note) is a later backend
  // add; this snippet-match version is the FE-only approximation.
  type ClipLine = { text: string; lineType: string; hl: boolean };
  type Clip = { state: 'intact' | 'moved' | 'gone'; pageNo: number | null; lines: ClipLine[]; span?: number };
  const getClipForNote = useCallback((n: ScreenplayNote): Clip => {
    const editors = getAllEditorsRef.current?.() ?? [];
    type Line = { text: string; lineType: string; region: string | null; pageNo: number; blockId: string };
    const lines: Line[] = [];
    // Region persists ACROSS page editors: a scene's continuation paragraphs on
    // the next page carry no data-scene-id tag of their own.
    let region: string | null = null;
    editors.forEach((ed, pi) => {
      ed.state.doc.descendants((node: any) => {
        if (node.type?.name !== 'paragraph') return true;
        const tag = node.attrs?.['data-scene-id'];
        if (tag) region = String(tag);
        const text = String(node.textContent ?? '');
        if (text.trim()) lines.push({ text, lineType: String(node.attrs?.['data-line-type'] ?? ''), region, pageNo: pi + 1, blockId: String(node.attrs?.['data-block-id'] ?? '') });
        return false;
      });
    });
    const inRegion = lines.filter((l) => l.region === (n.event_id ?? ''));
    if (inRegion.length === 0) return { state: 'gone', pageNo: null, lines: [] };
    const a = normAnchor(n.anchor);
    if (!a) {
      // Whole-scene note: the window is the scene's opening (slugline lit).
      const head = inRegion.slice(0, 3);
      return { state: 'intact', pageNo: head[0]?.pageNo ?? null, lines: head.map((l, i) => ({ text: l.text, lineType: l.lineType, hl: i === 0 })) };
    }
    let idx = n.anchor_block_id ? inRegion.findIndex((l) => l.blockId === n.anchor_block_id) : -1;
    if (idx < 0) idx = inRegion.findIndex((l) => normAnchor(l.text).includes(a));
    if (idx < 0) idx = inRegion.findIndex((l) => { const t = normAnchor(l.text); return t.length > 8 && a.includes(t); });
    if (idx < 0) return { state: 'moved', pageNo: inRegion[0]?.pageNo ?? null, lines: [] };
    // Range anchor: the clip is the SPAN (first 3 + fold + last past 6 lines).
    let endIdx = idx;
    if (n.anchor_end || n.anchor_end_block_id) {
      if (n.anchor_end_block_id) endIdx = inRegion.findIndex((l, j) => j > idx && l.blockId === n.anchor_end_block_id);
      if (endIdx <= idx && n.anchor_end) {
        const ae = normAnchor(n.anchor_end);
        endIdx = inRegion.findIndex((l, j) => j > idx && normAnchor(l.text).includes(ae));
      }
      if (endIdx <= idx) endIdx = idx;
    }
    if (endIdx > idx) {
      const span = inRegion.slice(idx, endIdx + 1);
      const total = span.length;
      const mk = (l: Line): ClipLine => ({ text: l.text, lineType: l.lineType, hl: true });
      const spanLines: ClipLine[] = total <= 6
        ? span.map(mk)
        : [...span.slice(0, 3).map(mk), { text: `· · · ${total - 4} lines · · ·`, lineType: 'fold', hl: false }, mk(span[total - 1])];
      return { state: 'intact', pageNo: inRegion[idx].pageNo, lines: spanLines, span: total };
    }
    const from = Math.max(0, idx - 2);
    const to = Math.min(inRegion.length - 1, idx + 1);
    return {
      state: 'intact',
      pageNo: inRegion[idx].pageNo,
      lines: inRegion.slice(from, to + 1).map((l, i) => ({ text: l.text, lineType: l.lineType, hl: from + i === idx })),
    };
  }, [normAnchor]);

  // Fire every pending/dirty check immediately (no grace, no scratch
  // settle): tab-hide and leaving the script view. (Sync has its own loop
  // in syncNow.)
  const flushExtractions = useCallback(() => {
    if (manualOnlyRef.current) return; // manual-only: no auto trigger fires
    for (const [eventId, timer] of graceTimersRef.current) {
      window.clearTimeout(timer);
      graceTimersRef.current.delete(eventId);
      fireExtract(eventId);
    }
    if (prevActiveRef.current) fireExtract(prevActiveRef.current);
    fireExtract(SCRATCH, { hard: true });
  }, [fireExtract]);

  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flushExtractions(); };
    document.addEventListener('visibilitychange', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      // Leaving the script view: extract what changed, immediately.
      flushExtractions();
    };
  }, [flushExtractions]);

  // Manual sync: save + extract everything dirty, on demand. Works in every
  // trigger-blind case and is the primary control in manual-only mode later.
  const syncNow = useCallback(() => {
    console.info('[freeform-script] syncNow');
    void runSave();
    // Check EVERY region against the extraction baseline, not just pending ones.
    // Scenes the server marked stale at load go through as manual (writer
    // intent: skip the session baseline + delta floor; the backend hash still
    // dedups a true no-op). Each changed scene extracts once, from its
    // current pages.
    const texts = collectRegionTexts();
    const serverStale = serverStaleRef.current;
    for (const [eventId] of texts) {
      if (!baselineRef.current.has(eventId)) continue;
      if (serverStale.has(eventId)) {
        serverStale.delete(eventId); // re-added by fireExtract if the enqueue fails
        fireExtract(eventId, { manual: true });
      } else {
        fireExtract(eventId);
      }
    }
    fireExtract(SCRATCH, { hard: true });
  }, [runSave, collectRegionTexts, fireExtract]);

  // Highlight-extract host-bar button DROPPED (Ben, 2026-07-09): the manual
  // path is Sync + the stale-gate. fireExtract keeps the {manual,
  // attentionHint} mode and the backend keeps attentionHint support, so a
  // future selection-driven affordance is a one-liner to re-add.

  // Locate a scene's anchor across the page editors. Returns the editor + pos.
  const findAnchor = useCallback((eventId: string): { ed: Editor; pos: number } | null => {
    const editors = getAllEditorsRef.current?.() ?? [];
    for (const ed of editors) {
      let found: number | null = null;
      ed.state.doc.descendants((node: any, pos: number) => {
        if (found !== null) return false;
        if (node.type?.name === 'paragraph' && String(node.attrs?.['data-scene-id'] ?? '') === eventId) {
          found = pos;
          return false;
        }
        return true;
      });
      if (found !== null) return { ed, pos: found };
    }
    return null;
  }, []);

  // Create an unwritten scene's anchor at its SPINE position: right after the
  // end of the nearest preceding scene that has a region (document start when
  // none). This is the EXPLICIT chosen-region act — unwritten scenes render
  // nowhere until the writer starts them from the panel.
  // Regions the writer DECLARED this session by opening them from the rail.
  // Two jobs, both resting on the same fact (the writer chose this scene on
  // purpose):
  //   1. while still empty, the anchor is provisional and sweeps on exit, so
  //      clicking around the rail leaves no blank lines in the pages;
  //   2. once written into, the walker binds that text to the scene instead
  //      of rerouting it to the open tail. Scene identity has to live on a
  //      real paragraph, and an anchor is that paragraph.
  const declaredAnchorsRef = useRef<Set<string>>(new Set());
  // The sweep is defined below, next to findAnchor; the scene-exit effect runs
  // above it and reaches it through this ref.
  const sweepAnchorRef = useRef<((eventId: string) => void) | null>(null);

  // Leaving a scene the writer never wrote into: take the anchor back out.
  // Every guard here has to hold, because removing a paragraph that DOES
  // carry pages would delete the writer's work:
  //   1. this session inserted it (never a region loaded from the server),
  //   2. the scene is still unwritten (a cleared scene keeps its region so
  //      the keep-or-trash decision stays live),
  //   3. the anchor paragraph is empty, and
  //   4. it is the region's only paragraph, so nothing follows it before the
  //      next scene's tag or the end of the document.
  const sweepEmptyAnchor = useCallback((eventId: string) => {
    if (!declaredAnchorsRef.current.has(eventId)) return;
    if ((statusByIdRef.current.get(eventId) ?? 'unwritten') !== 'unwritten') {
      declaredAnchorsRef.current.delete(eventId);
      return;
    }
    const loc = findAnchor(eventId);
    if (!loc) { declaredAnchorsRef.current.delete(eventId); return; }
    try {
      const node: any = loc.ed.state.doc.nodeAt(loc.pos);
      if (!node || node.type?.name !== 'paragraph' || node.content.size > 0) return;
      // Anything of the writer's between this anchor and the next scene tag
      // means the region is in use, whatever the anchor line itself holds.
      let bare = true;
      loc.ed.state.doc.descendants((n: any, pos: number) => {
        if (pos <= loc.pos || !bare) return pos <= loc.pos;
        if (n.type?.name !== 'paragraph') return true;
        const tag = String(n.attrs?.['data-scene-id'] ?? '');
        if (tag && tag !== eventId) { bare = true; return false; }
        bare = false;
        return false;
      });
      if (!bare) return;
      loc.ed.chain().deleteRange({ from: loc.pos, to: loc.pos + node.nodeSize }).run();
      declaredAnchorsRef.current.delete(eventId);
    } catch (e) {
      console.warn('[freeform-script] anchor sweep failed', { eventId, error: e });
    }
  }, [findAnchor]);

  sweepAnchorRef.current = sweepEmptyAnchor;

  const insertSceneAnchor = useCallback((eventId: string): { ed: Editor; pos: number } | null => {
    const editors = getAllEditorsRef.current?.() ?? [];
    if (editors.length === 0) return null;
    const order = spineOrderRef.current;
    const idx = order.indexOf(eventId);
    // Nearest preceding scene WITH a region in the doc.
    let predecessor: { ed: Editor; pos: number } | null = null;
    for (let i = idx - 1; i >= 0; i--) {
      predecessor = findAnchor(order[i]);
      if (predecessor) break;
    }
    let targetEd: Editor;
    let insertPos: number;
    if (!predecessor) {
      targetEd = editors[0];
      insertPos = 0;
    } else {
      // End of the predecessor's region: scan from its anchor to the next
      // tagged paragraph (any scene) or the end of that page editor's doc.
      targetEd = predecessor.ed;
      let end = targetEd.state.doc.content.size;
      let passedAnchor = false;
      targetEd.state.doc.descendants((node: any, pos: number) => {
        if (pos < predecessor!.pos) return true;
        if (pos === predecessor!.pos) { passedAnchor = true; return true; }
        if (!passedAnchor) return true;
        const tag = node.attrs?.['data-scene-id'];
        if (node.type?.name === 'paragraph' && tag && String(tag) !== eventId) {
          end = Math.min(end, pos);
          return false;
        }
        return true;
      });
      insertPos = end;
    }
    try {
      // Provisional until written into: leaving without typing sweeps it (see
      // sweepEmptyAnchor). Only anchors inserted here are ever swept, so a
      // region that came back from the server is never touched.
      declaredAnchorsRef.current.add(eventId);
      targetEd
        .chain()
        .insertContentAt(insertPos, {
          type: 'paragraph',
          // A truly EMPTY anchor: no placeholder text, no CSS hint. The
          // navigator highlight is the only indicator of which scene the
          // caret is in — nothing appears in the pages the writer didn't
          // write (Ben, 2026-07-07).
          attrs: {
            'data-line-type': 'scene',
            'data-scene-id': eventId,
          },
        })
        .run();
      return findAnchor(eventId);
    } catch (e) {
      console.warn('[freeform-script] anchor insert failed', e);
      return null;
    }
  }, [findAnchor]);

  // ---- Deep link: scroll the document to a scene's region and place the
  // caret there (the caret placement IS the "chosen region" signal). For an
  // unwritten scene, the panel click CREATES the region first.
  const scrollToScene = useCallback((eventId: string) => {
    let loc = findAnchor(eventId);
    if (!loc) loc = insertSceneAnchor(eventId);
    if (!loc) return;
    try {
      // Scene one's region opens with the title page when the script has
      // one (its head paragraph IS the first title line). "Go to scene one"
      // means the slugline, so step past title lines to the first script
      // paragraph of the region.
      let pos = loc.pos;
      const doc = loc.ed.state.doc;
      for (;;) {
        const n = doc.nodeAt(pos);
        if (!n || n.type.name !== 'paragraph' || n.attrs?.lineType !== 'title') break;
        const next = pos + n.nodeSize;
        if (next >= doc.content.size) break;
        pos = next;
      }
      const dom = loc.ed.view.nodeDOM(pos) as HTMLElement | null;
      dom?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      loc.ed.chain().setTextSelection(Math.min(pos + 1, loc.ed.state.doc.content.size)).run();
      // Focus the VIEW, not the chain. A rail row is not focusable, so the
      // browser blurs the editor to BODY on mousedown, and TipTap's chained
      // .focus() does not bring it back: the event log for a rail click read
      // mousedown, focusout to BODY, click, and no focusin at all. The caret
      // was never placed, in the one flow whose whole job is to place it
      // (Ben, 2026-09-08). The mousedown preventDefault on the row stops the
      // blur happening in the first place; this is the belt to that braces.
      loc.ed.view.focus();
      setActiveSceneId(eventId);
    } catch { /* ignore */ }
  }, [findAnchor, insertSceneAnchor]);

  // ---- Cleared-scene decision (FIL-520 round 4, Ben's UX): a red-dot scene
  // (pages deleted, undecided) resolves by the writer's hand. KEEP = the
  // outline slot stays (acknowledge server-side so the red settles across
  // sessions); TRASH = the existing soft-delete, spine heals. Never a modal.
  const resolveCleared = useCallback(async (eventId: string, choice: 'keep' | 'trash') => {
    const a = authRef.current;
    if (!a || !storyId) return;
    try {
      if (choice === 'keep') {
        await ackSceneCleared({ projectId: storyId, eventId }, a.token);
        setStatusById((cur) => {
          const next = new Map(cur);
          next.set(eventId, 'unwritten');
          return next;
        });
      } else {
        await deleteCard({ cardId: eventId, projectId: storyId }, a.token);
        // Rebuild the document + navigator from server truth (cheap: the
        // trashed scene had no pages; the remount is behind the loading gate).
        setReloadTick((t) => t + 1);
      }
    } catch (e) {
      console.warn('[freeform-script] cleared-scene decision failed', { eventId, choice, error: e });
    }
  }, [storyId]);

  // ---- "+ New scene": the writer declares a scene from the navigator. It is
  // created as a card, spliced into the spine right after the ACTIVE scene
  // (appended when none), inherits the anchor's sequence, gets its anchor
  // inserted in the document, and receives the caret. Structure stays
  // writer-declared; extraction never invents scenes.
  // ---- "+ Scene" on an EMPTY sequence (Ben, 2026-09-08). Empty-only on
  // purpose: a sequence that already has scenes has an unambiguous anchor
  // (append after its last), and that path is the fold/peel work, not this.
  // Position derives from the SEQUENCE's own rank, since there is no scene to
  // anchor to: the new scene precedes the first scene of the next sequence
  // that has one, else follows the last scene of the previous sequence that
  // does. The card is created immediately so it has an id to write into, and
  // the proxy card opens in CONFIRM mode: an accidental click leaves a card
  // the writer named, not a stray.
  // Opening the namer costs NOTHING: no network, no placeholder card. The
  // first build created the card on click and only then opened the popup,
  // which put three round trips plus a graph refresh in front of the writer
  // (Ben: "there is a delay after hitting the +Scene button"). The card is
  // now minted on CONFIRM, with the writer's own title, so there is also no
  // "New scene" placeholder to strand.
  // The peer reads PAGES. A scene with nothing written, or a sequence whose
  // scenes are all empty, has nothing for it to read, so the button is absent
  // rather than present-and-disabled: a control that can never fire here is
  // noise on the rail (Ben, 2026-09-08).
  const scenePageable = useCallback((eventId: string) => {
    const st = statusById.get(eventId);
    return st === 'written' || st === 'stale';
  }, [statusById]);
  // The namer is a two-step form. Step 1 NAMES the scene; step 2 PLACES it,
  // and only then is anything minted. "+ Scene" on an empty sequence skips
  // step 2 (fixed: true) because the sequence's own rank already fixes the
  // position; "+ New scene" runs both steps.
  type PendingScene = {
    seqId: string | null;
    afterEventId: string | null;
    title: string;
    description: string;
    top: number;
    step: 'name' | 'place';
    fixed: boolean;
  };
  const [pendingScene, setPendingScene] = useState<PendingScene | null>(null);
  const pendingSceneRef = useRef<PendingScene | null>(null);
  pendingSceneRef.current = pendingScene;
  // A freshly minted, UNPLACED scene, held while the wall is up. Same shape as
  // the corkboard's fresh-card placement: the card exists, has no position on
  // the spine, and the writer drops it onto a seam to give it one.
  const [placingScene, setPlacingScene] = useState<{ cardId: string; title: string } | null>(null);
  const [wallOpen, setWallOpen] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  // The form takes the slot beside the rail, so whichever card is in it goes.
  // The sequence card in particular is the one the pointer was just on when
  // "+ Scene" was clicked, and it would otherwise sit under the form.
  const clearHoverCards = useCallback(() => {
    if (seqCardTimer.current) { window.clearTimeout(seqCardTimer.current); seqCardTimer.current = null; }
    setProxyCard(null);
    setSeqCardIdx(null);
  }, []);
  const openSceneNamer = useCallback((seqId: string, top: number) => {
    clearHoverCards();
    setPendingScene({ seqId, afterEventId: null, title: '', description: '', top, step: 'name', fixed: true });
  }, [clearHoverCards]);
  const openScenePlacer = useCallback((top: number) => {
    clearHoverCards();
    setPendingScene({ seqId: null, afterEventId: null, title: '', description: '', top, step: 'name', fixed: false });
  }, [clearHoverCards]);


  // `slot` overrides the pending scene's own position. Picking a slot in step
  // 2 both sets the position and confirms, and a setState would not be visible
  // to this closure in the same tick, so the pick is passed straight through.
  const confirmNewScene = useCallback(async (slot?: { seqId: string | null; after: string | null }) => {
    const a = authRef.current;
    const base = pendingScene;
    if (!a || !storyId || !base) return;
    const pend: PendingScene = slot ? { ...base, seqId: slot.seqId, afterEventId: slot.after } : base;
    const t = pend.title.trim();
    if (!t) return;
    setConfirmBusy(true);
    try {
      const secs = navSections;
      // WHERE. Two ways in. A fixed pending scene ("+ Scene" on an empty
      // sequence) derives its position from that sequence's rank: it goes
      // before the first scene of the next populated sequence, else after the
      // last scene of the previous one. A placed pending scene carries the
      // slot the writer picked, and `before` is whatever currently follows it.
      let before: string | null = null;
      let after: string | null = null;
      if (pend.fixed) {
        const idx = secs.findIndex((x) => x.seqId === pend.seqId);
        for (let i = idx + 1; i < secs.length && !before; i++) {
          if (secs[i].scenes.length) before = secs[i].scenes[0].eventId;
        }
        if (!before) {
          for (let i = idx - 1; i >= 0 && !after; i--) {
            if (secs[i].scenes.length) after = secs[i].scenes[secs[i].scenes.length - 1].eventId;
          }
        }
      } else {
        const order = spineOrderRef.current;
        after = pend.afterEventId;
        if (after) {
          const i = order.indexOf(after);
          before = i >= 0 ? (order[i + 1] ?? null) : null;
        } else {
          // Head of a section: the new scene lands in front of that section's
          // first scene, and behind whatever preceded it in the spine.
          const sec = secs.find((x) => x.seqId === pend.seqId);
          const first = sec?.scenes[0]?.eventId ?? null;
          before = first ?? null;
          const i = first ? order.indexOf(first) : -1;
          after = i > 0 ? order[i - 1] : null;
        }
      }
      const res = await createCard(
        {
          kind: 'event', projectId: storyId, userId: a.userId, workingName: t,
          ...(pend.description.trim() ? { description: pend.description.trim() } : {}),
        },
        a.token,
      );
      // A same-titled card already exists: nothing to mint, just go to it.
      if ('exists' in res && res.exists) { setPendingScene(null); scrollToScene(res.cardId); return; }
      if (!('created' in res) || !res.created) return;
      // Close the namer as soon as the card is real. The nesting and ordering
      // edges below are best-effort and the writer should not wait on them.
      setPendingScene(null);
      const newId = res.entity.id;
      // Nest, then ORDER EXPLICITLY. The ordering edge is written here rather
      // than left to any splice: the tail splice appends after the spine's
      // end, which is exactly wrong for a scene that belongs earlier.
      if (pend.seqId) {
        try { await tagSequenceContains({ projectId: storyId, sequenceId: pend.seqId, eventId: newId }, a.token); } catch { /* best-effort */ }
      }
      try {
        // Inserting BETWEEN two scenes means cutting the edge they share
        // first, or the spine forks and the reader gets two successors.
        if (after && before) {
          try { await untagEventPrecedes({ fromEventId: after, toEventId: before, projectId: storyId }, a.token); } catch { /* the edge may not exist */ }
        }
        if (after) await tagEventPrecedes({ fromEventId: after, toEventId: newId, projectId: storyId }, a.token);
        if (before) await tagEventPrecedes({ fromEventId: newId, toEventId: before, projectId: storyId }, a.token);
      } catch { /* best-effort; the writer can re-order */ }
      // Same as the wall drop: show it in the rail now, reconcile after. Only
      // the loader effect builds the rail and the document's scene regions, so
      // without the local insert the scene stays invisible until a reload.
      setNavSections((cur) => {
        const next = cur.map((sec) => ({ ...sec, scenes: [...sec.scenes] }));
        const at = next.findIndex((x) => x.seqId === pend.seqId);
        const row: NavScene = { eventId: newId, scNo: 0, title: t };
        if (at >= 0) next[at].scenes.push(row);
        let n = 1;
        for (const sec of next) for (const sc of sec.scenes) sc.scNo = n++;
        return next;
      });
      setStatusById((cur) => new Map(cur).set(newId, 'unwritten'));
      setSceneCount((c) => c + 1);
      void refreshGraph();
      setReloadTick((t) => t + 1);
    } finally {
      setConfirmBusy(false);
    }
  }, [storyId, pendingScene, navSections, refreshGraph, scrollToScene]);

  // "+ New scene": mint the card from the form, then hand it to the WALL. The
  // card is real but has no position on the spine until the writer drops it,
  // which is the corkboard's fresh-card flow (New then Scene) brought over to
  // the script surface so both surfaces place a scene the same way.
  const mintAndPlace = useCallback(async () => {
    const a = authRef.current;
    const pend = pendingScene;
    if (!a || !storyId || !pend) return;
    const t = pend.title.trim() || 'Untitled scene';
    setConfirmBusy(true);
    try {
      const res = await createCard(
        {
          kind: 'event', projectId: storyId, userId: a.userId, workingName: t,
          ...(pend.description.trim() ? { description: pend.description.trim() } : {}),
        },
        a.token,
      );
      if ('exists' in res && res.exists) { setPendingScene(null); scrollToScene(res.cardId); return; }
      if (!('created' in res) || !res.created) return;
      setPendingScene(null);
      // Straight to the wall. No refresh first: the wall renders from
      // graphData and explicitly excludes the card being placed, so a round
      // trip here only makes the writer wait to see the board.
      setPlacingScene({ cardId: res.entity.id, title: t });
      setWallOpen(true);
    } finally {
      setConfirmBusy(false);
    }
  }, [storyId, pendingScene, refreshGraph, scrollToScene]);

  // The drop lands. placeStagedCard applies the whole pick server-side:
  // containment, the before/after position, and the one PRECEDES link that a
  // between-seam drop replaces. The splice is not re-derived here.
  const onWallDrop = useCallback(async (pick: GridPick) => {
    const a = authRef.current;
    const card = placingScene;
    setWallOpen(false);
    if (!a || !storyId || !card) return;
    try {
      await placeStagedCard(
        {
          projectId: storyId, userId: a.userId, cardId: card.cardId,
          placement: {
            targetId: pick.targetId,
            ...(pick.position ? { position: pick.position } : {}),
            ...(pick.containment ? { containment: pick.containment } : {}),
            ...(pick.nextId ? { nextId: pick.nextId } : {}),
          },
        },
        a.token,
      );
      // The rail is rebuilt only by the loader effect, so a placement used to
      // be invisible until a full reload of entities + braindumps + scene
      // texts, with the editor remounting behind the loading gate. That reload
      // is the latency (Ben, 2026-09-08). Insert the row where the pick says
      // it goes, then let the reload reconcile in its own time.
      setNavSections((cur) => {
        const next = cur.map((sec) => ({ ...sec, scenes: [...sec.scenes] }));
        const row: NavScene = { eventId: card.cardId, scNo: 0, title: card.title };
        const seqAt = next.findIndex((x) => x.seqId === pick.targetId);
        if (seqAt >= 0) {
          // Target is a SEQUENCE: before it, inside at the end, or outside.
          if (pick.position === 'before') next[seqAt].scenes.unshift(row);
          else if (pick.containment === 'none') next.splice(seqAt + 1, 0, { seqId: null, title: '', color: '', scenes: [row] });
          else next[seqAt].scenes.push(row);
        } else {
          // Target is a SCENE: the row lands beside it in its own section.
          for (const sec of next) {
            const i = sec.scenes.findIndex((sc) => sc.eventId === pick.targetId);
            if (i >= 0) { sec.scenes.splice(pick.position === 'before' ? i : i + 1, 0, row); break; }
          }
        }
        let n = 1;
        for (const sec of next) for (const sc of sec.scenes) sc.scNo = n++;
        return next;
      });
      setStatusById((cur) => new Map(cur).set(card.cardId, 'unwritten'));
      setSceneCount((c) => c + 1);
    } catch (e) {
      console.warn('[freeform-script] place-staged-card failed', e);
    }
    // The DOCUMENT still needs its region for the new scene, and only the
    // loader builds those. It runs after the rail is already right, so the
    // rebuild is no longer the thing the writer waits on to see the placement.
    void refreshGraph();
    setReloadTick((t) => t + 1);
  }, [storyId, placingScene, refreshGraph]);


  // ---- Active-region tracking: the scene whose region holds the caret.
  // Walk pages in order up to the focused editor's selection, keeping the
  // last data-scene-id seen (untagged paragraphs belong to the scene above).
  const updateActiveScene = useCallback((focused: Editor) => {
    const editors = getAllEditorsRef.current?.() ?? [];
    let current: string | null = null;
    for (const ed of editors) {
      const limit = ed === focused ? ed.state.selection.from : Infinity;
      let done = false;
      ed.state.doc.descendants((node: any, pos: number) => {
        if (done) return false;
        if (pos > limit) { done = true; return false; }
        const tag = node.attrs?.['data-scene-id'];
        if (tag) current = String(tag);
        return true;
      });
      if (ed === focused) break;
    }
    setActiveSceneId(current);
  }, []);

  const scheduleSave = useCallback(() => {
    saveTrackerRef.current.edited();
    setSaveState('dirty');
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => { saveTimerRef.current = null; void runSave(); }, 3000);
  }, [runSave]);

  // Review & send compares the SERVER's pages: the edit typed in the last 3 s
  // must reach the server first, or the review misses it and the send is then
  // refused ("Something changed while you were reviewing").
  const flushScriptSave = useCallback(async () => {
    // Mid-carve the saves are frozen (the carve flushed what was armed before
    // it froze them): killing a timer here would leave 'dirty' with nothing armed.
    if (carvingRef.current) return;
    if (saveTimerRef.current) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
    await runSave();
  }, [runSave]);
  coworkHolderRef.current.flush = flushScriptSave;

  // ---- The cowork writes pages too (lib/fdxSync) -----------------------------
  // The screenplay stays editable while a Final Draft or Fountain file coworks
  // the story, so the engine writes scene pages next to this editor: a file
  // save lands on a card whose text did not change here (its 3-way never
  // applies over text changed here), and "Use Final Draft's" replaces the text
  // here on purpose. This document was built before that write, so it is
  // rebuilt from the server once nothing typed here is waiting to save.
  // Otherwise it would keep showing, and on the next edit save again, the text
  // the file replaced, which would then go back to the file as a change to send.
  const reloadAfterCoworkWrite = useCallback(() => {
    // a carve reloads on its own (already reloading: what it read may be older)
    if (!coworkWrotePagesRef.current || (carvingRef.current && carvingRef.current !== 'reload')) return;
    // A cowork dialog is open in the bar: the rebuild would unmount it (it
    // runs when the dialog closes). The modal keeps the writer out of the pages.
    if (coworkDialogOpenRef.current) return;
    const st = saveStateRef.current;
    if (st === 'dirty' || st === 'saving' || st === 'error') return; // typed text saves first
    if (saveTimerRef.current) return; // a debounced save is still armed
    coworkWrotePagesRef.current = false;
    setReloadTick((t) => t + 1);
  }, []);
  // The cowork engine holds its page writes while text typed here is waiting
  // to save (or saving), and while a carve writes: that text lands first and
  // its 3-way decides with it (syncCoworkPending). The release when the page
  // goes away waits for the last save (the unmount belt below).
  useEffect(() => {
    syncCoworkPending();
  }, [saveState, syncCoworkPending]);
  const onCoworkDialogChange = useCallback((open: boolean) => {
    coworkDialogOpenRef.current = open;
    if (open) return;
    if (carveReloadPendingRef.current) {
      // the carve that finished under the dialog rebuilds the page now
      carveReloadPendingRef.current = false;
      setReloadTick((t) => t + 1);
      return;
    }
    reloadAfterCoworkWrite();
  }, [reloadAfterCoworkWrite]);
  useEffect(() => {
    if (!storyId) return;
    const onCoworkSynced = (e: Event) => {
      const d = (e as CustomEvent<{ storyId?: string; summary?: { saved?: number }; resolvedConflict?: { choice?: string }; resolved?: unknown }>).detail;
      if (!d || d.storyId !== storyId) return;
      // A round that saved pages, "Use Final Draft's", Keep/Trash on a scene
      // the file lost. Not the echo of a send: it moves no pages.
      const wrote = (d.summary?.saved ?? 0) > 0 || d.resolvedConflict?.choice === 'file' || !!d.resolved;
      if (!wrote) return;
      coworkWrotePagesRef.current = true;
      reloadAfterCoworkWrite();
    };
    window.addEventListener('ff-fdx-synced', onCoworkSynced);
    return () => window.removeEventListener('ff-fdx-synced', onCoworkSynced);
  }, [storyId, reloadAfterCoworkWrite]);
  // The save that was in the way landed: the rebuild that waited runs now.
  useEffect(() => {
    if (saveState === 'saved' || saveState === 'idle') reloadAfterCoworkWrite();
  }, [saveState, reloadAfterCoworkWrite]);

  // Editor-ready: hook the update stream for the debounced save (the same
  // posture Scripts.tsx takes).
  const attachedRef = useRef<Editor | null>(null);
  const selTimerRef = useRef<number | null>(null);
  // IDLE SETTLE (Ben, 2026-09-11: "it seems to only work if I jump to the
  // board"). Every carve trigger was an EXIT: a scene change, a blur, Sync.
  // A writer who keeps writing in the tail never exits, so the tail sat
  // unextracted until they left. A pause after the last edit is the other
  // settle signal. It schedules the ordinary tail check (same grace, same
  // gates: content floor, unchanged hash, one generation at a time), so a
  // pause inside a bound scene costs nothing and an unchanged tail re-fires
  // nothing. Manual-only still suppresses it, inside scheduleExtractCheck.
  const TAIL_IDLE_MS = 20000;
  const tailIdleRef = useRef<number | null>(null);
  const handleEditorReady = useCallback((editor: Editor) => {
    if (attachedRef.current === editor) return;
    attachedRef.current = editor;
    editor.on('update', () => {
      scheduleSave();
      if (tailIdleRef.current) window.clearTimeout(tailIdleRef.current);
      tailIdleRef.current = window.setTimeout(() => {
        tailIdleRef.current = null;
        console.info('[freeform-script] tail idle settle');
        scheduleExtractCheck(SCRATCH);
      }, TAIL_IDLE_MS);
      // Rolling last-good-walk snapshot (the torn-down-walk guard's source
      // of truth): refreshed shortly after every edit, while editors are
      // certainly alive.
      if (snapTimerRef.current) window.clearTimeout(snapTimerRef.current);
      snapTimerRef.current = window.setTimeout(() => refreshWalkSnapshot(), 400);
    });
    editor.on('selectionUpdate', () => {
      if (selTimerRef.current) window.clearTimeout(selTimerRef.current);
      selTimerRef.current = window.setTimeout(() => updateActiveScene(editor), 200);
    });
    // Blur = scene exit (the single-scene case: with one scene there is no
    // "other scene" to move the caret to, so leaving the PAGES is the exit
    // signal). Same grace; refocus cancels.
    editor.on('blur', () => {
      const cur = prevActiveRef.current;
      if (cur) scheduleExtractCheck(cur);
      scheduleExtractCheck(SCRATCH); // unbound scratch checks on blur too
    });
    editor.on('focus', () => {
      // Coming back to the pages cancels pending exit checks: the active
      // scene's AND the scratch buffer's (in the unbound phase there is no
      // active scene, so the scratch timer is the one a quick blur-and-back
      // must not leave armed).
      for (const id of [prevActiveRef.current, SCRATCH]) {
        if (!id) continue;
        const pending = graceTimersRef.current.get(id);
        if (pending) {
          window.clearTimeout(pending);
          graceTimersRef.current.delete(id);
        }
      }
    });
    // Seed the extraction baseline from the loaded document (once), so
    // unchanged imported/saved content never triggers an extraction — only
    // what the writer actually changes this session does. The backend hash
    // remains the cross-session truth.
    window.setTimeout(() => {
      if (extractBaselineRef.current.size === 0) {
        extractBaselineRef.current = collectRegionTexts();
      }
      // Seed the last-good-walk snapshot too, so an exit BEFORE the first
      // edit still has a trusted walk to fall back to.
      refreshWalkSnapshot();
    }, 800);
  }, [scheduleSave, updateActiveScene, collectRegionTexts, refreshWalkSnapshot, scheduleExtractCheck]);

  // Background-work watcher: cheap poll of the two in-flight signals (refs
  // don't re-render; identical setState values bail out, so this is quiet).
  useEffect(() => {
    const t = window.setInterval(() => {
      setBgBusy(Boolean(scratchEnqueuedRef.current) || pendingScenesRef.current > 0);
    }, 1500);
    return () => window.clearInterval(t);
  }, []);

  // Register the scene-boundary guard on every page editor (pages mount and
  // remount progressively; the WeakSet keeps registration idempotent).
  useEffect(() => {
    const t = window.setInterval(() => {
      for (const ed of getAllEditorsRef.current?.() ?? []) {
        if (boundaryGuardedEditors.has(ed)) continue;
        try {
          ed.registerPlugin(sceneBoundaryGuard());
          boundaryGuardedEditors.add(ed);
        } catch { /* editor mid-teardown: retry next tick */ }
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, []);

  // Tab-hide / unmount belts. Leaving the page (or the story) saves what is
  // typed, and only THEN lets the cowork engine run the rounds it held for this
  // story: released first, a held round raced this last save and one side's
  // text was overwritten without a copy (lib/scriptCoworkSave). That save goes
  // out AT ONCE, never after the ones still running: a late answer would send
  // this document over what the script, open again, saved since. Only the
  // release waits for them and for a carve (it holds the engine while it
  // writes); after the page is gone none of them touches the hold again.
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') void runSave(); };
    document.addEventListener('visibilitychange', onHide);
    const carves = carveRunsRef.current; // the same Sets for the page's whole life
    const saves = savesInFlightRef.current;
    const holder = coworkHolderRef.current;
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      if (saveTimerRef.current) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
      void runSave({ leaving: true }); // joins `saves`
      const running = [...saves, ...carves.values()];
      void releaseAfterFinalSave(() => Promise.allSettled(running), () => {
        if (storyId) setFdxScriptPending(storyId, false, holder);
      });
    };
  }, [runSave, storyId]);

  // Minimal storyData for the editor's AI hooks: freeform has no S1-S9
  // outline; the panels degrade gracefully or get their own lane later (the
  // screenplay peer is the eventual replacement).
  const storyData = useMemo(
    () => ({ storyId: storyId ?? '', title: 'Script', story_metadata: {}, segments: [] }),
    [storyId],
  );

  const statusLabel =
    placing ? 'Placing your new scenes… (typing is paused)'
    : saveState === 'dirty' ? 'Unsaved changes'
    : saveState === 'saving' ? 'Saving…'
    : saveState === 'saved' ? 'Saved'
    : saveState === 'error' ? 'Save failed — copy your text'
    : '';

  if (loading) {
    // Same mark as the board's loading state, so the two doors read as one
    // app (Ben 2026-08-23). ThemeCtx wraps it because the mark reads the
    // corkboard theme context, which this page doesn't otherwise provide.
    return (
      <div style={{ minHeight: embedded ? '100%' : '100vh', background: theme === 'dark' ? '#0a0a0b' : '#f7f3ea', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif' }}>
        <ThemeCtx.Provider value={theme}>
          <CorkboardLoading label="Loading script…" sub="Laying your scenes out on the page." minHeight="0" />
        </ThemeCtx.Provider>
      </div>
    );
  }
  if (error) {
    return (
      <div style={{ minHeight: embedded ? '100%' : '100vh', background: '#0a0a0b', color: '#f87171', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif' }}>
        {error}
      </div>
    );
  }

  return (
    // HoverTip reads the mode off ThemeCtx, so the provider has to sit above
    // everything that carries a tooltip, not just the two subtrees that used
    // to need it. The nested providers below are now redundant but harmless.
    <ThemeCtx.Provider value={theme}>
    <div
      className={scoped ? `ff-scoped-shell${theme === 'dark' ? ' ff-dark' : ''}${embedded ? ' ff-embedded' : ''}` : undefined}
      style={{
        display: 'flex', flexDirection: 'column',
        height: embedded ? '100%' : '100vh', background: embedded ? 'transparent' : (theme === 'dark' ? '#0a0a0b' : '#faf6ee'),
        // Native form controls + scrollbars follow the theme (the outline
        // rail's bar was the light one on the dark theme).
        colorScheme: theme === 'dark' ? 'dark' : 'light',
        ...(scoped && !embedded ? dotGrid(theme === 'dark') : null),
      }}
    >
      {/* FOCUS (script-only view): the bar folds away by animating its grid
          row to 0fr; clipped only while folded or moving, so its menus can
          still drop below it. */}
      {/* Above the element toolbar (sticky, z 100): the Peer and Export menus
          drop down out of this bar and over it. At 20 the toolbar's labels
          showed through the menu (FIL-735). */}
      <div
        style={{ display: 'grid', gridTemplateRows: isFullscreen ? '0fr' : '1fr', transition: `grid-template-rows ${FOCUS_MS}ms ${FOCUS_EASE}`, flexShrink: 0, position: 'relative', zIndex: 110 }}
        onTransitionEnd={(e) => { if (e.target === e.currentTarget) setChromeClipped(isFullscreen); }}
        aria-hidden={isFullscreen || undefined}
      >
      <div style={{ minHeight: 0, overflow: chromeClipped ? 'hidden' : 'visible', opacity: isFullscreen ? 0 : 1, transition: `opacity ${FOCUS_MS - 80}ms ease` }}>
      {/* The freeform bar — this is the part that differs from the outline
          workflow's page (no beat sidebar, no outline chrome). */}
      <div className="ff-script-bar" style={{
        flexShrink: 0, display: 'flex', alignItems: 'center', gap: 14, padding: '10px 18px',
        background: scoped ? (theme === 'dark' ? 'rgba(10,10,11,0.55)' : 'rgba(250,246,238,0.55)') : (theme === 'dark' ? 'rgba(10,10,11,0.94)' : 'rgba(255,255,255,0.94)'),
        borderBottom: `1px solid ${theme === 'dark' ? (scoped ? 'rgba(35,35,40,.8)' : '#232328') : (scoped ? 'rgba(232,224,210,.8)' : '#e8e0d2')}`,
        fontFamily: 'system-ui, sans-serif',
        // Toolbar theme tokens: the .ff-tb-* classes (injected <style> below)
        // read these, so hover/active states stay in CSS and both themes work.
        ...(theme === 'dark'
          ? { '--tb-ink': '#ececf0', '--tb-ink-h': '#ffffff', '--tb-on-ink': '#16161a', '--tb-hair': '#26262c', '--tb-mut': '#8a8a93', '--tb-txt': '#c9c9d1', '--tb-hov': 'rgba(255,255,255,0.055)', '--tb-peer': PEER_BLUE, '--tb-peer-bg': 'rgba(84,191,219,0.13)', '--tb-peer-bg-h': 'rgba(84,191,219,0.2)',
              '--tb-sync': '#ff8c42', '--tb-sync-bg': 'rgba(255,107,53,0.12)', '--tb-sync-bd': 'rgba(255,140,66,0.5)', '--tb-sync-bg-h': 'rgba(255,107,53,0.2)', '--tb-sync-bd-h': 'rgba(255,140,66,0.8)',
              '--tb-q-bd': 'rgba(255,140,66,0.4)', '--tb-q-bg': 'rgba(255,140,66,0.16)', '--tb-q-bg-h': 'rgba(255,140,66,0.28)' }
          // Light: --tb-mut was #8a8578 (3.7:1); the warm quiet holds 5.3:1 for the
          // 11.5px chrome text. The sync/board orange is the deeper #c2410c (4.8:1
          // on its tint) — #ff8c42 sat at 2.1:1 there. Peer text uses the ink blue.
          : { '--tb-ink': '#1d2230', '--tb-ink-h': '#2c3244', '--tb-on-ink': '#ffffff', '--tb-hair': '#e3dbcb', '--tb-mut': '#736b5e', '--tb-txt': '#4a4a45', '--tb-hov': 'rgba(0,0,0,0.045)', '--tb-peer': PEER_BLUE_INK, '--tb-peer-bg': 'rgba(15,127,159,0.10)', '--tb-peer-bg-h': 'rgba(15,127,159,0.16)',
              '--tb-sync': '#c2410c', '--tb-sync-bg': 'rgba(217,72,15,0.10)', '--tb-sync-bd': 'rgba(194,65,12,0.45)', '--tb-sync-bg-h': 'rgba(217,72,15,0.18)', '--tb-sync-bd-h': 'rgba(194,65,12,0.8)',
              '--tb-q-bd': 'rgba(194,65,12,0.4)', '--tb-q-bg': 'rgba(194,65,12,0.12)', '--tb-q-bg-h': 'rgba(194,65,12,0.2)' }),
      } as React.CSSProperties}>
        <span data-tour="script-board" className={`ff-board-wrap${pendingQuestions > 0 ? ' has-q' : ''}`}>
        <a
          href={`/freeform/${storyId}`}
          className="ff-board-link"
          onClick={(e) => {
            e.preventDefault();
            // Fire the exit extractions NOW, while the document walk is
            // still healthy — the unmount cleanup's walk can be torn down
            // (degraded guard drops it) and the tail would wait for the
            // next trigger. With streaming, the board shows the cards
            // arriving right as it opens.
            void runSave();
            flushExtractions();
            // Wipe LEFT back to the board (the mirror of the board's
            // wipe-right in): navigation fires while the screen is covered.
            if (embedded) { embedded.onClose(); return; }
            // A story on the merged board (2026-11-13) goes back to the sandbox.
            playPageWipe('left', () => routerNavigate(scopeSceneId || (graphData as any)?.merged ? `/freeform/${storyId}/sandbox` : `/freeform/${storyId}`));
          }}
          aria-label="Back to the board"
        >
          {/* The mirror of the board's Script button (Ben, 2026-11-14): an
              ink fill, the arrow leaning left, the way the page wipes. */}
          <svg className="ff-board-arrow" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M19 12H5" /><path d="m11 6-6 6 6 6" /></svg>
          Board
        </a>
        {/* QUESTIONS WAITING (Ben, 2026-09-11): the count is part of the Board
            button's own shape, a filled segment that grows out of the same
            outline. Same door: it lands on the board with the panel open on
            the questions. */}
        {pendingQuestions > 0 && (
          <HoverTip
            text={`${pendingQuestions} question${pendingQuestions === 1 ? '' : 's'} from your pages ${pendingQuestions === 1 ? 'is' : 'are'} waiting on the board. Answer there; nothing is lost while you write.`}
            placement="bottom-right"
            accent="#ff8c42"
            width={230}
          >
          <button
            className="ff-board-q"
            onClick={() => {
              void runSave();
              flushExtractions();
              playPageWipe('left', () => routerNavigate(`/freeform/${storyId}`, { state: { openPanel: 'staged' } }));
            }}
          >
            <span style={{ whiteSpace: 'nowrap' }}>
              {pendingQuestions} question{pendingQuestions === 1 ? '' : 's'}
            </span>
          </button>
          </HoverTip>
        )}
        </span>
        <span style={{ color: theme === 'dark' ? '#e6e6ea' : '#1a1a1a', fontSize: 14, fontWeight: 700 }}>{scoped ? 'Sandbox' : 'Script'}</span>
        <span style={{ color: '#6b6b74', fontSize: 12 }}>
          {scoped ? 'one parked scene, its pages' : `${sceneCount} scene${sceneCount === 1 ? '' : 's'} from your outline`}
        </span>
        <div style={{ flex: 1 }} />
        {/* Right cluster: ambient state (status dot, auto-sync) | peer group
            (Notes | Review, joined) | the ONE primary action (Sync board).
            Only the primary carries a tinted fill at rest; state lives in the
            dot and the peer group's active half, not in five competing colors. */}
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          {statusLabel && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, fontWeight: 500, color: !placing && saveState === 'error' ? '#f87171' : 'var(--tb-mut)', paddingRight: 2, whiteSpace: 'nowrap' }}>
              <span style={{
                width: 6, height: 6, borderRadius: '50%', flexShrink: 0,
                background: placing ? '#eab308' : saveState === 'error' ? '#f87171' : saveState === 'saved' ? '#4ade80' : saveState === 'saving' ? '#eab308' : (theme === 'dark' ? '#5a5a63' : '#b5ad9d'),
                animation: placing || saveState === 'saving' ? 'ffblink 1.1s ease-in-out infinite' : 'none',
              }} />
              {statusLabel}
            </span>
          )}
          <span style={{ position: 'relative', display: 'inline-flex' }}>
            <button
              className="ff-tb-btn ff-tb-ghost"
              onClick={() => setExportMenuOpen((v) => !v)}
              title="Download the script as a PDF or a Final Draft file"
            >
              Export
            </button>
            {exportMenuOpen && (
              <>
                <div onClick={() => setExportMenuOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 1200 }} />
                <div style={{
                  position: 'absolute', top: 32, right: 0, width: 220, zIndex: 1201, padding: 6,
                  background: theme === 'dark' ? '#1a1a1e' : '#fffdf7', borderRadius: 11,
                  border: `1px solid ${theme === 'dark' ? '#2e2e35' : '#e3dbcb'}`,
                  boxShadow: '0 14px 40px rgba(0,0,0,0.4)',
                }}>
                  {([['pdf', 'PDF', 'Industry format, ready to send'], ['fdx', 'Final Draft (.fdx)', 'Opens in Final Draft and Fade In']] as const).map(([fmt, label, sub]) => (
                    <button
                      key={fmt}
                      className="ff-peer-menu-item"
                      onClick={() => void exportScript(fmt)}
                      style={{
                        display: 'block', width: '100%', textAlign: 'left', padding: '8px 10px', borderRadius: 7,
                        border: 'none', background: 'transparent', cursor: 'pointer', fontFamily: 'system-ui, sans-serif',
                      }}
                    >
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: theme === 'dark' ? '#e6e6ea' : '#2c2c28' }}>{label}</div>
                      <div style={{ fontSize: 11, color: theme === 'dark' ? '#8a8a93' : '#8a8578', marginTop: 2 }}>{sub}</div>
                    </button>
                  ))}
                </div>
              </>
            )}
          </span>
          <button
            className="ff-tb-btn ff-tb-ghost"
            onClick={toggleManualOnly}
            title={manualOnly
              ? 'Auto-sync is off: the outline updates only via Sync, Extract scene, and peer asks. Click to turn auto-sync back on.'
              : 'Auto-sync is on: scenes update the outline as you finish them. Click to switch to manual-only.'}
            style={manualOnly ? { color: '#eab308' } : undefined}
          >
            {manualOnly ? 'Auto-sync off' : 'Auto-sync on'}
          </button>
          {/* Auto-merge is off the bar (Ben, 2026-11-18): a merged board updates
              by default now, so the switch no longer chose anything a writer
              could see. The setting and its toggle are kept. */}
          {SHOW_AUTOMERGE && (
          <>
          <HoverTip
            text={justWrite
              ? 'Auto-merge is on: all changes in your script auto-apply to the board. The board lists every change when you go back.'
              : 'Auto-merge is off: changes from your script may hold for your approval on the board.'}
            placement="bottom-left"
            accent={PEER_BLUE}
            width={250}
          >
          <button
            data-tour="script-automerge"
            className="ff-tb-btn ff-tb-ghost"
            onClick={toggleJustWrite}
            style={justWrite ? { color: 'var(--tb-peer)' } : undefined}
          >
            {justWrite ? 'Auto-merge on' : 'Auto-merge off'}
          </button>
          </HoverTip>
          </>
          )}
          <span style={{ width: 1, height: 16, background: 'var(--tb-hair)', flexShrink: 0 }} />
          {/* Peer group — ALWAYS on stage (Marko 2026-08-23: every peer
              affordance used to be hover-revealed or note-gated, so the peer
              was invisible until first use). The identity chip leads; cold it
              is the invitation and opens the scope menu; warm it carries the
              count and the Notes/Review segments as before. */}
          <div data-tour="script-peer-seg" style={{ position: 'relative', display: 'inline-flex' }}>
          <div className="ff-tb-seg" style={{ borderColor: theme === 'dark' ? 'rgba(84,191,219,0.4)' : 'rgba(15,127,159,0.4)', borderRadius: 999 }}>
            <HoverTip
              text="Coverage across the scenes you have written: where your pages do what the card says they are meant to do, and where they come apart. Read one scene, its sequence, or the whole draft."
              placement="bottom-left"
              accent={PEER_BLUE}
              width={240}
              wrapStyle={{ display: 'inline-flex', height: '100%' }}
            >
            <button
              className="ff-tb-btn"
              onClick={() => setPeerMenuOpen((v) => !v)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, color: 'var(--tb-peer)',
                height: '100%', padding: '0 12px', borderRadius: 0, border: 'none',
                background: theme === 'dark'
                  ? 'linear-gradient(135deg, rgba(84,191,219,0.20), rgba(84,191,219,0.08))'
                  : 'linear-gradient(135deg, rgba(15,127,159,0.14), rgba(15,127,159,0.05))',
                boxShadow: notesVisible ? `inset -1px 0 0 ${theme === 'dark' ? 'rgba(84,191,219,0.4)' : 'rgba(15,127,159,0.4)'}` : 'none',
              }}
            >
              <span style={{ display: 'inline-flex', opacity: 0.9 }}><InternIcon size={12} /></span>
              Peer{allNotes.length > 0 ? <span style={{ fontVariantNumeric: 'tabular-nums', opacity: 0.9 }}>· {allNotes.length}</span> : null}
            </button>
            </HoverTip>
            {notesVisible && (
              <>
                <button
                  className={`ff-tb-btn ff-tb-seg-btn${notesOpen ? ' on' : ''}`}
                  onClick={() => setNotesOpen((v) => !v)}
                  title={notesOpen ? 'Hide the peer-note pins in the margin (they show on hover)' : 'Show the peer-note pins in the margin'}
                >
                  Notes
                </button>
                <span className="ff-tb-seg-div" />
                <button
                  className={`ff-tb-btn ff-tb-seg-btn${reviewOpen ? ' on' : ''}`}
                  onClick={() => { if (reviewOpen) { setReviewOpen(false); setDiscussNote(null); } else { setPassIdx(0); setReviewOpen(true); } }}
                  title="Review with the peer: work the notes down, by severity or scene"
                >
                  Review
                </button>
              </>
            )}
          </div>
            {peerMenuOpen && (() => {
              const activeSt = activeSceneId ? (statusById.get(activeSceneId) ?? 'unwritten') : 'unwritten';
              const activeWritable = activeSt === 'written' || activeSt === 'stale';
              const activeMeta = activeSceneId ? sceneLabelById.get(activeSceneId) : undefined;
              const activeSec = navSections.find((sec) => sec.seqId && sec.scenes.some((sc) => sc.eventId === activeSceneId));
              const itemStyle = (enabled: boolean): React.CSSProperties => ({
                display: 'flex', alignItems: 'center', gap: 9, width: '100%', textAlign: 'left',
                padding: '8px 10px', borderRadius: 7, border: 'none', background: 'transparent',
                fontSize: 12.5, fontWeight: 600, fontFamily: 'system-ui, sans-serif',
                color: enabled ? (theme === 'dark' ? '#e6e6ea' : '#2c2c28') : (theme === 'dark' ? '#5c5c66' : '#b0a996'),
                cursor: enabled ? 'pointer' : 'default',
              });
              const scope: React.CSSProperties = { marginLeft: 'auto', fontFamily: 'ui-monospace, monospace', fontSize: 10.5, fontWeight: 500, color: theme === 'dark' ? '#6b6b74' : '#736b5e', maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
              const gl = <span style={{ display: 'inline-flex', color: theme === 'dark' ? PEER_BLUE : PEER_BLUE_INK, flexShrink: 0 }}><InternIcon size={12} /></span>;
              return (
                <>
                  {/* click-away backdrop */}
                  <div onClick={() => setPeerMenuOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 1200 }} />
                  <div style={{
                    position: 'absolute', top: 32, right: 0, width: 296, zIndex: 1201, padding: 8,
                    background: theme === 'dark' ? '#1a1a1e' : '#fffdf7', borderRadius: 11,
                    border: `1px solid ${theme === 'dark' ? '#2e2e35' : '#e3dbcb'}`,
                    boxShadow: theme === 'dark' ? '0 14px 40px rgba(0,0,0,0.4)' : '0 14px 40px rgba(60,40,10,0.14)',
                  }}>
                    <div style={{ padding: '6px 10px 10px', fontSize: 12, lineHeight: 1.55, color: theme === 'dark' ? '#8a8a93' : '#736b5e' }}>
                      The peer reads your pages and measures them against what each scene is <b style={{ color: theme === 'dark' ? '#e6e6ea' : '#2c2c28', fontWeight: 600 }}>meant to do</b>. Notes land in the margin.
                    </div>
                    <button
                      onClick={() => { if (!activeWritable || !activeSceneId) return; setPeerMenuOpen(false); void readScene(activeSceneId); }}
                      className="ff-peer-menu-item" style={itemStyle(!!activeWritable)}
                      title={activeWritable ? undefined : 'Write the scene first, then the peer can read it'}
                      aria-disabled={!activeWritable}
                    >
                      {gl}
                      <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                        <span>Read this scene</span>
                        {/* Greyed out with no reason read as broken (FIL-735). */}
                        {!activeWritable && <span data-peer-scene-hint style={{ fontSize: 11, fontWeight: 500, color: theme === 'dark' ? '#8a8a93' : '#736b5e' }}>{activeSceneId ? 'Write this scene first.' : 'Click into a scene first.'}</span>}
                      </span>
                      <span style={scope}>{activeMeta ? `SC ${String(activeMeta.scNo).padStart(2, '0')}` : ''}</span>
                    </button>
                    {activeSec?.seqId && (() => {
                      const seqPageable = activeSec.scenes.some((sc) => scenePageable(sc.eventId));
                      return (
                      <button
                        onClick={() => { if (!seqPageable) return; setPeerMenuOpen(false); void readSequence(activeSec.seqId!, activeSec.title); }}
                        className="ff-peer-menu-item" style={itemStyle(seqPageable)}
                        title={seqPageable ? undefined : 'Write a scene in this sequence first, then the peer can read it'}
                      >
                        {gl}Read this sequence<span style={scope}>{activeSec.title}</span>
                      </button>
                      );
                    })()}
                    <button
                      onClick={() => { setPeerMenuOpen(false); void readDraft(); }}
                      className="ff-peer-menu-item" style={itemStyle(true)}
                    >
                      {gl}Read the whole draft<span style={scope}>{sceneCount} scene{sceneCount === 1 ? '' : 's'}</span>
                    </button>
                  </div>
                </>
              );
            })()}
          </div>
          <HoverTip
            text={bgBusy
              ? 'Working your pages into the outline. Cards, characters and facts are being updated from what you have written.'
              : 'Save now and work these pages into the outline: scene cards, characters and facts update from what you have written. Happens on its own as you write; this does it immediately.'}
            placement="bottom-left"
            accent="#ff8c42"
            width={240}
          >
          <button
            data-tour="script-sync"
            className="ff-tb-btn ff-tb-sync"
            onClick={syncNow}
          >
            {bgBusy && (
              <span
                style={{
                  width: 11, height: 11, borderRadius: '50%', flexShrink: 0,
                  border: `2px solid ${theme === 'dark' ? 'rgba(255,140,66,0.3)' : 'rgba(194,65,12,0.3)'}`, borderTopColor: 'var(--tb-sync)',
                  display: 'inline-block', animation: 'ffspin 0.9s linear infinite',
                }}
              />
            )}
            {bgBusy ? 'Syncing…' : 'Sync board'}
          </button>
          </HoverTip>
        </div>
      </div>
      </div></div>

      {/* Focus mode's only chrome: the way back, in the corner. Fades in as
          the rest folds away. */}
      <button
        onClick={() => setIsFullscreen(false)}
        title="Back to the full view (Esc)"
        aria-label="Exit script-only view"
        tabIndex={isFullscreen ? 0 : -1}
        style={{
          position: 'fixed', top: 14, right: 18, zIndex: 1200, width: 34, height: 34, borderRadius: 9,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
          border: `1px solid ${theme === 'dark' ? '#2a2a30' : '#e3dbcb'}`,
          background: theme === 'dark' ? 'rgba(19,19,22,0.92)' : 'rgba(255,253,247,0.92)',
          color: theme === 'dark' ? '#a9a9b2' : '#6f6a5e',
          boxShadow: '0 4px 16px rgba(0,0,0,0.25)',
          opacity: isFullscreen ? 1 : 0, transform: isFullscreen ? 'scale(1)' : 'scale(0.9)',
          pointerEvents: isFullscreen ? 'auto' : 'none',
          transition: `opacity 200ms ease ${isFullscreen ? FOCUS_MS - 120 : 0}ms, transform 200ms ${FOCUS_EASE} ${isFullscreen ? FOCUS_MS - 120 : 0}ms`,
        }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M4 14h6v6" /><path d="M20 10h-6V4" /><path d="M14 10l7-7" /><path d="M3 21l7-7" />
        </svg>
      </button>

      {/* Body: left navigator (the outline, in shell form) + the editor. */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', position: 'relative' }}>
        {/* FOCUS (script-only view): the outline rail folds to nothing by
            animating its grid column, so the page slides over. */}
        <div style={{ display: 'grid', gridTemplateColumns: (isFullscreen || scoped) ? '0fr' : '1fr', transition: `grid-template-columns ${FOCUS_MS}ms ${FOCUS_EASE}`, flexShrink: 0 }}>
        <div style={{ minWidth: 0, display: 'flex', overflow: chromeClipped ? 'hidden' : 'visible', opacity: isFullscreen ? 0 : 1, transition: `opacity ${FOCUS_MS - 80}ms ease` }}>
        {/* Outline handle, collapsed state: a slim tab on the body's left edge. */}
        {!navOpen && !scoped && (
          <button onClick={toggleNav} title="Show the outline panel" className="ff-nav-handle" style={{ position: 'absolute', left: 0, top: '50%', transform: 'translateY(-50%)', zIndex: 30, width: 17, height: 54, borderRadius: '0 9px 9px 0', border: `1px solid ${theme === 'dark' ? '#26262c' : '#e3dbcb'}`, borderLeft: 'none', background: theme === 'dark' ? '#131316' : '#fbf8f1', color: theme === 'dark' ? '#8a8a93' : '#8a8578', fontSize: 13, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', boxShadow: '2px 0 10px rgba(0,0,0,0.18)' }}>›</button>
        )}
        {/* Navigator rail — sequences as sections, scenes as rows. Shell, not
            pages: this is where scene-level graph state lives (status now;
            stale/drift later). */}
        {navOpen && (
          <div data-tour="script-nav" style={{ width: navWidth, flexShrink: 0, position: 'relative', borderRight: `1px solid ${theme === 'dark' ? '#1f1f24' : '#e8e0d2'}`, background: theme === 'dark' ? '#0e0e10' : '#fbf8f1', fontFamily: 'system-ui, sans-serif' }}>
          {/* Outline handle, open state: rides the panel's right edge. */}
          <button onClick={toggleNav} title="Hide the outline panel" className="ff-nav-handle" style={{ position: 'absolute', right: -12, top: '50%', transform: 'translateY(-50%)', zIndex: 30, width: 17, height: 54, borderRadius: 9, border: `1px solid ${theme === 'dark' ? '#26262c' : '#e3dbcb'}`, background: theme === 'dark' ? '#131316' : '#fbf8f1', color: theme === 'dark' ? '#8a8a93' : '#736b5e', fontSize: 13, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', boxShadow: theme === 'dark' ? '0 2px 10px rgba(0,0,0,0.22)' : '0 2px 10px rgba(60,40,10,0.10)' }}>‹</button>
          <div className="ff-scroll" style={{ position: 'absolute', inset: 0, overflowY: 'auto', padding: '10px 0 40px' }}>
            {/* Mode C — the draft read: the whole story with the peer. The
                read-through register: the few big notes, or a clean bill. */}
            {(() => {
              const draftCnt = allNotes.filter((n) => n.mode === 'draft').length;
              return (
                <div style={{ padding: '0 10px 8px' }}>
                  <HoverTip
                    text={draftCnt > 0
                      ? `${draftCnt} draft note${draftCnt === 1 ? '' : 's'} already. Read the whole draft again: the peer looks across every scene for the big things, then gives you notes or a clean bill.`
                      : 'The peer reads every scene at once and looks for what only shows up across the whole draft: threads dropped, beats repeated, a promise never paid off.'}
                    placement="bottom-right"
                    accent={PEER_BLUE}
                    width={240}
                    wrapStyle={{ display: 'block' }}
                  >
                  <button
                    onClick={() => { void readDraft(); }}
                    disabled={readingDraft}
                    style={{
                      width: '100%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                      padding: '5px 9px', borderRadius: 6, fontSize: 11, fontWeight: 700, fontFamily: 'system-ui, sans-serif',
                      cursor: readingDraft ? 'default' : 'pointer',
                      // Peer things are peer-blue (Marko 2026-08-23): this is
                      // the peer's biggest gesture, not a view toggle.
                      border: '1px solid rgba(84,191,219,0.4)',
                      background: 'linear-gradient(135deg, rgba(84,191,219,0.16), rgba(84,191,219,0.06))',
                      boxShadow: '0 0 10px rgba(84,191,219,0.15)',
                      color: '#54bfdb',
                    }}
                  >
                    {readingDraft
                      ? <><span style={{ width: 9, height: 9, borderRadius: '50%', border: '2px solid rgba(84,191,219,0.3)', borderTopColor: '#54bfdb', display: 'inline-block', animation: 'ffspin 0.9s linear infinite' }} />Reading the draft…</>
                      : <><span style={{ display: 'inline-flex', opacity: 0.9 }}><InternIcon size={11} /></span>Read the draft{draftCnt > 0 ? ` · ${draftCnt}` : ''}</>}
                  </button>
                  </HoverTip>
                </div>
              );
            })()}
            {navSections.map((sec, si) => (
              <div
                key={sec.seqId ?? `loose-${si}`}
                // The SECTION is the hover space, not the header: the header,
                // its scene rows and the "+ Scene" row are one container, so
                // moving down into the scenes must not read as leaving the
                // sequence (Ben, 2026-09-08).
                {...(sec.seqId
                  ? {
                      onMouseEnter: () => enterSeq(si),
                      onMouseLeave: () => leaveSeq(si),
                    }
                  : {})}
                style={{
                  margin: '0 4px 6px',
                  borderRadius: 7,
                  // Sequence hover: outline the whole section (header + member
                  // scenes) in the sequence's color — the container, in rail form.
                  border: `1px solid ${sec.seqId && hoverSeqIdx === si ? tone(sec.color) : 'transparent'}`,
                  transition: 'border-color 120ms',
                }}
              >
                {sec.seqId && (
                  <div
                    onMouseEnter={(e) => {
                      enterSeq(si);
                      openSeqCard(si, (e.currentTarget as HTMLElement).getBoundingClientRect().top);
                    }}
                    onMouseLeave={() => closeSeqCard(si)}
                    style={{ display: 'flex', alignItems: 'flex-start', gap: 7, padding: '7px 10px 3px' }}
                  >
                    <span style={{ width: 8, height: 8, borderRadius: 2, background: tone(sec.color), flexShrink: 0, marginTop: 2 }} />
                    <span
                      style={{
                        fontSize: 10.5, fontWeight: 800, letterSpacing: 0.5, textTransform: 'uppercase',
                        color: theme === 'dark' ? '#9a9aa4' : '#777', minWidth: 0, flex: 1,
                        ...(hoverSeqIdx === si
                          ? { whiteSpace: 'normal', wordBreak: 'break-word' }
                          : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
                      }}
                    >
                      {sec.title}
                    </span>

                  </div>
                )}
                {sec.scenes.length === 0 && sec.seqId && (
                  <div
                    onMouseEnter={(e) => {
                      enterSeq(si);
                      // Entering by way of "+ Scene" still anchors the card to
                      // this section, not to whichever one was hovered last.
                      openSeqCard(si, (e.currentTarget as HTMLElement).getBoundingClientRect().top - 26);
                    }}
                    onMouseLeave={() => closeSeqCard(si)}
                    onClick={(e) => {
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      openSceneNamer(sec.seqId!, r.top);
                    }}
                    title="Add the first scene to this sequence"
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer',
                      padding: '4px 10px 4px 14px', margin: '0 6px 2px',
                      borderRadius: 6, fontSize: 12, fontWeight: 600,
                      color: pendingScene?.seqId === sec.seqId ? tone(sec.color) : (theme === 'dark' ? '#6b6b74' : '#999'),
                      background: pendingScene?.seqId === sec.seqId
                        ? `${tone(sec.color)}14`
                        : (hoverSeqIdx === si ? (theme === 'dark' ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)') : 'transparent'),
                      transition: 'background 120ms, color 120ms',
                    }}
                  >
                    <span style={{
                      width: 9, height: 9, borderRadius: '50%', flexShrink: 0,
                      border: `1px dashed ${theme === 'dark' ? '#4a4a52' : '#bbb'}`,
                    }} />
                    + Scene
                  </div>
                )}
                {sec.scenes.map((sc) => {
                  const st = statusById.get(sc.eventId) ?? 'unwritten';
                  const active = activeSceneId === sc.eventId;
                  const reading = readingScene === sc.eventId;
                  // The tour's Read beat counts as a hover, and so does a scene
                  // being READ (the row wears the pulsing peer ring).
                  // A hovered row NEVER changes height. It used to grow to fit
                  // the full title plus the Read button, animated over 180ms —
                  // and since Chrome re-evaluates which element is under the
                  // pointer on every frame of that animation, the row below the
                  // one you were leaving kept sliding out from under the cursor.
                  // Ben: "i literally cannot get to SC02". The full title lives
                  // in the proxy card that pops out on hover; the rail row stays
                  // one line and the Read button overlays it.
                  const hovered = hoverSceneId === sc.eventId || tourReadSceneId === sc.eventId || reading;
                  // EXPANSION is the sequence's, not the row's: hovering
                  // anywhere in a sequence unfurls every header inside it, the
                  // container's own title included (Ben, 2026-09-08). Rows
                  // therefore stop moving the moment you are inside a section,
                  // so crossing between them costs no layout at all. HOVER
                  // stays the row's: the tint, the rule and the popout card
                  // still mark the one scene under the pointer.
                  const expanded = hoverSeqIdx === si || hovered;
                  return (
                    <div
                      key={sc.eventId}
                      data-tour={`script-scene-${sc.eventId}`}
                      onClick={() => {
                        // Click = jump. The full card flashes on HOVER now
                        // (proxyHover machinery), not on a second click.
                        scrollToScene(sc.eventId);
                      }}
                      // Do not let the browser blur the editor: the caret has
                      // to survive the trip to the rail and back.
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={(e) => {
                        // The row re-claims its own section: whatever order the
                        // wrapper's enter/leave arrived in after the reflow,
                        // the row under the pointer is the truth.
                        enterSeq(si);
                        closeSeqCard(si);
                        setHoverSceneId(sc.eventId);
                        openProxyHover(sc.eventId, (e.currentTarget as HTMLElement).getBoundingClientRect().top);
                      }}
                      onMouseLeave={() => {
                        setHoverSceneId((c) => (c === sc.eventId ? null : c));
                        scheduleProxyClose();
                      }}
                      style={{
                        display: 'flex', alignItems: expanded ? 'flex-start' : 'center', gap: 8, cursor: 'pointer',
                        position: 'relative',
                        padding: '4px 10px 4px 14px',
                        // Only the BACKGROUND eases. The height change is
                        // instant on purpose: Chrome re-evaluates which element
                        // is under the pointer on every frame of a transition,
                        // so animating this row's height meant the row below it
                        // slid past the cursor for 180ms and could not be
                        // landed on ("i literally cannot get to SC02"). Instant
                        // means one layout pass, committed with the same event
                        // as the hover, so the pointer ends up inside the row it
                        // just entered and stays there.
                        transition: 'background 120ms',
                        background: reading
                          ? (theme === 'dark' ? 'rgba(84,191,219,0.05)' : 'rgba(84,191,219,0.06)')
                          : active
                          ? (theme === 'dark' ? 'rgba(255,107,53,0.10)' : 'rgba(234,88,12,0.08)')
                          : hovered
                          ? (theme === 'dark' ? 'rgba(255,140,66,0.06)' : 'rgba(234,88,12,0.05)')
                          : 'transparent',
                        borderLeft: `2px solid ${reading ? 'transparent' : active ? '#ff6b35' : hovered ? 'rgba(255,107,53,0.45)' : 'transparent'}`,
                        // The peer is reading this scene: the row itself wears
                        // the progress — a pulsing peer-blue ring, no spinner.
                        ...(reading ? { borderRadius: 7, animation: 'ffreadpulse 1.5s ease-in-out infinite' } : {}),
                      }}
                    >
                      <span style={{ fontFamily: 'ui-monospace, monospace', fontSize: 10, fontWeight: 700, color: active || hovered ? '#ff8c42' : '#6b6b74', flexShrink: 0, width: 18, marginTop: expanded ? 2 : 0 }}>
                        {String(sc.scNo).padStart(2, '0')}
                      </span>
                      <span
                        style={{
                          fontSize: 12, color: theme === 'dark' ? (active || hovered ? '#e6e6ea' : '#b9b9c1') : '#333',
                          flex: 1, minWidth: 0,
                          // One line, always. On hover the title gives up WIDTH
                          // to the Read button rather than the row giving up
                          // height, so nothing below this row ever moves.
                          // Clipped to one line at rest, the full title on
                          // hover. The row grows in flow to fit it — no
                          // transition, see the row's comment above.
                          display: 'block', overflow: 'hidden', lineHeight: '18px',
                          paddingRight: reading ? 52 : 0,
                          ...(expanded
                            ? {
                                whiteSpace: 'normal', wordBreak: 'break-word',
                                animation: 'ffunfurl 170ms cubic-bezier(0.32,0.72,0,1)',
                              }
                            : { textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
                        }}
                      >
                        {sc.title}
                      </span>

                      {/* The peer's note COUNT, and nothing else: a bare
                          peer-blue numeral, zero chrome, no layout of its own.
                          The READ action moved into the hover popout card. */}
                      {(() => {
                        const cnt = noteCountByScene.get(sc.eventId) ?? 0;
                        return (
                          <>
                            {reading && (
                              // The ring carries the motion; this just names it.
                              <span style={{ position: 'absolute', right: 10, top: 7, zIndex: 7, fontSize: 9, fontWeight: 700, color: '#54bfdb', opacity: 0.9 }}>
                                Reading…
                              </span>
                            )}
                            {cnt > 0 && <span style={{ fontSize: 10, fontWeight: 700, color: '#54bfdb', fontVariantNumeric: 'tabular-nums', flexShrink: 0, opacity: 0.85 }}>{cnt}</span>}
                          </>
                        );
                      })()}
                      {st === 'cleared' && (
                        // Quiet decision affordance (§0b rule 2): the writer
                        // emptied this scene's pages. Keep = outline slot
                        // stays, red settles; Trash = the card retires and
                        // the spine heals. Never a modal.
                        <span style={{ display: 'flex', gap: 5, flexShrink: 0, alignItems: 'center' }}>
                          <button
                            onClick={(e) => { e.stopPropagation(); void resolveCleared(sc.eventId, 'keep'); }}
                            title="Keep this scene as an outline slot"
                            style={{ border: 'none', background: 'transparent', color: '#9a9aa4', fontSize: 10, fontWeight: 700, cursor: 'pointer', padding: '1px 3px' }}
                          >
                            keep
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); void resolveCleared(sc.eventId, 'trash'); }}
                            title="Move this scene's card to Trash"
                            style={{ border: 'none', background: 'transparent', color: '#ef4444', fontSize: 10, fontWeight: 700, cursor: 'pointer', padding: '1px 3px' }}
                          >
                            trash
                          </button>
                        </span>
                      )}
                      <span
                        title={
                          st === 'cleared' ? 'Pages deleted — keep or trash?'
                          : st === 'stale' ? 'Edited since last extraction'
                          : st === 'written' ? 'Up to date'
                          : 'Unwritten'
                        }
                        style={{
                          width: 7, height: 7, borderRadius: 999, flexShrink: 0, marginTop: hovered ? 4 : 0,
                          background: st === 'written' ? '#4ade80' : st === 'stale' ? '#8b8b93' : st === 'cleared' ? '#ef4444' : 'transparent',
                          border: st === 'unwritten' ? `1px solid ${theme === 'dark' ? '#3a3a42' : '#ccc'}` : 'none',
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            ))}
            {/* Declare a new scene. The writer NAMES it, then PLACES
                it: two steps of one popup form, nothing minted until the
                position is chosen. Extraction never invents structure. */}
            <div style={{ padding: '8px 14px' }}>
              <HoverTip
                text="Name a scene and say what happens in it, then drop it where it goes in the story. Both fields are optional, and nothing is created until you place it."
                placement="top"
                accent="#ff8c42"
                width={240}
                wrapStyle={{ display: 'block' }}
              >
              <button
                data-tour="script-new-scene"
                onClick={(e) => openScenePlacer((e.currentTarget as HTMLElement).getBoundingClientRect().top - 40)}
                style={{
                  width: '100%', padding: '5px 9px', borderRadius: 6, cursor: 'pointer',
                  fontSize: 12, fontWeight: 700, fontFamily: 'system-ui, sans-serif',
                  border: `1px dashed ${theme === 'dark' ? '#3a3a42' : '#d8cfc0'}`,
                  background: 'transparent',
                  color: theme === 'dark' ? '#9a9aa4' : '#777', textAlign: 'left',
                }}
              >
                + New scene
              </button>
              </HoverTip>
            </div>
          </div>
          {/* Resize handle: drag the rail's right edge. */}
          <div
            onMouseDown={startNavResize}
            title="Drag to resize the outline panel"
            style={{ position: 'absolute', top: 0, right: -2, bottom: 0, width: 6, cursor: 'col-resize', zIndex: 5 }}
          />
          </div>
        )}
        </div></div>

        {/* The page column: the cowork bar (when a .fdx or .fountain coworks
            this story) ABOVE the editor, full width. A column, not a row item:
            as a direct child of the body row the bar became a third column
            beside the editor (1.3.5/1.3.6). The review panel's margin lives
            here so the bar and the pages both clear it. */}
        <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column', marginRight: reviewOpen && !isFullscreen ? 484 : 0, transition: 'margin-right 240ms cubic-bezier(0.32,0.72,0,1)' }}>
        {/* THE COWORK BAR: the screenplay stays editable while a file coworks
            the story; what differs from the file is sent to it from here
            (Review & send…), with the file's conflicts, Undo and Backups. */}
        <CoworkBar storyId={storyId} auth={auth} theme={theme} beforeReview={flushScriptSave} onDialogChange={onCoworkDialogChange} />

        {/* THE screenwriting editor, lifted whole. ff-script-host scopes
            freeform-only overrides: the outline's scene-id badge (::after on
            sluglines) renders our long Event vids as noise — regions must be
            invisible in the pages (design doc §0a). */}
        <style>{`
          .ff-script-host .ProseMirror p[data-line-type="scene"]::after { content: none !important; }
          /* Quiet scrollbars for the inner panels (outline rail, Notes /
             Review, discuss): thin thumb, no track — same as the Sandbox's
             .cb-scroll, which this page doesn't get (no corkboard Shell). */
          .ff-scroll { scrollbar-width: thin; scrollbar-color: ${theme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.18)'} transparent; }
          .ff-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
          .ff-scroll::-webkit-scrollbar-track { background: transparent; }
          .ff-scroll::-webkit-scrollbar-corner { background: transparent; }
          .ff-scroll::-webkit-scrollbar-thumb { background: ${theme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.18)'}; border-radius: 3px; }
          .ff-scroll::-webkit-scrollbar-thumb:hover { background: ${theme === 'dark' ? 'rgba(255,255,255,0.26)' : 'rgba(0,0,0,0.3)'}; }
          @keyframes ffspin { to { transform: rotate(360deg); } }
          @keyframes ffreadpulse {
            0%, 100% { box-shadow: inset 0 0 0 1px rgba(84,191,219,0.35), 0 0 6px rgba(84,191,219,0.10); }
            50%      { box-shadow: inset 0 0 0 1px rgba(84,191,219,0.85), 0 0 14px rgba(84,191,219,0.35); }
          }
          @keyframes ffpop { from { opacity: 0; transform: translateY(2px); } to { opacity: 1; transform: translateY(0); } }
          /* The scene row's unfurl. The row's HEIGHT cannot be transitioned —
             Chrome re-targets hover every frame of a transition and the row
             below slides past the cursor — so the box snaps and the revealed
             text carries the motion instead. Transform and opacity never
             affect layout, so this is free. */
          @keyframes ffunfurl { from { opacity: 0.25; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
          .ff-slot-row:hover:not(:disabled) { background: rgba(255,107,53,0.12) !important; border-color: rgba(255,107,53,0.45) !important; color: #ff8c42 !important; }
          @keyframes ffblink { 50% { opacity: 0.25; } }
          @keyframes ffqmorph { from { max-width: 0; opacity: 0; padding-left: 0; padding-right: 0; } to { max-width: 160px; opacity: 1; padding-left: 9px; padding-right: 9px; } }
          .ff-board-wrap { display: inline-flex; align-items: stretch; height: 30px; border-radius: 7px; overflow: hidden; background: var(--tb-ink); box-shadow: 0 1px 4px rgba(29,34,48,.18); transition: box-shadow 160ms ease-out; }
          .ff-board-wrap:hover { box-shadow: 0 4px 14px rgba(29,34,48,.28); }
          .ff-board-link { display: inline-flex; align-items: center; gap: 7px; padding: 0 13px 0 12px; color: var(--tb-on-ink); text-decoration: none; font-size: 12.5px; font-weight: 700; letter-spacing: .1px; white-space: nowrap; transition: background 120ms ease-out; }
          .ff-board-link:hover { background: var(--tb-ink-h); }
          .ff-board-arrow { display: block; transition: transform 160ms cubic-bezier(.2,.7,.2,1); }
          .ff-board-link:hover .ff-board-arrow { transform: translateX(-3px); }
          .ff-board-q { display: inline-flex; align-items: center; height: 100%; margin: 0; padding: 0 9px; border: none; border-left: 1px solid rgba(255,140,66,0.4); border-radius: 0; overflow: hidden; max-width: 160px; cursor: pointer; font-family: inherit; font-size: 11.5px; font-weight: 700; color: #ff8c42; background: rgba(255,140,66,0.16); animation: ffqmorph 320ms cubic-bezier(0.32,0.72,0,1) both; }
          .ff-board-q:hover { background: rgba(255,140,66,0.28); }
          @keyframes ffslidein { from { opacity: 0; transform: translateX(22px); } to { opacity: 1; transform: translateX(0); } }
          @keyframes ffcardin { from { opacity: 0; transform: translateX(-8px) scale(0.98); } to { opacity: 1; transform: none; } }
          .ff-nav-handle { transition: color 160ms, border-color 160ms, background 160ms, transform 160ms; }
          .ff-nav-handle:hover { color: var(--ff-acc) !important; border-color: var(--ff-acc-bd) !important; background: var(--ff-acc-bg) !important; }
          @keyframes ffcardout { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateX(-6px) scale(0.985); } }
          /* Pins ride inside the scroll container: make it the positioning
             context so the markers scroll natively with the pages (no shake).
             The page stays centered; cards fit the existing right margin. */
          .ff-script-host .paginated-canvas { position: relative; }
          /* FIL-641: inside the card the pages are its body. The editor's
             canvas fills what the head leaves; the page sheet keeps its own
             look, on the card's paper. */
          .ff-script-host.ff-scoped > :not([data-testid="scoped-head"]) { flex: 1 1 0; min-height: 0; }
          .ff-script-host.ff-scoped .paginated-canvas { background: var(--ff-scoped-body) !important; }
          .ff-scoped-shell { --ff-scoped-body: #f3efe6; }
          .ff-scoped-shell.ff-dark { --ff-scoped-body: #17171a; }
          /* FIL-641: a parked scene's pages wear the sandbox: the board's dot
             grid behind the sheet and the index card's scene-blue frame on
             it. Nothing inside the sheet changes. */
          .ff-scoped-shell [data-tour="script-peer-seg"], .ff-scoped-shell [data-tour="script-sync"], .ff-scoped-shell .ff-nav-handle { display: none !important; }
          /* EMBEDDED in a sandbox card: the pages and nothing else. The bar,
             the outline rail and the page's own fixed chrome stay away; the
             card around it is the frame. */
          .ff-embedded .ff-script-bar { display: none !important; }
          .ff-embedded [data-tour="script-nav"] { display: none !important; }
          .ff-embedded .ff-notes-toast { display: none !important; }
          /* Screenplay margins: the page text is a fixed 6in column; the editor
             pads 1in both sides, so the 6in column sits left-biased (1in left /
             1.5in right — backwards). Bump the left pad to 1.5in so the column
             carries proper 1.5in-left / 1in-right screenplay margins, and the
             content box equals the text width (markers land beside the text).
             Overrides the inline 96px padding-left; scoped to freeform only.
             Targets the single continuous editor (.paginated-editor-content),
             which now owns the horizontal margins (was .paginated-page-card). */
          .ff-script-host .paginated-canvas .paginated-editor-content { padding-left: 144px !important; }
          /* Standard screenplay element indents (1in = 96px here). The shared
             editor's theme rules use approximate margins; these land the exact
             StudioBinder spec, freeform-scoped. Scene/action/shot/etc. stay at
             the 1.5in left margin (base). The .screenplay-content-area in the
             chain out-specifies the shared .dark-theme/.light-theme rules. */
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="character"] { margin-left: 211px !important; }      /* 3.7in (FD default) */
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="dialogue"] { margin-left: 96px !important; width: 336px !important; }  /* 2.5in to 6.0in (FD default, 3.5in wide) */
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="parenthetical"] { margin-left: 154px !important; width: 240px !important; }  /* 3.1in to 5.6in (FD default) */
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="transition"] { margin-left: 0 !important; width: 576px !important; text-align: right !important; }  /* to 7.5in (right margin) */
          /* FINAL DRAFT SPACE-BEFORE (2026-09-12, Ben's side-by-side paste: a
             blank line was landing before every dialogue and parenthetical,
             costing a quarter of the page). Pinned here so no generic
             paragraph rule can reintroduce it: 2 lines before a scene
             heading, 1 before action, character and transition, 0 before
             parenthetical and dialogue. Lines are 16px (single spacing). */
          /* :not(.pm-page-break-start): the page-break pass injects the break as
             an INLINE margin-top without !important, and a stylesheet !important
             beats it. With these rules unguarded every break was cancelled and
             text ran off the page bottom (Ben, 2026-09-12). */
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="scene"]:not(.pm-page-break-start) { margin-top: 32px !important; }
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="description"]:not(.pm-page-break-start) { margin-top: 16px !important; }
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="character"]:not(.pm-page-break-start) { margin-top: 16px !important; }
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="transition"]:not(.pm-page-break-start) { margin-top: 16px !important; }
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="parenthetical"]:not(.pm-page-break-start) { margin-top: 0 !important; }
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="dialogue"]:not(.pm-page-break-start) { margin-top: 0 !important; }
          /* TITLE PAGE LAYOUT (2026-09-15), the Final Draft defaults: the title
             a third of the way down the sheet, one blank line between title
             lines, two before a credit line ("Written by", "Based on"), and
             the contact block (email, phone, rights) flush left AT the
             bottom (PageBreaks measures that drop). Roles are classes the paragraph node derives from the
             text (Screenwritingline.tsx). The repeated [data-line-type] and
             the :not() raise specificity over the first-child reset below. */
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="title"]:not(.pm-page-break-start):not(.pm-title-push) { margin-top: 16px !important; }
          /* Centre on the SHEET, not the text column: the column sits 1.5in
             from the left edge and 1in from the right, so its centre is a
             quarter inch right of the sheet's. Contact lines stay at the
             margin. */
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="title"]:not(.ff-title-contact) { margin-left: -24px !important; }
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="title"].ff-title-credit:not(.pm-page-break-start):not(.pm-title-push) { margin-top: 48px !important; }
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="title"].ff-title-contact { text-align: left !important; }
          /* The contact block's drop to the sheet bottom is measured and injected
             by PageBreaks (class pm-title-push, inline margin-top); the sheet
             decides, not a fixed gap. */
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type="title"].ff-title-contact:not(.pm-page-break-start):not(.pm-title-push) { margin-top: 16px !important; }
          .ff-script-host .screenplay-content-area .ProseMirror > p[data-line-type="title"][data-line-type]:first-child:not(.pm-page-break-start):not(.pm-title-push) { margin-top: 288px !important; }
          .ff-script-host .screenplay-content-area .ProseMirror p[data-line-type] { margin-bottom: 0 !important; }
          /* Outranks the per-type rules above (their :not() adds specificity):
             the document's first paragraph starts at the 1in text margin. */
          .ff-script-host .screenplay-content-area .ProseMirror > p[data-line-type]:first-child:not(.pm-page-break-start) { margin-top: 0 !important; }
          .ff-script-host .screenplay-content-area .ProseMirror > p:first-child { margin-top: 0 !important; }
          /* Toolbar action cluster (top bar, right side). Theme values ride
             the --tb-* vars set inline on the bar; hover/active/focus states
             live here because inline styles cannot express them. */
          .ff-tb-btn { height: 26px; border-radius: 7px; font-family: inherit; font-size: 11.5px; font-weight: 600; letter-spacing: 0.1px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; transition: background 160ms cubic-bezier(0.32,0.72,0,1), border-color 160ms cubic-bezier(0.32,0.72,0,1), color 160ms cubic-bezier(0.32,0.72,0,1), transform 120ms cubic-bezier(0.32,0.72,0,1); }
          .ff-tb-btn:active { transform: scale(0.97); }
          .ff-tb-btn:focus-visible { outline: 1.5px solid rgba(255,140,66,0.6); outline-offset: 1px; }
          .ff-tb-ghost { border: 1px solid transparent; background: transparent; color: var(--tb-mut); padding: 0 8px; }
          .ff-tb-ghost:hover { background: var(--tb-hov); color: var(--tb-txt); }
          .ff-tb-seg { display: inline-flex; align-items: stretch; height: 26px; border: 1px solid var(--tb-hair); border-radius: 7px; overflow: hidden; }
          .ff-tb-seg-div { width: 1px; background: var(--tb-hair); flex-shrink: 0; }
          .ff-tb-seg-btn { height: auto; border: none; border-radius: 0; background: transparent; color: var(--tb-mut); padding: 0 10px; }
          .ff-tb-seg-btn:hover { background: var(--tb-hov); color: var(--tb-txt); }
          .ff-tb-seg-btn:active { transform: none; }
          .ff-tb-seg-btn.on { background: var(--tb-peer-bg); color: var(--tb-peer); }
          .ff-tb-seg-btn.on:hover { background: var(--tb-peer-bg-h); color: var(--tb-peer); }
          .ff-tb-count { font-size: 10px; font-weight: 700; line-height: 1; padding: 3px 5px; border-radius: 5px; font-variant-numeric: tabular-nums; background: var(--tb-hov); color: var(--tb-mut); }
          .ff-tb-seg-btn.on .ff-tb-count { background: var(--tb-peer-bg-h); color: var(--tb-peer); }
          .ff-tb-sync { border: 1px solid var(--tb-sync-bd); background: var(--tb-sync-bg); color: var(--tb-sync); padding: 0 12px; }
          .ff-tb-sync:hover { border-color: var(--tb-sync-bd-h); background: var(--tb-sync-bg-h); }
          /* Review DOCKET (the .ff-rv-* family). Theme values ride the --rv-*
             vars set inline on the panel root; hover states live here. */
          .ff-rv-row { display: flex; align-items: center; gap: 10px; padding: 10px 8px; cursor: pointer; transition: background 140ms; }
          .ff-rv-row:hover { background: var(--rv-hov); }
          .ff-rv-clip { cursor: pointer; background: var(--rv-clip); transition: background 160ms; }
          .ff-rv-clip:hover { background: var(--rv-clip-h); }
          .ff-rv-goto { margin-left: auto; flex-shrink: 0; border: none; background: transparent; font-family: ${NOTE_FONT_MONO}; font-size: 9.5px; font-weight: 700; letter-spacing: 0.12em; color: var(--rv-mut); padding: 3px 6px; border-radius: 5px; cursor: pointer; transition: color 160ms, background 160ms; }
          .ff-rv-goto:hover { color: #54bfdb; background: rgba(84,191,219,0.08); }
          .ff-rv-x { border: none; background: transparent; font-family: inherit; color: var(--rv-faint); font-size: 11px; font-weight: 600; padding: 4px 8px; border-radius: 7px; cursor: pointer; transition: color 160ms, background 160ms; }
          .ff-rv-x:hover { color: var(--rv-mut); background: var(--rv-hov); }
          .ff-rv-mark { display: inline-flex; align-items: center; gap: 7px; border: 1px solid rgba(52,211,153,0.35); background: transparent; font-family: inherit; color: #34d399; font-size: 11px; font-weight: 600; padding: 4px 12px 4px 9px; border-radius: 7px; cursor: pointer; transition: background 160ms cubic-bezier(0.32,0.72,0,1), border-color 160ms; }
          .ff-rv-mark:hover { background: rgba(52,211,153,0.12); border-color: rgba(52,211,153,0.6); }
          .ff-rv-ring { width: 12px; height: 12px; border-radius: 50%; border: 1.5px solid rgba(52,211,153,0.55); display: inline-flex; align-items: center; justify-content: center; font-size: 8px; line-height: 1; flex-shrink: 0; }
          .ff-rv-ring::before { content: '✓'; color: transparent; transition: color 120ms; }
          .ff-rv-mark:hover .ff-rv-ring::before { color: #34d399; }
          .ff-rv-discuss { display: inline-flex; align-items: center; gap: 6px; border: 1px solid rgba(84,191,219,0.3); background: transparent; font-family: inherit; color: #54bfdb; font-size: 11px; font-weight: 600; padding: 4px 11px; border-radius: 7px; cursor: pointer; transition: background 160ms, border-color 160ms; }
          .ff-rv-discuss:hover { background: rgba(84,191,219,0.1); border-color: rgba(84,191,219,0.55); }
          .ff-pin-view { border: 1px solid rgba(84,191,219,0.35); background: rgba(19,19,22,0.95); color: #54bfdb; font-size: 10.5px; font-weight: 600; padding: 3px 10px; border-radius: 7px; cursor: pointer; white-space: nowrap; box-shadow: 0 3px 12px rgba(0,0,0,0.3); transition: background 160ms, border-color 160ms; animation: ffpop 120ms ease-out; }
          .ff-pin-view:hover { background: rgba(84,191,219,0.14); border-color: rgba(84,191,219,0.6); }
          .ff-rv-reopen { opacity: 0; transition: opacity 140ms; }
          .ff-rv-row:hover .ff-rv-reopen { opacity: 1; }
        `}</style>
        {/* The pages row, inside the page column: on a scoped scene (FIL-641) the
            cast hangs left of the card and its stickies right; otherwise the host
            is the only item. The column above carries the review-panel margin. */}
        <div style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex' }}>
        {/* FIL-641 (anchor section 9): a parked scene's pages. Still the
            sandbox: the host IS the scene's index card, opened large on the
            board (head above, pages as the body), its stickies hanging
            beside it as paper. The master script's chrome (outline rail,
            Notes / Review, Sync) is away; the pages are the one editor,
            untouched. Focus mode drops the card and shows the pages alone. */}
        {scoped && !isFullscreen && !embedded && (
          <div className="ff-scroll" style={{ flex: '1 1 0', minWidth: 24, display: 'flex', justifyContent: 'flex-end', paddingTop: 24, paddingRight: 22, overflowY: 'auto' }}>
            <ScopedCast sceneId={scopeSceneId} entities={graphData?.entities ?? []} edges={graphData?.edges} dark={theme === 'dark'} />
          </div>
        )}
        <div
          className={`ff-script-host${scoped ? ' ff-scoped' : ''}`}
          style={embedded ? { flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column', background: theme === 'dark' ? '#17171a' : '#f3efe6' } : scoped && !isFullscreen ? {
            flex: '0 1 872px', minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column', marginTop: 18,
            background: cardPaper(theme === 'dark'), border: `1.5px solid ${sceneBlue(theme === 'dark')}`, borderBottom: 'none', borderRadius: '3px 3px 0 0',
            boxShadow: theme === 'dark' ? '0 1px 2px rgba(0,0,0,.5), 0 8px 20px rgba(0,0,0,.45)' : '0 1px 2px rgba(0,0,0,.08), 0 6px 16px rgba(120,90,40,.10)', overflow: 'hidden',
          } : { flex: 1, minHeight: 0, minWidth: 0 }}
        >
          {scoped && !isFullscreen && !embedded && <ScopedCardHead scene={graphData?.entities.find((e) => e.id === scopeSceneId)} dark={theme === 'dark'} />}
          <ScriptEditor
            key={`${storyId ?? ''}:${reloadTick}`}
            onEditorReady={handleEditorReady}
            editorTheme={theme}
            onThemeToggle={embedded ? undefined : () => setTheme((t) => { const next = t === 'dark' ? 'light' : 'dark'; try { localStorage.setItem(THEME_STORE_KEY, next); } catch { /* this session only */ } return next; })}
            isGenerating={false}
            isFullscreen={isFullscreen}
            focusMode={isFullscreen}
            hideSaveButton
            onFullscreen={embedded ? undefined : () => setIsFullscreen(true)}
            onMinimize={() => setIsFullscreen(false)}
            onScenePositionsUpdate={() => {}}
            onSave={() => void runSave()}
            getAllHTMLRef={getAllHTMLRef}
            getAllEditorsRef={getAllEditorsRef}
            initialContent={initialContent ?? ''}
            characters={characters}
            onAddCharacter={() => {}}
            onUpdateCharacter={() => {}}
            onDeleteCharacter={() => {}}
            token={auth?.token}
            storyData={storyData}
            storyId={storyId ?? ''}
            setUser={() => {}}
            showAIRail={false}
            extraExtensions={EXTRA_EXTENSIONS}
          />
        </div>
        {scoped && !isFullscreen && !embedded && (
          <div className="ff-scroll" style={{ flex: '1 1 0', minWidth: 24, display: 'flex', justifyContent: 'flex-start', paddingTop: 24, paddingLeft: 22, overflowY: 'auto' }}>
            <ScopedStickies sceneId={scopeSceneId} fragments={graphData?.fragments ?? []} dark={theme === 'dark'} />
          </div>
        )}
        </div>
        </div>
      </div>

      {/* PROXY CARD — second click on the active scene row. A light read of
          the underlying card (summary + cast + location) with the door to
          the full sheet. Anchored beside the rail at the clicked row. */}
      {/* Step 8 — DOCUMENT-WIDE PINS (§4b, reshaped 2026-07-21d per Ben). Markers
          live in the page's right margin; a note-card rail opens to their right
          (the .ff-notes-on padding shifts the page left to clear room). Toggle
          The note pops on HOVER only (Ben's call — no more show-all view; the
          Review panel is the place to see everything). Everything renders INSIDE
          the scroll container (content coords) so it tracks the pages natively —
          no shake. Generation is the per-scene peer button (readScene). */}
      {/* The margin invitation (one-shot, story-scoped) — see inviteEligible. */}
      {inviteEligible && inviteGeom && canvasEl && createPortal(
        <div
          onClick={() => { dismissInvite(); void readScene(inviteGeom.eventId); }}
          title="Read this scene with the peer"
          style={{
            position: 'absolute', top: inviteGeom.top, left: inviteGeom.x, width: inviteGeom.w,
            zIndex: 40, cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 6,
            padding: '10px 12px', borderRadius: 9,
            border: '1px dashed rgba(84,191,219,0.4)',
            background: theme === 'dark' ? 'rgba(84,191,219,0.05)' : 'rgba(15,127,159,0.05)',
            fontFamily: 'system-ui, sans-serif',
            animation: 'ffpop 220ms cubic-bezier(0.32,0.72,0,1)',
          }}
        >
          <button
            onClick={(e) => { e.stopPropagation(); dismissInvite(); }}
            title="Dismiss"
            style={{ position: 'absolute', top: 5, right: 7, border: 'none', background: 'transparent', color: theme === 'dark' ? '#4b4b52' : '#b0a996', fontSize: 12, cursor: 'pointer', padding: 2, lineHeight: 1 }}
          >
            ×
          </button>
          <span style={{ display: 'flex', alignItems: 'center', gap: 7, color: '#54bfdb', fontSize: 11.5, fontWeight: 700 }}>
            <InternIcon size={13} />The peer can read this
          </span>
          <span style={{ color: theme === 'dark' ? '#8a8a93' : '#736b5e', fontSize: 11, lineHeight: 1.5 }}>
            It measures your pages against what the scene is meant to do. Notes land right here.
          </span>
        </div>,
        canvasEl,
      )}
      {!isFullscreen && (notesOpen || (reviewOpen && openNoteId != null)) && notesLoaded && allNotes.length > 0 && canvasEl && createPortal(
        (() => {
          const dark = theme === 'dark';
          const s = noteSurface(dark);
          // Card width = the right margin the centered page leaves (clamped).
          const cardW = Math.min(320, Math.max(158, canvasEl.clientWidth - (pinGeom.values().next().value?.cardX ?? 0) - 12));
          const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
          const noteById = new Map(allNotes.map((n) => [n.id, n]));
          const hg = hoverNoteId ? pinGeom.get(hoverNoteId) : null;
          const hn = hoverNoteId ? noteById.get(hoverNoteId) : null;
          const renderCard = (n: ScreenplayNote, g: PinG, top: number) => {
            const c = noteColor(n);
            const on = hoverNoteId === n.id;
            return (
              <div
                key={`card-${n.id}`}
                onMouseEnter={() => openHover(n.id)}
                onMouseLeave={scheduleCloseHover}
                onClick={() => jumpToNote(n)}
                style={{ position: 'absolute', top, left: g.cardX, width: cardW, zIndex: on ? 61 : 52, cursor: 'pointer', fontFamily: NOTE_FONT_SANS, background: s.raise, border: `1px solid ${on ? c : s.hair}`, borderLeft: `2px solid ${c}`, borderRadius: 11, padding: '12px 13px', boxShadow: on ? '0 14px 34px rgba(0,0,0,0.42)' : '0 3px 14px rgba(0,0,0,0.22)', transition: 'top 200ms cubic-bezier(0.22,1,0.36,1), border-color 140ms, box-shadow 140ms' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 8 }}>
                  <span style={{ width: 6, height: 6, borderRadius: 999, background: c, flexShrink: 0 }} />
                  <span style={{ fontSize: 11, fontWeight: 600, color: s.quiet, letterSpacing: 0.2 }}>{cap(n.tier)}</span>
                  {n.intent_gap && <span style={{ fontSize: 10.5, fontWeight: 600, color: '#ff8c42' }}>· gap</span>}
                  {!g.found && n.anchor && <span title="The line this note was pinned to has changed; the note may be stale." style={{ fontSize: 10.5, color: s.faint, marginLeft: 'auto' }}>moved</span>}
                </div>
                <div style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 13.5, color: s.voice, lineHeight: 1.55, letterSpacing: 0.1, marginBottom: latestProgressNote(n) ? 7 : 12 }}>{n.diagnosis}</div>
                {latestProgressNote(n) && (
                  <div style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 11.5, color: s.quiet, lineHeight: 1.45, marginBottom: 12 }}><span style={{ color: PEER_BLUE, opacity: 0.85 }}>Since your rewrite:</span> {latestProgressNote(n)}</div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button className="ff-rv-discuss" onClick={(e) => { e.stopPropagation(); setPassIdx(TIER_TO_PASS[n.tier] ?? 0); setReviewOpen(true); openDiscuss(n); }} title="Discuss this note with the peer">◌ Discuss</button>
                  <button
                    onClick={(e) => { e.stopPropagation(); setPassIdx(TIER_TO_PASS[n.tier] ?? 0); setDiscussNote(null); setReviewOpen(true); setOpenNoteId(n.id); }}
                    title="Open this note in the Review panel"
                    style={{ fontSize: 11, fontWeight: 600, padding: '4px 11px', borderRadius: 7, cursor: 'pointer', border: `1px solid ${dark ? '#2a2a30' : '#e2dacb'}`, background: 'transparent', color: s.quiet }}
                  >Expand</button>
                  <button className="ff-rv-mark" onClick={(e) => { e.stopPropagation(); void settleNote(n.id, 'resolved'); }} title="I addressed this note"><span className="ff-rv-ring" />Mark addressed</button>
                  <button onClick={(e) => { e.stopPropagation(); void settleNote(n.id, 'dismissed'); }} title="Not taking this note" style={{ fontSize: 11.5, fontWeight: 500, padding: '5px 4px', borderRadius: 7, cursor: 'pointer', border: 'none', background: 'transparent', color: s.faint, marginLeft: 'auto' }}>Dismiss</button>
                </div>
              </div>
            );
          };
          // The Review's expanded card lights its anchor line with the SAME
          // highlight as pin hover — presence only, no scroll (the jump is
          // GO TO LINE's job). Hover wins when both point at one note.
          const rvN = reviewOpen && openNoteId && openNoteId !== hoverNoteId ? noteById.get(openNoteId) : null;
          const rvG = rvN ? pinGeom.get(rvN.id) : null;
          return (
            <>
              {/* Stylized highlight over the hovered note's anchor line. */}
              {hg && hg.hl && hn && (
                <div style={{ position: 'absolute', top: hg.hl.top - 2, left: hg.hl.left - 5, width: hg.hl.width + 10, height: hg.hl.height + 4, borderRadius: 5, background: `${noteColor(hn)}26`, boxShadow: `inset 0 0 0 1px ${noteColor(hn)}66, 0 0 14px ${noteColor(hn)}3a`, zIndex: 40, pointerEvents: 'none', animation: 'ffpop 120ms ease-out' }} />
              )}
              {/* ...and over the Review-expanded note's line. */}
              {rvG && rvG.hl && rvN && (
                <div style={{ position: 'absolute', top: rvG.hl.top - 2, left: rvG.hl.left - 5, width: rvG.hl.width + 10, height: rvG.hl.height + 4, borderRadius: 5, background: `${noteColor(rvN)}26`, boxShadow: `inset 0 0 0 1px ${noteColor(rvN)}66, 0 0 14px ${noteColor(rvN)}3a`, zIndex: 40, pointerEvents: 'none', animation: 'ffpop 120ms ease-out' }} />
              )}
              {/* Markers in the margin — the pins layer only. */}
              {notesOpen && Array.from(pinGeom.entries()).map(([id, g]) => {
                const n = noteById.get(id);
                if (!n) return null;
                const c = noteColor(n);
                const hovered = hoverNoteId === id;
                const focused = focusNoteId === id;
                return (
                  <div
                    key={id}
                    onMouseEnter={() => openHover(id)}
                    onMouseLeave={scheduleCloseHover}
                    style={{ position: 'absolute', top: g.markerTop, left: g.markerX, zIndex: hovered ? 60 : 50, padding: 4, margin: -4 }}
                  >
                    {/* No title attr: the native tooltip pops right over the
                        hover card and obscures it (Ben). The card IS the info. */}
                    {/* A note pin is a small Peer sticky (Claire via Ben,
                        2026-11-14: the dot was easy to miss): the glasses on
                        paper in the note's own color. */}
                    <div
                      data-note-pin={n.tier}
                      onClick={() => jumpToNote(n)}
                      style={{ width: 22, height: 22, marginLeft: -6, marginTop: -5, borderRadius: 1, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
                        background: dark ? mixHex(c, '#16161a', 0.55) : mixHex(c, '#ffffff', 0.55), color: dark ? mixHex(c, '#ffffff', 0.35) : mixHex(c, '#000000', 0.5),
                        boxShadow: focused ? `0 0 0 3px ${c}66` : hovered ? `0 0 0 3px ${c}55, 0 4px 10px rgba(0,0,0,.18)` : (dark ? `0 3px 8px rgba(0,0,0,.5), 0 0 0 1px ${c}55` : '0 2px 4px rgba(0,0,0,.10), 0 6px 12px rgba(120,90,40,.10)'),
                        transform: hovered ? 'scale(1.1)' : 'none', transition: 'box-shadow 140ms, transform 140ms', animation: reviewingScenes.has(n.event_id ?? '') ? 'ffblink 1.1s ease-in-out infinite' : undefined }}
                    ><InternIcon size={15} /></div>
                  </div>
                );
              })}
              {/* Card: only the hovered one, aligned to its line. With the
                  Review panel open the margin is narrow and the full card is
                  redundant: show a compact "View card" pill instead (nothing
                  when the hovered note IS the panel's open card). */}
              {notesOpen && hn && hg ? (
                reviewOpen ? (
                  hn.id !== openNoteId ? (
                    <button
                      className="ff-pin-view"
                      onMouseEnter={() => openHover(hn.id)}
                      onMouseLeave={scheduleCloseHover}
                      onClick={() => { setPassIdx(TIER_TO_PASS[hn.tier] ?? 0); setDiscussNote(null); setOpenNoteId(hn.id); }}
                      style={{ position: 'absolute', top: hg.lineTop - 2, left: hg.cardX, zIndex: 61 }}
                    >View card</button>
                  ) : null
                ) : renderCard(hn, hg, hg.lineTop - 6)
              ) : null}
            </>
          );
        })(),
        canvasEl,
      )}

      {/* Small fixed status toast (outside the scroll container): reading a
          scene, an error, or the empty state. */}
      {notesOpen && (readingScene || readingDraft || notesBusy || notesError || draftVerdict || (notesLoaded && allNotes.length === 0)) && (() => {
        const dark = theme === 'dark';
        const spinning = !!readingScene || readingDraft || notesBusy;
        const cleanBill = !readingDraft && !readingScene && !notesBusy && !notesError && !!draftVerdict;
        // The static toasts (empty state + error) are dismissible; the spinner
        // states are transient (they self-clear) so they ignore the flag.
        const dismissible = !spinning;
        if (dismissible && statusToastDismissed) return null;
        const msg = readingDraft ? 'The peer is reading the whole draft…'
          : readingScene ? 'Reading the scene…'
          : notesBusy ? 'Loading notes…'
          : draftVerdict ? draftVerdict
          : (notesError || 'No notes yet. Use the peer button on a scene in the outline to read it.');
        return (
          <div className="ff-notes-toast" style={{ position: 'fixed', bottom: 16, right: 16, zIndex: 870, maxWidth: 300, padding: '9px 12px', borderRadius: 9, fontFamily: 'system-ui, sans-serif', fontSize: 12, lineHeight: 1.45, display: 'flex', alignItems: 'center', gap: 8, background: dark ? 'rgba(20,20,23,0.96)' : 'rgba(255,255,255,0.98)', border: `1px solid ${notesError ? 'rgba(245,158,11,0.5)' : cleanBill ? 'rgba(84,191,219,0.5)' : (dark ? '#26262c' : '#e8e0d2')}`, boxShadow: '0 8px 26px rgba(0,0,0,0.28)', color: notesError ? '#f59e0b' : cleanBill ? PEER_BLUE : (dark ? '#c9c9d1' : '#555') }}>
            {spinning && <span style={{ width: 11, height: 11, borderRadius: '50%', border: '2px solid rgba(96,165,250,0.3)', borderTopColor: '#60a5fa', display: 'inline-block', animation: 'ffspin 0.9s linear infinite', flexShrink: 0 }} />}
            <span>{msg}</span>
            {dismissible && (
              <button
                onClick={() => { if (cleanBill) setDraftVerdict(''); else setStatusToastDismissed(true); }}
                title="Dismiss"
                style={{ border: 'none', background: 'transparent', color: cleanBill ? (dark ? PEER_BLUE : PEER_BLUE_INK) : (dark ? '#9a9aa4' : '#736b5e'), fontSize: 13, fontWeight: 700, cursor: 'pointer', padding: '0 2px', flexShrink: 0, marginLeft: 'auto' }}
              >×</button>
            )}
          </div>
        );
      })()}

      {/* Step 8 — PASSES (§4b): the "Review with the peer" session. Work the
          notes down one altitude at a time, big-picture first (Jack Epps Jr's
          Pass Method): Structure -> Character -> Scene -> Dialogue. */}
      {reviewOpen && !isFullscreen && (() => {
        const dark = theme === 'dark';
        const s = noteSurface(dark);
        // DOCKET entries: active notes + this session's settled rows (struck,
        // kept in place — the pass is its own record of who cleared what).
        type DkSettled = 'resolved' | 'dismissed' | 'auto' | null;
        type DkEntry = { note: ScreenplayNote; settled: DkSettled };
        const entries: DkEntry[] = [
          ...allNotes.map((n) => ({ note: n, settled: null as DkSettled })),
          ...settledLog.map((e) => ({ note: e.note, settled: e.state as DkSettled })),
          // Auto-resolved records: cleared by the writer's REWRITE, not their hand.
          ...autoLog.map((n) => ({ note: n, settled: 'auto' as DkSettled })),
        ];
        const passOf = (n: ScreenplayNote) => TIER_TO_PASS[n.tier] ?? 0;
        // Stable docket order: spine position, intent gaps first within a scene,
        // then id — so settled rows hold their place instead of jumping around.
        const byOrder = (a: DkEntry, b: DkEntry) =>
          ((sceneLabelById.get(a.note.event_id ?? '')?.order ?? 999) - (sceneLabelById.get(b.note.event_id ?? '')?.order ?? 999))
          || (Number(b.note.intent_gap) - Number(a.note.intent_gap))
          || a.note.id.localeCompare(b.note.id);
        const activeCounts = PASS_DEFS.map((_, i) => allNotes.filter((n) => passOf(n) === i).length);
        const allClear = allNotes.length === 0 && settledLog.length === 0;
        const pass = PASS_DEFS[passIdx];
        const passEntries = entries.filter((e) => passOf(e.note) === passIdx).sort(byOrder);
        const passSettled = passEntries.filter((e) => e.settled).length;
        const nextWithNotes = () => { for (let i = passIdx + 1; i < PASS_DEFS.length; i++) if (activeCounts[i] > 0) return i; return Math.min(passIdx + 1, PASS_DEFS.length - 1); };
        // Scene-order grouping (spine order), for the "Scene" sort.
        const bySceneMap = new Map<string, DkEntry[]>();
        for (const e of entries) { const k = e.note.event_id ?? ''; if (!bySceneMap.has(k)) bySceneMap.set(k, []); bySceneMap.get(k)!.push(e); }
        const sceneGroups = Array.from(bySceneMap.entries())
          .sort((a, b) => (sceneLabelById.get(a[0])?.order ?? 999) - (sceneLabelById.get(b[0])?.order ?? 999))
          .map(([eid, ns]) => ({ eid, lab: sceneLabelById.get(eid), entries: ns.slice().sort((x, y) => (passOf(x.note) - passOf(y.note)) || (Number(y.note.intent_gap) - Number(x.note.intent_gap)) || x.note.id.localeCompare(y.note.id)) }));
        // The open row's clipping — computed for the one open note only (a
        // ProseMirror state walk, no layout reads).
        const openNote = openNoteId ? allNotes.find((n) => n.id === openNoteId) ?? null : null;
        const openClip = openNote ? getClipForNote(openNote) : null;

        // DOCKET ROW (+ the expanded note card: slate with SC only, the tier
        // light-leak, the LIVE clipping, the voice, and the action rail with
        // Discuss (dead, §6 placeholder) / Dismiss / Mark addressed).
        const CLIP_CENTER = new Set(['title', 'character', 'dialogue', 'parenthetical']);
        const docketRow = (e: DkEntry) => {
          const n = e.note;
          const c = noteColor(n);
          const lab = sceneLabelById.get(n.event_id ?? '');
          const scTxt = lab ? `SC ${String(lab.scNo).padStart(2, '0')}` : 'SC';
          const open = !e.settled && openNoteId === n.id;
          const movedChip = !e.settled && !!n.anchor && pinGeom.get(n.id)?.found === false;
          if (e.settled) {
            // Struck row: the record. Click to reopen (keep-bias — the settle
            // stamped state, never deleted). The mark says WHO cleared it:
            // green check = your hand, peer-blue check = your rewrite (auto),
            // gray x = dismissed.
            const auto = e.settled === 'auto';
            return (
              <div key={n.id} className="ff-rv-row" onClick={() => void (auto ? unsettleAutoNote(n.id) : unsettleNote(n.id))} title={auto ? `Cleared by your rewrite${n.resolve_note ? `: ${n.resolve_note}` : ''}` : undefined} style={{ borderBottom: `1px solid ${s.hairSoft}` }}>
                <span style={{ width: 12, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: auto ? PEER_BLUE : e.settled === 'resolved' ? '#34d399' : s.faint, fontSize: 12, lineHeight: 1 }}>{e.settled === 'dismissed' ? '×' : '✓'}</span>
                <span style={{ fontFamily: NOTE_FONT_MONO, fontSize: 9.5, fontWeight: 700, letterSpacing: '0.1em', color: s.faint, flexShrink: 0 }}>{scTxt}</span>
                <span style={{ flex: 1, minWidth: 0, fontFamily: NOTE_FONT_SERIF, fontSize: 13, lineHeight: 1.4, color: s.faint, textDecoration: 'line-through', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{n.diagnosis}</span>
                {auto && <span style={{ fontSize: 8.5, fontWeight: 700, letterSpacing: '0.08em', color: PEER_BLUE, opacity: 0.75, flexShrink: 0 }}>REWRITE</span>}
                <span className="ff-rv-reopen" style={{ fontSize: 10, fontWeight: 600, color: s.faint, flexShrink: 0 }}>reopen</span>
              </div>
            );
          }
          const clip = open ? openClip : null;
          const refTxt = !clip ? ''
            : clip.state === 'gone' ? 'scene not in the draft'
            : clip.state === 'moved' ? `p.${clip.pageNo ?? '?'} · line edited since this note`
            : clip.span ? `p.${clip.pageNo ?? '?'} · ${clip.span} lines`
            : `p.${clip.pageNo ?? '?'}${n.anchor ? '' : ' · whole scene'}`;
          return (
            <div key={n.id} style={{ borderBottom: `1px solid ${s.hairSoft}` }}>
              {/* Collapsed: the one-line row. Open: the row disappears — the
                  card's slate IS the header (Ben: no double header). */}
              {!open && (
                <div className="ff-rv-row" onClick={() => setOpenNoteId(n.id)}>
                  <span style={{ width: 12, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    {reviewingScenes.has(n.event_id ?? '')
                      ? <span title="The peer is rereading this scene's notes against your rewrite." style={{ width: 9, height: 9, borderRadius: '50%', border: `2px solid ${c}44`, borderTopColor: c, display: 'inline-block', animation: 'ffspin 0.9s linear infinite' }} />
                      : <span style={{ width: 3, height: 22, borderRadius: 2, background: c }} />}
                  </span>
                  <span style={{ fontFamily: NOTE_FONT_MONO, fontSize: 9.5, fontWeight: 700, letterSpacing: '0.1em', color: s.faint, flexShrink: 0 }}>{scTxt}</span>
                  {n.mode === 'sequence' && <span title="From a sequence read" style={{ fontSize: 8.5, fontWeight: 700, letterSpacing: '0.08em', color: PEER_BLUE, border: '1px solid rgba(84,191,219,0.35)', borderRadius: 4, padding: '1.5px 4px', flexShrink: 0 }}>SEQUENCE</span>}
                  {n.mode === 'draft' && <span title={`From the draft read${n.votes ? ` · ${n.votes} of 3 readers` : ''}`} style={{ fontSize: 8.5, fontWeight: 700, letterSpacing: '0.08em', color: PEER_BLUE, border: '1px solid rgba(84,191,219,0.35)', borderRadius: 4, padding: '1.5px 4px', flexShrink: 0 }}>DRAFT</span>}
                  <span style={{ flex: 1, minWidth: 0, fontFamily: NOTE_FONT_SERIF, fontSize: 13, lineHeight: 1.4, color: s.voice, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{n.diagnosis}</span>
                  {latestProgressNote(n) && <span title="The peer read your rewrite: this moved, but it is still open." style={{ width: 6, height: 6, borderRadius: 999, border: `1.5px solid ${PEER_BLUE}`, flexShrink: 0 }} />}
                  {n.intent_gap && <span title="Intent gap: the pages diverge from what the outline intends here." style={{ width: 6, height: 6, borderRadius: 999, background: '#ff8c42', flexShrink: 0 }} />}
                  {movedChip && <span title="This note's line has been edited since the note was written." style={{ fontSize: 8.5, fontWeight: 700, letterSpacing: '0.08em', color: '#eab308', border: '1px solid rgba(234,179,8,0.35)', borderRadius: 4, padding: '1.5px 5px', flexShrink: 0 }}>EDITED</span>}
                  <span style={{ color: s.faint, fontSize: 10, flexShrink: 0 }}>›</span>
                </div>
              )}
              {open && (
                <div style={{ padding: '8px 8px 14px' }}>
                  <article style={{ background: dark ? '#09090b' : '#fff', border: `1px solid ${dark ? '#1c1c22' : s.hair}`, borderRadius: 10, overflow: 'hidden', boxShadow: dark ? '0 16px 40px -30px rgba(0,0,0,0.9)' : '0 4px 16px rgba(0,0,0,0.08)' }}>
                    {/* slate: the card's ONLY header — SC number (no scene
                        heading — Ben's call), page ref, jump. Click collapses. */}
                    <div onClick={() => setOpenNoteId(null)} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 13px', cursor: 'pointer' }}>
                      <span style={{ fontFamily: NOTE_FONT_MONO, fontSize: 11, fontWeight: 700, letterSpacing: '0.14em', color: c, flexShrink: 0 }}>{scTxt}</span>
                      <span style={{ fontFamily: NOTE_FONT_MONO, fontSize: 9.5, letterSpacing: '0.08em', color: s.faint, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{refTxt}</span>
                      {n.intent_gap && <span style={{ fontFamily: NOTE_FONT_MONO, fontSize: 9, fontWeight: 700, letterSpacing: '0.14em', color: '#ff8c42', flexShrink: 0, animation: 'ffblink 1.6s ease-in-out infinite' }}>INTENT GAP</span>}
                      <button className="ff-rv-goto" onClick={(ev) => { ev.stopPropagation(); setNotesOpen(true); jumpToNote(n); }}>GO TO LINE →</button>
                      <span style={{ color: s.faint, fontSize: 10, flexShrink: 0, transform: 'rotate(90deg)' }}>›</span>
                    </div>
                    {/* the tier light-leak — kept, one appearance, full strength */}
                    <div style={{ height: 2, background: `linear-gradient(90deg, ${c}, ${c}44 55%, transparent 90%)`, boxShadow: `0 2px 16px 0 ${c}55` }} />
                    {/* the CLIPPING — a live window into the current pages */}
                    {clip && clip.state === 'intact' && clip.lines.length > 0 && (
                      <div className="ff-rv-clip" onClick={(ev) => { ev.stopPropagation(); setNotesOpen(true); jumpToNote(n); }} style={{ padding: '10px 14px', borderBottom: `1px solid ${s.hairSoft}` }}>
                        {clip.lines.map((l, i) => l.lineType === 'fold' ? (
                          <div key={i} style={{ fontFamily: NOTE_FONT_MONO, fontSize: 9.5, letterSpacing: '0.18em', color: dark ? '#55555e' : '#a59a86', textAlign: 'center', padding: '3px 0' }}>{l.text}</div>
                        ) : (
                          <div key={i} style={{ fontFamily: NOTE_FONT_MONO, fontSize: 11.5, lineHeight: 1.5, color: l.hl ? (dark ? '#efe9dc' : '#26262a') : (dark ? '#a19c90' : '#8a8578'), background: l.hl ? `${c}1a` : 'transparent', borderLeft: `2px solid ${l.hl ? c : 'transparent'}`, padding: '1px 6px', textAlign: CLIP_CENTER.has(l.lineType) ? 'center' : 'left', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{l.text}</div>
                        ))}
                      </div>
                    )}
                    {clip && clip.state !== 'intact' && !!n.anchor && (
                      <div style={{ padding: '10px 14px', borderBottom: `1px solid ${s.hairSoft}` }}>
                        <div style={{ fontFamily: NOTE_FONT_MONO, fontSize: 11.5, lineHeight: 1.5, color: s.faint }}>{n.anchor}</div>
                        <div style={{ fontSize: 10, color: s.faint, marginTop: 5 }}>From an earlier draft. {clip.state === 'gone' ? 'The scene is no longer in the document.' : 'The line has changed since this note.'}</div>
                      </div>
                    )}
                    {/* the voice + the rail */}
                    <div style={{ padding: '12px 14px 11px' }}>
                      <p style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 14.5, lineHeight: 1.55, letterSpacing: 0.1, color: s.voice, margin: latestProgressNote(n) ? '0 0 8px' : '0 0 12px' }}>{n.diagnosis}</p>
                      {latestProgressNote(n) && (
                        <p style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 12.5, lineHeight: 1.5, color: s.quiet, margin: '0 0 12px' }}><span style={{ color: PEER_BLUE, opacity: 0.85 }}>Since your rewrite:</span> {latestProgressNote(n)}</p>
                      )}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button className="ff-rv-discuss" onClick={(ev) => { ev.stopPropagation(); openDiscuss(n); }} title="Discuss this note with the peer">◌ Discuss</button>
                        <span style={{ flex: 1 }} />
                        <button className="ff-rv-x" onClick={(ev) => { ev.stopPropagation(); void settleNote(n.id, 'dismissed'); }} title="Not taking this note">Dismiss</button>
                        <button className="ff-rv-mark" onClick={(ev) => { ev.stopPropagation(); void settleNote(n.id, 'resolved'); }} title="I addressed this note"><span className="ff-rv-ring" />Mark addressed</button>
                      </div>
                    </div>
                  </article>
                </div>
              )}
            </div>
          );
        };

        return (
          <div style={{
            position: 'fixed', right: 0, top: 44, bottom: 0, width: 484, zIndex: 890, background: s.panel, borderLeft: `1px solid ${s.hair}`, boxShadow: '-18px 0 50px rgba(0,0,0,0.4)', fontFamily: NOTE_FONT_SANS, display: 'flex', flexDirection: 'column',
            // Docket hover/clip tokens for the .ff-rv-* classes (injected style
            // block) — inline styles can't express hover states.
            ...({ '--rv-hov': dark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.035)', '--rv-clip': dark ? '#101013' : '#f6f0e2', '--rv-clip-h': dark ? '#15151a' : '#f1e9d7', '--rv-mut': s.quiet, '--rv-faint': s.faint }),
          } as React.CSSProperties}>
            {discussNote ? (() => {
              // §6 — the panel transformed into the note's chat. The peer
              // opens with the note itself (+ its progress trail); the writer
              // talks back; prescription is sanctioned in here.
              const dn = discussNote;
              const c = noteColor(dn);
              const dlab = sceneLabelById.get(dn.event_id ?? '');
              const dsc = dlab ? `SC ${String(dlab.scNo).padStart(2, '0')}` : 'SC';
              let progressTrail: string[] = [];
              try { progressTrail = (JSON.parse(dn.progress_log || '[]') as Array<{ note?: string }>).map((x) => x.note ?? '').filter(Boolean); } catch { /* ignore */ }
              const peerBubble: React.CSSProperties = { alignSelf: 'flex-start', maxWidth: '88%', background: dark ? '#131316' : '#fff', border: `1px solid ${dark ? '#1f1f24' : s.hair}`, borderLeft: `2px solid ${PEER_BLUE}`, borderRadius: 11, padding: '10px 13px', fontFamily: NOTE_FONT_SERIF, fontSize: 13.5, lineHeight: 1.55, color: s.voice, whiteSpace: 'pre-wrap' };
              return (
                <div key={`discuss-${dn.id}`} style={{ display: 'flex', flexDirection: 'column', height: '100%', animation: 'ffslidein 240ms cubic-bezier(0.32,0.72,0,1)' }}>
                  <div style={{ padding: '14px 20px 12px', borderBottom: `1px solid ${s.hair}`, flexShrink: 0 }}>
                    <button onClick={() => setDiscussNote(null)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: s.faint, fontSize: 11.5, fontWeight: 600, padding: 0, marginBottom: 10 }}>← Review</button>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ color: PEER_BLUE, display: 'inline-flex', flexShrink: 0, filter: `drop-shadow(0 0 8px ${PEER_BLUE}66)` }}>
                        <InternIcon size={22} />
                      </span>
                      <span style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 16, fontWeight: 600, color: s.ink }}>On this note</span>
                      <span style={{ flex: 1 }} />
                      <span style={{ fontFamily: NOTE_FONT_MONO, fontSize: 10, fontWeight: 700, letterSpacing: '0.12em', color: c }}>{dsc}</span>
                      <span style={{ width: 6, height: 6, borderRadius: 999, background: c, flexShrink: 0 }} />
                    </div>
                  </div>
                  <div ref={discussScrollRef} className="ff-scroll" style={{ flex: 1, overflowY: 'auto', padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={peerBubble}>{dn.diagnosis}</div>
                    {progressTrail.map((pTxt, i) => (
                      <div key={`pg-${i}`} style={{ alignSelf: 'flex-start', maxWidth: '85%', border: `1px solid ${s.hairSoft}`, borderLeft: `2px solid ${PEER_BLUE}55`, borderRadius: 10, padding: '7px 11px', fontFamily: NOTE_FONT_SERIF, fontSize: 12, lineHeight: 1.5, color: s.quiet }}>
                        <span style={{ color: PEER_BLUE, opacity: 0.85 }}>Since your rewrite:</span> {pTxt}
                      </div>
                    ))}
                    {discussLoading && <div style={{ alignSelf: 'flex-start', color: s.faint, fontSize: 11.5 }}>Loading the conversation…</div>}
                    {discussTurns.map((t, i) => t.role === 'peer' ? (
                      <div key={t.turnId ?? `t-${i}`} style={peerBubble}>{t.content}</div>
                    ) : (
                      <div key={t.turnId ?? `t-${i}`} style={{ alignSelf: 'flex-end', maxWidth: '85%', background: dark ? '#1c1c22' : '#efe7d7', borderRadius: 11, padding: '9px 13px', fontFamily: NOTE_FONT_SANS, fontSize: 13, lineHeight: 1.5, color: s.ink, whiteSpace: 'pre-wrap' }}>{t.content}</div>
                    ))}
                    {discussBusy && (
                      <div style={{ alignSelf: 'flex-start', display: 'inline-flex', gap: 4, padding: '10px 13px' }}>
                        {[0, 1, 2].map((i) => <span key={i} style={{ width: 6, height: 6, borderRadius: 999, background: s.faint, animation: `ffblink 1.2s ease-in-out ${i * 0.18}s infinite` }} />)}
                      </div>
                    )}
                    {discussError && <div style={{ color: '#f87171', fontSize: 11.5 }}>The peer didn't answer: {discussError}</div>}
                  </div>
                  <div style={{ flexShrink: 0, padding: '12px 16px 16px', borderTop: `1px solid ${s.hair}`, display: 'flex', gap: 8, alignItems: 'flex-end' }}>
                    <textarea
                      value={discussInput}
                      onChange={(e) => setDiscussInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void sendDiscuss(); } }}
                      placeholder="Talk to the peer about this note…"
                      rows={Math.min(5, Math.max(1, discussInput.split('\n').length))}
                      style={{ flex: 1, resize: 'none', background: dark ? '#131316' : '#fff', border: `1px solid ${dark ? '#26262c' : s.hair}`, borderRadius: 10, padding: '9px 12px', fontFamily: NOTE_FONT_SANS, fontSize: 13, lineHeight: 1.5, color: s.ink, outline: 'none' }}
                    />
                    <button onClick={() => void sendDiscuss()} disabled={discussBusy || !discussInput.trim()} style={{ flexShrink: 0, border: '1px solid rgba(84,191,219,0.4)', background: discussBusy || !discussInput.trim() ? 'transparent' : 'rgba(84,191,219,0.14)', color: discussBusy || !discussInput.trim() ? s.faint : PEER_BLUE, borderRadius: 9, padding: '8px 14px', fontSize: 12, fontWeight: 600, cursor: discussBusy || !discussInput.trim() ? 'default' : 'pointer' }}>Send</button>
                  </div>
                </div>
              );
            })() : (<>
            <div style={{ padding: '20px 24px 0', flexShrink: 0 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 16 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 13 }}>
                  {/* the peer's persona — the glasses from the board, once for the whole panel */}
                  <span style={{ color: PEER_BLUE, display: 'inline-flex', flexShrink: 0, filter: `drop-shadow(0 0 8px ${PEER_BLUE}66)` }}>
                    <InternIcon size={28} />
                  </span>
                  <div style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 21, fontWeight: 600, color: s.ink, letterSpacing: 0.2 }}>Peer Review</div>
                </div>
                <button onClick={() => { setReviewOpen(false); setDiscussNote(null); }} title="Close" style={{ border: 'none', background: 'none', cursor: 'pointer', color: s.faint, fontSize: 17, lineHeight: 1, padding: 4, margin: -4 }}>✕</button>
              </div>
              {/* Sort: by severity (altitude passes) or by scene (spine order). */}
              <div style={{ display: 'inline-flex', padding: 3, borderRadius: 9, background: dark ? '#151518' : '#efe7d7', marginBottom: 14 }}>
                {(['severity', 'scene'] as const).map((sortKey) => (
                  <button key={sortKey} onClick={() => setReviewSort(sortKey)} style={{ padding: '5px 14px', borderRadius: 7, fontSize: 11.5, fontWeight: 600, cursor: 'pointer', border: 'none', background: reviewSort === sortKey ? s.raise : 'transparent', color: reviewSort === sortKey ? s.ink : s.faint, boxShadow: reviewSort === sortKey ? '0 1px 3px rgba(0,0,0,0.18)' : 'none' }}>{sortKey === 'severity' ? 'By severity' : 'By scene'}</button>
                ))}
              </div>
              {/* Altitude ladder — only in severity mode. */}
              {reviewSort === 'severity' && (
                <div style={{ display: 'flex', gap: 22, borderBottom: `1px solid ${s.hair}` }}>
                  {PASS_DEFS.map((p, i) => {
                    const active = i === passIdx;
                    const clear = activeCounts[i] === 0;
                    // The active tab tints with ITS OWN pass's tier color (the
                    // old hardcoded blue read as Structure's color on every tab).
                    const pc = NOTE_TIER_COLORS[p.tiers[p.tiers.length - 1]] ?? '#60a5fa';
                    return (
                      <button key={p.key} onClick={() => setPassIdx(i)} style={{ padding: '0 0 12px', marginBottom: -1, cursor: 'pointer', border: 'none', background: 'none', borderBottom: `2px solid ${active ? pc : 'transparent'}`, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                        <span style={{ fontSize: 13, fontWeight: active ? 700 : 500, color: active ? s.ink : s.quiet }}>{p.label}</span>
                        <span style={{ fontSize: 10.5, fontWeight: 700, minWidth: 16, height: 16, padding: '0 5px', borderRadius: 8, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: clear ? 'transparent' : (active ? `${pc}29` : (dark ? '#1c1c21' : '#efe7d7')), color: clear ? '#34d399' : (active ? pc : s.faint), fontFeatureSettings: '"tnum"' }}>{clear ? '✓' : activeCounts[i]}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="ff-scroll" style={{ flex: 1, overflowY: 'auto', padding: '20px 24px 48px' }}>
              {allClear ? (
                <div style={{ textAlign: 'center', padding: '56px 20px', color: s.voice }}>
                  <div style={{ fontSize: 34, marginBottom: 14, color: '#34d399' }}>✓</div>
                  <div style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 19, fontWeight: 600, color: s.ink, marginBottom: 10 }}>Every note worked.</div>
                  <div style={{ fontSize: 13, color: s.quiet, lineHeight: 1.6, maxWidth: 300, margin: '0 auto' }}>Read a scene again anytime with the peer button in the outline for a fresh set.</div>
                </div>
              ) : reviewSort === 'scene' ? (
                // BY SCENE — the docket grouped by scene in spine order.
                sceneGroups.map((grp) => (
                  <div key={grp.eid} style={{ marginBottom: 26 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 2, paddingBottom: 8, borderBottom: `1px solid ${s.hairSoft}` }}>
                      <span style={{ fontFamily: NOTE_FONT_MONO, fontSize: 11, fontWeight: 700, letterSpacing: '0.12em', color: s.ink }}>SC {String(grp.lab?.scNo ?? 0).padStart(2, '0')}</span>
                      <span style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: s.quiet, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{grp.lab?.title ?? ''}</span>
                      <span style={{ fontSize: 10.5, fontWeight: 700, color: s.faint, fontFeatureSettings: '"tnum"' }}>{grp.entries.filter((e) => !e.settled).length}</span>
                    </div>
                    {grp.entries.map((e) => docketRow(e))}
                  </div>
                ))
              ) : passEntries.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '48px 20px' }}>
                  <div style={{ fontSize: 30, marginBottom: 12, color: '#34d399' }}>✓</div>
                  <div style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 18, fontWeight: 600, color: s.ink, marginBottom: 8 }}>{pass.label} is clear.</div>
                  <div style={{ fontSize: 13, color: s.quiet, lineHeight: 1.6, marginBottom: 22 }}>Nothing left at this altitude.</div>
                  {passIdx < PASS_DEFS.length - 1 && (
                    <button onClick={() => setPassIdx(nextWithNotes())} style={{ padding: '9px 18px', borderRadius: 9, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', border: `1px solid ${dark ? '#2a2a30' : '#e0d8c8'}`, background: s.raise, color: s.ink }}>Next: {PASS_DEFS[nextWithNotes()].label} →</button>
                  )}
                </div>
              ) : (
                <>
                  {/* Pass progress: the blurb, the cleared count, the segbar —
                      then the docket. Settled rows stay, struck: the record. */}
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 10 }}>
                    <span style={{ flex: 1, fontSize: 13, color: s.quiet, lineHeight: 1.6 }}>{pass.blurb}</span>
                    <span style={{ fontSize: 11, color: s.faint, fontFeatureSettings: '"tnum"', flexShrink: 0 }}>{passSettled} of {passEntries.length} cleared</span>
                  </div>
                  <div style={{ display: 'flex', gap: 3, marginBottom: 14 }}>
                    {passEntries.map((_, i) => (
                      <span key={i} style={{ height: 3, flex: 1, borderRadius: 2, background: i < passSettled ? 'rgba(52,211,153,0.8)' : (dark ? '#232328' : '#e5ddcc') }} />
                    ))}
                  </div>
                  <div style={{ borderTop: `1px solid ${s.hairSoft}` }}>
                    {passEntries.map((e) => docketRow(e))}
                  </div>
                  {activeCounts[passIdx] === 0 && passIdx < PASS_DEFS.length - 1 && (
                    <div style={{ textAlign: 'center', marginTop: 20 }}>
                      <div style={{ fontFamily: NOTE_FONT_SERIF, fontSize: 15, color: s.ink, marginBottom: 10 }}>{pass.label} is clear.</div>
                      <button onClick={() => setPassIdx(nextWithNotes())} style={{ padding: '8px 16px', borderRadius: 9, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', border: `1px solid ${dark ? '#2a2a30' : '#e0d8c8'}`, background: s.raise, color: s.ink }}>Next: {PASS_DEFS[nextWithNotes()].label} →</button>
                    </div>
                  )}
                </>
              )}
            </div>
            </>)}
          </div>
        );
      })()}

      {pendingScene && (() => {
        const dark = theme === 'dark';
        const pend = pendingScene;
        const top = Math.max(12, Math.min(pend.top, window.innerHeight - 300));
        const sec = navSections.find((x) => x.seqId === pend.seqId);
        const label = pend.title.trim() || 'Untitled scene';
        return (
          <div
            style={{
              position: 'fixed', left: navWidth + 10, top, width: 300, zIndex: 902,
              animation: 'ffcardin 200ms cubic-bezier(0.32,0.72,0,1)',
              borderRadius: 10, padding: '12px 14px', fontFamily: 'system-ui, sans-serif',
              background: dark ? '#141417' : '#fff',
              border: '1px solid rgba(255,107,53,0.4)',
              boxShadow: '0 12px 40px rgba(0,0,0,0.45)',
            }}
          >
            {/* The form is the SCENE CARD's own template: the same two fields
                the card carries, in the same order, both optional. An unnamed
                scene is still a scene; it lands as "Untitled scene" and the
                writer renames it on the card. */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 9 }}>
              <span style={{
                width: 9, height: 9, borderRadius: '50%', flexShrink: 0,
                border: `1px dashed ${dark ? '#4a4a52' : '#bbb'}`,
              }} />
              <span style={{ fontSize: 10, fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5, color: dark ? '#6b6b74' : '#999' }}>
                New scene
              </span>
              {pend.fixed && (
                <span style={{ marginLeft: 'auto', minWidth: 0, fontSize: 10.5, fontWeight: 700, color: tone(sec?.color ?? BEAT_PURPLE), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {sec?.title ?? 'Sequence'}
                </span>
              )}
            </div>

            <input
              autoFocus
              value={pend.title}
              onChange={(e) => setPendingScene((c) => (c ? { ...c, title: e.target.value } : c))}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { e.preventDefault(); setPendingScene(null); }
              }}
              placeholder="Scene Title"
              style={{
                width: '100%', boxSizing: 'border-box', padding: '7px 9px', borderRadius: 6,
                fontSize: 13, fontWeight: 600, fontFamily: 'system-ui, sans-serif',
                border: `1px solid ${dark ? '#33333a' : '#ddd'}`,
                background: dark ? '#0e0e10' : '#fff',
                color: dark ? '#e6e6ea' : '#1a1a1a', outline: 'none',
              }}
            />
            <textarea
              value={pend.description}
              onChange={(e) => setPendingScene((c) => (c ? { ...c, description: e.target.value } : c))}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { e.preventDefault(); setPendingScene(null); }
              }}
              rows={3}
              placeholder="What happens in it (optional)"
              style={{
                width: '100%', boxSizing: 'border-box', marginTop: 6, padding: '7px 9px',
                borderRadius: 6, fontSize: 12, lineHeight: 1.45, resize: 'vertical',
                fontFamily: 'system-ui, sans-serif',
                border: `1px solid ${dark ? '#33333a' : '#ddd'}`,
                background: dark ? '#0e0e10' : '#fff',
                color: dark ? '#e6e6ea' : '#1a1a1a', outline: 'none',
              }}
            />

            <div style={{ display: 'flex', gap: 6, marginTop: 9 }}>
              <button
                onClick={() => { if (pend.fixed) void confirmNewScene(); else void mintAndPlace(); }}
                disabled={confirmBusy}
                style={{
                  flex: 1, padding: '6px 10px', borderRadius: 6, fontSize: 11.5, fontWeight: 700,
                  border: 'none', cursor: confirmBusy ? 'default' : 'pointer',
                  background: '#ff6b35', color: '#fff',
                }}
              >
                {confirmBusy ? 'Adding…' : pend.fixed ? 'Add scene' : 'Place it'}
              </button>
              <button
                onClick={() => setPendingScene(null)}
                style={{
                  padding: '6px 10px', borderRadius: 6, fontSize: 11.5, fontWeight: 600,
                  border: `1px solid ${dark ? '#33333a' : '#ddd'}`, background: 'transparent',
                  color: dark ? '#9a9aa4' : '#777', cursor: 'pointer',
                }}
              >
                Cancel
              </button>
            </div>
            {!pend.fixed && (
              <div style={{ marginTop: 7, fontSize: 10.5, lineHeight: 1.4, color: dark ? '#6b6b74' : '#999' }}>
                Next: drop <b style={{ fontWeight: 700, color: dark ? '#9a9aa4' : '#777' }}>{label}</b> where it goes in the story.
              </div>
            )}
          </div>
        );
      })()}
      {/* THE WALL. Placement Control's grid, the same component the corkboard
          uses, hosted here as a full-surface overlay: the whole story as
          notecards in reading order with sequences draped over it, and the
          gutters between cards are the drop slots. The card follows the
          pointer and snaps into a seam. noMerge because a card minted seconds
          ago has nothing to merge into, and "Leave unplaced" is the one
          deliberate way out (an orphaned scene should never be a stray Esc). */}
      {placingScene && (
        <div
          className="ff-scroll"
          style={{
            position: 'fixed', inset: 0, zIndex: 1400, overflow: 'auto',
            background: theme === 'dark' ? '#0e0e10' : '#fbf8f1',
          }}
        >
          <PlacementGrid
            open={wallOpen}
            onExited={() => setPlacingScene(null)}
            dark={theme === 'dark'}
            entities={(graphData?.entities ?? []).filter((e) => !e.deleted_at && e.id !== placingScene.cardId)}
            contains={graphData?.edges?.contains ?? []}
            seqChain={[
              ...(graphData?.edges?.sequence_precedes ?? []),
              ...(graphData?.edges?.precedes ?? []),
              ...(graphData?.edges?.cross_precedes ?? []),
            ]}
            eventOrder={navSections.flatMap((sec) => sec.scenes.map((sc) => sc.eventId))}
            positions={{}}
            canvasWidth={Math.max(720, window.innerWidth - 48)}
            viewOrigin={{ x: 0, y: 0 }}
            dropCard={{ title: placingScene.title, kind: 'scene' }}
            onDrop={(pick) => { void onWallDrop(pick); }}
            onPick={(pick) => { void onWallDrop(pick); }}
            noMerge
            onCancel={() => setWallOpen(false)}
            onLeaveUnplaced={() => { setWallOpen(false); void refreshGraph(); }}
          />
        </div>
      )}

      {/* SEQUENCE CARD — the scene card's counterpart, on the header. Hovering
          a sequence title in the rail should show you what the container IS,
          the same way hovering a scene shows you the scene (Ben, 2026-09-08).
          It takes the same slot beside the rail, so only one is ever up. */}
      {/* The script's walk, on the board's guide. Ending it here ends the board's
          too: a writer who waved one away is not shown the other. */}
      {scriptCoach && (
        <SandboxCoach steps={scriptCoach} dark={theme === 'dark'}
          onSkip={() => { setTourReadSceneId(null); setScriptCoach(null); markSandboxTourSeen(); }} />
      )}
      {seqCardIdx !== null && !proxyCard && (() => {
        const sec = navSections[seqCardIdx];
        if (!sec?.seqId) return null;
        const si = seqCardIdx;
        const ent = graphData?.entities.find((x) => x.id === sec.seqId && !x.deleted_at);
        const summary = String(ent?.summary ?? ent?.description ?? '').trim();
        const noteCount = allNotes.filter((n) => n.mode === 'sequence' && n.seq_id === sec.seqId).length;
        const pageable = sec.scenes.some((sc) => scenePageable(sc.eventId));
        const busy = readingSeq === sec.seqId;
        const dark = theme === 'dark';
        const top = Math.max(12, Math.min(seqCardTop, window.innerHeight - 300));
        return (
          <div
            onMouseEnter={() => openSeqCard(si)}
            onMouseLeave={() => closeSeqCard(si)}
            style={{
              position: 'fixed', left: navWidth + 10, top, width: 300, zIndex: 901,
              animation: 'ffcardin 200ms cubic-bezier(0.32,0.72,0,1)',
              transition: 'top 240ms cubic-bezier(0.32,0.72,0,1)',
              borderRadius: 10, padding: '12px 14px', fontFamily: 'system-ui, sans-serif',
              background: dark ? '#141417' : '#fff',
              border: `1px solid ${tone(sec.color)}66`,
              boxShadow: '0 12px 40px rgba(0,0,0,0.45)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 6 }}>
              <span style={{ width: 8, height: 8, borderRadius: 2, background: tone(sec.color), flexShrink: 0 }} />
              <span style={{ fontSize: 10, fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5, color: dark ? '#6b6b74' : '#999' }}>
                Beat
              </span>
              <span style={{ marginLeft: 'auto', fontSize: 10.5, fontWeight: 600, color: dark ? '#6b6b74' : '#999', fontVariantNumeric: 'tabular-nums' }}>
                {sec.scenes.length === 0 ? 'No scenes yet' : `${sec.scenes.length} scene${sec.scenes.length === 1 ? '' : 's'}`}
              </span>
            </div>
            <div style={{ fontSize: 13.5, fontWeight: 700, color: dark ? '#e6e6ea' : '#1a1a1a', marginBottom: 8, lineHeight: 1.35 }}>
              {sec.title}
            </div>
            {summary !== '' && (
              <div style={{ fontSize: 12, color: dark ? '#aeaeb6' : '#555', lineHeight: 1.45, marginBottom: 10 }}>
                {summary}
              </div>
            )}
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                onClick={() => { setFullCardId(sec.seqId!); setSeqCardIdx(null); }}
                style={{
                  flex: 1, padding: '6px 10px', borderRadius: 7, cursor: 'pointer',
                  fontSize: 12, fontWeight: 700, fontFamily: 'system-ui, sans-serif',
                  border: `1px solid ${tone(sec.color)}80`, background: `${tone(sec.color)}1f`, color: tone(sec.color),
                }}
              >
                Open full card
              </button>
              {pageable && (
                <HoverTip
                  text={noteCount > 0
                    ? `${noteCount} note${noteCount === 1 ? '' : 's'} on this beat already. Read it again for what happens BETWEEN its scenes: escalation, repetition, setups and payoffs.`
                    : 'The peer reads every scene in this beat together and judges what happens between them: does each scene raise the last, do two scenes do the same job, does a thread get dropped.'}
                  placement="bottom-left"
                  accent={PEER_BLUE}
                  width={240}
                >
                <button
                  onClick={() => { if (busy) return; void readSequence(sec.seqId!, sec.title); setSeqCardIdx(null); }}
                  style={{
                    flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 5,
                    padding: '6px 10px', borderRadius: 7, cursor: busy ? 'default' : 'pointer',
                    fontSize: 12, fontWeight: 700, fontFamily: 'system-ui, sans-serif',
                    border: '1px solid rgba(84,191,219,0.5)', background: 'rgba(84,191,219,0.12)', color: PEER_BLUE,
                  }}
                >
                  {busy
                    ? <span style={{ width: 9, height: 9, borderRadius: '50%', border: '2px solid rgba(84,191,219,0.3)', borderTopColor: PEER_BLUE, display: 'inline-block', animation: 'ffspin 0.9s linear infinite' }} />
                    : <><span style={{ display: 'inline-flex', opacity: 0.9 }}><InternIcon size={12} /></span>Read{noteCount > 0 ? ` · ${noteCount}` : ''}</>}
                </button>
                </HoverTip>
              )}
            </div>
          </div>
        );
      })()}
      {proxyCard && (() => {
        const g = graphData;
        const ent = g?.entities.find((x) => x.id === proxyCard.eventId && !x.deleted_at);
        if (!ent) return null;
        let scNo: number | null = null;
        for (const sec of navSections) {
          for (const sc of sec.scenes) if (sc.eventId === proxyCard.eventId) scNo = sc.scNo;
        }
        const castIds = new Set((g?.edges.involves ?? []).filter((e) => e.from === proxyCard.eventId).map((e) => e.to));
        const cast = (g?.entities ?? []).filter((x) => x.type === 'character' && !x.deleted_at && castIds.has(x.id));
        const locIds = new Set((g?.edges.occurs_in ?? []).filter((e) => e.from === proxyCard.eventId).map((e) => e.to));
        const locs = (g?.entities ?? []).filter((x) => x.type === 'location' && !x.deleted_at && locIds.has(x.id));
        const summary = String(ent.summary ?? ent.description ?? '').trim();
        const top = Math.max(12, Math.min(proxyCard.top, window.innerHeight - 320));
        const dark = theme === 'dark';
        return (
          <>
            <div
              onMouseEnter={cancelProxyClose}
              onMouseLeave={scheduleProxyClose}
              style={{
                position: 'fixed', left: navWidth + 10, top, width: 300, zIndex: 901,
                animation: proxyLeaving ? 'ffcardout 150ms cubic-bezier(0.32,0.72,0,1) forwards' : 'ffcardin 200ms cubic-bezier(0.32,0.72,0,1)',
                transition: 'top 240ms cubic-bezier(0.32,0.72,0,1)',
                borderRadius: 10, padding: '12px 14px', fontFamily: 'system-ui, sans-serif',
                background: dark ? '#141417' : '#fff',
                border: '1px solid rgba(255,107,53,0.4)',
                boxShadow: '0 12px 40px rgba(0,0,0,0.45)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
                {scNo !== null && (
                  <span style={{ fontFamily: 'ui-monospace, monospace', fontSize: 10, fontWeight: 700, color: '#ff8c42' }}>
                    SC {String(scNo).padStart(2, '0')}
                  </span>
                )}
                <span style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, color: dark ? '#6b6b74' : '#999' }}>
                  {String(ent.narrative_status ?? 'on_screen').replace('_', ' ')}
                </span>
              </div>
              <div style={{ fontSize: 13.5, fontWeight: 700, color: dark ? '#e6e6ea' : '#1a1a1a', marginBottom: 8, lineHeight: 1.35 }}>
                {ent.working_title ?? ent.working_name}
              </div>
              {summary !== '' && (
                <div style={{ fontSize: 12, color: dark ? '#aeaeb6' : '#555', lineHeight: 1.45, marginBottom: 10 }}>
                  {summary}
                </div>
              )}
              {cast.length > 0 && (
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 10, fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5, color: dark ? '#6b6b74' : '#999', marginBottom: 4 }}>Characters</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {cast.map((c) => (
                      <span key={c.id} style={{ fontSize: 11, fontWeight: 600, padding: '2px 8px', borderRadius: 999, background: dark ? 'rgba(212,175,55,0.12)' : 'rgba(180,140,20,0.10)', color: dark ? '#d4af37' : '#8a6d1a', border: `1px solid ${dark ? 'rgba(212,175,55,0.35)' : 'rgba(180,140,20,0.3)'}` }}>
                        {c.working_name}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {locs.length > 0 && (
                <div style={{ fontSize: 11, color: dark ? '#8a8a93' : '#777', marginBottom: 10 }}>
                  {locs.map((l) => l.working_name).join(' · ')}
                </div>
              )}
              {/* The peer's READ lives here, not on the rail row (Ben,
                  2026-09-08: the row cannot grow to hold it without shoving
                  the row below it out from under the pointer). It sits beside
                  "Open full card" because both are doors out of this popout.
                  Absent, not disabled, when the scene has no pages. */}
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  onClick={() => { setFullCardId(proxyCard.eventId); setProxyCard(null); }}
                  style={{
                    flex: 1, padding: '6px 10px', borderRadius: 7, cursor: 'pointer',
                    fontSize: 12, fontWeight: 700, fontFamily: 'system-ui, sans-serif',
                    border: '1px solid rgba(255,107,53,0.5)', background: 'rgba(255,107,53,0.12)', color: '#ff8c42',
                  }}
                >
                  Open full card
                </button>
                {scenePageable(proxyCard.eventId) && (() => {
                  const busy = readingScene === proxyCard.eventId;
                  const cnt = noteCountByScene.get(proxyCard.eventId) ?? 0;
                  return (
                    <HoverTip
                      text={cnt > 0
                        ? `${cnt} note${cnt === 1 ? '' : 's'} on this scene already. Read the pages again against what the card says the scene is meant to do.`
                        : 'The peer reads this scene\'s pages against what the card says it is meant to do, and marks where the two come apart.'}
                      placement="bottom-left"
                      accent={PEER_BLUE}
                      width={240}
                    >
                    <button
                      onClick={() => { if (busy) return; void readScene(proxyCard.eventId); setProxyCard(null); }}
                      style={{
                        flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 5,
                        padding: '6px 10px', borderRadius: 7, cursor: busy ? 'default' : 'pointer',
                        fontSize: 12, fontWeight: 700, fontFamily: 'system-ui, sans-serif',
                        border: '1px solid rgba(84,191,219,0.5)', background: 'rgba(84,191,219,0.12)', color: PEER_BLUE,
                      }}
                    >
                      {busy
                        ? <span style={{ width: 9, height: 9, borderRadius: '50%', border: '2px solid rgba(84,191,219,0.3)', borderTopColor: PEER_BLUE, display: 'inline-block', animation: 'ffspin 0.9s linear infinite' }} />
                        : <><span style={{ display: 'inline-flex', opacity: 0.9 }}><InternIcon size={12} /></span>Read{cnt > 0 ? ` · ${cnt}` : ''}</>}
                    </button>
                    </HoverTip>
                  );
                })()}
              </div>
            </div>
          </>
        );
      })()}

      {/* FULL CARD — the corkboard's level-3 sheet overlay, mounted here.
          Same components, fed from graphData; onOpenCard re-dispatches so
          in-sheet navigation (cast, member scenes) works. */}
      {fullCardId && auth && storyId && graphData && (() => {
        const e = graphData.entities.find((x) => x.id === fullCardId);
        if (!e) return null;
        const close = () => setFullCardId(null);
        const onChanged = () => { void refreshGraph(); void refreshTitles(); };
        let sheet: React.ReactNode = null;
        if (e.type === 'event') {
          sheet = (
            <EventSheet
              key={fullCardId}
              entity={e}
              signal={{}}
              allEntities={graphData.entities}
              edges={graphData.edges}
              information={graphData.information}
              auth={auth}
              projectId={storyId}
              completedResponseIds={emptyResponseIds}
              onClose={close}
              onEntitiesChanged={onChanged}
              onChangeNarrativeStatus={(next: NarrativeStatus) => {
                void (async () => {
                  try {
                    await updateCardNarrativeStatus({ cardId: e.id, projectId: storyId, narrativeStatus: next }, auth.token);
                    onChanged();
                  } catch (err) {
                    console.warn('[freeform-script] narrative status change failed', err);
                  }
                })();
              }}
              onOpenCard={(id) => setFullCardId(id)}
            />
          );
        } else if (e.type === 'character') {
          sheet = (
            <CharacterSheet
              key={fullCardId}
              entity={e}
              signal={{}}
              allEntities={graphData.entities}
              edges={graphData.edges}
              precedesEdges={graphData.edges.precedes}
              auth={auth}
              projectId={storyId}
              completedResponseIds={emptyResponseIds}
              onClose={close}
              onEntitiesChanged={onChanged}
              onOpenCard={(id) => setFullCardId(id)}
            />
          );
        } else if (e.type === 'sequence') {
          sheet = (
            <SequenceSheet
              key={fullCardId}
              entity={e}
              allEntities={graphData.entities}
              edges={graphData.edges}
              auth={auth}
              projectId={storyId}
              completedResponseIds={emptyResponseIds}
              onClose={close}
              onEntitiesChanged={onChanged}
              onOpenCard={(id) => setFullCardId(id)}
              onUpdateDescription={(d: string) => queuedCardEdit(e.id, 'description', d)}
            />
          );
        } else if (e.type === 'location') {
          sheet = (
            <LocationSheet
              key={fullCardId}
              entity={e}
              allEntities={graphData.entities}
              edges={graphData.edges}
              onClose={close}
            />
          );
        } else if (e.type === 'relationship') {
          sheet = (
            <RelationshipSheet
              key={fullCardId}
              entity={e}
              allEntities={graphData.entities}
              edges={graphData.edges}
              auth={auth}
              projectId={storyId}
              onClose={close}
              onEntitiesChanged={onChanged}
              onUpdateDescription={async (d: string) => queuedCardEdit(e.id, 'description', d)}
            />
          );
        } else if (e.type === 'arc') {
          sheet = (
            <ArcSheet
              key={fullCardId}
              entity={e}
              signal={{}}
              allEntities={graphData.entities}
              edges={graphData.edges}
              auth={auth}
              completedResponseIds={emptyResponseIds}
              projectId={storyId}
              onClose={close}
              onEntitiesChanged={onChanged}
              onOpenCard={(id) => setFullCardId(id)}
              onRename={async (n: string) => queuedCardEdit(e.id, 'working_name', n)}
              onUpdateDescription={async (d: string) => queuedCardEdit(e.id, 'description', d)}
            />
          );
        }
        if (!sheet) return null;
        return <ThemeCtx.Provider value={theme}>{sheet}</ThemeCtx.Provider>;
      })()}
    </div>
    </ThemeCtx.Provider>
  );
}
