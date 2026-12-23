// pages/app/freeform-corkboard.tsx
//
// FIL-496 — the real freeform corkboard surface at /freeform/:storyId.
//
// What's wired:
//   - Day 1: list-project-entities from Neptune (real data on real cards)
//   - Day 2: per-user card positions (drag, persisted to CardLayouts Dynamo)
//   - Day 2 closer: click a card → it expands in place; "Ask peer" inside the
//     expanded card spawns a floating PeerCard on the canvas next to it.
//     Full loop: build-slice → enqueue-peer-first-pass → WS-streamed prose.
//
// Not yet:
//   - Event/Location/Relationship-focal Ask peer (slice loader is character-only
//     today; see neptune-reads.mjs).
//   - PRECEDES + structural lines on canvas (§3 throughline).
//   - Real per-type card components (CharacterCard / EventCard / etc., §4) —
//     the expanded card here is a temporary inline render of the raw props.
//   - Respond-to-question flow (CardResponse + cascade).

import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useContext } from 'react';
import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';
import CascadeSummaryPanel from '../../components/Freeform/CascadeSummaryPanel';
import CascadeToast from '../../components/Freeform/CascadeToast';
import { Receipt, type AppliedRow, type ReceiptGroup } from '../../components/Freeform/corkboard/receipt';
import RecentUpdatesTray from '../../components/Freeform/RecentUpdatesTray';
import { getEntityColor, hexToRgba } from '../../components/Freeform/entityColors';
import { PEER_BLUE } from '../../components/Freeform/tokens';
import { FdxCoworkControl, startFdxCowork } from '../../components/widgets/FdxCoworkControl';
import { fdxCoworkFileFor, notifyFdxJobComplete, remapFdxSyncCard } from '../../lib/fdxSync';
import { isDesktop } from '../../lib/ipcClient';
import { isLocalFirst } from '../../lib/localFirst';
import { flushPushNow } from '../../data/desktop-lifecycle';
import { SupersessionRequiredError, acceptArcSuggestion, answerStagedQuestion, saveStoryFact, deleteStoryFact, type StoryFactKind, createArc, createArcFromEvents, createCard, createInformation, createSequence, deleteArc, deleteCard, dismissArcSuggestion, enqueueCardExtraction, enqueueExtractionJob, getCardLayouts, isMockMode, listArcSuggestions, listCardQuestions, listProjectEntities, listBraindumps, listStagedQuestions, placeStagedCard, promoteStructuralToRelationship, resolveNarrativeStatusFlip, restoreArc, restoreCard, slugForCard, tagSequenceContains, updateArc, updateCardDescription, updateCardName, updateCardNarrativeStatus, updateCardPosition, type ArcKind, type ArcSuggestion, type BraindumpLogEntry, type CardLayout, type EvokesTransition, type ListProjectEntitiesResponse, type NarrativeStatus, type PersistedQuestion, type ProjectEntity, type StagedQuestion, type SupersessionRequiredResponse, tagEventEvokes, saveLabelSet, type LabelSet, setCardColor } from '../../lib/freeformApi';
import { prefetchScriptData } from '../../lib/scriptPrefetch';
import { markSeedProcessed, takeArrivalSeed } from '../../lib/brainstormSeed';
import { ShareStoryDialog } from '../../components/widgets/ShareStoryDialog';
import { SHARE_LINKS_ENABLED } from '../../lib/shareLinks';
import { playPageWipe } from '../../lib/pageWipe';
import { useCascadeEvents } from '../../lib/useCascadeEvents';
import { countFreshDeltaEdges, loadStoredGraph, mergeGraphDelta, onGraphUpdate, saveStoredGraph, type GraphDelta } from '../../lib/localGraphStore';
import { acquireStorySession, overlayPending, queueStructOpGlobal, getActiveRun, setActiveRun, clearActiveRun, patchActiveRun, type StorySessionHandle } from '../../lib/storySession';
import { fetchAuthSession } from 'aws-amplify/auth';
import axios from 'axios';
import { useParams, useLocation, useNavigate } from 'react-router-dom';
import { UserContext } from '../../App';
import { CardBox, EditableDescription, EditableName } from '../../components/Freeform/corkboard/cards';
import { ARC_THREAD_PALETTE, ConnectorLayer, buildArcThread, computeAutoLayout, computePeerPosition, toldOrderEvents, type ThreadRect } from '../../components/Freeform/corkboard/connectors';
import { characterTiers, webGeometry, ovalPoints, fitZoom } from '../../components/Freeform/corkboard/characterTiers';
import { ARC_BALL_H, ARC_BALL_W, ARC_DOT, BALL_DISPLACE_GAP, BALL_H, BALL_ID_ARCS, BALL_ID_BACKSTORY, BALL_ID_CHARACTERS, BALL_ID_MINOR_CAST, BALL_RAIL_PAD, BALL_ROW_GAP, BALL_STACK_GAP, BALL_TRANSITION_MS, BALL_W, CANVAS_PAD, CHAR_PILL_H, CHAR_PILL_W, CLUSTER_META, CLUSTER_ORDER, COL_GAP, COLLAPSED_H, COLLAPSED_W, DRAG_THRESHOLD_PX, EXPANDED_W, PEER_CARD_W, PEER_GAP, EVENT_CARD_W, REL_COLLAPSED_H, REL_COLLAPSED_W, ROW_GAP, collapsedSizeOf, type Pos } from '../../components/Freeform/corkboard/constants';
import { CreateArcFromEventsModal, CreateCardModal, ResetProjectButton, SupersessionModal, type CreateModalKind } from '../../components/Freeform/corkboard/modals';
import { BoardEmptyState, BraindumpIcon } from '../../components/Freeform/corkboard/emptyState';
import { INFO_ACCENT, RightPanel, TrashOverlay } from '../../components/Freeform/corkboard/panels';
import { FloatingPeerCard, QuestionComposer, notifyResponseExtracted, setPeerWriteActive } from '../../components/Freeform/corkboard/peer';
import { ArcSheet, CharacterSheet, EventSheet, LocationSheet, RelationshipSheet, SequenceSheet } from '../../components/Freeform/corkboard/sheets';
import { BraindumpMeter, CorkboardLoading, Shell } from '../../components/Freeform/corkboard/shell';
import { StoryFactsStrip } from '../../components/Freeform/corkboard/storyFacts';
import type { WinPhase } from '../../components/Freeform/corkboard/shell';
import { computeCardSignals } from '../../components/Freeform/corkboard/signals';
import { MoonIcon, SunIcon, THEME_STORE_KEY, ThemeCtx, storedTheme, type ThemeMode } from '../../components/Freeform/corkboard/theme';
import { BallChip, BraindumpDock, ToolbarButton } from '../../components/Freeform/corkboard/toolbar';
import { ColorLegend, cardColor, colorCounts, colorMatches } from '../../components/Freeform/corkboard/storylineLabels';
import { PlacementGrid, type GridPick } from '../../components/Freeform/corkboard/placementGrid';
import { SandboxDoorway, readSandboxFlag } from '../../components/Freeform/corkboard/sandbox';
import { parkCard, placeParkedCard, establishWorldEntry, makeSceneFromWorld } from '../../lib/freeformApi';
import { WorldSheet } from '../../components/Freeform/corkboard/worldSheet';
import WowFlow from '../../components/Freeform/corkboard/WowFlow';
import { markWowSeen } from '../../components/Freeform/corkboard/wowShared';

// Total edge count across the edge buckets that a braindump produces — the
// "graph assembled" signal (used as a lost-WS belt to flip a braindump to done
// when its edges land even if the braindump_complete WS was missed).
const edgeCountOf = (d: ListProjectEntitiesResponse | null): number =>
  (d?.edges?.precedes?.length ?? 0) +
  (d?.edges?.involves?.length ?? 0) +
  (d?.edges?.occurs_in?.length ?? 0) +
  (d?.edges?.contains?.length ?? 0) +
  (d?.edges?.knowledge?.length ?? 0);

// Outline of a throughline-grid sequence region: vertically stacked row spans
// (y-contiguous within a run) traced down the right side and back up the left,
// text-selection style, so wrapped member rows fuse into one shape.
function gridRegionPath(spans: Array<{ x0: number; y0: number; x1: number; y1: number }>): string {
  if (spans.length === 0) return '';
  const p: string[] = [`M ${spans[0].x0} ${spans[0].y0}`, `L ${spans[0].x1} ${spans[0].y0}`];
  for (let i = 0; i < spans.length - 1; i++) {
    p.push(`L ${spans[i].x1} ${spans[i].y1}`, `L ${spans[i + 1].x1} ${spans[i + 1].y0}`);
  }
  const last = spans[spans.length - 1];
  p.push(`L ${last.x1} ${last.y1}`, `L ${last.x0} ${last.y1}`);
  for (let i = spans.length - 1; i > 0; i--) {
    p.push(`L ${spans[i].x0} ${spans[i].y0}`, `L ${spans[i - 1].x0} ${spans[i - 1].y1}`);
  }
  return `${p.join(' ')} Z`;
}


// ONE CARD PER ID (2026-09-13, seen live as an arc card "showing up twice"
// during the first-run tour). An optimistic append after a create/accept
// raced the socket delta carrying the same entity, so the array held the id
// twice and React drew two cards on one key. Every optimistic insert goes
// through here: an id already present is replaced in place, never appended.
function withEntity(list: ProjectEntity[], ent: ProjectEntity): ProjectEntity[] {
  const i = list.findIndex((e) => e.id === ent.id);
  if (i < 0) return [...list, ent];
  const next = list.slice();
  next[i] = { ...list[i], ...ent };
  return next;
}

// A screenplay import longer than this runs the WINDOWED pipeline on the
// server. MIRROR of LARGE_SCRIPT_CHARS in freeform-workflow-app/lib/
// extraction.mjs: the board used 40000 while the server used 18000, so a
// 20-35 page script ran windowed behind the single-pass meter and its
// elapsed counter never moved (Ben, 2026-10-02, a 39k-char import). The
// first server phase ping also corrects a mismatch, so drift cannot strand
// the meter again.
const WINDOWED_SCRIPT_CHARS = 18000;

export default function FreeformCorkboard() {
  const { storyId } = useParams<{ storyId: string }>();
  const routerLocation = useLocation();
  const routerNavigate = useNavigate();
  // The app-level user record — works[storyId] carries the story's title +
  // workflow tag (the corkboard's graph data lives in the freeform backend).
  const { user: appUser, setUser } = useContext(UserContext);
  const workTitle: string | undefined = storyId ? appUser?.works?.[storyId]?.title : undefined;

  // Guard: a non-demo storyId that isn't one of the user's works → back to the
  // dashboard (only once works have loaded; undefined means still fetching).
  // justCreated (set by the dashboard's create flow) skips the guard — the
  // async work-record create may not have landed in user.works yet.
  const arrivedJustCreated = !!(routerLocation.state as { justCreated?: boolean } | null)?.justCreated;
  // FIL-506 wow: first-sign-in lands the user on a per-user wow sandbox project
  // (`wow_<sub>`) that isn't in their works grid. Skip the unknown-story guard
  // for it (like demo_*), and arriving with { wow:true } also bypasses.
  const arrivedWow = !!(routerLocation.state as { wow?: boolean } | null)?.wow;
  const isWow = arrivedWow || !!storyId?.startsWith('wow_');
  useEffect(() => {
    if (!storyId || storyId.startsWith('demo_') || storyId.startsWith('wow_') || arrivedJustCreated || arrivedWow) return;
    if (appUser?.works && !appUser.works[storyId]) {
      routerNavigate('/dashboard');
    }
  }, [storyId, appUser, routerNavigate, arrivedJustCreated, arrivedWow]);

  // FIL-506 wow: arriving on a wow project (or with { wow:true }) runs the flow;
  // wowDone stops it for this mount, and completeWow marks it seen so the
  // dashboard onboarding won't re-trigger on later visits. Re-test by reopening
  // a wow project (or clearing site data to re-arm the dashboard pickup).
  const [wowDone, setWowDone] = useState(false);
  const wowActive = isWow && !wowDone;
  const completeWow = useCallback(() => {
    markWowSeen();
    setWowDone(true);
  }, []);

  const [auth, setAuth] = useState<{ userId: string; token: string } | null>(null);
  const [data, setData] = useState<ListProjectEntitiesResponse | null>(null);
  const [layouts, setLayouts] = useState<Record<string, CardLayout>>({});
  useEffect(() => { layoutsRef.current = layouts; }, [layouts]);
  // THE MERGED BOARD (2026-11-13): a story moved onto the sandbox has its board
  // there; this one would show the same cards twice over.
  useEffect(() => { if (data?.merged && storyId) routerNavigate(`/freeform/${storyId}/sandbox`, { replace: true }); }, [data?.merged, storyId, routerNavigate]);
  const [positions, setPositions] = useState<Record<string, Pos>>({});
  // In-board zoom via the CSS `zoom` property on the canvas — scales the whole
  // board (cards, connectors, containers) while normal page scroll still pans, so
  // a feature-length import is legible without leaving the app. The drag / link /
  // new-card coordinate math divides client offsets by this (a point N screen px
  // from the canvas origin is N/zoom board px); zoomRef mirrors it so the
  // window-level mousemove handlers read the current value without re-binding.
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(1);
  useEffect(() => { zoomRef.current = zoom; }, [zoom]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Which card is expanded (showing full content). Click-to-expand.
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  // Hovered character node — demoted structural ties light up (with labels)
  // while the pointer rests on one of their endpoints. Characters only, so the
  // board isn't re-rendering on every card hover.
  const [hoveredCardId, setHoveredCardId] = useState<string | null>(null);
  // A hovered relationship LINE (or its pill): the pill shows and rides above
  // other cards even when one covers the line's midpoint (Ben 2026-10-17: the
  // badge appears on hover no matter what). Leaving waits a beat so the
  // pointer can travel from the line onto the pill without it vanishing.
  const [hoveredRelId, setHoveredRelId] = useState<string | null>(null);
  const relHoverTimer = useRef<number | null>(null);
  const setRelHover = useCallback((id: string | null) => {
    if (relHoverTimer.current) { window.clearTimeout(relHoverTimer.current); relHoverTimer.current = null; }
    if (id) setHoveredRelId(id);
    else relHoverTimer.current = window.setTimeout(() => setHoveredRelId(null), 220);
  }, []);
  // Wow-tour relationship beat: force ONE structural tie to full weight while
  // its coachmark spotlights it (demoted ties are invisible at rest). Set on
  // step enter, cleared on exit / tour end.
  const [wowTie, setWowTie] = useState<{ from: string; to: string } | null>(null);
  // Which card has a peer popup open on the canvas. Set by Ask peer button.
  // Independent of expandedCardId so the peer survives card collapse if needed.
  const [peerForCardId, setPeerForCardId] = useState<string | null>(null);
  // Measured height of the expanded card — used to size the canvas so the
  // expanded card doesn't get clipped by overflow:hidden. Content height
  // varies (open_dimensions, sub_events, traits), so we measure rather than
  // estimate.
  const [expandedCardH, setExpandedCardH] = useState<number>(0);

  // Braindump header state.
  const [braindumpText, setBraindumpText] = useState('');
  const [braindumpPhase, setBraindumpPhase] = useState<'idle' | 'submitting' | 'extracting' | 'done' | 'error'>('idle');
  const [braindumpMsg, setBraindumpMsg] = useState<string | null>(null);
  // Braindump lives in a toolbar slide-out now (BraindumpDock), not a
  // permanently-open header box. Extraction keeps running while closed.
  const [braindumpOpen, setBraindumpOpen] = useState(false);
  // CARD COLOUR (2026-10-09): a coloured scene wears its colour always; the
  // legend filters additively. (The Cast lens was dropped the same day.)
  const [colorFilter, setColorFilter] = useState<Set<string>>(() => new Set());
  const toggleFilter = useCallback((key: string) => setColorFilter((cur) => { const next = new Set(cur); if (next.has(key)) next.delete(key); else next.add(key); return next; }), []);
  // Field focus — the toolbar's orange underside brightens in sync.
  const [braindumpFocused, setBraindumpFocused] = useState(false);
  // SHARE (2026-11-17): the header's "Share" opens the dialog that makes
  // read-only preview links of this story (components/widgets/ShareStoryDialog).
  const [shareOpen, setShareOpen] = useState(false);

  // Dashboard hero seeding: arriving from "create corkboard story" with
  // brainstorm text in navigation state opens the dock with it and starts the
  // first extraction (AUTO-START below). Runs once per mount.
  const braindumpSeededRef = useRef(false);
  // The brainstorm still waiting for its first extraction (AUTO-START, right
  // after onSubmitBraindump): set here on arrival, consumed once auth is in.
  const autoRunSeedRef = useRef<string | null>(null);
  useEffect(() => {
    // Router state is the fast path; sessionStorage is the belt for the cases
    // that lose it (a refresh on arrival, a re-entry through the guard). The
    // stash is consumed on read, and a brainstorm already processed in this
    // session is not brought over again (lib/brainstormSeed): router state
    // survives a refresh, and a second run would mint the same cards twice.
    const seed = takeArrivalSeed(storyId, routerLocation.state);
    if (seed && !braindumpSeededRef.current) {
      braindumpSeededRef.current = true;
      setBraindumpText(seed);
      setBraindumpOpen(true);
      // "Build Your Story" already asked for the story to be built: the words
      // go into the field AND straight into the extraction (2026-11-17). The
      // dock stays open with them while the cards land, and closes itself when
      // the run is done (FIL-515).
      autoRunSeedRef.current = seed;
      setBraindumpMsg('Brought your brainstorm over. Building your cards…');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const inflightBraindumpRef = useRef<string | null>(null);
  // True while a LARGE screenplay import is running the windowed extraction path
  // (multi-minute, writes window-by-window). It disables the fast give-up timers
  // and the edge-count belt — which would otherwise resolve the moment window 1's
  // edges land, dropping the tracker and shimmer long before the run is done.
  // Only braindump_complete (or a long safety backstop) resolves a windowed run;
  // braindump_progress keeps it alive and refetches per window.
  const windowedRunRef = useRef(false);
  // State mirror of windowedRunRef: the elapsed ticker re-arms when a run
  // turns windowed mid-flight (the server's first phase ping), not only when
  // the phase flips to extracting.
  const [windowedRun, setWindowedRun] = useState(false);
  const markWindowed = useCallback((v: boolean) => { windowedRunRef.current = v; setWindowedRun(v); }, []);
  // Interval poll id for the windowed path — WS can't be trusted over a multi-
  // minute run (the socket dies; braindump_complete comes back sent:0), so we
  // refetch on a timer so the board builds regardless of WS delivery.
  const windowedPollRef = useRef<number | null>(null);
  // The single-pass run's fallback poll, and whether this board is still
  // mounted: a run's timers outlive a route switch, and the remounted board
  // starts its own (resume), so the old ones must stop and go inert.
  const runPollRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (runPollRef.current) { window.clearInterval(runPollRef.current); runPollRef.current = null; }
      if (windowedPollRef.current) { window.clearInterval(windowedPollRef.current); windowedPollRef.current = null; }
    };
  }, []);
  // Windowed-import meter phase (reading → structuring → processing → wiring),
  // plus the per-window progress + a live elapsed clock. Driven by the backend
  // phase pings when the socket delivers, and by an elapsed/poll estimate when it
  // doesn't — so the meter names the real step instead of going quiet mid-run.
  const [winPhase, setWinPhase] = useState<WinPhase | null>(null);
  const [winProg, setWinProg] = useState<{ window?: number; total?: number }>({});
  const [winElapsed, setWinElapsed] = useState(0);
  const winPhaseRef = useRef<WinPhase | null>(null);
  const windowedStartRef = useRef(0);
  const winLastAliveRef = useRef(0);
  const winLastGrowthRef = useRef(0);
  const WIN_PHASE_ORDER: Record<WinPhase, number> = { reading: 0, structuring: 1, processing: 2, wiring: 3 };
  // Advance the windowed phase MONOTONICALLY — a late/duplicate signal (WS ping
  // arriving after the elapsed estimate already moved on) can never rewind it.
  const bumpWinPhase = useCallback((p: WinPhase) => {
    const cur = winPhaseRef.current;
    if (cur && WIN_PHASE_ORDER[p] <= WIN_PHASE_ORDER[cur]) return;
    winPhaseRef.current = p;
    setWinPhase(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const resetWinMeter = useCallback(() => {
    winPhaseRef.current = null;
    setWinPhase(null);
    setWinProg({});
    setWinElapsed(0);
  }, []);
  // Edge count at braindump submit — the baseline for detecting "the graph
  // assembled" (edges landed) even if the braindump_complete WS is lost, so the
  // reveal tracker / shimmer / peer gate clear promptly instead of waiting 45s.
  const edgeCountAtSubmitRef = useRef(0);
  // FIL-516 — graph deltas applied this run. Two jobs: (1) recently-applied
  // deltas re-apply over mid-write refetches (refreshEntities replaces
  // edges with server truth, which would clobber pre-write delta edges for
  // 5-20s until the burst lands); entries self-expire past the write
  // window. (2) A non-zero fresh-edge count tells the lost-WS belt to stand
  // down: a delivered delta proves the socket was alive, and edge growth
  // can no longer distinguish "write landed" from "delta applied".
  const pendingDeltasRef = useRef<Array<{ at: number; delta: GraphDelta }>>([]);
  const deltaEdgesRef = useRef(0);
  const applyPendingDeltas = useCallback((payload: ListProjectEntitiesResponse): ListProjectEntitiesResponse => {
    const now = Date.now();
    pendingDeltasRef.current = pendingDeltasRef.current.filter((p) => now - p.at < 60000);
    let out = payload;
    // Additive only: these deltas are OLDER than the payload under them —
    // they exist to protect not-yet-persisted cards/edges from a mid-write
    // refetch, never to overwrite props the server has since changed.
    for (const p of pendingDeltasRef.current) out = mergeGraphDelta(out, p.delta, { additiveOnly: true });
    return out;
  }, []);
  // Alive-card count at submit — the meter shows THIS braindump's delta, not the
  // whole board (so an incremental dump reads "Pulled 3 cards", not "Pulled 30").
  const cardCountAtSubmitRef = useRef(0);
  // First-dump rule (Ben 2026-08-22): when a run starts on a board with NO
  // saved card positions to respect, the whole board is laid out in story
  // order once the run's edges land (the windowed import's full relayout),
  // instead of cards freezing wherever they were first seen. Captured at
  // submit, consumed at completion.
  const noSavedLayoutAtSubmitRef = useRef(false);
  const relayoutFirstDumpRef = useRef(false);
  // "Auto-managed board": no live card has a saved position, so the layout
  // is ours to keep tidy. Structural answers (keep / convert / merge / place)
  // re-run the full story-order layout on their refetch, instead of leaving
  // freed or moved cards wherever they were (Ben 2026-08-22: "clunky after
  // choosing between scene and sequence").
  // SPINE re-stack after a structural spine edit (place / convert / wrap) on a
  // board the writer HAS arranged: events + sequences take their story-order
  // slots again (and persist), the cast and everything else stay put. The
  // writer's spine arrangement yields to the story order they just declared.
  const relayoutSpineRef = useRef(false);
  const boardIsAutoManaged = useCallback(() =>
    !(dataRef.current?.entities ?? []).some((e) => !e.deleted_at && e.staged !== '1' && !!layoutsRef.current[e.id]),
  []);
  const layoutsRef = useRef<Record<string, CardLayout>>({});
  // One-shot: after a WINDOWED import resolves, re-apply the full auto-layout to
  // ALL cards once edges land. A re-import keeps already-seen entities at their
  // old (scattered) positions, so the new sequence containers would otherwise
  // wrap stale member spots instead of stacking. Consumed by the relayout effect.
  const relayoutWindowedRef = useRef(false);
  const dataRef = useRef<ListProjectEntitiesResponse | null>(null);
  // Armed at braindump_complete, consumed by the first refetch that lands
  // after it. See the receipt effect below.
  const dumpReceiptRef = useRef<{
    beforeIds: Set<string>; beforeInfoIds: Set<string>; beforeChars: Map<string, { traits: string[]; aliases: string[] }>; staged: number; at: string;
  } | null>(null);
  // Taken at SUBMIT, promoted to dumpReceiptRef when the run completes.
  const dumpSnapshotRef = useRef<{
    beforeIds: Set<string>; beforeInfoIds: Set<string>; beforeChars: Map<string, { traits: string[]; aliases: string[] }>;
  } | null>(null);
  const jumpHitTimerRef = useRef<number | null>(null);
  // Where the writer parked the receipt. Null = the default berth under the
  // toolbar's right edge. Viewport coordinates, because the card is fixed: it
  // stays exactly where it was left as the board scrolls beneath it.
  const [receiptPos, setReceiptPos] = useState<{ x: number; y: number } | null>(null);
  const [receiptDragging, setReceiptDragging] = useState(false);
  const receiptDragRef = useRef<{ dx: number; dy: number } | null>(null);
  // RECEIPT ON RETURN (Ben, 2026-09-11). The live receipt above exists in one
  // tab for one dump. Everything else (a dump finished after the tab closed,
  // the carves the script lane ran while the writer wrote) has to be
  // reconstructed on arrival: every dump newer than the SEEN CURSOR, the cards
  // stamped with those dump ids, the questions they left, the answers the
  // just-write mode applied. One receipt per return, never one per carve.
  // The cursor is a timestamp in this browser, advanced when a receipt is
  // dismissed; a missing cursor starts at now, so a story with a long history
  // gets no wall of old news the first time this code runs.
  const [braindumps, setBraindumps] = useState<BraindumpLogEntry[] | null>(null);
  const [autoQuestions, setAutoQuestions] = useState<StagedQuestion[]>([]);
  const [stagedLoaded, setStagedLoaded] = useState(false);
  const receiptCursorKey = `ff-receipt-seen-${storyId ?? ''}`;
  const [receiptCursor, setReceiptCursor] = useState<string>(() => {
    try {
      const v = localStorage.getItem(`ff-receipt-seen-${storyId ?? ''}`);
      if (v) return v;
      const now = new Date().toISOString();
      localStorage.setItem(`ff-receipt-seen-${storyId ?? ''}`, now);
      return now;
    } catch { return new Date().toISOString(); }
  });
  const markSeen = useCallback((...ats: string[]) => {
    setReceiptCursor((cur) => {
      const v = ats.reduce((m, a) => (a && a > m ? a : m), cur);
      try { localStorage.setItem(receiptCursorKey, v); } catch { /* ignore */ }
      return v;
    });
  }, [receiptCursorKey]);
  const arrivalDoneRef = useRef(false);
  // The board hydrates from a local copy first (FIL-516) and the network
  // payload lands after. The arrival receipt reads provenance the local copy
  // may predate, so it waits for the first payload that came over the wire.
  const [dataFresh, setDataFresh] = useState(false);
  // The live receipt. Held in state rather than pushed at the toast stack
  // because it outlives a toast: with questions outstanding it stays until the
  // writer answers or defers, and it re-reads `pending` from stagedRows on
  // every render so answering updates it in place.
  const [receipt, setReceipt] = useState<{
    at: string;
    /** "From your braindump" | "From your pages" | "Since you were here". */
    eyebrow: string;
    ledeEmpty: string;
    /** Sequences the dump(s) minted, for the lede. */
    mintedSequences: number;
    groups: ReceiptGroup[];
    tail: { characters: number; locations: number; facts: number };
    bars: Array<{ color: string; weight: number }>;
    cardIds: Set<string>;
  } | null>(null);
  // One-shot flag: arm the FIL-515 dock auto-collapse only on a real extraction
  // completion, so manually re-opening the empty dock later doesn't auto-close.
  const dockAutoCloseRef = useRef(false);
  // Streamed card ids awaiting a PRECEDES-order re-stack once the edge refetch
  // lands (set on braindump_complete; consumed by the relayout effect).
  const relayoutAfterStreamRef = useRef<string[] | null>(null);
  // Ids of entities streamed in (dev streaming) but not yet persisted to
  // Neptune. A refetch that races the write must NOT wipe these optimistic
  // cards (otherwise they vanish then pop back in). Cleared on braindump_complete.
  const streamedIdsRef = useRef<Set<string>>(new Set());
  // OPTIMISTIC EDGES from streamed event cards (edges-took-forever fix): each
  // streamed event carries prev_event_id (arrival order IS the spine) and its
  // involved character ids, so the board wires provisional PRECEDES/INVOLVES
  // the moment cards land instead of waiting for the write. Re-applied over
  // every mid-run refetch (partial reads carry no edges yet); cleared wherever
  // streamedIdsRef clears — the authoritative refetch is the truth.
  const streamedEdgesRef = useRef<Array<{ kind: 'precedes' | 'involves'; from: string; to: string }>>([]);
  // Last WS sign-of-life for the inflight braindump (streamed cards + tail
  // progress): the hard stop is a liveness deadline, not a fixed clock.
  const wsActivityRef = useRef(0);
  // Tail-generation counts (extraction_progress WS): what the model is writing
  // during the no-new-cards stretch — the meter's substantive line.
  const [weaving, setWeaving] = useState<{ information: number; relationships: number; knowledge_edges: number } | null>(null);
  // Fold the optimistic streamed edges into a payload (both endpoints present,
  // not already there). Payloads without edges (odd hydrates) pass through.
  const mergeStreamedEdges = useCallback((p: ListProjectEntitiesResponse): ListProjectEntitiesResponse => {
    const opt = streamedEdgesRef.current;
    if (!opt.length || !p?.edges) return p;
    const have = new Set(p.entities.filter((e) => !e.deleted_at).map((e) => e.id));
    const addPre = opt.filter((o) => o.kind === 'precedes' && have.has(o.from) && have.has(o.to) && !p.edges.precedes.some((x) => x.from === o.from && x.to === o.to));
    const addInv = opt.filter((o) => o.kind === 'involves' && have.has(o.from) && have.has(o.to) && !p.edges.involves.some((x) => x.from === o.from && x.to === o.to));
    if (!addPre.length && !addInv.length) return p;
    return {
      ...p,
      edges: {
        ...p.edges,
        precedes: [...p.edges.precedes, ...addPre.map(({ from, to }) => ({ from, to, streamed: true }))],
        involves: [...p.edges.involves, ...addInv.map(({ from, to }) => ({ from, to, streamed: true }))],
      },
    };
  }, []);
  // Record a streamed event's optimistic edges (deduped; rendering happens via
  // mergeStreamedEdges on the next payload pass).
  const noteStreamedEdges = useCallback((e: any) => {
    if (e?.type !== 'event' || !e.id) return;
    const push = (kind: 'precedes' | 'involves', from: string, to: string) => {
      if (!streamedEdgesRef.current.some((x) => x.kind === kind && x.from === from && x.to === to)) {
        streamedEdgesRef.current.push({ kind, from, to });
      }
    };
    if (typeof e.prev_event_id === 'string' && e.prev_event_id) push('precedes', e.prev_event_id, e.id);
    for (const cid of Array.isArray(e.characters_involved_ids) ? e.characters_involved_ids : []) {
      if (typeof cid === 'string' && cid) push('involves', e.id, cid);
    }
  }, []);

  // Manual card creation (§7). Toolbar dropdown opens a small modal with
  // working_name + description. Pre-flight collision check against current
  // entities to catch slug clashes without a server round-trip; server-side
  // 409 is a backstop for race conditions. Collision against a soft-deleted
  // vertex (§9) routes to "Restore?" instead of "Open it?".
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  // D'-5 — modal kind widened to include 'arc' for the FE side; backend
  // wrapper still distinguishes (createArc vs createCard) inside onSubmitCreate.
  const [createKind, setCreateKind] = useState<CreateModalKind | null>(null);
  // ArcKind selector state when createKind === 'arc'.
  const [createArcKind, setCreateArcKind] = useState<ArcKind>('audience_question');
  const [createName, setCreateName] = useState('');
  const [createDesc, setCreateDesc] = useState('');
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createCollision, setCreateCollision] = useState<{ cardId: string; name: string; deleted: boolean } | null>(null);
  // "Follows" picker for Event creation — vertex id of the event the new
  // event should be PRECEDED_BY. Empty string = unconnected. Defaulted
  // heuristically when the modal opens for kind='event' (tail of the
  // longest on_screen PRECEDES chain).
  const [createPrecededBy, setCreatePrecededBy] = useState<string>('');
  // Beats grid "+ Add a scene" on an empty sequence cell: the new scene
  // nests inside this sequence on create (tag-sequence-contains).
  const [createIntoSequenceId, setCreateIntoSequenceId] = useState<string | null>(null);

  // Trash overlay (§9). Lists soft-deleted entities; click → restoreCard.
  const [trashOpen, setTrashOpen] = useState(false);

  // cascade_complete tracking — set of cardResponseIds whose extraction has
  // landed. FloatingPeerCard's QuestionComposer watches this to flip its
  // status from 'submitted' → 'extracted'.
  const [completedResponseIds, setCompletedResponseIds] = useState<Set<string>>(new Set());
  // Count of peer-response submissions (fires immediately on submit, before the
  // cascade lands). Drives the wow's "answered → continue" beat.
  const [submissionCount, setSubmissionCount] = useState(0);
  // In-flight peer-answer cascades (submit ++, cascade_complete --). Drives the
  // top "working in the background" toast so an answer that's still extracting
  // reads as active work, not a stuck "extracting".
  const [pendingCascades, setPendingCascades] = useState(0);
  // Watchdog: if cascades stay pending with no change for 90s (a lost
  // cascade_complete WS), force-clear so the toast can't hang forever.
  useEffect(() => {
    if (pendingCascades <= 0) return;
    const t = window.setTimeout(() => setPendingCascades(0), 90000);
    return () => window.clearTimeout(t);
  }, [pendingCascades]);

  // Per-card persisted-questions cache, populated lazily when a card expands.
  // Powers the "Working sections" counts on the Character expanded body
  // (open / answered / stashed) without forcing a refetch every render.
  const [cardQuestionsCache, setCardQuestionsCache] = useState<Record<string, PersistedQuestion[]>>({});

  // Which card is open in the level-3 character sheet overlay.
  const [sheetCardId, setSheetCardId] = useState<string | null>(null);

  // Focus mode anchoring — board-native (not an overlay). When peer opens,
  // the focal card glides to CANVAS coords centered in the currently-visible
  // board region, the peer card lands beside it, and cards intersecting the
  // pair's footprint are temporarily displaced sideways to make room (same
  // transient-offset pattern as the ball clusters). Computed once per open —
  // the pair then lives on the board and scrolls with it. Null when closed.
  const [peerFocusPos, setPeerFocusPos] = useState<Pos | null>(null);
  // Brief flag after the peer closes so the focal + displaced cards GLIDE
  // back to their stored spots instead of snapping (keeps left/top
  // transitions on through the return animation).
  const [focusExiting, setFocusExiting] = useState(false);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  // Sticky toolbar — position:sticky is defeated by an overflow ancestor in the
  // app shell, so we do it manually: the bar lives in a fixed-height wrapper
  // (toolbarHomeRef) and snaps to position:fixed at the viewport top once the
  // wrapper scrolls past. The pinned category balls hang below its bottom edge.
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const toolbarHomeRef = useRef<HTMLDivElement | null>(null);
  const [toolbarStuck, setToolbarStuck] = useState(false);
  const [toolbarBox, setToolbarBox] = useState<{ left: number; width: number; height: number }>(
    { left: 0, width: 0, height: 46 },
  );
  // Writer chose to hide the floating bar while scrolling — only suppresses
  // the STUCK (fixed) bar; scrolling back to top always reveals the in-flow
  // bar again. A small top-right tab re-shows it / jumps to top meanwhile.
  const [toolbarHidden, setToolbarHidden] = useState(false);
  // Toolbar fit (Ben 2026-10-17: the floating bar spilled out of its frame on
  // a narrower window). 0 = every label shows; 1 = the view buttons fold to
  // their icons (label slides out on hover, tooltip intact) while the create
  // actions keep theirs; 2 = the bar may wrap to a second row. Picked by
  // measuring overflow, not a breakpoint, since the bar's width depends on
  // the board column and its labels. The widths each level needed are kept
  // so widening steps back up only once the fuller bar truly fits (no flicker).
  const [toolbarFit, setToolbarFit] = useState<0 | 1 | 2>(0);
  const toolbarNeedRef = useRef({ full: 0, compact: 0 });
  // The bar mounts after the board loads (and unmounts while hidden), so the
  // observer follows the element itself through a stable callback ref.
  const [toolbarEl, setToolbarEl] = useState<HTMLDivElement | null>(null);
  const setToolbarNode = useCallback((node: HTMLDivElement | null) => {
    toolbarRef.current = node;
    setToolbarEl(node);
  }, []);
  useLayoutEffect(() => {
    const el = toolbarEl;
    if (!el) return;
    const measure = () => {
      const avail = el.clientWidth;
      const need = el.scrollWidth;
      setToolbarFit((fit) => {
        const n = toolbarNeedRef.current;
        if (fit < 2 && need > avail + 1) {
          if (fit === 0) n.full = need; else n.compact = need;
          return fit === 0 ? 1 : 2;
        }
        if (fit === 2 && n.compact && avail >= n.compact) return 1;
        if (fit === 1 && n.full && avail >= n.full) return 0;
        return fit;
      });
    };
    // Just after folding, the labels are still sliding shut (160ms), so the
    // bar would read as overflowing and jump straight to wrapping: let the
    // fold settle before the next measure.
    const settle = toolbarFit === 1 ? window.setTimeout(measure, 220) : 0;
    if (toolbarFit !== 1) measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    window.addEventListener('resize', measure);
    return () => { window.clearTimeout(settle); ro?.disconnect(); window.removeEventListener('resize', measure); };
  }, [toolbarEl, toolbarStuck, toolbarFit]);
  const toolbarCompact = toolbarFit >= 1;

  // Focused canvas views — transient layout PROJECTIONS over the same graph
  // (stored positions are never written; drags inside a view are transient via
  // the webDrag path and reset on switch):
  //   master      — the free-form board (stored positions, balls active)
  //   characters  — characters splayed on a ring so relationships read clearly;
  //                 events/arcs hidden
  //   throughline — events stacked in PRECEDES order with generous spacing so
  //                 the arc threads have room; characters/relationships hidden
  const [viewMode, setViewMode] = useState<'master' | 'characters' | 'throughline'>('master');
  // Throughline sub-layout: the single vertical column (spine + arc threads) or
  // the writers-room GRID wall (notecards in reading order wrapping into rows;
  // no arrows, the SC numbers carry the order). Persisted per browser.
  const [throughlineLayout, setThroughlineLayout] = useState<'column' | 'grid'>(() => {
    try {
      return localStorage.getItem('ff-throughline-layout') === 'grid' ? 'grid' : 'column';
    } catch {
      return 'column';
    }
  });
  const switchThroughlineLayout = useCallback((m: 'column' | 'grid') => {
    setThroughlineLayout(m);
    // In-view drags are transient projections of THIS layout; a card dragged in
    // the column would otherwise pin to that spot in the grid.
    setWebDrag({});
    try { localStorage.setItem('ff-throughline-layout', m); } catch { /* ignore */ }
  }, []);
  // Toolbar toggle: hide sequence containers/cards so the board shows just the
  // event scenes (member scenes stay visible; sequence connectors drop too).
  const [hideSequences, setHideSequences] = useState(false);
  const switchView = useCallback((v: 'master' | 'characters' | 'throughline') => {
    setViewMode(v);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  // Theme: light unless the writer chose dark (FIL-701); persisted per browser.
  const [theme, setTheme] = useState<ThemeMode>(storedTheme);
  const dark = theme === 'dark';
  const toggleTheme = useCallback(() => {
    setTheme((cur) => {
      const next = cur === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(THEME_STORE_KEY, next); } catch { /* ignore */ }
      return next;
    });
  }, []);

  // Per-cluster expand state, keyed by ball id → the canvas-Y the deal-out is
  // anchored at (captured when the writer expands, so the dealt cards sit in the
  // view at that moment and DON'T re-flow every scroll frame). A key present =
  // expanded; absent = collapsed (members bunched in the ball). In-memory only.
  const [ballExpanded, setBallExpanded] = useState<Record<string, number>>({});
  // Sequence containers: a sequence that CONTAINS scenes renders as a container
  // box with its member scenes nested inside. Expanded by default (Ben's call);
  // this maps a sequence id → true when the writer collapses it. In-memory only.
  const [sequenceCollapsed, setSequenceCollapsed] = useState<Record<string, boolean>>({});
  // Which sequence container's header is hovered (reveals the slide-out header).
  const [hoveredSeqId, setHoveredSeqId] = useState<string | null>(null);
  // Close-delay so moving the cursor from the label to the pop-up header doesn't
  // dismiss it mid-transit (the classic hover-gap problem).
  const seqHoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enterSeqHover = useCallback((id: string) => {
    if (seqHoverTimer.current) { clearTimeout(seqHoverTimer.current); seqHoverTimer.current = null; }
    setHoveredSeqId(id);
  }, []);
  const leaveSeqHover = useCallback((id: string) => {
    if (seqHoverTimer.current) clearTimeout(seqHoverTimer.current);
    seqHoverTimer.current = setTimeout(() => setHoveredSeqId((c) => (c === id ? null : c)), 220);
  }, []);

  // Transient drag positions for cards that have been DEALT OUT of a ball. The
  // writer can drag a dealt card around; the position feeds back into the ball
  // override (so edges/relationships follow) but is NOT persisted and is reset
  // when the card re-bunches (pruned below once it leaves the overrides).
  const [webDrag, setWebDrag] = useState<Record<string, Pos>>({});
  // Drag state — declared up here (above the ballEffects + arc-ball memos, which
  // read them: ballEffects exempts the actively-dragged loose card from the
  // container nudge; the arc-ball memo goes compact while dragging). Refs below.
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [draggingSeqId, setDraggingSeqId] = useState<string | null>(null);

  // -------- Cascade events (toast + tray + summary panel) --------

  const resolveCardLabel = useCallback(
    (cardId: string) => {
      const e = data?.entities.find((x) => x.id === cardId);
      return e?.working_name ?? e?.working_title ?? cardId;
    },
    [data],
  );
  const cascadeState = useCascadeEvents({
    userId: auth?.userId ?? '',
    projectId: storyId ?? '',
    storyId,
    resolveCardLabel,
    disabled: !auth || !storyId,
  });



  // D'-9 — bootstrap fetch of pending arc suggestions so suggestions
  // emitted while the writer was offline still surface as toasts/tray
  // entries when they come back.
  useEffect(() => {
    if (!auth || !storyId) return;
    let cancelled = false;
    listArcSuggestions({ projectId: storyId }, auth.token)
      .then((res) => {
        if (cancelled) return;
        setArcSuggestions(res.suggestions ?? []);
      })
      .catch((err) => {
        console.warn('[corkboard] list-arc-suggestions failed:', err);
      });
    return () => {
      cancelled = true;
    };
  }, [auth, storyId]);

  // Re-pull arc suggestions on demand. The windowed-import poll calls this so the
  // Panel populates (the worker writes suggestions AFTER the graph lands, and the
  // `arc_suggestion` WS that would push them dies on a long run), and so the
  // completion check can see them still arriving and keep waiting.
  // Current suggestion count, mirrored to a ref for the windowed poll's stability
  // signature (reads without re-binding the interval). Updated on every refetch.
  const arcSuggestionCountRef = useRef(0);
  const refreshArcSuggestions = useCallback(async () => {
    if (!auth || !storyId) return;
    try {
      const res = await listArcSuggestions({ projectId: storyId }, auth.token);
      const sugs = res.suggestions ?? [];
      arcSuggestionCountRef.current = sugs.length;
      setArcSuggestions(sugs);
    } catch (err) {
      console.warn('[corkboard] refresh-arc-suggestions failed:', err);
    }
  }, [auth, storyId]);
  const refreshArcSuggestionsRef = useRef(refreshArcSuggestions);
  useEffect(() => { refreshArcSuggestionsRef.current = refreshArcSuggestions; }, [refreshArcSuggestions]);

  // Placement Control v1b — the staging strip's pending questions. Persisted
  // in Dynamo server-side, so the bootstrap fetch is the reload story: a
  // question that arrived while the tab was closed still knocks.
  const [stagedQuestions, setStagedQuestions] = useState<StagedQuestion[]>([]);
  useEffect(() => {
    if (!auth || !storyId) return;
    let cancelled = false;
    Promise.all([
      listStagedQuestions({ projectId: storyId, includeCharacter: true, includeStory: true }, auth.token),
      listStagedQuestions({ projectId: storyId, status: 'auto' }, auth.token).catch(() => ({ questions: [] })),
    ])
      .then(([res, autoRes]) => {
        if (cancelled) return;
        setStagedQuestions(res.questions ?? []);
        setAutoQuestions(autoRes.questions ?? []);
        setStagedLoaded(true);
      })
      .catch((err) => {
        console.warn('[corkboard] list-staged-questions failed:', err);
        if (!cancelled) setStagedLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [auth, storyId]);
  // The braindump log: dump ids with timestamps, the spine of the arrival
  // receipt. Refreshed at braindump_complete so a dismiss can advance the
  // cursor past the dump that just landed.
  const refreshBraindumps = useCallback(async () => {
    if (!auth || !storyId) return;
    try {
      const res = await listBraindumps({ projectId: storyId }, auth.token);
      setBraindumps(res.braindumps ?? []);
    } catch (err) {
      console.warn('[corkboard] list-braindumps failed:', err);
      setBraindumps((cur) => cur ?? []);
    }
  }, [auth, storyId]);
  const refreshBraindumpsRef = useRef(refreshBraindumps);
  useEffect(() => { refreshBraindumpsRef.current = refreshBraindumps; }, [refreshBraindumps]);
  useEffect(() => { void refreshBraindumps(); }, [refreshBraindumps]);
  // Same out-of-order guard as refreshEntities: a stale rows response landing
  // last can resurrect an answered row.
  const stagedSeqRef = useRef(0);
  const refreshStagedQuestions = useCallback(async () => {
    if (!auth || !storyId) return;
    const ticket = ++stagedSeqRef.current;
    try {
      const [res, autoRes] = await Promise.all([
        listStagedQuestions({ projectId: storyId, includeCharacter: true, includeStory: true }, auth.token),
        listStagedQuestions({ projectId: storyId, status: 'auto' }, auth.token).catch(() => ({ questions: [] })),
      ]);
      if (ticket !== stagedSeqRef.current) return;
      setStagedQuestions(res.questions ?? []);
      setAutoQuestions(autoRes.questions ?? []);
    } catch (err) {
      console.warn('[corkboard] refresh-staged-questions failed:', err);
    }
  }, [auth, storyId]);
  const refreshStagedQuestionsRef = useRef(refreshStagedQuestions);
  useEffect(() => { refreshStagedQuestionsRef.current = refreshStagedQuestions; }, [refreshStagedQuestions]);

  // -------- Auth + data load --------

  // Refresh just the entities (positions/layouts unaffected). Called after
  // braindump extraction lands new cards, after cascade extraction, and via
  // the manual refresh button. Re-fetches the auth token via fetchAuthSession
  // so a stale captured token (Cognito IDs expire after ~1hr) doesn't silently
  // 401 the request.
  // OUT-OF-ORDER GUARD (2026-08-31). Two refetches can be in flight at once
  // (a braindump_complete refetch plus an answer's refetch), and the OLDER
  // response can land LAST — observed live as a kept section snapping back to
  // held: the stale payload re-flagged it staged, the master lens hid it, and
  // the strip's defensive union then synthesized a phantom 'Where does it
  // go?' for a card the server had already released. Each call takes a
  // ticket; only the newest response may write.
  const refreshSeqRef = useRef(0);
  const refreshEntities = useCallback(async () => {
    if (!auth || !storyId) return;
    const ticket = ++refreshSeqRef.current;
    try {
      const session = await fetchAuthSession();
      const freshToken = session.tokens?.idToken?.toString() ?? auth.token;
      const entitiesRes = await listProjectEntities({ projectId: storyId }, freshToken);
      if (ticket !== refreshSeqRef.current) return; // a newer refetch owns the board
      setData((prev) => {
        // While a braindump is mid-flight, a poll can race the Neptune write —
        // and under NCU contention that write can take 45s+, so a fallback poll
        // easily reads a PARTIAL graph (only the first-written vertices, i.e. the
        // characters). NEVER drop a card already on the board during an inflight
        // braindump: additively merge so streamed cards AND non-streamed
        // sequences (which never arrive via entity_streamed) survive a partial
        // refetch. The authoritative braindump_complete refetch — which clears
        // inflight FIRST — is the only one allowed to reconcile/remove.
        // FIL-516: recent graph deltas re-apply on top — a refetch racing the
        // write burst must not clobber pre-write delta edges off the board.
        // FIL-518 structural queue: pending writer edits (field + structural)
        // overlay every network payload so a refetch mid-queue never visually
        // undoes an unpushed drag/rename.
        if (!prev || !inflightBraindumpRef.current) return overlayPending(storyId, applyPendingDeltas(entitiesRes));
        const got = new Set(entitiesRes.entities.map((e) => e.id));
        const keep = prev.entities.filter((e) => !e.deleted_at && !got.has(e.id));
        const base = keep.length ? { ...entitiesRes, entities: [...entitiesRes.entities, ...keep] } : entitiesRes;
        // Mid-run refetches read the pre-write graph (no edges yet) — re-apply
        // the optimistic streamed edges so the wired-up board never un-wires.
        return overlayPending(storyId, applyPendingDeltas(mergeStreamedEdges(base)));
      });
      if (freshToken !== auth.token) {
        setAuth((cur) => (cur ? { ...cur, token: freshToken } : cur));
      }
      console.info('[corkboard] refreshed entities — count:', entitiesRes.entities.length);
      // FIL-518 stage 2a — keep the local shelf current (payload only;
      // layouts are cached at load time and mutated locally by drags).
      setDataFresh(true);
      void saveStoredGraph(storyId, { payload: entitiesRes });
    } catch (e) {
      console.warn('[corkboard] refresh failed:', e);
    }
  }, [auth, storyId, applyPendingDeltas]);

  useEffect(() => {
    if (!storyId) {
      setError('No storyId in URL');
      setLoading(false);
      return;
    }
    let cancelled = false;
    let hydrated = false;
    (async () => {
      try {
        // FIL-518 stage 2a — HYDRATE-FIRST: the local graph copy renders the
        // board immediately (entities + cached layouts, so positions don't
        // flash defaults); the network load below replaces it and re-stocks
        // the shelf. A missing/stale/broken record just means the network
        // path runs exactly as before.
        try {
          const stored = await loadStoredGraph(storyId);
          if (stored && !cancelled) {
            setData(overlayPending(storyId, stored.payload));
            if (stored.layouts) setLayouts(stored.layouts);
            setLoading(false);
            hydrated = true;
            console.info('[graph-store] hydrated board from local copy', {
              entities: stored.payload.entities.length,
              ageSeconds: Math.round((Date.now() - stored.fetchedAt) / 1000),
            });
          } else if (!stored && !cancelled && (arrivedJustCreated || arrivedWow)) {
            // Just-created story (incl. the wow tour): the graph IS empty —
            // render the empty board now instead of blocking on a cold
            // Neptune read of nothing (measured 11.6s while Serverless
            // scales off its floor). The network load below still runs and
            // replaces this.
            setData({
              projectId: storyId,
              entities: [],
              edges: { involves: [], occurs_in: [], precedes: [], sequence_precedes: [], structural: [], knowledge: [], evokes: [], arc_involves: [], causes: [], contains: [] },
              information: [],
              latencyMs: 0,
            });
            setLoading(false);
            hydrated = true; // a failed network load degrades to the empty board, not the error screen
            console.info('[graph-store] just-created story: rendering empty board immediately');
          }
        } catch { /* shelf empty or unavailable */ }

        const session = await fetchAuthSession();
        const token = session.tokens?.idToken?.toString() ?? '';
        const userId = String(session.tokens?.idToken?.payload?.['cognito:username'] ?? '');
        if (!userId || !token) throw new Error('Not authenticated');
        if (cancelled) return;
        setAuth({ userId, token });

        // Neptune Serverless can reject the first cold list-project-entities
        // with a memory-limit 500 before it scales off the NCU floor; the same
        // read succeeds seconds later once the cluster warms. Auto-retry with a
        // short backoff so the writer never sees the transient (the backend's
        // own retry window is too short to ride out the scale-up). Reads are
        // idempotent, so re-running the whole load is safe.
        const loadOnce = () =>
          Promise.all([
            listProjectEntities({ projectId: storyId }, token),
            getCardLayouts({ userId, projectId: storyId }, token),
          ]);
        const RETRY_DELAYS = [1800, 4000];
        let entitiesRes: Awaited<ReturnType<typeof listProjectEntities>>;
        let layoutsRes: Awaited<ReturnType<typeof getCardLayouts>>;
        for (let attempt = 0; ; attempt++) {
          try {
            [entitiesRes, layoutsRes] = await loadOnce();
            break;
          } catch (loadErr) {
            if (attempt >= RETRY_DELAYS.length) throw loadErr;
            console.warn(`[corkboard] load attempt ${attempt + 1} failed, retrying`, loadErr);
            // Desktop: o freeform NEGA (403) a leitura de uma story que ainda não
            // existe no /works — e no local-first a story nasce no SQLite com o
            // push só ENFILEIRADO. Drena a fila antes de re-tentar; assim o board
            // se recupera sozinho (reload, deep link, fila atrasada) em vez de
            // abrir vazio sobre um grafo que existe. No-op na web e com fila vazia.
            if (isLocalFirst()) {
              try {
                await flushPushNow();
              } catch { /* best-effort — o retry acontece de qualquer jeito */ }
            }
            await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
            if (cancelled) return;
          }
        }
        if (cancelled) return;

        const layoutMap: Record<string, CardLayout> = {};
        for (const l of layoutsRes.layouts) layoutMap[l.cardId] = l;
        setData(overlayPending(storyId, entitiesRes));
        setDataFresh(true);
        setLayouts(layoutMap);
        // Re-stock the shelf with the authoritative read.
        void saveStoredGraph(storyId, { payload: entitiesRes, layouts: layoutMap });
      } catch (e: any) {
        // A hydrated board survives a failed network load (offline, cold
        // Neptune): keep rendering the local copy, log the miss.
        if (!cancelled && !hydrated) setError(e.message ?? String(e));
        else if (!cancelled) console.warn('[graph-store] network load failed; rendering local copy', e);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // arrivedJustCreated/arrivedWow are stable per navigation (router state).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storyId]);

  // FIL-518 stage 2a — cross-tab: another tab persisted a fresh payload for
  // this story; re-hydrate from the shelf (no network). Skipped while a
  // braindump is inflight here — the additive-preservation rules own that
  // window and the completion refetch reconciles.
  useEffect(() => {
    if (!storyId) return;
    const off = onGraphUpdate((sid) => {
      if (sid !== storyId || inflightBraindumpRef.current) return;
      void loadStoredGraph(storyId).then((stored) => {
        if (stored) {
          setData(overlayPending(storyId, stored.payload));
          console.info('[graph-store] re-hydrated from another tab');
        }
      });
    });
    return off;
  }, [storyId]);

  // -------- Compute initial positions (stored layouts + auto-defaults) --------

  // §9 soft-delete split: alive entities render on the canvas; deleted ones
  // populate the Trash overlay. data.entities is the union (project-reads
  // returns both since the FE renders both surfaces from one read).
  // Placement Control v1b adds the third lens: staged cards (staged === '1')
  // are material the writer hasn't accepted into the story — they live in the
  // strip, never on the canvas, never in the trash.
  const colorCountsHere = useMemo(() => colorCounts((data?.entities ?? []).filter((e) => !e.deleted_at && e.staged !== '1' && e.state !== 'parked')), [data?.entities]);
  const onSetColor = useCallback((cardId: string, color: string) => {
    if (!auth || !storyId) return;
    setData((cur) => cur ? { ...cur, entities: (cur.entities ?? []).map((e) => (e.id === cardId ? { ...e, card_color: color || undefined } : e)) } : cur);
    setCardColor({ projectId: storyId, userId: auth.userId, cardId, color }, auth.token).catch(() => { void refreshEntities(); });
  }, [auth, storyId]);
  const saveNames = useCallback(async (next: LabelSet) => {
    if (!auth || !storyId) return;
    setData((cur) => cur ? { ...cur, labelSet: next } : cur);
    try { await saveLabelSet({ projectId: storyId, userId: auth.userId, dimension: next.dimension, labels: next.labels }, auth.token); } catch { /* refetch shows the truth */ }
    await refreshEntities();
  }, [auth, storyId]);
  const onNameColor = useCallback((color: string, name: string) => {
    const cur = data?.labelSet ?? { dimension: 'Label', labels: [] };
    const labels = cur.labels.filter((l) => l.color !== color);
    if (name.trim()) labels.push({ id: `lab_${color.slice(1)}`, name: name.trim(), color });
    void saveNames({ dimension: cur.dimension, labels });
  }, [data?.labelSet, saveNames]);
  const onHeading = useCallback((name: string) => { const cur = data?.labelSet ?? { dimension: 'Label', labels: [] }; void saveNames({ dimension: name.trim() || 'Label', labels: cur.labels }); }, [data?.labelSet, saveNames]);
  const aliveEntities = useMemo(
    // Character-primary arcs (character_id set) never render on the board:
    // no card, no thread, no ball. They live on the character sheet's band.
    // Sheets still see them — they receive data.entities unfiltered.
    () => {
      const seen = new Set<string>();
      return (data?.entities ?? []).filter((e) => {
        if (e.deleted_at || e.staged === '1') return false;
        // FIL-641: a parked card lives on the sandbox board, never here.
        if (e.state === 'parked') return false;
        if (e.type === 'arc' && String((e as any).character_id ?? '') !== '') return false;
        if (seen.has(e.id)) return false; // belt: one card per id (see withEntity)
        seen.add(e.id);
        return true;
      });
    },
    [data],
  );
  // The same lens applied to EDGES: a held (staged) card mints with its
  // declared edges, and the server's alive filter only drops deleted
  // endpoints, so without this the board drew connectors to a card that
  // isn't rendered (arrows pointing at nothing, Ben 2026-08-22). Every
  // from/to list is restricted to rendered endpoints; lists with other key
  // shapes (knowledge) pass through.
  const aliveEdges = useMemo(() => {
    if (!data?.edges) return data?.edges;
    const ok = new Set(aliveEntities.map((e) => e.id));
    const out: typeof data.edges = { ...data.edges };
    for (const [k, list] of Object.entries(data.edges)) {
      if (!Array.isArray(list)) continue;
      (out as any)[k] = list.filter((e: any) =>
        !(e && typeof e === 'object' && 'from' in e && 'to' in e) || (ok.has(e.from) && ok.has(e.to)),
      );
    }
    return out;
  }, [data, aliveEntities]);
  const stagedEntities = useMemo(
    () => data?.entities.filter((e) => !e.deleted_at && e.staged === '1') ?? [],
    [data],
  );
  const deletedEntities = useMemo(
    () =>
      (data?.entities.filter((e) => !!e.deleted_at && e.staged !== '1') ?? []).sort(
        (a, b) => String(b.deleted_at).localeCompare(String(a.deleted_at)),
      ),
    [data],
  );
  // Cards with an answer IN FLIGHT (Ben 2026-08-24). Answering optimistically
  // drops the question row, but the answers that resolve the card server-side
  // (convert, merge) can't clear its staged flag locally — the card is being
  // re-minted or folded, not un-staged. That left the card staged with no
  // pending row, so the defensive union below synthesized a phantom "Where
  // does it go?" row for a card already on its way to the trash. Holding the
  // id here suppresses the row until the refetch lands; a failed answer clears
  // it again, so nothing can strand invisible.
  const [answeringIds, setAnsweringIds] = useState<Set<string>>(new Set());
  const markAnswering = useCallback((id: string) => {
    setAnsweringIds((cur) => { const next = new Set(cur); next.add(id); return next; });
  }, []);
  const clearAnswering = useCallback((id: string) => {
    setAnsweringIds((cur) => { if (!cur.has(id)) return cur; const next = new Set(cur); next.delete(id); return next; });
  }, []);

  // The strip's rows: pending questions joined to their staged entities (for
  // the summary) and their targets (for the compare view). Defensive union:
  // a staged entity with no pending row (question retired out from under it)
  // still surfaces, with a plain Keep action, so no material can strand
  // invisible to every lens.
  const stagedRows = useMemo(() => {
    const entityById = new Map((data?.entities ?? []).map((e) => [e.id, e]));
    const titleOf = (e: ProjectEntity | undefined) =>
      e ? String(e.working_title ?? e.working_name ?? e.id) : '';
    const summaryOf = (e: ProjectEntity | undefined) =>
      e ? String(e.summary ?? e.description ?? '') : '';
    const rows = stagedQuestions
      .filter((q) => q.status === 'pending')
      .map((q) => {
        // CHARACTER rows (a braindump said something new about someone
        // already on the board). The card is live; the row is about it, not
        // beside it, so it has no `target` and never offers a merge. A rename
        // row's own id is `${vid}#rename`, so the character is target_vid.
        const isCharacterRow = q.kind === 'character';
        // STORY rows are about an entry on the story's own list, not a card:
        // the row carries everything it shows (kind, current words, proposed).
        const isStoryRow = q.kind === 'story';
        const ent = isStoryRow ? undefined : entityById.get(isCharacterRow ? (q.target_vid || q.cardId) : q.cardId);
        const target = !isCharacterRow && !isStoryRow && q.target_vid ? entityById.get(q.target_vid) : undefined;
        return {
          cardId: q.cardId,
          kind: q.kind,
          questionType: q.question_type,
          characterId: isCharacterRow ? (q.target_vid || q.cardId) : undefined,
          proposedName: String(q.proposed_name ?? ''),
          title: isStoryRow
            ? String(q.candidate_title ?? '').replace(/^./, (c) => c.toUpperCase())
            : titleOf(ent) || q.candidate_title,
          summary: isStoryRow ? String(q.target_title ?? '') : summaryOf(ent),
          reason: q.reason,
          createdAt: q.created_at,
          sourceBraindumpId: q.source_braindump_id,
          fromScript: q.source_format === 'screenplay',
          evidenceQuote: String(ent?.evidence_quote ?? ''),
          held: ent?.staged === '1',
          proposedSummary: String(q.proposed_summary ?? ''),
          // Order ask on a live member scene: confirmable when the card has a
          // live section parent with at least one live sibling (the slot it
          // renders in is then a real, declarable position).
          confirmable: (() => {
            if (q.question_type !== 'unplaced' || !ent || ent.staged === '1') return false;
            const aliveIn = (id: string) => { const e = entityById.get(id); return !!e && !e.deleted_at; };
            const parent = (data?.edges?.contains ?? []).find(
              (c) => c.to === q.cardId && aliveIn(c.from) && entityById.get(c.from)?.type === 'sequence',
            )?.from;
            if (!parent) return false;
            return (data?.edges?.contains ?? []).some((c) => c.from === parent && c.to !== q.cardId && aliveIn(c.to));
          })(),
          target: target
            ? { id: target.id, title: titleOf(target), summary: summaryOf(target) }
            : q.target_vid && !isCharacterRow && !isStoryRow
              ? { id: q.target_vid, title: q.target_title, summary: '' }
              // THE FLIP (2026-09-01): held means "position unknown", so a
              // held row honestly has nowhere to focus — no fabricated
              // landing spot. Altitude questions on POSITIONED sections now
              // ride the live card, and those rows focus themselves via the
              // existing spotlight machinery.
              : null,
        };
      });
    const covered = new Set(rows.map((r) => r.cardId));
    // THE FLIP: a held CLUSTER shows ONE row, its head. Held member scenes
    // ride their held container; held sections chained behind another held
    // section ride the head. Placing/keeping the head releases them, so a
    // synthesized row each would ask questions that are not theirs to answer.
    const ridesAHeldCard = (e: ProjectEntity): boolean => {
      const heldHere = (id: string) => entityById.get(id)?.staged === '1';
      if (e.type !== 'sequence') {
        return (data?.edges?.contains ?? []).some((c) => c.to === e.id && heldHere(c.from));
      }
      // Immediate predecessor only: a held predecessor makes this a rider;
      // a live (or absent) one makes this card its own head.
      return (data?.edges?.sequence_precedes ?? []).some((x) => x.to === e.id && heldHere(x.from));
    };
    for (const e of stagedEntities) {
      if (covered.has(e.id) || answeringIds.has(e.id) || ridesAHeldCard(e)) continue;
      rows.push({
        cardId: e.id,
        kind: e.type === 'sequence' ? 'section' : 'scene',
        questionType: 'unplaced',
        characterId: undefined,
        proposedName: '',
        // Synthesised from a held card with no persisted row, so there is no
        // source to attribute; these rows never render source-specific copy.
        fromScript: false,
        title: titleOf(e),
        summary: summaryOf(e),
        reason: '',
        createdAt: String(e.created_at ?? ''),
        sourceBraindumpId: String(e.src_braindump ?? ''),
        evidenceQuote: String(e.evidence_quote ?? ''),
        held: true,
        proposedSummary: '',
        confirmable: false,
        target: null,
      });
    }
    return rows;
  }, [data, stagedQuestions, stagedEntities, answeringIds]);

  // Strip spotlight (Ben, 2026-08-17): the panel shows only what's being ADDED;
  // the existing card is shown by being the existing card. Expanding a strip
  // row spotlights its target on the canvas: scroll it into view, dim the rest
  // (the peer's vignette), and dock a ghost of the incoming card beside it so
  // Merge reads spatially as "this folds into that". Collapse lifts it.
  const [stagedSpotlight, setStagedSpotlight] = useState<{ cardId: string; targetId: string } | null>(null);
  // Stable identity: the panel keys effects on this, and an inline arrow would
  // re-fire its cleanup on every corkboard render (spotlight flicker, scroll
  // cancelled before it lands).
  const onStagedSpotlight = useCallback((cardId: string | null, targetId: string | null) => {
    setStagedSpotlight((cur) => {
      if (!cardId || !targetId) return cur === null ? cur : null;
      if (cur && cur.cardId === cardId && cur.targetId === targetId) return cur;
      return { cardId, targetId };
    });
    // The wall takes the canvas; an open braindump field would hang over it.
    if (cardId && targetId) setBraindumpOpen(false);
  }, []);

  // Placement Control v1c, the spine drop. Dragging an unplaced strip row
  // hides the panel (still mounted: the drag source must survive to deliver
  // dragend) and mounts the placement grid as the drop surface. The mode
  // lives only as long as the drag; dragend always clears it.
  const [placingStaged, setPlacingStaged] = useState<{ cardId: string; fresh?: boolean } | null>(null);
  // New → Sequence (Ben 2026-08-22): the board morphs into the wall as a
  // PICKER. Container-less scenes toggle into the new sequence; "create
  // empty" is always allowed. Mounted through the same grid as placement.
  const [wrapSeq, setWrapSeq] = useState<{ selected: Set<string>; name: string; busy: boolean } | null>(null);
  // ARC TAGGING MORPH (Ben 2026-09-01): the arc sheet's empty timeline opens
  // the wall in a select mode where ANY scene is pickable; Accept writes the
  // EVOKES tags and returns to the sheet with the timeline populated.
  const [arcTag, setArcTag] = useState<{ arcId: string; selected: Set<string>; busy: boolean } | null>(null);
  const toggleArcTag = useCallback((id: string) => {
    setArcTag((a) => {
      if (!a || a.busy) return a;
      const next = new Set(a.selected);
      if (next.has(id)) next.delete(id); else next.add(id);
      return { ...a, selected: next };
    });
  }, []);
  const openArcTagging = useCallback((arcId: string) => {
    const pre = new Set(
      (dataRef.current?.edges?.evokes ?? [])
        .filter((e) => e.arc_id === arcId)
        .map((e) => e.event_id),
    );
    setSheetCardId(null); // the wall takes the screen; the sheet returns on accept
    setArcTag({ arcId, selected: pre, busy: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggleWrapSelect = useCallback((id: string) => {
    setWrapSeq((w) => {
      if (!w) return w;
      const next = new Set(w.selected);
      if (next.has(id)) next.delete(id); else next.add(id);
      return { ...w, selected: next };
    });
  }, []);
  const placingStagedRow = placingStaged
    ? stagedRows.find((r) => r.cardId === placingStaged.cardId) ?? null
    : null;

  // Cards stream in during extraction but their edges/metadata land on the final
  // refetch — pulse the cards while that's still happening so the board reads as
  // "still wiring up" rather than finished-but-bare.
  const edgesGenerating = braindumpPhase === 'submitting' || braindumpPhase === 'extracting';
  // FIL-516 done-split: done-for-RENDERING happens at graph_delta (meter,
  // shimmer, tour all resolve — the board is visually complete); done-for-
  // PERSISTENCE happens at braindump_complete (the Neptune burst landed —
  // measured 36s on a cold cluster). Only the peer gate cares about the
  // second one: the peer's slice reads Neptune server-side, so it must not
  // un-gate until the write truly lands. writeSettling holds that gate
  // through the gap; a 150s failsafe clears it if braindump_complete never
  // arrives (the FE ask() also fail-opens after 35s of gate-holding).
  const [writeSettling, setWriteSettling] = useState(false);
  const writeSettlingTimerRef = useRef<number | null>(null);
  const beginWriteSettling = useCallback(() => {
    setWriteSettling(true);
    if (writeSettlingTimerRef.current) window.clearTimeout(writeSettlingTimerRef.current);
    writeSettlingTimerRef.current = window.setTimeout(() => setWriteSettling(false), 150000);
  }, []);
  const endWriteSettling = useCallback(() => {
    setWriteSettling(false);
    if (writeSettlingTimerRef.current) { window.clearTimeout(writeSettlingTimerRef.current); writeSettlingTimerRef.current = null; }
  }, []);
  // The staged braindump meter (draggable) covers ALL braindumps; the top toast
  // is now just for peer-answer cascades still being woven in.
  const bgProcessing = pendingCascades > 0;
  const bgProcessingLabel = 'Working your answer into your beats…';
  // Keep the peer's write gate in sync: while a braindump's extraction + graph
  // write is in flight, the peer holds its slice build (asking now would read a
  // half-written graph). Cleared the moment the braindump settles.
  useEffect(() => {
    setPeerWriteActive(edgesGenerating || writeSettling);
    return () => setPeerWriteActive(false);
  }, [edgesGenerating, writeSettling]);
  // Mirror data into a ref so the submit callback can baseline the edge count
  // without re-creating on every data change.
  useEffect(() => { dataRef.current = data; }, [data]);
  // Windowed-meter heartbeat: a 1s ticker while a windowed import runs. It keeps
  // the elapsed clock live AND advances the phase from elapsed + card growth when
  // the WS phase pings don't arrive (the socket dies on a multi-minute run). All
  // advances are monotonic via bumpWinPhase, so a WS ping and this estimate never
  // fight. Thresholds are deliberately loose — split+segment is quick, the global
  // pass is a beat, then fills dominate for minutes with no cards until the write
  // burst, and the spine (wiring) lands right at the tail after growth settles.
  useEffect(() => {
    if (!(braindumpPhase === 'extracting' && windowedRunRef.current)) return;
    const iv = window.setInterval(() => {
      const el = Date.now() - windowedStartRef.current;
      setWinElapsed(el);
      if (el > 8000) bumpWinPhase('structuring');
      if (el > 24000) bumpWinPhase('processing');
      const alive = (dataRef.current?.entities ?? []).filter((e) => !e.deleted_at).length;
      if (alive > cardCountAtSubmitRef.current) {
        if (alive !== winLastAliveRef.current) {
          winLastAliveRef.current = alive;
          winLastGrowthRef.current = Date.now();
        } else if (Date.now() - winLastGrowthRef.current > 10000) {
          // Cards have landed and stopped growing ⇒ the writes are done and the
          // global PRECEDES spine is being stitched. That's the wiring step.
          bumpWinPhase('wiring');
        }
      }
    }, 1000);
    return () => window.clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [braindumpPhase, windowedRun]);
  // Lost-WS belt: while a braindump is in flight, resolve locally once the
  // edge-bearing graph has landed AND SETTLED — edges past the submit baseline,
  // unchanged across two observations at least 4s apart. First-new-edge was the
  // old trigger, and it fired on MID-WRITE partial reads (the batched write +
  // the worker's arc/evokes/causes tail spread the landing over seconds now):
  // the tracker dropped early, polls died with it, and the wow walkthrough
  // built itself from a graph still missing its relationships. The steady
  // while-inflight poll (in runBraindumpExtraction) feeds this the consecutive
  // reads it needs. braindump_complete (WS alive) still resolves instantly.
  const beltStableRef = useRef<{ count: number; at: number } | null>(null);
  useEffect(() => {
    if (braindumpPhase !== 'extracting' || !inflightBraindumpRef.current) {
      beltStableRef.current = null;
      return;
    }
    // A windowed import writes edges after EVERY window, so the first window's
    // edges would trip this belt and resolve the run mid-way. Skip it there —
    // braindump_progress keeps it alive and braindump_complete resolves it.
    if (windowedRunRef.current) return;
    // FIL-516: a graph_delta landed this run — edges are on the board BEFORE
    // the write, so edge growth can't signal the write landing anymore. And a
    // delivered delta proves the socket is alive, so braindump_complete is
    // coming; the stability hard stop remains the true-dead-socket backstop.
    if (deltaEdgesRef.current > 0) return;
    // Same reasoning for OPTIMISTIC streamed edges (the wired-while-streaming
    // fix): they land mid-generation, so edge growth no longer means the write
    // is down — and streamed cards prove the socket is alive anyway. The
    // liveness hard stop backstops a run that dies after streaming started.
    if (streamedEdgesRef.current.length > 0) return;
    const n = edgeCountOf(data);
    if (n <= edgeCountAtSubmitRef.current) return;
    const prev = beltStableRef.current;
    const now = Date.now();
    if (!prev || prev.count !== n) {
      beltStableRef.current = { count: n, at: now }; // still growing — keep watching
      return;
    }
    if (now - prev.at < 4000) return; // same count but re-read too soon to call it settled
    // Edges landed and held steady — mirror the braindump_complete tidy-up so
    // the lost-WS path matches the normal one: stash streamed ids for the
    // PRECEDES re-stack, clear them, release the inflight gate, flip to done.
    beltStableRef.current = null;
    inflightBraindumpRef.current = null;
    if (noSavedLayoutAtSubmitRef.current) relayoutFirstDumpRef.current = true; // first-dump rule, lost-WS path
    noSavedLayoutAtSubmitRef.current = false;
    if (streamedIdsRef.current.size) {
      relayoutAfterStreamRef.current = [...streamedIdsRef.current];
    }
    streamedIdsRef.current.clear();
    streamedEdgesRef.current = [];
    setWeaving(null);
    setBraindumpPhase('done');
    endWriteSettling(); // edges landed via refetch = the write is down
  }, [braindumpPhase, data, endWriteSettling]);

  // Reified Relationship cards live ON the connection between their two
  // characters: positioned at the midpoint of the endpoint cards' centers, and
  // re-tracked as those cards move (so the relationship is effectively the edge,
  // not a free-floating card). Resolve endpoints by working_name/alias.
  const charByName = useMemo(() => {
    const m = new Map<string, ProjectEntity>();
    for (const e of aliveEntities) {
      if (e.type !== 'character') continue;
      if (e.working_name) m.set(e.working_name, e);
      for (const a of e.aliases ?? []) m.set(a, e);
    }
    return m;
  }, [aliveEntities]);

  // relId → { x, y (card top-left at the midpoint), aId, bId (endpoint card ids) }.
  // relMidpoints / reifiedPairs are defined after ballEffects (below) so they
  // can anchor to a character's effective position — including the dealt-out /
  // dragged position when it's been released from a ball.

  // Arcs as threads: each arc's touched events (EVOKES) ordered by PRECEDES.
  // Threads with ≥2 placed events draw as a bezier sewn through those cards
  // (ConnectorLayer). Arcs with 0–1 touched events stay free-floating cards.
  const arcThreads = useMemo(() => {
    const eventIds = aliveEntities.filter((e) => e.type === 'event').map((e) => e.id);
    const set = new Set(eventIds);
    // Topo-rank events by PRECEDES (Kahn, id-stable tiebreak); cycles/leftovers trail.
    const adj = new Map<string, string[]>();
    const indeg = new Map<string, number>();
    for (const id of eventIds) { adj.set(id, []); indeg.set(id, 0); }
    for (const p of data?.edges?.precedes ?? []) {
      if (set.has(p.from) && set.has(p.to)) {
        adj.get(p.from)!.push(p.to);
        indeg.set(p.to, (indeg.get(p.to) ?? 0) + 1);
      }
    }
    const q = eventIds.filter((id) => (indeg.get(id) ?? 0) === 0).sort();
    const rank = new Map<string, number>();
    let r = 0;
    while (q.length) {
      const id = q.shift()!;
      rank.set(id, r++);
      for (const nx of adj.get(id) ?? []) {
        const d = (indeg.get(nx) ?? 0) - 1;
        indeg.set(nx, d);
        if (d === 0) { let i = 0; while (i < q.length && q[i] < nx) i++; q.splice(i, 0, nx); }
      }
    }
    for (const id of eventIds) if (!rank.has(id)) rank.set(id, r++);

    const byArc = new Map<string, Set<string>>();
    for (const ev of data?.edges?.evokes ?? []) {
      if (!byArc.has(ev.arc_id)) byArc.set(ev.arc_id, new Set());
      byArc.get(ev.arc_id)!.add(ev.event_id);
    }
    const threads: { arcId: string; eventIds: string[] }[] = [];
    for (const [arcId, evs] of byArc) {
      if (!aliveEntities.some((e) => e.id === arcId && e.type === 'arc')) continue;
      const ordered = [...evs]
        .filter((id) => set.has(id) && positions[id])
        .sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9) || a.localeCompare(b));
      if (ordered.length >= 2) threads.push({ arcId, eventIds: ordered });
    }
    return threads;
  }, [aliveEntities, data, positions]);


  // R4 — structural-tie edit popover. Opened by clicking a dashed structural
  // edge on the canvas; relabel / delete / promote-to-relationship.
  const [editStructural, setEditStructural] = useState<
    { from: string; to: string; predicate: string; mx: number; my: number; isNew?: boolean } | null
  >(null);
  const [structDraft, setStructDraft] = useState('');
  const [structBusy, setStructBusy] = useState(false);
  const openStructuralEditor = useCallback(
    (s: { from: string; to: string; predicate: string; mx: number; my: number }) => {
      setEditStructural(s);
      setStructDraft(s.predicate);
    },
    [],
  );
  const closeStructuralEditor = useCallback(() => {
    setEditStructural(null);
    setStructBusy(false);
  }, []);
  useEffect(() => {
    if (!editStructural) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeStructuralEditor(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editStructural, closeStructuralEditor]);
  const runStructural = useCallback(
    async (fn: () => Promise<unknown>) => {
      if (!auth || !storyId) return;
      setStructBusy(true);
      try {
        await fn();
        await refreshEntities();
      } catch (err) {
        console.warn('[corkboard] structural edit failed', err);
      } finally {
        closeStructuralEditor();
      }
    },
    [auth, storyId, refreshEntities, closeStructuralEditor],
  );
  // FIL-518 structural queue: label set/delete are queue-first (local apply +
  // durable background push, editor closes instantly). Promote stays on
  // runStructural — it mints a Relationship entity and needs the refetch.
  const queueStructuralSet = useCallback(
    (from: string, to: string, predicate: string) => {
      if (!storyId) return;
      setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, structural: [...prev.edges.structural.filter((s) => !(s.from === from && s.to === to)), { from, to, predicate }] } } : prev));
      queueStructOpGlobal(storyId, { kind: 'structural_set', from, to, predicate });
      closeStructuralEditor();
    },
    [storyId, closeStructuralEditor],
  );
  const queueStructuralDelete = useCallback(
    (from: string, to: string) => {
      if (!storyId) return;
      setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, structural: prev.edges.structural.filter((s) => !(s.from === from && s.to === to)) } } : prev));
      queueStructOpGlobal(storyId, { kind: 'structural_delete', from, to });
      closeStructuralEditor();
    },
    [storyId, closeStructuralEditor],
  );

  const autoPositions = useMemo(
    () => computeAutoLayout(
      aliveEntities,
      aliveEdges?.precedes ?? [],
      typeof window !== 'undefined' ? window.innerWidth : 1400,
      aliveEdges?.contains ?? [],
      aliveEdges?.sequence_precedes ?? [],
      aliveEdges?.cross_precedes ?? [],
    ),
    [aliveEntities, aliveEdges],
  );

  // Story-order scene numbers ("SC 07") for the notecard-style event cards:
  // alive ON-SCREEN events, container members included, numbered by the
  // PRECEDES spine (disconnected events append in insertion order after the
  // chain). BACKSTORY never consumes an SC number (a scene number is a
  // screenplay position; backstory is outside audience-time) — same rule as
  // the script view's navigator, so the two surfaces always agree. A
  // backstory card falls back to its type label; its status chip says the rest.
  const sceneNoById = useMemo(() => {
    // Same told order the spine lays out (orderSpineUnits): numbering off the
    // PRECEDES list alone disagreed with the board whenever a scene's ordering
    // lived in cross links instead (Ben 2026-08-24).
    const sorted = toldOrderEvents(
      aliveEntities.filter((e) => !(e.type === 'event' && e.narrative_status === 'backstory')),
      data?.edges?.precedes ?? [],
      data?.edges?.contains ?? [],
      data?.edges?.sequence_precedes ?? [],
      data?.edges?.cross_precedes ?? [],
    );
    const m = new Map<string, number>();
    sorted.forEach((e, i) => m.set(e.id, i + 1));
    return m;
  }, [aliveEntities, data?.edges?.precedes]);

  // BRAINDUMP RECEIPT. Shared builder: given the ids of the cards to account
  // for, group them by destination in the board's own order. Cards HELD for
  // a question are left out of the groups on purpose. They are not on the
  // board, they are the count below the rule, and listing them in both places
  // made the card fight itself (Ben, 2026-09-09). Used by the live path (the
  // diff against the submit-time snapshot) and by the arrival path (cards
  // stamped with an unseen dump id).
  const buildReceipt = useCallback((
    cardIds: Set<string>, factCount: number, applied: AppliedRow[] = [],
    changedChars: Array<{ id: string; detail: string }> = [],
  ) => {
    if (!data) return null;
    const added = (data.entities ?? []).filter(
      (e) => !e.deleted_at && e.staged !== '1' && cardIds.has(e.id),
    );
    const chars = added.filter((e) => e.type === 'character').length;
    const locs = added.filter((e) => e.type === 'location').length;
    const seqs = added.filter((e) => e.type === 'sequence');
    const scenes = added.filter((e) => e.type === 'event');
    // Existing cards the auto-merge mode changed ride the same list, tagged
    // (Ben, 2026-09-11: a separate "applied" block read as a second thing).
    // A re-telling updates its card; a merge folds the duplicate into its
    // target; a keep minted a card that is already in `scenes` as new.
    const changed = applied
      .filter((r) => r.answer === 'replace' || (r.answer === 'merge' && r.target))
      .map((r) => ({
        id: r.answer === 'replace' ? r.cardId : r.target!.id,
        kind: (r.answer === 'replace' ? 'updated' : 'folded') as 'updated' | 'folded',
        folded: r.answer === 'merge' ? r.title : undefined,
      }))
      .filter((c) => !cardIds.has(c.id));
    if (added.length === 0 && factCount === 0 && changed.length === 0 && changedChars.length === 0) return null;

    const titleOf = (id: string) => {
      const v = (data.entities ?? []).find((x) => x.id === id);
      return v ? String(v.working_title ?? v.working_name ?? '') : '';
    };
    const parentOf = new Map<string, string>();
    for (const c of data.edges?.contains ?? []) parentOf.set(c.to, c.from);

    // A destination is any sequence that received a new scene, plus every
    // sequence this dump minted (on a first dump the new sequences ARE the
    // destinations, which is why the grouping does not need a second layout
    // at scale). Order follows the board's own spine sort.
    const order = new Map<string, number>();
    seqs.forEach((sq) => order.set(sq.id, 1e6 + (sceneNoById.get(sq.id) ?? 0)));
    const byDest = new Map<string, ReceiptGroup>();
    const ensure = (destId: string | null) => {
      const key = destId ?? '~loose';
      let g = byDest.get(key);
      if (!g) {
        const ent = destId ? (data.entities ?? []).find((x) => x.id === destId) : null;
        g = {
          destId,
          destTitle: destId ? titleOf(destId) : 'Not in a sequence',
          color: ((ent as any)?.color ?? '').trim() || getEntityColor('sequence'),
          scenes: [],
        };
        byDest.set(key, g);
      }
      return g;
    };
    for (const sq of seqs) ensure(sq.id);
    for (const sc of scenes) {
      ensure(parentOf.get(sc.id) ?? null).scenes.push({
        id: sc.id,
        title: String(sc.working_title ?? sc.working_name ?? ''),
        scNo: sceneNoById.get(sc.id),
      });
    }
    for (const c of changed) {
      const ent = (data.entities ?? []).find((x) => x.id === c.id);
      if (!ent || ent.deleted_at) continue;
      ensure(parentOf.get(c.id) ?? null).scenes.push({
        id: c.id,
        title: String(ent.working_title ?? ent.working_name ?? ''),
        scNo: sceneNoById.get(c.id),
        kind: c.kind,
        folded: c.folded,
      });
    }
    for (const g of byDest.values()) {
      g.scenes.sort((a, b) => (a.scNo ?? 1e9) - (b.scNo ?? 1e9));
    }
    const groups = [...byDest.values()].sort((a, b) => {
      const av = a.destId ? (sceneNoById.get(a.scenes[0]?.id ?? '') ?? order.get(a.destId) ?? 1e9) : 1e9;
      const bv = b.destId ? (sceneNoById.get(b.scenes[0]?.id ?? '') ?? order.get(b.destId) ?? 1e9) : 1e9;
      return av - bv;
    });
    // Characters this dump ADDED TO without minting: rows, not a tail count,
    // because a changed card is the writer's to check and a number cannot be
    // clicked. Last, after the story order, since they sit outside it.
    const charRows = changedChars
      .map((c) => {
        const ent = (data.entities ?? []).find((x) => x.id === c.id);
        return ent && !ent.deleted_at
          ? { id: c.id, title: String(ent.working_name ?? ''), kind: 'updated' as const, detail: c.detail }
          : null;
      })
      .filter((r): r is { id: string; title: string; kind: 'updated'; detail: string } => r !== null);
    if (charRows.length) {
      groups.push({ key: '~characters', destId: null, destTitle: 'Characters', color: getEntityColor('character'), scenes: charRows });
    }
    return {
      groups,
      tail: { characters: chars, locations: locs, facts: factCount },
      bars: [
        { color: getEntityColor('sequence'), weight: seqs.length * 2 },
        { color: getEntityColor('event'), weight: scenes.length * 2 },
        { color: getEntityColor('character'), weight: chars + changedChars.length },
        { color: getEntityColor('location'), weight: locs },
        { color: getEntityColor('information'), weight: factCount },
      ],
      cardIds: new Set(added.map((e) => e.id)),
      counts: { scenes: scenes.length, sequences: seqs.length, characters: chars, locations: locs, changed: changed.length },
    };
  }, [data, sceneNoById]);

  // LIVE PATH. The first board state to land after braindump_complete is the
  // authoritative refetch, so diff it against the snapshot taken at submit.
  useEffect(() => {
    const armed = dumpReceiptRef.current;
    if (!armed || !data) return;
    dumpReceiptRef.current = null;
    const ids = new Set(
      (data.entities ?? []).filter((e) => !armed.beforeIds.has(e.id)).map((e) => e.id),
    );
    const factCount = (data.information ?? []).filter(
      (f: any) => !armed.beforeInfoIds.has(String(f.id ?? f.information_id ?? '')),
    ).length;
    const changedChars: Array<{ id: string; detail: string }> = [];
    for (const e of data.entities ?? []) {
      if (e.type !== 'character' || e.deleted_at) continue;
      const was = armed.beforeChars?.get(e.id);
      if (!was) continue; // new this dump: already counted as a minted card
      const traits = (Array.isArray(e.established_traits) ? e.established_traits.map(String) : []).filter((t) => !was.traits.includes(t));
      const aliases = (Array.isArray((e as any).aliases) ? (e as any).aliases.map(String) : []).filter((a: string) => !was.aliases.includes(a));
      if (traits.length === 0 && aliases.length === 0) continue;
      changedChars.push({
        id: e.id,
        detail: [
          aliases.length ? `also known as ${aliases.join(', ')}` : '',
          traits.length ? `added: ${traits.join('; ')}` : '',
        ].filter(Boolean).join(' \u00b7 '),
      });
    }
    const built = buildReceipt(ids, factCount, [], changedChars);
    if (!built) return;
    console.info('[corkboard] braindump receipt', { groups: built.groups.length, ...built.counts, facts: factCount });
    const { counts, ...rest } = built;
    setReceipt({ at: armed.at, eyebrow: 'From your braindump', ledeEmpty: 'Your braindump landed', mintedSequences: counts.sequences, ...rest });
  }, [data, buildReceipt]);

  // JUST WRITE: the answers the mode applied since the cursor, joined to
  // titles, newest first. The panel lists them with their reverse.
  const appliedRows = useMemo<AppliedRow[]>(() => {
    const byId = new Map((data?.entities ?? []).map((e) => [e.id, e]));
    const titleOf = (id: string) => {
      const e = byId.get(id);
      return e ? String(e.working_title ?? e.working_name ?? '') : '';
    };
    return autoQuestions
      .filter((q) => q.answered_by === 'auto' && String(q.answered_at ?? '') > receiptCursor)
      // The just-write mode never answers a character row.
      .filter((q) => q.kind !== 'character')
      .map((q): AppliedRow => ({
        cardId: q.cardId,
        questionType: q.question_type as AppliedRow['questionType'],
        answer: q.question_type === 'retelling' ? 'replace' : q.status === 'accepted' ? 'merge' : 'keep',
        title: titleOf(q.cardId) || q.candidate_title,
        target: q.target_vid ? { id: q.target_vid, title: titleOf(q.target_vid) || q.target_title } : null,
        priorSummary: String(q.prior_summary ?? ''),
        answeredAt: String(q.answered_at ?? q.updated_at ?? ''),
      }))
      .sort((a, b) => b.answeredAt.localeCompare(a.answeredAt));
  }, [autoQuestions, data?.entities, receiptCursor]);

  // ARRIVAL PATH. Once the board, the dump log and the question rows are all
  // in, account for every dump newer than the cursor in ONE receipt. Runs
  // once per mount; a dump finishing in this tab has the live path.
  useEffect(() => {
    if (arrivalDoneRef.current || !data || !dataFresh || !braindumps || !stagedLoaded || receipt) return;
    if (inflightBraindumpRef.current) return;
    arrivalDoneRef.current = true;
    const isDump = (id: string) => id.startsWith('scratch_')
      || (id.startsWith('bd_') && !id.startsWith('bd_manual') && !id.startsWith('bd_seed'));
    const unseen = braindumps.filter((b) => isDump(b.braindumpId) && String(b.createdAt ?? '') > receiptCursor);
    if (unseen.length === 0) return;
    const ids = new Set(unseen.map((b) => b.braindumpId));
    // Which cards those dumps minted: the MENTIONS provenance edges (every
    // dump writes Braindump -> entity; the edge starts at the dump's VERTEX
    // id, which the log carries as `id`), plus the span stamp screenplay
    // lanes put on the vertex itself.
    // Mentioned is not minted: a dump that re-tells or compares against an
    // existing card writes MENTIONS to it too, so the card must also have
    // been created after the cursor to count as news.
    const vids = new Set(unseen.map((b) => b.id));
    const createdAfter = new Set(
      (data.entities ?? []).filter((e) => String(e.created_at ?? '') > receiptCursor).map((e) => e.id),
    );
    // The dump's own rows name the cards it touched but did not mint: a
    // re-telling's card, a compare or merge suggestion's target. The write
    // re-stamps created_at on a re-mentioned card, so the rows are the
    // reliable signal here.
    const touchedExisting = new Set<string>();
    for (const q of [...stagedQuestions, ...autoQuestions]) {
      if (!ids.has(q.source_braindump_id)) continue;
      if (q.question_type === 'retelling') touchedExisting.add(q.cardId);
      else if (q.target_vid) touchedExisting.add(q.target_vid);
    }
    const cards = new Set<string>();
    for (const m of data.edges?.mentions ?? []) {
      if ((vids.has(m.from) || ids.has(m.from)) && createdAfter.has(m.to) && !touchedExisting.has(m.to)) cards.add(m.to);
    }
    for (const e of data.entities ?? []) {
      if (ids.has(String(e.src_braindump ?? '')) && createdAfter.has(e.id) && !touchedExisting.has(e.id)) cards.add(e.id);
    }
    const built = buildReceipt(cards, 0, appliedRows);
    const appliedN = appliedRows.length;
    const pendingFrom = stagedQuestions.filter((q) => q.status === 'pending' && ids.has(q.source_braindump_id)).length;
    if (!built && appliedN === 0 && pendingFrom === 0) return;
    const anyPages = unseen.some((b) => b.braindumpId.startsWith('scratch_'));
    const anyDump = unseen.some((b) => !b.braindumpId.startsWith('scratch_'));
    const eyebrow = anyPages && anyDump ? 'Since you were here' : anyPages ? 'From your pages' : 'From your braindump';
    const ledeEmpty = anyPages && anyDump ? 'While you were away' : anyPages ? 'Your pages landed' : 'Your braindump landed';
    const at = unseen.reduce((m, b) => (String(b.createdAt ?? '') > m ? String(b.createdAt) : m), '');
    console.info('[corkboard] arrival receipt', {
      dumps: unseen.length, cards: cards.size, applied: appliedN, pending: pendingFrom, eyebrow,
      mentions: (data.edges?.mentions ?? []).length,
    });
    const { counts, ...rest } = built ?? {
      groups: [], tail: { characters: 0, locations: 0, facts: 0 }, bars: [], cardIds: new Set<string>(), counts: null,
    };
    setReceipt({ at, eyebrow, ledeEmpty, mintedSequences: counts?.sequences ?? 0, ...rest });
  }, [data, dataFresh, braindumps, stagedLoaded, receipt, buildReceipt, appliedRows, stagedQuestions, receiptCursor]);

  // Dismissing a receipt is the seen mark: the cursor moves past the newest
  // dump the log knows about (server time), falling back to now.
  const dismissReceipt = useCallback(() => {
    const newest = (braindumps ?? []).reduce((m, b) => (String(b.createdAt ?? '') > m ? String(b.createdAt) : m), '');
    markSeen(new Date().toISOString(), newest, receipt?.at ?? '');
    setReceipt(null);
  }, [braindumps, markSeen, receipt?.at]);

  // QUESTIONS IN STORY ORDER (Ben, 2026-09-11). Rows stack across dumps and
  // carves; the server hands them back newest first, and rows from one dump
  // share a timestamp, so their order was whatever the table returned. Sort
  // by where the question sits in the story: a row about a live card takes
  // that card's number, a row with a live target takes the target's, a
  // section takes its first numbered member, and held cards with no position
  // go last in the order they were written.
  const stagedRowsOrdered = useMemo(() => {
    const contains = data?.edges?.contains ?? [];
    const posOf = (id: string): number => {
      const n = sceneNoById.get(id);
      if (n !== undefined) return n;
      let best = Infinity;
      for (const c of contains) {
        if (c.from !== id) continue;
        const m = sceneNoById.get(c.to);
        if (m !== undefined && m < best) best = m;
      }
      return best;
    };
    const keyOf = (r: (typeof stagedRows)[number]) => {
      const own = posOf(r.cardId);
      if (own !== Infinity) return own;
      return r.target ? posOf(r.target.id) : Infinity;
    };
    return [...stagedRows].sort((a, b) => {
      const ka = keyOf(a);
      const kb = keyOf(b);
      if (ka !== kb) return ka - kb;
      return String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''));
    });
  }, [stagedRows, sceneNoById, data?.edges?.contains]);


  // Re-tidy the board into the clean chronological layout: events stacked in
  // PRECEDES (story) order, the other types in their columns. Overrides any
  // dragged/stored positions and persists the result so it survives reload.
  const arrangeChronologically = useCallback(() => {
    if (!auth || !storyId || !data) return;
    const fresh = computeAutoLayout(
      aliveEntities,
      (aliveEdges ?? data.edges)?.precedes ?? [],
      typeof window !== 'undefined' ? window.innerWidth : 1400,
      (aliveEdges ?? data.edges)?.contains ?? [],
      (aliveEdges ?? data.edges)?.sequence_precedes ?? [],
      (aliveEdges ?? data.edges)?.cross_precedes ?? [],
    );
    const ids = Object.keys(fresh);
    setPositions((prev) => {
      const next = { ...prev };
      for (const id of ids) next[id] = fresh[id];
      return next;
    });
    setWebDrag({});
    for (const id of ids) {
      updateCardPosition(
        { userId: auth.userId, projectId: storyId, cardId: id, x: fresh[id].x, y: fresh[id].y },
        auth.token,
      ).catch((e) => console.warn('[corkboard] arrange persist failed:', e));
    }
  }, [auth, storyId, data, aliveEntities, aliveEdges]);

  // Derived per-card signals (counts/labels pulled from edges). Computed once
  // per data change so cards don't each re-walk the edge list on render.
  const signals = useMemo(() => computeCardSignals(data), [data]);

  useEffect(() => {
    if (!data) return;
    // Merge, don't replace: preserve existing positions (e.g., dragged but
    // not yet round-tripped through layouts state). Only place entities we
    // haven't seen before — which on initial load is all of them, and on
    // braindump-driven refetch is just the new ones. Position deleted
    // entities too (cheap) so restore brings them back to their last spot.
    setPositions((prev) => {
      const next = { ...prev };
      for (const e of data.entities) {
        if (next[e.id]) continue;
        const stored = layouts[e.id];
        next[e.id] = stored
          ? { x: stored.x, y: stored.y }
          : (autoPositions[e.id] ?? { x: 0, y: 0 });
      }
      // LIVE RE-STACK while a run is inflight: cards born THIS run keep
      // re-taking their computed slot instead of freezing at arrival. The
      // optimistic streamed edges reorder the PRECEDES ranks between arrivals,
      // so frozen arrival positions collide (two cards computed for the same
      // slot at different moments = the stacked-scenes cluster) and late
      // sequences wrap diagonal member blobs. Writer intent still wins: a
      // dragged card (webDrag / mid-drag) is never re-placed. On completion
      // the ids clear and everything freezes at its final ordered slot.
      if (inflightBraindumpRef.current) {
        for (const id of streamedIdsRef.current) {
          if (!autoPositions[id]) continue;
          if (webDrag[id] || id === draggingId || layouts[id]) continue; // writer's hand wins
          next[id] = autoPositions[id];
        }
      }
      // Member scenes keep the position computeAutoLayout already gave them above
      // (a SINGLE COLUMN in PRECEDES/story order directly under their sequence
      // anchor), so each container box stays narrow and the sequences read as one
      // clean vertical spine in order — instead of the 2-col grid that used to run
      // here, which widened the boxes and fanned the containers to the right. A
      // saved/dragged position still wins (the loop above only fills unseen ids).
      // Seed the four category balls' default positions — a row across the top
      // of the canvas. Stored layouts override (the synthetic ids live in
      // CardLayouts like any other cardId, so a dragged ball persists).
      CLUSTER_ORDER.forEach((id, i) => {
        if (next[id]) return;
        const stored = layouts[id];
        next[id] = stored
          ? { x: stored.x, y: stored.y }
          : { x: CANVAS_PAD + i * (BALL_W + BALL_ROW_GAP), y: CANVAS_PAD };
      });
      return next;
    });
  }, [data, layouts, autoPositions]);

  // Canvas-coord y of the visible top edge — the membership threshold for the
  // sticky categories (Characters/Arcs ball up once this passes their lowest
  // card). Updated by the scroll/resize effect below (rAF-throttled).
  const [viewportCanvasTop, setViewportCanvasTop] = useState(0);
  // Viewport dims + the board's offset from the document top — the board's
  // MINIMUM size fills the viewport under the toolbar (it still grows with
  // content beyond that). Replaces the demo-era fixed 1200×600 floor.
  // Declared HERE (above ballEffects) because the throughline grid derives its
  // column count from the viewport width — same TDZ rule as draggingId.
  const [viewportWH, setViewportWH] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1400,
    h: typeof window !== 'undefined' ? window.innerHeight : 900,
  }));

  // -------- Sticky-on-scroll ball clusters --------
  //
  // Non-event nodes bunch into four category balls (Characters / Arcs /
  // Locations / Backstory) that stick to the top of the visible canvas
  // (position:fixed, smooth). Each category balls as a UNIT:
  //  - Locations & Backstory are balled from the initial stage.
  //  - Characters & unconnected Arcs are sticky-on-scroll: their cards stay free
  //    (with edges/relationships) until the viewport scrolls past the BOTTOM of
  //    the category's lowest card, then the whole category bunches into the ball.
  // Collapsed → members hidden. Expanded → members deal out in a column anchored
  // to where the view was when expanded (transient overrides — stored positions
  // untouched; the cards keep their default placement when not balled).

  // Alive event ids in PRECEDES topo order (Kahn, id-stable tiebreak; cycles /
  // unconnected trail in id order). Drives the throughline view's stack.
  const eventOrder = useMemo(() => {
    const ids = aliveEntities.filter((e) => e.type === 'event').map((e) => e.id);
    const set = new Set(ids);
    const adj = new Map<string, string[]>();
    const indeg = new Map<string, number>();
    for (const id of ids) { adj.set(id, []); indeg.set(id, 0); }
    for (const p of data?.edges?.precedes ?? []) {
      if (set.has(p.from) && set.has(p.to)) {
        adj.get(p.from)!.push(p.to);
        indeg.set(p.to, (indeg.get(p.to) ?? 0) + 1);
      }
    }
    const q = ids.filter((id) => (indeg.get(id) ?? 0) === 0).sort();
    const out: string[] = [];
    while (q.length) {
      const id = q.shift()!;
      out.push(id);
      for (const nx of adj.get(id) ?? []) {
        const d = (indeg.get(nx) ?? 0) - 1;
        indeg.set(nx, d);
        if (d === 0) { let i = 0; while (i < q.length && q[i] < nx) i++; q.splice(i, 0, nx); }
      }
    }
    for (const id of ids) if (!out.includes(id)) out.push(id);
    return out;
  }, [aliveEntities, data]);

  // WALL ORDER (Ben 2026-09-02): eventOrder regrouped so a section's members
  // are contiguous - a member with no chain edge yet would otherwise topo-sort
  // away from its siblings and the wall's drape would trace the section as two
  // separate runs across the row gap. Unordered members sit at the END of
  // their section's run, which is also the slot "Keep it where it sits"
  // confirms (onConfirmSlot writes the chain edge the display implies).
  const wallEventOrder = useMemo(() => {
    const entById = new Map(aliveEntities.map((e) => [e.id, e]));
    const containerOf = new Map<string, string>();
    for (const c of data?.edges?.contains ?? []) {
      if (entById.get(c.from)?.type === 'sequence' && entById.get(c.to)?.type === 'event') {
        containerOf.set(c.to, c.from);
      }
    }
    const chained = new Set<string>();
    for (const p of data?.edges?.precedes ?? []) { chained.add(p.from); chained.add(p.to); }
    const emitted = new Set<string>();
    const out: string[] = [];
    for (const id of eventOrder) {
      if (emitted.has(id)) continue;
      const seq = containerOf.get(id);
      if (!seq) { out.push(id); emitted.add(id); continue; }
      const members = eventOrder.filter((m) => containerOf.get(m) === seq && !emitted.has(m));
      const ordered = members.filter((m) => chained.has(m));
      const loose = members.filter((m) => !chained.has(m));
      for (const m of [...ordered, ...loose]) { out.push(m); emitted.add(m); }
    }
    return out;
  }, [eventOrder, aliveEntities, data]);

  // Character centrality for the Characters view — who anchors the web. Reified
  // relationships weigh most, then structural ties, then sheer event presence.
  const charCentrality = useMemo(() => {
    const score = new Map<string, number>();
    const bump = (id: string | undefined, by: number) => {
      if (id) score.set(id, (score.get(id) ?? 0) + by);
    };
    for (const e of aliveEntities) {
      if (e.type !== 'relationship') continue;
      bump(charByName.get(e.character_a ?? '')?.id, 3);
      bump(charByName.get(e.character_b ?? '')?.id, 3);
    }
    for (const s of data?.edges?.structural ?? []) {
      bump(s.from, 2);
      bump(s.to, 2);
    }
    for (const iv of data?.edges?.involves ?? []) bump(iv.to, 1);
    return score;
  }, [aliveEntities, charByName, data]);

  // The Characters view's tiers (characterTiers.ts): scenes each character is
  // in (INVOLVES) and their ties (relationship cards 3, structural edges 2).
  // Shared by the view's layout and its fit-to-web zoom. null = no cast.
  const charTiers = useMemo(() => {
    const chars = aliveEntities.filter((e) => e.type === 'character');
    if (chars.length === 0) return null;
    const presence = new Map<string, number>();
    for (const iv of data?.edges?.involves ?? []) presence.set(iv.to, (presence.get(iv.to) ?? 0) + 1);
    const ties = new Map<string, number>();
    const tie = (id: string | undefined, by: number) => { if (id) ties.set(id, (ties.get(id) ?? 0) + by); };
    for (const e of aliveEntities) {
      if (e.type !== 'relationship') continue;
      tie(charByName.get(e.character_a ?? '')?.id, 3);
      tie(charByName.get(e.character_b ?? '')?.id, 3);
    }
    for (const st of data?.edges?.structural ?? []) { tie(st.from, 2); tie(st.to, 2); }
    return characterTiers({
      ids: chars.map((c) => c.id),
      sceneCount: aliveEntities.filter((e) => e.type === 'event').length,
      presence,
      ties,
    });
  }, [aliveEntities, charByName, data]);

  // Throughline grid — the scene the surfaced arc cards are anchored to.
  // Expanding one of those arc cards moves expandedCardId to the ARC, which
  // would otherwise drop the anchor and hide the very card being opened.
  const lastGridArcAnchorRef = useRef<string | null>(null);

  // Entering the Characters view opens at the largest zoom (100/75/50/25%)
  // that fits the web, both rings; the minor drawer is not counted. Leaving
  // it restores the zoom the writer had, so other views never inherit it.
  const prevViewRef = useRef(viewMode);
  const zoomBeforeCharsRef = useRef<number | null>(null);
  useEffect(() => {
    const prev = prevViewRef.current;
    prevViewRef.current = viewMode;
    if (viewMode === 'characters' && prev !== 'characters' && charTiers) {
      zoomBeforeCharsRef.current = zoomRef.current;
      const g = webGeometry(Math.max(0, charTiers.principals.length - 1), charTiers.supporting.length, CHAR_PILL_W, CHAR_PILL_H);
      setZoom(fitZoom(g.width + CANVAS_PAD * 2, g.height + 72 + 40, viewportWH.w - 48, viewportWH.h - 140));
    } else if (viewMode !== 'characters' && prev === 'characters' && zoomBeforeCharsRef.current != null) {
      setZoom(zoomBeforeCharsRef.current);
      zoomBeforeCharsRef.current = null;
    }
  }, [viewMode, charTiers, viewportWH]);

  const ballEffects = useMemo(() => {
    type Cluster = {
      id: string; label: string; color: string; count: number;
      balled: boolean; pinned: boolean; expanded: boolean;
      /** Projection-specific ball spot (e.g. throughline view pins Backstory
       *  above the spine) — overrides the stored draggable position. */
      pos?: Pos;
    };
    type SeqBox = { seqId: string; name: string; collapsed: boolean; count: number; x: number; y: number; w: number; h: number; color: string };
    type Effects = {
      /** `reflow`: the override is the stored position shifted by a collapse
       *  reflow (Master). Such a card drags as a STORED card (its base moves,
       *  the shift re-applies), not as a transient web card. */
      overrides: Map<string, { pos: Pos; reflow?: boolean }>;
      displacements: Map<string, { dx: number; dy: number }>;
      hiddenIds: Set<string>;
      clusters: Cluster[];
      sequenceBoxes: SeqBox[];
      // Sequences that have member scenes render as a minimal name label inside
      // their container (the events are the focus), not as a full card.
      minimizedSeqIds: Set<string>;
      // Throughline GRID only — sequence overlays draped over the cohesive
      // wall: a text-selection-style region traced around each sequence's
      // member CELLS (one entry per contiguous run), leaving the reading-order
      // grid itself untouched. `labeled` marks the run carrying the name chip.
      gridSeqRegions: Array<{
        seqId: string; runKey: string; name: string; color: string; labeled: boolean;
        count: number;
        /** A member-less sequence drawn as one dashed cell continuing the wall. */
        empty?: boolean;
        spans: Array<{ x0: number; y0: number; x1: number; y1: number }>;
      }>;
      // Throughline GRID only — cosmetic reading-order chevrons, one centered
      // in the gap between consecutive scenes on the same row. Pure eye-guides
      // (the order is already set), non-interactive.
      gridArrows: Pos[];
    };
    const out: Effects = {
      overrides: new Map(),
      displacements: new Map(),
      hiddenIds: new Set(),
      clusters: [],
      sequenceBoxes: [],
      minimizedSeqIds: new Set(),
      gridSeqRegions: [],
      gridArrows: [],
    };

    // Threaded arcs ride their thread (and ball on it); only UNCONNECTED arcs
    // (no ≥2-event thread) join the Arcs cluster.
    const threadedArcIds = new Set(arcThreads.map((t) => t.arcId));
    const membersFor = (ballId: string): ProjectEntity[] => {
      switch (ballId) {
        case BALL_ID_CHARACTERS:
          return aliveEntities.filter((e) => e.type === 'character');
        case BALL_ID_ARCS:
          return aliveEntities.filter((e) => e.type === 'arc' && !threadedArcIds.has(e.id));
        case BALL_ID_BACKSTORY:
          return aliveEntities.filter(
            (e) => e.type === 'event' && e.narrative_status === 'backstory',
          );
        default:
          return [];
      }
    };

    // Locations never render on the canvas — they're sidebar-only (panel →
    // Locations section). Hiding them here also drops their connectors.
    for (const e of aliveEntities) {
      if (e.type === 'location') out.hiddenIds.add(e.id);
      if (hideSequences && e.type === 'sequence') out.hiddenIds.add(e.id);
    }

    // -------- Focused views — transient layout projections. No balls; the
    // repositioned cards get overrides (so drags are transient via webDrag and
    // edges/relationships track), everything off-view is hidden. --------
    if (viewMode === 'characters') {
      // The cast, tiered (characterTiers.ts, Ben 2026-10-17): principals on an
      // inner oval round the strongest character, supporting players on an
      // outer oval, and the minor cast folded into one drawer under the web
      // that deals out as a grid. One ring of everyone held a 25-person cast;
      // a feature import brings 60+, and the ring grew until nobody could be
      // read. Events + arcs leave the stage, as before.
      for (const e of aliveEntities) {
        if (e.type === 'event' || e.type === 'arc' || e.type === 'sequence') out.hiddenIds.add(e.id);
      }
      if (charTiers) {
        const { principals, supporting, minor } = charTiers;
        const [center, ...inner] = principals;
        const geo = webGeometry(inner.length, supporting.length, CHAR_PILL_W, CHAR_PILL_H);
        const outerRing = geo.outer ?? geo.inner;
        // The web centers in the board frame it will sit in: the frame's floor
        // is the window width (canvasMinW below, NOT divided by zoom) unless
        // the web itself is wider, and a zoomed-out frame centers on screen.
        // Centering on window/zoom instead pushed the web right of center.
        const frameW = Math.max(Math.max(800, viewportWH.w - 48), geo.width + CANVAS_PAD * 2);
        const availW = frameW - CANVAS_PAD * 2;
        const cx = frameW / 2;
        const cy = 72 + outerRing.ry + CHAR_PILL_H / 2;
        const place = (id: string, p: Pos) => {
          out.overrides.set(id, {
            pos: webDrag[id] ?? { x: Math.max(0, p.x - CHAR_PILL_W / 2), y: Math.max(0, p.y - CHAR_PILL_H / 2) },
          });
        };
        if (center) place(center, { x: cx, y: cy });
        ovalPoints(inner.length, geo.inner.rx, geo.inner.ry, cx, cy).forEach((p, i) => place(inner[i], p));
        if (geo.outer) {
          // Half a step round, so the outer pills sit in the inner ring's gaps.
          ovalPoints(supporting.length, geo.outer.rx, geo.outer.ry, cx, cy, 0.5).forEach((p, i) => place(supporting[i], p));
        }
        // The minor cast: one drawer under the web. Collapsed, its members
        // leave the stage (and so do relationship pills that point at them);
        // opened, they deal out as a grid of name pills, busiest first.
        if (minor.length > 0) {
          const ballY = cy + outerRing.ry + CHAR_PILL_H / 2 + 56;
          const expanded = ballExpanded[BALL_ID_MINOR_CAST] != null;
          out.clusters.push({
            id: BALL_ID_MINOR_CAST,
            label: CLUSTER_META[BALL_ID_MINOR_CAST].label,
            color: getEntityColor('character'),
            count: minor.length,
            balled: true,
            pinned: false,
            expanded,
            pos: webDrag[BALL_ID_MINOR_CAST] ?? { x: cx - BALL_W / 2, y: ballY },
          });
          if (!expanded) {
            for (const id of minor) out.hiddenIds.add(id);
          } else {
            const GAP_X = 16;
            const GAP_Y = 18;
            const gridW = Math.min(availW, Math.max(geo.width, CHAR_PILL_W * 4));
            const cols = Math.max(1, Math.floor((gridW + GAP_X) / (CHAR_PILL_W + GAP_X)));
            const rowW = cols * (CHAR_PILL_W + GAP_X) - GAP_X;
            const x0 = cx - rowW / 2;
            const y0 = ballY + BALL_H + 28;
            minor.forEach((id, i) => {
              out.overrides.set(id, {
                pos: webDrag[id] ?? {
                  x: Math.max(0, x0 + (i % cols) * (CHAR_PILL_W + GAP_X)),
                  y: y0 + Math.floor(i / cols) * (CHAR_PILL_H + GAP_Y),
                },
              });
            });
          }
        }
        // A relationship pill renders at the midpoint of its two characters;
        // with either one in the closed drawer it would float at a stale spot.
        for (const e of aliveEntities) {
          if (e.type !== 'relationship') continue;
          const a = charByName.get(e.character_a ?? '')?.id;
          const b = charByName.get(e.character_b ?? '')?.id;
          if ((a && out.hiddenIds.has(a)) || (b && out.hiddenIds.has(b))) out.hiddenIds.add(e.id);
        }
      }
      return out;
    }
    if (viewMode === 'throughline') {
      // On-screen/offstage events in one clean PRECEDES-ordered column with
      // generous spacing — the arc threads weave along the sides. Backstory
      // stays OUT of the spine (it sits outside audience-time): it bunches
      // into the Backstory ball above the first scene; dealing it out stacks
      // the beats in a column left of the spine. Characters / relationships /
      // unthreaded arcs leave the stage; threaded arc balls keep riding.
      for (const e of aliveEntities) {
        if (e.type === 'character' || e.type === 'relationship') out.hiddenIds.add(e.id);
        // An UNTHREADED arc leaves the stage only in the grid layout, which is
        // strictly a wall of scene notecards. In the column layout it stays,
        // as a free-floating card in its own lane (positioned below). Hiding
        // it there meant a writer who made an arc watched it disappear: Paul,
        // call 2, "didn't know what happens after that or where that goes"
        // (FIL-590). An arc with no scenes evoking it yet is not nothing, it
        // is an intention waiting to be threaded.
        if (e.type === 'arc' && !threadedArcIds.has(e.id) && throughlineLayout === 'grid') out.hiddenIds.add(e.id);
        // Sequences are controlled by the show/hide toggle here too (member
        // scenes always stay in eventOrder → the spine). Hidden by default reads
        // as a clean event throughline; shown, they sit in a right lane (below).
        if (e.type === 'sequence' && hideSequences) out.hiddenIds.add(e.id);
      }
      const entById = new Map(aliveEntities.map((e) => [e.id, e]));
      const spine = eventOrder.filter(
        (id) => entById.get(id)?.narrative_status !== 'backstory',
      );
      const backstory = aliveEntities.filter(
        (e) => e.type === 'event' && e.narrative_status === 'backstory',
      );

      if (throughlineLayout === 'grid') {
        // GRID — the writers-room wall: ONE cohesive grid of notecards in
        // strict reading order, left to right, wrapping into rows. Nothing
        // restructures for sequences. The SC numbers + reading order ARE the
        // throughline, so connectors are off (gated at the ConnectorLayer
        // call) and arcs leave the stage entirely. Sequences drape OVER the
        // wall instead: a text-selection-style tinted region traced around
        // each sequence's member cells + a name chip on its border (the
        // regions render from gridSeqRegions; hideSequences clears them).
        const GAP_X = 24;
        const GAP_Y = 28;
        const PAD_OUT = 8; // region padding past the outer cards (outer edges)
        // Columns from the visible width at the current zoom — CSS zoom shrinks
        // the layout, so /zoom widens the wall as the writer zooms out. Reflows
        // on resize (viewportWH is a ballEffects dep).
        const availW = Math.max(EVENT_CARD_W, viewportWH.w / zoom - 48 - CANVAS_PAD * 2);
        const cols = Math.max(2, Math.floor((availW + GAP_X) / (EVENT_CARD_W + GAP_X)));
        const gridW = cols * (EVENT_CARD_W + GAP_X) - GAP_X;
        // The wall centers in the visible board.
        const originX = CANVAS_PAD + Math.max(0, (availW - gridW) / 2);
        const cellPos = (i: number, gtop: number): Pos => ({
          x: originX + (i % cols) * (EVENT_CARD_W + GAP_X),
          y: gtop + Math.floor(i / cols) * (COLLAPSED_H + GAP_Y),
        });

        // Arcs leave the stage — EXCEPT the ones touching an EXPANDED scene:
        // those surface as normal arc cards stacked beside the expanded card,
        // so the writer sees what threads through the scene without thread
        // spaghetti across the row wraps.
        let expandedEventId =
          expandedCardId && spine.includes(expandedCardId) ? expandedCardId : null;
        if (expandedEventId) {
          lastGridArcAnchorRef.current = expandedEventId;
        } else if (
          expandedCardId &&
          entById.get(expandedCardId)?.type === 'arc' &&
          lastGridArcAnchorRef.current &&
          (data?.edges?.evokes ?? []).some(
            (ev) => ev.event_id === lastGridArcAnchorRef.current && ev.arc_id === expandedCardId,
          )
        ) {
          // Expanding a surfaced arc card keeps the set anchored to the scene
          // it surfaced from.
          expandedEventId = lastGridArcAnchorRef.current;
        }
        const touchedArcIds = new Set<string>();
        if (expandedEventId) {
          for (const ev of data?.edges?.evokes ?? []) {
            if (ev.event_id === expandedEventId) touchedArcIds.add(ev.arc_id);
          }
        }
        for (const e of aliveEntities) {
          if (e.type === 'sequence') out.hiddenIds.add(e.id);
          if (e.type === 'arc' && !touchedArcIds.has(e.id)) out.hiddenIds.add(e.id);
        }

        let top = 60;
        // Backstory keeps its ball (outside audience-time); expanded, the beats
        // deal out as their own wrapped rows above the wall.
        if (backstory.length > 0) {
          const meta = CLUSTER_META[BALL_ID_BACKSTORY];
          const ballPos = webDrag[BALL_ID_BACKSTORY] ?? { x: originX, y: 60 };
          const expanded = ballExpanded[BALL_ID_BACKSTORY] != null;
          out.clusters.push({
            id: BALL_ID_BACKSTORY,
            label: meta.label,
            color: getEntityColor(meta.colorKey),
            count: backstory.length,
            balled: true,
            pinned: false,
            expanded,
            pos: ballPos,
          });
          top = 60 + BALL_H + 40;
          if (!expanded) {
            for (const m of backstory) out.hiddenIds.add(m.id);
          } else {
            backstory.forEach((m, i) => {
              out.overrides.set(m.id, { pos: webDrag[m.id] ?? cellPos(i, top) });
            });
            top += Math.ceil(backstory.length / cols) * (COLLAPSED_H + GAP_Y) + 18;
          }
        }

        // The wall itself — every spine event in reading order, one flat wrap.
        spine.forEach((id, i) => {
          out.overrides.set(id, { pos: webDrag[id] ?? cellPos(i, top) });
        });

        // The expanded scene's touched arcs stack beside it (right of the
        // expanded width; flip left when that would leave the wall).
        if (expandedEventId && touchedArcIds.size > 0) {
          const p = out.overrides.get(expandedEventId)?.pos;
          if (p) {
            const asz = collapsedSizeOf('arc');
            const rightX = p.x + EXPANDED_W + 16;
            const ax = rightX + asz.w <= originX + gridW + GAP_X ? rightX : p.x - asz.w - 16;
            let ai = 0;
            for (const id of touchedArcIds) {
              out.overrides.set(id, {
                pos: webDrag[id] ?? { x: ax, y: p.y + ai * (asz.h + 12) },
              });
              ai++;
            }
          }
        }

        // Reading-order chevrons between same-row neighbors (the wrap to the
        // next row reads itself). Sized to fit the slot between two adjacent
        // sequence regions (GAP_X 24 minus 8 padding each side leaves 8px).
        for (let i = 0; i < spine.length - 1; i++) {
          if (Math.floor(i / cols) !== Math.floor((i + 1) / cols)) continue;
          out.gridArrows.push({
            x: originX + (i % cols) * (EVENT_CARD_W + GAP_X) + EVENT_CARD_W + GAP_X / 2,
            y: top + Math.floor(i / cols) * (COLLAPSED_H + GAP_Y) + COLLAPSED_H / 2,
          });
        }

        // Sequence overlays — for each sequence, its members' CELL indices
        // group into contiguous runs; each run traces a region: per-row spans
        // padded to half the row gap on internal boundaries (so stacked rows
        // fuse into one shape) and PAD_OUT on the outer edges. Cells are the
        // LAID-OUT slots (a transiently dragged card leaves its region).
        if (!hideSequences) {
          const idxOf = new Map(spine.map((id, i) => [id, i]));
          const membersBySeq = new Map<string, number[]>();
          for (const c of aliveEdges?.contains ?? []) {
            const idx = idxOf.get(c.to);
            if (idx == null) continue;
            const arr = membersBySeq.get(c.from);
            if (arr) arr.push(idx);
            else membersBySeq.set(c.from, [idx]);
          }
          const seqColor = getEntityColor('sequence');
          const rowTopY = (r: number) => top + r * (COLLAPSED_H + GAP_Y);
          const cellX = (c: number) => originX + c * (EVENT_CARD_W + GAP_X);
          for (const [seqId, idxs] of membersBySeq) {
            const seqEnt = entById.get(seqId);
            if (!seqEnt || seqEnt.type !== 'sequence') continue;
            idxs.sort((a, b) => a - b);
            const runs: Array<[number, number]> = [];
            for (const i of idxs) {
              const lastRun = runs[runs.length - 1];
              if (lastRun && i === lastRun[1] + 1) lastRun[1] = i;
              else runs.push([i, i]);
            }
            const color = (((seqEnt.color ?? '') as string).trim()) || seqColor;
            const name = seqEnt.working_title ?? seqEnt.working_name ?? '';
            runs.forEach(([a, b], ri) => {
              const r0 = Math.floor(a / cols);
              const r1 = Math.floor(b / cols);
              const spans: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
              for (let r = r0; r <= r1; r++) {
                const s = Math.max(a, r * cols);
                const e2 = Math.min(b, r * cols + cols - 1);
                spans.push({
                  x0: cellX(s % cols) - PAD_OUT,
                  x1: cellX(e2 % cols) + EVENT_CARD_W + PAD_OUT,
                  y0: rowTopY(r) - (r === r0 ? PAD_OUT : GAP_Y / 2),
                  y1: rowTopY(r) + COLLAPSED_H + (r === r1 ? PAD_OUT : GAP_Y / 2),
                });
              }
              out.gridSeqRegions.push({
                seqId, runKey: `${seqId}:${ri}`, name, color, spans,
                labeled: ri === 0, count: idxs.length,
              });
            });
          }
          // EMPTY sequences (no member scenes) still exist in the story; the
          // wall continues with one dashed cell each after the last scene
          // (Ben 2026-08-22), so a section the writer hasn't broken down yet
          // is visible here and not only on the master board.
          const emptySeqs = aliveEntities.filter(
            (e) => e.type === 'sequence' && !membersBySeq.has(e.id),
          );
          emptySeqs.forEach((seqEnt, j) => {
            const i = spine.length + j;
            const r = Math.floor(i / cols);
            const c = i % cols;
            const color = (((seqEnt.color ?? '') as string).trim()) || seqColor;
            out.gridSeqRegions.push({
              seqId: seqEnt.id, runKey: `${seqEnt.id}:empty`,
              name: seqEnt.working_title ?? seqEnt.working_name ?? '', color,
              spans: [{
                x0: cellX(c) - PAD_OUT, x1: cellX(c) + EVENT_CARD_W + PAD_OUT,
                y0: rowTopY(r) - PAD_OUT, y1: rowTopY(r) + COLLAPSED_H + PAD_OUT,
              }],
              labeled: true, count: 0, empty: true,
            });
          });
        }
        return out;
      }

      // The spine centers in the visible board (same width math as the grid,
      // so switching layouts doesn't shift the horizontal center).
      const colAvailW = Math.max(EVENT_CARD_W, viewportWH.w / zoom - 48 - CANVAS_PAD * 2);
      const colX = CANVAS_PAD + Math.max(0, (colAvailW - EVENT_CARD_W) / 2);
      // The ball defaults to sitting above the first scene but is draggable
      // (transient, via webDrag — resets on view switch). The spine's top is
      // fixed regardless of where the ball is moved.
      const ballPos = webDrag[BALL_ID_BACKSTORY] ?? { x: colX, y: 60 };
      const spineTop = backstory.length > 0 ? 60 + BALL_H + 56 : 80;
      // Member-less sequences take a slot in the column too (Ben 2026-08-23:
      // they used to keep their Master coordinates and sit over the column).
      // Their seat comes from the auto layout's story order, which already
      // ranks an empty sequence from its cross links / the sequence chain:
      // each one slots before the first scene the layout puts below it.
      const emptySeqIds = hideSequences ? [] : aliveEntities
        .filter((e) => e.type === 'sequence' && !(aliveEdges?.contains ?? []).some((c) => c.from === e.id && entById.has(c.to)))
        .map((e) => e.id)
        .sort((a, b) => (autoPositions[a]?.y ?? Infinity) - (autoPositions[b]?.y ?? Infinity));
            const column: string[] = [];
      let si = 0;
      for (const id of spine) {
        const y = autoPositions[id]?.y ?? Infinity;
        while (si < emptySeqIds.length && (autoPositions[emptySeqIds[si]]?.y ?? Infinity) < y) column.push(emptySeqIds[si++]);
        column.push(id);
      }
      while (si < emptySeqIds.length) column.push(emptySeqIds[si++]);
      const seqColX = colX + Math.max(0, (EVENT_CARD_W - COLLAPSED_W) / 2);
      column.forEach((id, i) => {
        const isSeq = entById.get(id)?.type === 'sequence';
        out.overrides.set(id, {
          pos: webDrag[id] ?? { x: isSeq ? seqColX : colX, y: spineTop + i * (COLLAPSED_H + 110) },
        });
      });
      // UNTHREADED ARC LANE. Right of the spine, stacked, draggable like
      // anything else here (webDrag). They sit apart from the spine on
      // purpose: they are not beats and do not belong in story order. Once
      // enough scenes evoke one it becomes a thread and rides that instead,
      // so this lane empties itself as the writer works.
      const looseArcs = aliveEntities.filter(
        (e) => e.type === 'arc' && !threadedArcIds.has(e.id),
      );
      if (looseArcs.length > 0) {
        const arcLaneX = colX + EVENT_CARD_W + 90;
        looseArcs.forEach((a, i) => {
          out.overrides.set(a.id, {
            pos: webDrag[a.id] ?? { x: arcLaneX, y: spineTop + i * (COLLAPSED_H + 26) },
          });
        });
      }

      // Shown sequences WRAP their member scenes in a container box (like master),
      // built from the members' spine positions so a sequence reads as a chapter
      // around its run of events. (Member-less sequences don't appear here.)
      if (!hideSequences) {
        const seqColor = getEntityColor('sequence');
        const SEQ_HEADER_H = 24, PAD = 14, SEQ_BOX_MIN_W = 300;
        const containsBySeq = new Map<string, string[]>();
        for (const c of aliveEdges?.contains ?? []) {
          const arr = containsBySeq.get(c.from);
          if (arr) arr.push(c.to);
          else containsBySeq.set(c.from, [c.to]);
        }
        for (const [seqId, memberIds] of containsBySeq) {
          const seqEnt = entById.get(seqId);
          if (!seqEnt || seqEnt.type !== 'sequence') continue;
          const members = memberIds
            .map((id) => entById.get(id))
            .filter((e): e is ProjectEntity => !!e && !e.deleted_at);
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const m of members) {
            const p = out.overrides.get(m.id)?.pos;
            if (!p) continue;
            const w = expandedCardId === m.id ? EXPANDED_W : EVENT_CARD_W;
            const h = expandedCardId === m.id && expandedCardH > 0 ? expandedCardH : COLLAPSED_H;
            minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
            maxX = Math.max(maxX, p.x + w); maxY = Math.max(maxY, p.y + h);
          }
          if (!Number.isFinite(minX)) continue;
          out.minimizedSeqIds.add(seqId);
          out.sequenceBoxes.push({
            seqId,
            name: seqEnt.working_title ?? seqEnt.working_name ?? '',
            collapsed: false,
            count: members.length,
            color: (seqEnt.color ?? '').trim() || seqColor,
            x: minX - PAD,
            y: minY - SEQ_HEADER_H - PAD,
            w: Math.max(maxX - minX, SEQ_BOX_MIN_W) + PAD * 2,
            h: (maxY - minY) + SEQ_HEADER_H + PAD * 2,
          });
        }
      }
      if (backstory.length > 0) {
        const meta = CLUSTER_META[BALL_ID_BACKSTORY];
        const anchorY = ballExpanded[BALL_ID_BACKSTORY];
        const expanded = anchorY != null;
        out.clusters.push({
          id: BALL_ID_BACKSTORY,
          label: meta.label,
          color: getEntityColor(meta.colorKey),
          count: backstory.length,
          balled: true,
          pinned: false,
          expanded,
          pos: ballPos,
        });
        if (!expanded) {
          for (const m of backstory) out.hiddenIds.add(m.id);
        } else {
          const bx = Math.max(CANVAS_PAD, colX - EVENT_CARD_W - 80);
          backstory.forEach((m, i) => {
            out.overrides.set(m.id, {
              pos:
                webDrag[m.id] ?? {
                  x: bx,
                  y: ballPos.y + BALL_H + BALL_STACK_GAP + i * (COLLAPSED_H + BALL_STACK_GAP),
                },
            });
          });
        }
      }
      return out;
    }
    const lastCardBottom = (members: ProjectEntity[]): number => {
      let maxBottom = -Infinity;
      for (const m of members) {
        const p = positions[m.id];
        if (p) maxBottom = Math.max(maxBottom, p.y + COLLAPSED_H);
      }
      return maxBottom;
    };

    // Board width — used to size the Characters "web" grid.
    let boardW = 1200;
    for (const e of aliveEntities) {
      const p = positions[e.id];
      if (p) boardW = Math.max(boardW, p.x + EVENT_CARD_W + CANVAS_PAD);
    }

    const balledMemberIds: string[] = [];
    const clusterBboxes: Array<{ x: number; y: number; w: number; h: number }> = [];

    for (const ballId of CLUSTER_ORDER) {
      const members = membersFor(ballId);
      const meta = CLUSTER_META[ballId];
      const anchorY = ballExpanded[ballId];
      const expanded = anchorY != null;
      const ballPos = positions[ballId];

      // `balled` — is the ball shown at all. `pinned` — is it stuck to the top
      // of the viewport vs sitting free at its draggable canvas position.
      let balled: boolean;
      let pinned: boolean;
      if (meta.alwaysBalled) {
        // Locations / Backstory — a free, draggable canvas ball that pins to the
        // top only once the viewport scrolls past its position.
        balled = members.length > 0;
        pinned = !ballPos || ballPos.y < viewportCanvasTop;
      } else {
        // Characters / Arcs — appear (pinned at top) once the viewport scrolls
        // past the category's lowest card; free cards until then.
        balled = members.length > 0 && viewportCanvasTop >= lastCardBottom(members);
        pinned = true;
      }

      out.clusters.push({
        id: ballId,
        label: meta.label,
        color: getEntityColor(meta.colorKey),
        count: members.length,
        balled,
        pinned,
        expanded,
      });
      if (!balled) continue;
      for (const m of members) balledMemberIds.push(m.id);

      if (!expanded) {
        // Collapsed: hide all members entirely (bunched in the ball).
        for (const m of members) out.hiddenIds.add(m.id);
        continue;
      }
      // Expanded — deal out directly BELOW the ball wherever it currently sits:
      // under the pinned-at-top position when pinned, else under the free canvas
      // ball. (A free ball is at ballPos.y, which can be lower than the captured
      // scroll-Y, so anchoring to the scroll-Y would let the ball overlap the
      // column — the bug this fixes.) Transient overrides; stored pos untouched.
      const ballTopY = pinned ? anchorY + BALL_RAIL_PAD : (ballPos ? ballPos.y : anchorY);
      const originY = ballTopY + BALL_H + BALL_STACK_GAP;

      if (ballId === BALL_ID_CHARACTERS) {
        // Characters fill the available space as a WEB, not a stack: a 2D grid
        // across the board width with cells occupied by the visible event spine
        // skipped, so the characters slot into gaps and their relationship edges
        // read as a web. No displacement — they fill around existing cards.
        // Characters are name pills now — grid cells sized to the pill so the
        // dealt-out web packs tight instead of leaving card-sized craters.
        const cellW = CHAR_PILL_W + BALL_STACK_GAP;
        const cellH = CHAR_PILL_H + BALL_STACK_GAP;
        const originX = CANVAS_PAD;
        const cols = Math.max(2, Math.min(6, Math.floor((boardW - 2 * CANVAS_PAD) / cellW)));
        const cellKey = (c: number, r: number) => `${c},${r}`;
        const occupied = new Set<string>();
        for (const e of aliveEntities) {
          if (e.type !== 'event' || e.narrative_status === 'backstory') continue;
          const p = positions[e.id];
          if (!p) continue;
          const c0 = Math.floor((p.x - originX) / cellW);
          const r0 = Math.floor((p.y - originY) / cellH);
          const c1 = Math.floor((p.x + EVENT_CARD_W - originX) / cellW);
          const r1 = Math.floor((p.y + COLLAPSED_H - originY) / cellH);
          for (let r = r0; r <= r1; r++)
            for (let c = c0; c <= c1; c++)
              if (c >= 0 && c < cols && r >= 0) occupied.add(cellKey(c, r));
        }
        let slot = 0;
        for (const m of members) {
          // advance to the next free grid cell (row-major)
          for (;;) {
            const c = slot % cols;
            const r = Math.floor(slot / cols);
            slot++;
            if (occupied.has(cellKey(c, r))) continue;
            out.overrides.set(m.id, {
              pos: webDrag[m.id] ?? { x: originX + c * cellW, y: originY + r * cellH },
            });
            break;
          }
        }
        continue;
      }

      // Other categories — a column below the ball, pushing overlapping cards aside.
      const colX = ballPos ? ballPos.x : CANVAS_PAD;
      members.forEach((m, i) => {
        out.overrides.set(m.id, {
          pos: webDrag[m.id] ?? { x: colX, y: originY + i * (COLLAPSED_H + BALL_STACK_GAP) },
        });
      });
      const lastSlotY =
        originY + (members.length - 1) * (COLLAPSED_H + BALL_STACK_GAP) + COLLAPSED_H;
      clusterBboxes.push({
        x: colX,
        y: ballTopY,
        w: Math.max(BALL_W, EVENT_CARD_W),
        h: lastSlotY - ballTopY,
      });
    }

    // Push non-member cards sideways out of any expanded deal-out column.
    if (clusterBboxes.length > 0) {
      const memberSet = new Set(balledMemberIds);
      for (const e of aliveEntities) {
        if (memberSet.has(e.id)) continue;
        const p = positions[e.id];
        if (!p) continue;
        const csz = collapsedSizeOf(e.type);
        const card = { x: p.x, y: p.y, w: csz.w, h: csz.h };
        let maxDx = 0;
        for (const b of clusterBboxes) {
          const overlapsX = card.x < b.x + b.w && card.x + card.w > b.x;
          const overlapsY = card.y < b.y + b.h && card.y + card.h > b.y;
          if (!overlapsX || !overlapsY) continue;
          const dx = b.x + b.w + BALL_DISPLACE_GAP - card.x;
          if (dx > maxDx) maxDx = dx;
        }
        if (maxDx > 0) out.displacements.set(e.id, { dx: maxDx, dy: 0 });
      }
    }

    // Sequence containers — a sequence that CONTAINS scenes OWNS them. Expanded
    // (default): members nest in a column inside a container box below the
    // sequence card. Collapsed: members hide behind the box (count badge on the
    // card). Reuses overrides/hiddenIds so cards + connectors follow for free.
    const seqColor = getEntityColor('sequence');
    const containsBySeq = new Map<string, string[]>();
    // When sequences are hidden, leave this empty so the whole sequence-box
    // section below no-ops (no boxes, members not nested/hidden). The sequence
    // entities themselves are hidden via the top loop, leaving the event scenes.
    if (!hideSequences) {
      for (const c of aliveEdges?.contains ?? []) {
        const arr = containsBySeq.get(c.from);
        if (arr) arr.push(c.to);
        else containsBySeq.set(c.from, [c.to]);
      }
    }
    const PAD = 14;
    // Header band reserved at the box top for the label + ▾/↗ buttons. The box
    // always keeps this clear ABOVE the topmost member so the header never
    // overlaps a scene; the first scene sits flush below it. Must match
    // computeAutoLayout's LABEL_H so collapse/expand doesn't jump.
    const SEQ_HEADER_H = 24;
    // Min box width so the header (▾ + label[≤220] + open ↗ ≈ 300px of content)
    // always fits, even around a single narrow member column. Just wide enough to
    // wrap the header with a small right margin — not wider.
    const SEQ_BOX_MIN_W = 300;
    const basePos = (id: string): Pos | undefined => out.overrides.get(id)?.pos ?? positions[id];
    // Container box rect derived from the member bbox: reserve the header band
    // directly above the members, clamp to the min width. `posOf` resolves each
    // member's effective position (base, or base+displacement in the final pass).
    const seqBoxRect = (
      members: ProjectEntity[],
      posOf: (id: string) => Pos | undefined,
      anchor: Pos | undefined,
    ): { x: number; y: number; w: number; h: number } | null => {
      let mMinX = Infinity, mMinY = Infinity, mMaxX = -Infinity, mMaxY = -Infinity;
      for (const m of members) {
        const p = posOf(m.id);
        if (!p) continue;
        // Use the member's EFFECTIVE size so the box grows to wrap an expanded
        // scene instead of the scene spilling past the box edges.
        const w = expandedCardId === m.id ? EXPANDED_W : EVENT_CARD_W;
        const h = expandedCardId === m.id && expandedCardH > 0 ? expandedCardH : COLLAPSED_H;
        mMinX = Math.min(mMinX, p.x); mMinY = Math.min(mMinY, p.y);
        mMaxX = Math.max(mMaxX, p.x + w); mMaxY = Math.max(mMaxY, p.y + h);
      }
      if (!Number.isFinite(mMinX)) {
        if (!anchor) return null;
        mMinX = anchor.x; mMaxX = anchor.x + COLLAPSED_W;
        mMinY = anchor.y + SEQ_HEADER_H; mMaxY = anchor.y + SEQ_HEADER_H;
      }
      const innerW = mMaxX - mMinX;
      return {
        x: mMinX - PAD,
        y: mMinY - SEQ_HEADER_H - PAD, // reserve the header band above the members
        w: Math.max(innerW, SEQ_BOX_MIN_W) + PAD * 2,
        h: (mMaxY - mMinY) + SEQ_HEADER_H + PAD * 2,
      };
    };

    // ---- Pass 1: classify sequences. Collapsed -> hide members + emit the small
    // box now. Expanded -> stash member info + a PRELIMINARY box rect (from base
    // positions) to use as a nudge obstacle. Final expanded rects are built in
    // pass 3 (after displacement) so a nudged neighbor's box follows it. ----
    type SeqInfo = { seqId: string; name: string; color: string; members: ProjectEntity[]; memberIds: Set<string>; anchor: Pos | undefined };
    type SeqRect = { seqId: string; memberIds: Set<string>; x: number; y: number; w: number; h: number };
    const expandedSeqs: SeqInfo[] = [];
    const seqObstacles: SeqRect[] = [];
    const allSeqMemberIds = new Set<string>();
    // Collapsed containers, collected so the reflow pass can reclaim the space
    // they free (the box push is deferred until after the reflow).
    type CollapsedBox = { seqId: string; name: string; count: number; color: string; x: number; y: number; w: number; collapsedH: number; originalBottom: number; freed: number };
    const collapsedBoxes: CollapsedBox[] = [];
    for (const [seqId, memberIds] of containsBySeq) {
      const seqEnt = aliveEntities.find((e) => e.id === seqId && e.type === 'sequence' && !e.deleted_at);
      if (!seqEnt) continue;
      const members = memberIds
        .map((id) => aliveEntities.find((e) => e.id === id && !e.deleted_at))
        .filter((e): e is ProjectEntity => !!e);
      if (members.length === 0) continue;
      // A sequence that owns scenes is always a minimal name label (not a full
      // card) — the events are the focus. Writer-chosen color, else the default.
      out.minimizedSeqIds.add(seqId);
      for (const m of members) allSeqMemberIds.add(m.id);
      const color = (seqEnt.color ?? '').trim() || seqColor;
      const name = seqEnt.working_title ?? seqEnt.working_name ?? '';
      const collapsed = !!sequenceCollapsed[seqId];
      const anchor = basePos(seqId);
      if (collapsed) {
        for (const m of members) out.hiddenIds.add(m.id);
        // Derive the collapsed box's top-left + width from the member bbox (same
        // as the expanded box) so collapse/expand changes only HEIGHT — no x/y/w
        // jump when the members sit off the clean column.
        const r = seqBoxRect(members, basePos, anchor);
        if (!r) continue;
        // Defer the box push: the reflow pass below shifts it (and everything
        // under it) up to reclaim the freed vertical space. Record the freed
        // height (expanded box height minus the collapsed header height).
        collapsedBoxes.push({
          seqId, name, count: members.length, color,
          x: r.x, y: r.y, w: r.w, collapsedH: SEQ_HEADER_H + PAD,
          originalBottom: r.y + r.h, freed: r.h - (SEQ_HEADER_H + PAD),
        });
        continue;
      }
      // Expanded — prelim box from BASE positions (nudge obstacle).
      const prelim = seqBoxRect(members, basePos, anchor);
      if (!prelim) continue;
      const memberSet = new Set(members.map((m) => m.id));
      expandedSeqs.push({ seqId, name, color, members, memberIds: memberSet, anchor });
      seqObstacles.push({ seqId, memberIds: memberSet, ...prelim });
    }

    // ---- Pass 1b: COLLAPSE REFLOW. A collapsed container frees the vertical
    // space its members occupied; everything BELOW it in the story column slides
    // UP to fill the gap (and slides back down when re-expanded — this recomputes
    // from base positions every render, so expand just omits the shift). Applied
    // by rewriting out.overrides, which basePos reads, so pass 2/3 + the render
    // all see the reflowed layout. (This container-box pass is the Master view;
    // the throughline view returned earlier with its own layout.) ----
    const reflowOn = viewMode === 'master' && collapsedBoxes.length > 0;
    // upShift = total space freed by every collapsed box whose ORIGINAL
    // (expanded) bottom sits at/above the card AND whose COLUMN the card
    // shares (x-ranges overlap). Column-scoped so collapsing a sequence never
    // moves the cast grid or any other lane beside the story column (the
    // "characters seem to move" bug). Order-independent, sums cleanly for
    // stacked collapses. Elements inside a box's old span are its hidden members.
    const upShift = (x: number, w: number, y: number): number =>
      reflowOn
        ? collapsedBoxes.reduce(
          (s, b) => (b.originalBottom <= y && x < b.x + b.w && x + w > b.x ? s + b.freed : s), 0)
        : 0;
    if (reflowOn) {
      for (const e of aliveEntities) {
        if (out.hiddenIds.has(e.id)) continue; // hidden members don't reflow
        const base = basePos(e.id);
        if (!base) continue;
        const esz = collapsedSizeOf(e.type);
        const shift = upShift(base.x, esz.w, base.y);
        if (shift > 0) out.overrides.set(e.id, { pos: { x: base.x, y: base.y - shift }, reflow: true });
      }
      // Expanded containers captured their anchor + obstacle rect from PRE-reflow
      // positions; refresh both from the reflowed base so their boxes (pass 3)
      // and horizontal nudge (pass 2) track the members that just slid up.
      for (const s of expandedSeqs) s.anchor = basePos(s.seqId);
      seqObstacles.length = 0;
      for (const s of expandedSeqs) {
        const prelim = seqBoxRect(s.members, basePos, s.anchor);
        if (prelim) seqObstacles.push({ seqId: s.seqId, memberIds: s.memberIds, ...prelim });
      }
    }
    // Push the collapsed boxes now, each at its OWN reflowed top (freeds above it).
    for (const b of collapsedBoxes) {
      out.sequenceBoxes.push({
        seqId: b.seqId, name: b.name, collapsed: true, count: b.count, color: b.color,
        x: b.x, y: b.y - upShift(b.x, b.w, b.y), w: b.w, h: b.collapsedH,
      });
    }

    // ---- Pass 2: nudge. An expanded container's border should push things out
    // of its way instead of overlapping them. Two moves, both rightward (matches
    // the cluster deal-out), combined via max so nothing fights an existing push:
    //   (a) box-vs-box: pack the expanded boxes left-to-right so they don't
    //       overlap each other, shifting a whole box (anchor + all members) as a
    //       unit so it translates rather than distorting.
    //   (b) box-vs-loose-card: push any card that is NOT a sequence member out of
    //       the (post-pack) boxes. Members of OTHER sequences are excluded here —
    //       they move with their own box in (a). ----
    // Box-edge breathing room matches the board's default card spacing (per axis)
    // so a nudged card clears an expanded container with the same gap two stacked
    // cards have, instead of a tight ball-style gap.
    const GAP_X = COL_GAP;
    const GAP_Y = ROW_GAP;
    const boxDx = new Map<string, number>(); // per-sequence rigid shift
    // (a) sweep packed boxes by current left edge; greedily clear prior boxes.
    const packed: SeqRect[] = [];
    for (const ob of [...seqObstacles].sort((a, b) => a.x - b.x || a.y - b.y)) {
      let dx = 0;
      for (const done of packed) {
        const x = ob.x + dx;
        const overlapsX = x < done.x + done.w && x + ob.w > done.x;
        const overlapsY = ob.y < done.y + done.h && ob.y + ob.h > done.y;
        if (overlapsX && overlapsY) dx = Math.max(dx, done.x + done.w + GAP_X - ob.x);
      }
      boxDx.set(ob.seqId, dx);
      packed.push({ ...ob, x: ob.x + dx });
    }
    // apply the rigid box shift to each box's anchor + members
    for (const s of expandedSeqs) {
      const dx = boxDx.get(s.seqId) ?? 0;
      if (dx <= 0) continue;
      const bump = (id: string) => {
        const cur = out.displacements.get(id);
        out.displacements.set(id, { dx: Math.max(cur?.dx ?? 0, dx), dy: cur?.dy ?? 0 });
      };
      bump(s.seqId);
      for (const m of s.members) bump(m.id);
    }
    // (b) loose cards: push non-sequence cards clear of the post-pack boxes,
    // out the NEAREST edge — right if the card sits beside the box, DOWN if it
    // sits under it. Collect the loose set + each card's direct push first, so
    // the downward pushes can then RIPPLE to the cards below them (preserving the
    // gaps rather than bunching).
    type LooseCard = { id: string; x: number; y: number; w: number; h: number };
    const looseCards: LooseCard[] = [];
    const directDx = new Map<string, number>();
    const directDy = new Map<string, number>();
    if (packed.length > 0) {
      for (const e of aliveEntities) {
        if (out.hiddenIds.has(e.id)) continue;
        if (e.type === 'location') continue;
        // The card the writer is actively dragging is exempt: it floats freely
        // over a container instead of being shoved aside mid-drag. The nudge
        // re-applies the instant the drag ends (draggingId clears), so a card
        // dropped on a container still settles out of its way on release.
        // (Dragging a CONTAINER uses draggingSeqId, not draggingId, so loose
        // cards still get pushed by a moving box — only this direction is exempt.)
        if (e.id === draggingId) continue;
        // Container sequences (minimized, with member scenes) move with their
        // members via box packing above — skip them here. But a MEMBER-LESS
        // sequence renders as a normal card and must nudge like any other card.
        if (out.minimizedSeqIds.has(e.id)) continue;
        if (allSeqMemberIds.has(e.id)) continue; // a sequence's member moves with its box
        const base = basePos(e.id);
        if (!base) continue;
        // ALWAYS the collapsed footprint — even for the expanded card. If the
        // nudge re-measured on expansion, growing a pill into a full card would
        // change its displacement and the card would JUMP away from its node.
        // Expansion must open IN PLACE; the expanded card's z-index lifts it
        // above container chrome instead of being pushed out of overlap.
        const nsz = collapsedSizeOf(e.type);
        const card: LooseCard = { id: e.id, x: base.x, y: base.y, w: nsz.w, h: nsz.h };
        looseCards.push(card);
        const cur = out.displacements.get(e.id);
        let dx = cur?.dx ?? 0;
        let dy = cur?.dy ?? 0;
        for (const b of packed) {
          const overlapsX = card.x < b.x + b.w && card.x + card.w > b.x;
          const overlapsY = card.y < b.y + b.h && card.y + card.h > b.y;
          if (!overlapsX || !overlapsY) continue;
          const clearRight = b.x + b.w + GAP_X - card.x; // move left edge past the right border
          const clearDown = b.y + b.h + GAP_Y - card.y;  // move top past the bottom border
          if (clearRight <= clearDown) dx = Math.max(dx, clearRight);
          else dy = Math.max(dy, clearDown);
        }
        if (dx > 0) directDx.set(e.id, dx);
        if (dy > 0) directDy.set(e.id, dy);
      }
    }
    // Ripple the downward pushes: any loose card below a down-pushed card (and
    // overlapping its column) drops by at least as much, so the gap to the cards
    // beneath is preserved instead of collapsing. Single top-to-bottom sweep.
    const rippleDy = new Map<string, number>();
    if (directDy.size > 0) {
      const sorted = [...looseCards].sort((a, b) => a.y - b.y);
      for (let i = 0; i < sorted.length; i++) {
        const c = sorted[i];
        let dy = directDy.get(c.id) ?? 0;
        for (let j = 0; j < i; j++) {
          const a = sorted[j];
          if (a.y >= c.y) continue; // a must sit above c
          const overlapsX = a.x < c.x + c.w && a.x + a.w > c.x;
          if (!overlapsX) continue;
          const ady = rippleDy.get(a.id) ?? 0;
          if (ady > dy) dy = ady; // drop at least as far as the card above
        }
        if (dy > 0) rippleDy.set(c.id, dy);
      }
    }
    // Commit loose-card displacements (dx from the nearest-edge pass, dy from the
    // ripple). Falls back to any pre-existing displacement (e.g. cluster push).
    for (const c of looseCards) {
      const dx = directDx.get(c.id) ?? out.displacements.get(c.id)?.dx ?? 0;
      const dy = rippleDy.get(c.id) ?? out.displacements.get(c.id)?.dy ?? 0;
      if (dx > 0 || dy > 0) out.displacements.set(c.id, { dx, dy });
    }

    // ---- Pass 3: final expanded box rects from base + displacement (anchor seed
    // AND members), so a box pushed in pass 2 translates as a unit and a box that
    // wraps pushed members follows them. ----
    for (const s of expandedSeqs) {
      const aDisp = out.displacements.get(s.seqId);
      const anchorDisp: Pos | undefined = s.anchor
        ? { x: s.anchor.x + (aDisp?.dx ?? 0), y: s.anchor.y + (aDisp?.dy ?? 0) }
        : undefined;
      const posOf = (id: string): Pos | undefined => {
        const base = basePos(id);
        if (!base) return undefined;
        const d = out.displacements.get(id);
        return d ? { x: base.x + d.dx, y: base.y + d.dy } : base;
      };
      const rect = seqBoxRect(s.members, posOf, anchorDisp);
      if (!rect) continue;
      out.sequenceBoxes.push({
        seqId: s.seqId, name: s.name, collapsed: false, count: s.members.length, color: s.color, ...rect,
      });
    }

    return out;
  }, [aliveEntities, positions, ballExpanded, arcThreads, viewportCanvasTop, webDrag, viewMode, throughlineLayout, viewportWH.w, zoom, eventOrder, charCentrality, aliveEdges, data?.edges?.evokes, charByName, charTiers, sequenceCollapsed, expandedCardId, expandedCardH, hideSequences, draggingId, autoPositions]);

  // Prune transient web-drag positions once a card is no longer dealt out (its
  // ball re-bunched or scrolled back to free cards) — so re-expanding resets it
  // to the computed layout. No-op (same ref) when nothing changed.
  useEffect(() => {
    setWebDrag((cur) => {
      const ids = Object.keys(cur);
      if (ids.length === 0) return cur;
      // Keep entries for dealt-out cards (in overrides) and for balls at a
      // projection-specific spot (cluster.pos — e.g. the throughline Backstory
      // ball). Everything else (re-bunched / view switched) resets.
      const keep = (id: string) =>
        ballEffects.overrides.has(id) ||
        ballEffects.clusters.some((c) => c.id === id && c.pos);
      let changed = false;
      const next: Record<string, Pos> = {};
      for (const id of ids) {
        if (keep(id)) next[id] = cur[id];
        else changed = true;
      }
      return changed ? next : cur;
    });
  }, [ballEffects]);

  // Reified relationships render at the midpoint of their two character cards.
  // Anchor to each character's EFFECTIVE position — the ball override (dealt-out
  // grid cell or dragged spot) when released from a ball, else the stored
  // position — so the relationship line + pill follow the characters into the
  // web and track them as they're dragged. Only relationships whose both
  // endpoints resolve + have a position get a midpoint.
  // Board-native focus mode: cards intersecting the focal+peer footprint get
  // pushed sideways out of the cleared zone. Stores the ABSOLUTE render
  // position per displaced card (transient — stored positions untouched;
  // everything glides back on close). Mirrors the ball-cluster displacement
  // pattern. Relationships are skipped: their pills render at the midpoint of
  // their two characters and follow the displaced endpoints on their own.
  const peerClear = useMemo(() => {
    const m = new Map<string, Pos>();
    if (!peerForCardId || !peerFocusPos) return m;
    const MARGIN = 28;
    const clear = {
      x: peerFocusPos.x - MARGIN,
      y: peerFocusPos.y - MARGIN,
      w: EXPANDED_W + PEER_GAP + PEER_CARD_W + MARGIN * 2,
      h: Math.max(expandedCardH, 560) + MARGIN * 2,
    };
    const clearCx = clear.x + clear.w / 2;
    for (const e of aliveEntities) {
      if (e.id === peerForCardId) continue;
      if (e.type === 'relationship') continue;
      if (ballEffects.hiddenIds.has(e.id)) continue;
      const nat = positions[e.id];
      const ov = ballEffects.overrides.get(e.id);
      const bd = ballEffects.displacements.get(e.id);
      const p = ov ? ov.pos : bd && nat ? { x: nat.x + bd.dx, y: nat.y + bd.dy } : nat;
      if (!p) continue;
      const { w, h } = collapsedSizeOf(e.type); // character = name pill footprint
      const intersects =
        p.x < clear.x + clear.w && p.x + w > clear.x && p.y < clear.y + clear.h && p.y + h > clear.y;
      if (!intersects) continue;
      // Push to the nearer horizontal side; if the left side would shove the
      // card off the canvas edge, push right instead.
      const pushLeftX = clear.x - w - BALL_DISPLACE_GAP;
      const pushRightX = clear.x + clear.w + BALL_DISPLACE_GAP;
      const goLeft = p.x + w / 2 < clearCx && pushLeftX >= CANVAS_PAD;
      m.set(e.id, { x: goLeft ? pushLeftX : pushRightX, y: p.y });
    }
    return m;
  }, [peerForCardId, peerFocusPos, expandedCardH, aliveEntities, positions, ballEffects]);

  // Connector lines + relationship midpoints must see the focus-mode
  // positions too, so edges track the displaced cards and the focal at its
  // anchor instead of pointing at where the cards used to be. Overrides win
  // over displacements inside ConnectorLayer, matching the render loop.
  const connectorOverrides = useMemo(() => {
    if (peerClear.size === 0 && !(peerForCardId && peerFocusPos)) return ballEffects.overrides;
    const m = new Map(ballEffects.overrides);
    for (const [id, p] of peerClear) m.set(id, { pos: p });
    if (peerForCardId && peerFocusPos) m.set(peerForCardId, { pos: peerFocusPos });
    return m;
  }, [ballEffects, peerClear, peerForCardId, peerFocusPos]);

  const relMidpoints = useMemo(() => {
    const effPos = (id: string): Pos | undefined =>
      (peerForCardId === id ? peerFocusPos ?? undefined : undefined) ??
      peerClear.get(id) ??
      ballEffects.overrides.get(id)?.pos ??
      positions[id];
    const out = new Map<string, { x: number; y: number; aId: string; bId: string }>();
    for (const e of aliveEntities) {
      if (e.type !== 'relationship') continue;
      const a = charByName.get(e.character_a ?? '');
      const b = charByName.get(e.character_b ?? '');
      if (!a || !b) continue;
      const pa = effPos(a.id);
      const pb = effPos(b.id);
      if (!pa || !pb) continue;
      // Anchor to the endpoints' COLLAPSED centers so expanding a character
      // card doesn't shift the midpoint or the line endpoints — the card grows
      // from a fixed top-left, so its collapsed center is the stable anchor.
      // Characters collapse to the name pill, so their center is the pill's.
      const cax = pa.x + CHAR_PILL_W / 2;
      const cay = pa.y + CHAR_PILL_H / 2;
      const cbx = pb.x + CHAR_PILL_W / 2;
      const cby = pb.y + CHAR_PILL_H / 2;
      const mx = (cax + cbx) / 2;
      const my = (cay + cby) / 2;
      // The relationship card itself balls up when collapsed, squares when expanded.
      const dr = expandedCardId === e.id
        ? { w: EXPANDED_W, h: expandedCardH > 0 ? expandedCardH : COLLAPSED_H }
        : { w: REL_COLLAPSED_W, h: REL_COLLAPSED_H };
      out.set(e.id, { x: mx - dr.w / 2, y: my - dr.h / 2, aId: a.id, bId: b.id });
    }
    return out;
  }, [aliveEntities, charByName, positions, expandedCardId, expandedCardH, ballEffects, peerClear, peerForCardId, peerFocusPos]);

  // Char-pair keys (both orderings) that have a reified Relationship — the
  // ConnectorLayer suppresses any structural dashed edge for these pairs, since
  // the relationship card now represents the connection.
  const reifiedPairs = useMemo(() => {
    const s = new Set<string>();
    for (const v of relMidpoints.values()) {
      s.add(`${v.aId}|${v.bId}`);
      s.add(`${v.bId}|${v.aId}`);
    }
    return s;
  }, [relMidpoints]);

  // Thread geometry: per arc, the SVG path (for ConnectorLayer) + a ball anchor
  // ON the curve (for the arc ball that rides the thread). Built here so both
  // layers share one source of truth. Event rects use COLLAPSED dims (static on
  // expand) + ball-cluster displacement, matching the canvas. (After ballEffects
  // since it reads the cluster hidden/displacement state.)
  const arcThreadGeo = useMemo(() => {
    // The throughline grid has no threads at all — arcs are hidden there
    // (except the ones surfacing as cards beside an expanded scene), and an
    // empty geo also empties arcBallById so no ball rides a phantom thread.
    if (arcThreads.length === 0 || (viewMode === 'throughline' && throughlineLayout === 'grid'))
      return [] as { arcId: string; color: string; pathD: string; ballAnchor: { x: number; y: number } | null; samples: { x: number; y: number }[] }[];
    const arcsAtEvent = new Map<string, string[]>();
    arcThreads.forEach((t) => t.eventIds.forEach((eid) => {
      if (!arcsAtEvent.has(eid)) arcsAtEvent.set(eid, []);
      arcsAtEvent.get(eid)!.push(t.arcId);
    }));
    const eventRectFor = (id: string): ThreadRect | null => {
      if (ballEffects.hiddenIds.has(id)) return null;
      const nat = positions[id];
      if (!nat) return null;
      const ov = ballEffects.overrides.get(id);
      const disp = ballEffects.displacements.get(id);
      const p = ov ? ov.pos : disp ? { x: nat.x + disp.dx, y: nat.y + disp.dy } : nat;
      return { x: p.x, y: p.y, w: EVENT_CARD_W, h: COLLAPSED_H, cx: p.x + EVENT_CARD_W / 2, cy: p.y + COLLAPSED_H / 2 };
    };
    return arcThreads
      .map((t, ti) => {
        // Writer-chosen color wins; otherwise auto-assign from the palette by
        // index (stable for a given thread set).
        const chosen = (aliveEntities.find((e) => e.id === t.arcId)?.color as string | undefined);
        const color = chosen && chosen.trim() ? chosen.trim() : ARC_THREAD_PALETTE[ti % ARC_THREAD_PALETTE.length];
        const stops = t.eventIds
          .map((id) => ({ id, rect: eventRectFor(id) }))
          .filter((s): s is { id: string; rect: ThreadRect } => !!s.rect);
        const { pathD, ballAnchor, samples } = buildArcThread(stops, arcsAtEvent, t.arcId);
        return { arcId: t.arcId, color, pathD, ballAnchor, samples };
      })
      .filter((g) => g.pathD);
  }, [arcThreads, positions, ballEffects, expandedCardId, expandedCardH, aliveEntities, viewMode, throughlineLayout]);

  // Phase 3 — the arc ball slides along its thread to stay in view as the user
  // scrolls. `viewportCanvasY` is the canvas-coord y at the center of the
  // visible canvas region; updated on scroll/resize (rAF-throttled).
  const [viewportCanvasY, setViewportCanvasY] = useState(0);
  // viewport-px top/left of the visible canvas → where the position:fixed balls
  // pin. stickyTopPx is 0 once the header has scrolled away, so the balls don't
  // move during normal scrolling (smooth). (viewportCanvasTop, the membership
  // threshold, is declared earlier — it's read by ballEffects above.)
  const [stickyTopPx, setStickyTopPx] = useState(0);
  const [canvasLeftPx, setCanvasLeftPx] = useState(0);
  const [canvasDocTop, setCanvasDocTop] = useState(200);
  // True while scrolling — the balls render as small dots (smooth) and only
  // become the labeled pill once motion stops.
  const [arcsMoving, setArcsMoving] = useState(false);
  // Drag state declared near the top of the component (above ballEffects); refs
  // below.
  const arcsMovingTimer = useRef<number | null>(null);
  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      const el = canvasRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vh = window.innerHeight;
      const visTop = Math.max(rect.top, 0);
      const visBot = Math.min(rect.bottom, vh);
      setViewportCanvasY((visTop + visBot) / 2 - rect.top);
      setViewportCanvasTop(visTop - rect.top);
      // Manual sticky toolbar: once its in-flow home scrolls above the pin
      // line, the bar goes position:fixed at the home's left/width.
      const home = toolbarHomeRef.current?.getBoundingClientRect();
      if (home) {
        const stuck = home.top < 12;
        setToolbarStuck(stuck);
        setToolbarBox((cur) => {
          const height = toolbarRef.current?.getBoundingClientRect().height ?? cur.height;
          if (cur.left === home.left && cur.width === home.width && cur.height === height) return cur;
          return { left: home.left, width: home.width, height };
        });
      }
      // Pinned balls hang below the toolbar once it's riding the viewport
      // (its bottom edge), else below the visible canvas top.
      const toolbarBottom = toolbarRef.current?.getBoundingClientRect().bottom ?? 0;
      setStickyTopPx(Math.max(visTop, toolbarBottom + 4));
      setCanvasLeftPx(rect.left);
      const docTop = rect.top + window.scrollY;
      setCanvasDocTop((cur) => (Math.abs(cur - docTop) > 1 ? docTop : cur));
      setViewportWH((cur) =>
        cur.w === window.innerWidth && cur.h === window.innerHeight
          ? cur
          : { w: window.innerWidth, h: window.innerHeight },
      );
    };
    const onScroll = () => {
      setArcsMoving(true);
      if (arcsMovingTimer.current) clearTimeout(arcsMovingTimer.current);
      arcsMovingTimer.current = window.setTimeout(() => setArcsMoving(false), 180);
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
      if (raf) cancelAnimationFrame(raf);
      if (arcsMovingTimer.current) clearTimeout(arcsMovingTimer.current);
    };
    // Re-run when loading flips: on first mount the page is still the loading
    // screen (no canvas to measure), so the initial update() is a no-op and
    // canvasDocTop would sit on its default — leaving a bottom gap.
  }, [loading]);

  // The dock sliding open/closed moves the board's top edge — re-measure once
  // its 240ms transition settles so the height floor adapts without the page
  // briefly overflowing the viewport.
  useEffect(() => {
    const t = window.setTimeout(() => window.dispatchEvent(new Event('resize')), 280);
    return () => window.clearTimeout(t);
  }, [braindumpOpen]);

  // FIL-515: once a braindump finishes and its text has cleared (the content
  // has disappeared into cards), collapse the dock so the empty field gets out
  // of the way. ONE-SHOT per completion (dockAutoCloseRef, set when extraction
  // completes) — otherwise re-opening the now-empty dock later would auto-close
  // it again. Short delay lets the "Done" status register before the slide-up.
  // DISARM even when the dock is already closed at completion (Process now
  // collapses it up front; script-side extractions finish with it closed too)
  // — an armed flag surviving to the writer's NEXT open slammed the dock shut
  // the moment they opened it.
  // OPENING DISARMS (2026-09-01). The disarm below only runs when one of the
  // effect's deps changes at completion time — but several completion paths
  // arm the flag by REF MUTATION alone (no dep change in that render), so the
  // stale flag survived until the writer's next manual open... which is the
  // dep change that finally ran the effect, and the dock slammed shut 700ms
  // after opening. A manual open now consumes any stale flag first. The
  // legitimate FIL-515 close (dock open through extraction, collapses on
  // done) is untouched: its arming happens AFTER the dock is already open,
  // so this effect has already run and cleared nothing.
  useEffect(() => {
    if (braindumpOpen) dockAutoCloseRef.current = false;
  }, [braindumpOpen]);
  useEffect(() => {
    if (dockAutoCloseRef.current && braindumpPhase === 'done' && braindumpText.trim() === '') {
      dockAutoCloseRef.current = false;
      if (braindumpOpen) {
        const t = window.setTimeout(() => setBraindumpOpen(false), 700);
        return () => window.clearTimeout(t);
      }
    }
  }, [braindumpPhase, braindumpText, braindumpOpen]);

  // The "Done. Extracted …" status is a completion confirmation, not a permanent
  // banner — clear it a few seconds after the run finishes so it fades instead
  // of sitting on the board forever. (A new submit overwrites it immediately.)
  useEffect(() => {
    if (braindumpPhase !== 'done' || !braindumpMsg) return;
    const t = window.setTimeout(() => setBraindumpMsg(null), 4000);
    return () => window.clearTimeout(t);
  }, [braindumpPhase, braindumpMsg]);

  // After a streaming braindump completes, re-stack the just-revealed cards in
  // PRECEDES (story) order — but only once the edge-bearing refetch has landed
  // (the stream placed them in arrival order, before any edges existed).
  useEffect(() => {
    const ids = relayoutAfterStreamRef.current;
    if (!ids || !data) return;
    const eventIds = ids.filter((id) => data.entities.find((e) => e.id === id)?.type === 'event');
    // 2+ events but no PRECEDES yet → the refetch hasn't landed; wait for it.
    if (eventIds.length >= 2 && (data.edges?.precedes?.length ?? 0) === 0) return;
    relayoutAfterStreamRef.current = null;
    const fresh = computeAutoLayout(
      aliveEntities,
      (aliveEdges ?? data.edges)?.precedes ?? [],
      typeof window !== 'undefined' ? window.innerWidth : 1400,
      (aliveEdges ?? data.edges)?.contains ?? [],
      (aliveEdges ?? data.edges)?.sequence_precedes ?? [],
      (aliveEdges ?? data.edges)?.cross_precedes ?? [],
    );
    setPositions((prev) => {
      const next = { ...prev };
      for (const id of ids) if (fresh[id]) next[id] = fresh[id];
      return next;
    });
  }, [data, aliveEntities]);

  // After a WINDOWED import resolves, OR a run that started on a board with no
  // saved card positions (the first-dump rule), re-apply the FULL auto-layout to
  // every card once the structural edges have landed — so sequences stack in
  // order and their members sit in a tight single column, regardless of where
  // streaming first showed them. One-shot (flag set on resolve; cleared here).
  useEffect(() => {
    if (!data || !auth || !storyId) return;
    if (relayoutSpineRef.current && !relayoutWindowedRef.current && !relayoutFirstDumpRef.current) {
      relayoutSpineRef.current = false;
      const fresh = computeAutoLayout(
        aliveEntities,
        (aliveEdges ?? data.edges)?.precedes ?? [],
        typeof window !== 'undefined' ? window.innerWidth : 1400,
        (aliveEdges ?? data.edges)?.contains ?? [],
        (aliveEdges ?? data.edges)?.sequence_precedes ?? [],
        (aliveEdges ?? data.edges)?.cross_precedes ?? [],
      );
      const spineIds = aliveEntities.filter((e) => e.type === 'event' || e.type === 'sequence').map((e) => e.id).filter((id) => fresh[id]);
      setPositions((prev) => {
        const next = { ...prev };
        for (const id of spineIds) next[id] = fresh[id];
        return next;
      });
      setWebDrag({});
      for (const id of spineIds) {
        if (!layoutsRef.current[id]) continue; // never persist for a card that has no saved slot
        updateCardPosition({ userId: auth.userId, projectId: storyId, cardId: id, x: fresh[id].x, y: fresh[id].y }, auth.token)
          .catch((e) => console.warn('[corkboard] spine re-stack persist failed:', e));
      }
      return;
    }
    const firstDump = relayoutFirstDumpRef.current;
    if (!relayoutWindowedRef.current && !firstDump) return;
    if (!firstDump) {
      // Windowed: polling can observe a half-landed graph. Wait for the edges
      // the layout depends on: sequences need CONTAINS, a multi-event board
      // needs PRECEDES. (The first-dump trigger fires off the complete
      // post-run refetch, and a premise-only dump legitimately has no
      // CONTAINS at all, so it skips these guards.)
      const ents = data.entities ?? [];
      const hasSeqs = ents.some((e) => e.type === 'sequence');
      const eventCount = ents.filter((e) => e.type === 'event').length;
      if (hasSeqs && (data.edges?.contains?.length ?? 0) === 0) return;
      if (eventCount >= 2 && (data.edges?.precedes?.length ?? 0) === 0) return;
    }
    relayoutWindowedRef.current = false;
    relayoutFirstDumpRef.current = false;
    const fresh = computeAutoLayout(
      aliveEntities,
      (aliveEdges ?? data.edges)?.precedes ?? [],
      typeof window !== 'undefined' ? window.innerWidth : 1400,
      (aliveEdges ?? data.edges)?.contains ?? [],
      (aliveEdges ?? data.edges)?.sequence_precedes ?? [],
      (aliveEdges ?? data.edges)?.cross_precedes ?? [],
    );
    setPositions((prev) => {
      const next = { ...prev };
      for (const id of Object.keys(fresh)) next[id] = fresh[id];
      return next;
    });
    setWebDrag({});
  }, [data, aliveEntities, aliveEdges, auth, storyId]);

  // arcId → { ball position on the thread, color }. While scrolling, the ball
  // rides to the sample nearest the viewport center (no avoidance — it's a small
  // dot). At rest, it settles on the nearest sample whose pill clears the event/
  // character cards AND the other already-placed balls (so labels don't overlap).
  const arcBallById = useMemo(() => {
    const m = new Map<string, { pos: { x: number; y: number }; color: string }>();
    if (arcThreadGeo.length === 0) return m;
    const dimsFor = (id: string, type?: string): { x: number; y: number; w: number; h: number } | null => {
      if (ballEffects.hiddenIds.has(id)) return null;
      const nat = positions[id];
      if (!nat) return null;
      const ov = ballEffects.overrides.get(id);
      const disp = ballEffects.displacements.get(id);
      const p = ov ? ov.pos : disp ? { x: nat.x + disp.dx, y: nat.y + disp.dy } : nat;
      const sz = collapsedSizeOf(type);
      return { x: p.x, y: p.y, w: sz.w, h: sz.h };
    };
    const obstacles = aliveEntities
      .filter((e) => e.type === 'event' || e.type === 'character')
      .map((e) => dimsFor(e.id, e.type))
      .filter((r): r is { x: number; y: number; w: number; h: number } => !!r);
    const overlaps = (a: { x: number; y: number; w: number; h: number }, list: { x: number; y: number; w: number; h: number }[]) =>
      list.some((o) => !(a.x + a.w < o.x || a.x > o.x + o.w || a.y + a.h < o.y || a.y > o.y + o.h));
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    for (const g of arcThreadGeo) {
      if (!g.samples || g.samples.length === 0) continue;
      // Scrolling: ride the dot to the sample nearest the viewport centre. During
      // a DRAG we DON'T special-case the position — it uses the same stable
      // settle logic below (only the SIZE drops to a dot), which holds a clear
      // spot near the line instead of jumping as the geometry deforms.
      if (arcsMoving) {
        let best = g.samples[0];
        let bestD = Infinity;
        for (const s of g.samples) {
          const d = Math.abs(s.y - viewportCanvasY);
          if (d < bestD) { bestD = d; best = s; }
        }
        m.set(g.arcId, { pos: best, color: g.color });
        continue;
      }
      // At rest: settle the pill where the dot is riding (nearest-viewport
      // sample), walking outward only a SHORT way along the thread for a
      // clear spot. Unbounded search used to pick a clear sample anywhere on
      // the thread, so stopping a scroll made the pill expand far from the
      // dot — reading as the ball teleporting across the screen. If nothing
      // nearby is clear, stay at the anchor and tolerate the overlap (the
      // pill is opaque); local-but-overlapping beats far-but-clear.
      const sorted = [...g.samples].sort(
        (a, b) => Math.abs(a.y - viewportCanvasY) - Math.abs(b.y - viewportCanvasY),
      );
      const anchor = sorted[0];
      const MAX_SETTLE_PX = 180;
      let chosen = anchor;
      for (const s of sorted) {
        if (Math.hypot(s.x - anchor.x, s.y - anchor.y) > MAX_SETTLE_PX) continue;
        const pill = { x: s.x - ARC_BALL_W / 2, y: s.y - ARC_BALL_H / 2, w: ARC_BALL_W, h: ARC_BALL_H };
        if (!overlaps(pill, obstacles) && !overlaps(pill, placed)) { chosen = s; break; }
      }
      placed.push({ x: chosen.x - ARC_BALL_W / 2, y: chosen.y - ARC_BALL_H / 2, w: ARC_BALL_W, h: ARC_BALL_H });
      m.set(g.arcId, { pos: chosen, color: g.color });
    }
    return m;
  }, [arcThreadGeo, viewportCanvasY, arcsMoving, aliveEntities, positions, ballEffects]);

  // A collapsed relationship bubble hides until it has clear space at the
  // midpoint — i.e. its pill rect overlaps no other rendered card. (Expanded
  // relationships, which the writer opened, always show. The dashed connecting
  // line stays either way; only the bubble is suppressed.) Mirrors the render
  // loop's position precedence so the rects match what's actually on screen.
  const relOccluded = useMemo(() => {
    type R = { id: string; rel: boolean; x: number; y: number; w: number; h: number };
    const rects: R[] = [];
    for (const e of aliveEntities) {
      if (ballEffects.hiddenIds.has(e.id)) continue;
      const relMid = relMidpoints.get(e.id);
      const arcBall = e.type === 'arc' ? arcBallById.get(e.id) : undefined;
      const natural = positions[e.id];
      if (!natural && !relMid && !arcBall) continue;
      const expanded = expandedCardId === e.id;
      let x: number, y: number, w: number, h: number;
      if (relMid) {
        w = expanded ? EXPANDED_W : REL_COLLAPSED_W;
        h = expanded ? (expandedCardH > 0 ? expandedCardH : COLLAPSED_H) : REL_COLLAPSED_H;
        x = relMid.x; y = relMid.y;
      } else if (arcBall) {
        const compact = arcsMoving && !expanded;
        w = expanded ? EXPANDED_W : compact ? ARC_DOT : ARC_BALL_W;
        h = expanded ? (expandedCardH > 0 ? expandedCardH : 200) : compact ? ARC_DOT : ARC_BALL_H;
        x = arcBall.pos.x - w / 2; y = arcBall.pos.y - h / 2;
      } else {
        const override = ballEffects.overrides.get(e.id);
        const disp = ballEffects.displacements.get(e.id);
        const p = override
          ? override.pos
          : disp
          ? { x: natural!.x + disp.dx, y: natural!.y + disp.dy }
          : natural!;
        const osz = collapsedSizeOf(e.type); // character = name pill footprint
        w = expanded ? EXPANDED_W : osz.w;
        h = expanded ? (expandedCardH > 0 ? expandedCardH : osz.h) : osz.h;
        x = p.x; y = p.y;
      }
      rects.push({ id: e.id, rel: !!relMid, x, y, w, h });
    }
    const occluded = new Set<string>();
    for (const r of rects) {
      if (!r.rel || expandedCardId === r.id) continue;
      for (const o of rects) {
        if (o.id === r.id) continue;
        if (r.x < o.x + o.w && r.x + r.w > o.x && r.y < o.y + o.h && r.y + r.h > o.y) {
          occluded.add(r.id);
          break;
        }
      }
    }
    return occluded;
  }, [aliveEntities, ballEffects, relMidpoints, arcBallById, positions, expandedCardId, expandedCardH, arcsMoving]);

  // -------- Drag + click handling --------
  //
  // mousedown begins potential drag. If mouse moves > DRAG_THRESHOLD_PX before
  // mouseup, it's a drag (save final position). Otherwise it's a click → toggle
  // expand on the card.

  const dragRef = useRef<{
    cardId: string;
    mouseStart: Pos;
    cardStart: Pos;
    moved: boolean;
    /** Captured at mousedown so the mouseup handler can detect a multi-
     *  select click (shift / meta) and route accordingly. */
    shiftKey: boolean;
    metaKey: boolean;
    /** True when dragging a card that's currently DEALT OUT of a ball — the
     *  drag is transient (webDrag), not persisted to CardLayouts. */
    isWeb: boolean;
    /** Latest position during the drag — read on drop for sequence-membership
     *  detection (the closure's `positions` is stale from drag-start). */
    lastPos?: Pos;
  } | null>(null);

  // Container drag — dragging a sequence's header or border moves the WHOLE
  // shape: the sequence anchor + every member scene shift by the same delta, so
  // the box (bbox) and its connectors travel together.
  const seqDragRef = useRef<{
    seqId: string;
    mouseStart: Pos;
    starts: Map<string, Pos>; // sequence id + each member id → start position
    moved: boolean;
  } | null>(null);

  // Link-drag — used by the Event card's drag-to-connect handle. When set,
  // a ghost arrow follows the cursor from the source event's handle. On
  // mouseup, hit-tests against other event cards' rects → tagEventPrecedes.
  // Separate from card-drag because the link handle stops propagation on
  // mousedown so the card itself doesn't enter drag mode.
  const [linkDrag, setLinkDrag] = useState<{
    fromCardId: string;
    mouseCanvas: Pos;
    /** Set true once we've actually moved beyond a small threshold — used
     *  to suppress the ghost arrow on a stray click on the handle. */
    moved: boolean;
    /** Event vertex id under the cursor (hover target), null otherwise. */
    overCardId: string | null;
    /** Existing PRECEDES edge under the cursor as `${from}|${to}` —
     *  drop here splices the dragged event between the two endpoints. */
    overEdgeKey: string | null;
  } | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  // Transient success toast for link actions that don't leave a connector on the
  // board (adding a character to a cast, etc.). Auto-clears.
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  // Optional action on the toast (e.g. Undo after a Beats reorder). Cleared
  // with the notice; a toast carrying an action lingers a little longer.
  const [linkNoticeAction, setLinkNoticeAction] = useState<{ label: string; run: () => void } | null>(null);
  useEffect(() => {
    if (!linkNotice) { setLinkNoticeAction(null); return; }
    const t = window.setTimeout(() => { setLinkNotice(null); setLinkNoticeAction(null); }, linkNoticeAction ? 6000 : 2600);
    return () => window.clearTimeout(t);
  }, [linkNotice, linkNoticeAction]);

  // D'-8 — multi-select state for "create arc from events" + click-arc-to-
  // highlight-events. shift- or meta-click an Event card to add/remove
  // from the selection. Plain click clears. Selection ring is arc-violet.
  const [selectedEventIds, setSelectedEventIds] = useState<Set<string>>(new Set());
  // D'-8 — clicking an Arc card sets this; events that EVOKE that arc
  // render with a colored ring. Click empty canvas / re-click same arc to
  // clear. Distinct from expandedCardId (which is the inline-expand toggle).
  const [highlightedArcId, setHighlightedArcId] = useState<string | null>(null);
  // D'-9 — pending arc suggestions from extraction. Surfaced as a right-
  // side drawer; toolbar badge ("Suggestions · N") opens it. Loaded on
  // bootstrap, appended on arc_suggestion WS events. Accept → creates
  // Arc vertex; dismiss is sticky.
  const [arcSuggestions, setArcSuggestions] = useState<ArcSuggestion[]>([]);
  // On-demand right-side panel (Information facts + arc suggestions). Opened
  // from the permanent toolbar button.
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  // FIL-657: every sandbox surface in the FE sits behind `ff-sandbox`. Read
  // once per mount, like the theme key; flipping it is a reload.
  const sandboxOn = useMemo(() => readSandboxFlag(), []);
  // FIL-641: park a card (send it to the sandbox). From a card's expanded
  // body, or from a held card's strip row as its third answer.
  const onParkCard = useCallback(async (cardId: string) => {
    if (!auth || !storyId) return;
    const ent = (dataRef.current?.entities ?? []).find((e) => e.id === cardId);
    const title = String(ent?.working_title ?? ent?.working_name ?? 'the card');
    setStagedQuestions((cur) => cur.filter((q) => q.cardId !== cardId));
    setData((prev) => prev ? { ...prev, entities: prev.entities.map((e) => (e.id === cardId ? { ...e, state: 'parked', staged: undefined } : e)) } : prev);
    try {
      await parkCard({ projectId: storyId, userId: auth.userId, cardId }, auth.token);
      setLinkNotice(`Parked “${title}”. It waits on the sandbox board.`);
    } catch (err: any) {
      setLinkError(String(err?.message ?? 'Parking failed.'));
    }
    refreshEntitiesRef.current().catch(() => {});
    refreshStagedQuestionsRef.current();
  }, [auth, storyId]);
  // FIL-641: arriving from the sandbox with a card to place opens the wall
  // with that card as the drop card. One-shot; the route state is cleared.
  useEffect(() => {
    const st = (routerLocation.state ?? {}) as { placeParked?: string };
    if (!st.placeParked || !data) return;
    const cardId = st.placeParked;
    routerNavigate(routerLocation.pathname, { replace: true, state: null });
    if (!(data.entities ?? []).some((e) => e.id === cardId && e.state === 'parked')) return;
    setPlacingStaged({ cardId, fresh: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, routerLocation.state]);
  // COMPOSER FOCUS (2026-08-30). The panel is a 420px right drawer at z 180;
  // the dock's placement chips live at the dock's bottom-right, at z 139.
  // With both open, the drawer physically covers the chips, and that is how a
  // live keep-aside was lost: a staged question auto-opens the panel, the
  // panel stays open, and the writer's next dump composes with its intent
  // chips hidden (or their clicks eaten by the scrim, pre-fix) behind the
  // drawer. Same rule as Process collapsing the dock, mirrored: opening the
  // composer closes the panel. It reopens on its own when the dump stages
  // something.
  useEffect(() => {
    if (braindumpOpen) setRightPanelOpen(false);
  }, [braindumpOpen]);
  // Section the wow tour wants force-expanded in the right panel (e.g. Information).
  const [panelForceSection, setPanelForceSection] = useState<string | null>(null);
  // THE DOOR FROM THE SCRIPT (2026-09-11): the script header's question count
  // navigates here with state, and the panel opens on the section it names.
  // The state is cleared so a reload does not reopen it.
  useEffect(() => {
    const st = (routerLocation.state ?? null) as { openPanel?: string } | null;
    if (!st?.openPanel) return;
    setPanelForceSection(st.openPanel);
    panelAutoRef.current = false;
    setRightPanelOpen(true);
    routerNavigate(routerLocation.pathname, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // THE DOCKET RULE (Ben 2026-09-01: "if there are no questions or anything
  // to confirm then we should not have the panel open"). A panel the
  // QUESTIONS opened belongs to the docket: it closes itself when nothing is
  // left to confirm, and returns if a follow-up ask lands (a kept unanchored
  // section coming back as a placement row). A panel the WRITER opened is the
  // writer's and never auto-closes; a manual close hands it back to the
  // writer too. The flag lives in a ref so flipping ownership never re-renders.
  const panelAutoRef = useRef(false);
  useEffect(() => {
    if (!panelAutoRef.current || braindumpOpen) return;
    const pending = stagedRows.length + arcSuggestions.length;
    if (pending === 0 && rightPanelOpen) {
      setRightPanelOpen(false);
    } else if (pending > 0 && !rightPanelOpen) {
      // The composer-focus rule above closed it, or the docket refilled
      // (heldForPlacement) right after the last visible row was answered.
      setRightPanelOpen(true);
      setPanelForceSection('staged');
    }
  }, [stagedRows, arcSuggestions, rightPanelOpen, braindumpOpen]);
  // Card-action gate driven by the wow tour: while a coachmark is up, cards are
  // locked except for the single action the step is coaching.
  const [tourGate, setTourGate] = useState<{ active: boolean; allow: 'expand' | 'fullcard' | 'ask' | null }>({ active: false, allow: null });
  const tourBlocks = (action: 'expand' | 'fullcard' | 'ask') => tourGate.active && tourGate.allow !== action;

  // D'-8 — "Create arc from N events" modal state.
  const [createArcFromEventsOpen, setCreateArcFromEventsOpen] = useState(false);
  const [createArcFromEventsName, setCreateArcFromEventsName] = useState('');
  const [createArcFromEventsKind, setCreateArcFromEventsKind] = useState<ArcKind>('audience_question');
  const [createArcFromEventsDesc, setCreateArcFromEventsDesc] = useState('');
  const [createArcFromEventsSubmitting, setCreateArcFromEventsSubmitting] = useState(false);
  const [createArcFromEventsError, setCreateArcFromEventsError] = useState<string | null>(null);

  const onCardMouseDown = useCallback(
    (e: React.MouseEvent, cardId: string) => {
      if (e.button !== 0) return;
      // A dealt-out card drags from its current (override) position transiently;
      // a ball at a projection-specific spot (cluster.pos) likewise; any other
      // card drags from its stored position and persists.
      const override = ballEffects.overrides.get(cardId);
      const viewBallPos = ballEffects.clusters.find((c) => c.id === cardId)?.pos;
      // If the card is resting at a nudged (container-displaced) position, lift it
      // from THERE, not its raw stored base — otherwise exempting it from the
      // nudge on pickup snaps it back to the overlapping drop point. Bake the
      // nudged spot into its stored position too, so it stops overlapping.
      // A collapse-REFLOW override is not a web position: the card drags by
      // its stored base (the reflow shift re-applies each frame, so the card
      // tracks the mouse) and persists like any stored card. Before this,
      // cards under a collapsed sequence "froze": the drag went to webDrag,
      // which the Master layout never read.
      const reflowed = !!override?.reflow && !viewBallPos;
      const disp = (!override || reflowed) && !viewBallPos ? ballEffects.displacements.get(cardId) : undefined;
      const stored = positions[cardId];
      const dispStart = disp && stored ? { x: stored.x + disp.dx, y: stored.y + disp.dy } : stored;
      const start = override && !reflowed ? override.pos : viewBallPos ?? dispStart;
      if (!start) return;
      if (disp && dispStart) setPositions((p) => ({ ...p, [cardId]: dispStart }));
      // Focal card in focus mode is pinned by the centering transform —
      // dragging would fight it. Close the peer panel to interact normally.
      if (peerForCardId === cardId) return;
      e.preventDefault();
      e.stopPropagation();
      dragRef.current = {
        cardId,
        mouseStart: { x: e.clientX, y: e.clientY },
        cardStart: { x: start.x, y: start.y },
        moved: false,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey || e.ctrlKey,
        isWeb: (!!override && !reflowed) || !!viewBallPos,
      };
      setDraggingId(cardId);
    },
    [positions, peerForCardId, ballEffects],
  );

  // FIL-590 — drag-to-reorder in the Beats view. Cards there are laid out
  // FROM the story order (a topo sort of PRECEDES), so a drag used to write a
  // transient webDrag offset and nothing else: the card sat wherever it was
  // dropped and snapped back on the next view switch. Marko read that,
  // correctly, as broken. Now a drop re-reads the drop point against the
  // laid-out cells, works out which slot it landed in, and rewrites the chain
  // — so the card snaps into place and the new order persists.
  //
  // The insertion index is a COUNT, not a hit test: how many other beats read
  // before the drop point (earlier row, or same row and further left). That
  // holds for the wrapped grid and the single column alike, and it degrades
  // sanely when a drop lands in a gap or past the end of the wall.
  // Undo for Beats-view reorders (Ben 2026-08-22: an accidental drag re-chains
  // the story). A precedes_move's inverse is the same op with the roles
  // swapped, so the stack holds the inverse ready to apply: Cmd+Z, or the
  // Undo button on the "Moved to scene N" toast.
  // Board-wide undo stack (Ben 2026-08-23): every quick structural act a
  // drag or orb can commit by accident (membership, precedes links, splices,
  // Beats reorders, trash, New -> Sequence) pushes its INVERSE here. Cmd+Z in
  // any view, or the toast's Undo, pops and runs it. Inverses are the same
  // optimistic-apply + queued-op primitives the forward ops use, so a reload
  // replays them in order like any other edit. 20 deep.
  // Each entry carries its inverse (run) and, when the forward act can be
  // replayed, the forward act itself (redo). Undo moves the entry to the redo
  // stack; a fresh act clears redo. `historyTick` just re-renders the buttons.
  type UndoEntry = { label: string; run: () => void; redoLabel?: string; redo?: () => void };
  const undoRef = useRef<UndoEntry[]>([]);
  const redoRef = useRef<UndoEntry[]>([]);
  const [historyTick, setHistoryTick] = useState(0);
  const pushUndo = useCallback((label: string, run: () => void, redoLabel?: string, redo?: () => void) => {
    undoRef.current.push({ label, run, redoLabel, redo });
    if (undoRef.current.length > 20) undoRef.current.shift();
    redoRef.current = [];
    setHistoryTick((t) => t + 1);
  }, []);
  const applyPrecedesMove = useCallback(
    (cardId: string, oldPrev: string | null, oldNext: string | null, newPrev: string | null, newNext: string | null) => {
      if (!storyId) return;
      setData((prev) => {
        if (!prev) return prev;
        const survives = (p: { from: string; to: string }) =>
          !(oldPrev != null && p.from === oldPrev && p.to === cardId) &&
          !(oldNext != null && p.from === cardId && p.to === oldNext) &&
          !(newPrev != null && newNext != null && p.from === newPrev && p.to === newNext);
        const kept = prev.edges.precedes.filter(survives);
        const seen = new Set(kept.map((p) => `${p.from}|${p.to}`));
        const added: Array<{ from: string; to: string }> = [];
        if (oldPrev && oldNext) added.push({ from: oldPrev, to: oldNext });
        if (newPrev) added.push({ from: newPrev, to: cardId });
        if (newNext) added.push({ from: cardId, to: newNext });
        return {
          ...prev,
          edges: { ...prev.edges, precedes: [...kept, ...added.filter((a) => !seen.has(`${a.from}|${a.to}`))] },
        };
      });
      queueStructOpGlobal(storyId, { kind: 'precedes_move', id: cardId, oldPrev, oldNext, newPrev, newNext });
    },
    [storyId],
  );
  const undoLast = useCallback(() => {
    const inv = undoRef.current.pop();
    if (!inv) return false;
    inv.run();
    if (inv.redo) redoRef.current.push(inv);
    setHistoryTick((t) => t + 1);
    setLinkNoticeAction(null);
    setLinkNotice(inv.label);
    return true;
  }, []);
  const redoLast = useCallback(() => {
    const e = redoRef.current.pop();
    if (!e || !e.redo) return false;
    e.redo();
    undoRef.current.push(e);
    setHistoryTick((t) => t + 1);
    setLinkNoticeAction(null);
    setLinkNotice(e.redoLabel ?? 'Redone');
    return true;
  }, []);
  // Offer Undo on the toast for the act just committed. `redo` replays it.
  const noticeWithUndo = useCallback((msg: string, undoLabel: string, run: () => void, redo?: () => void) => {
    pushUndo(undoLabel, run, msg, redo);
    setLinkNotice(msg);
    setLinkNoticeAction({ label: 'Undo', run: undoLast });
  }, [pushUndo, undoLast]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.shiftKey ? redoLast() : undoLast()) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undoLast, redoLast]);
  // Delete/restore are defined further down; the undo closures reach them
  // through refs so an entry pushed before a re-render still calls the
  // current handler.
  const deleteCardRef = useRef<(cardId: string) => Promise<void>>(async () => {});
  const restoreCardRef = useRef<(cardId: string) => Promise<void>>(async () => {});
  /** Inverse of a membership drag: back to the previous sequence, or out of
   *  any sequence if it had none, and back to where the card sat. */
  const undoContainsMove = useCallback((eventId: string, newSeqId: string, prevSeqId: string | null, prevPos: Pos | null) => {
    if (!storyId) return;
    if (prevSeqId) {
      setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, contains: [...prev.edges.contains.filter((c) => c.to !== eventId), { from: prevSeqId, to: eventId }] } } : prev));
      queueStructOpGlobal(storyId, { kind: 'contains_move', sequenceId: prevSeqId, eventId });
    } else {
      setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, contains: prev.edges.contains.filter((c) => !(c.from === newSeqId && c.to === eventId)) } } : prev));
      queueStructOpGlobal(storyId, { kind: 'contains_untag', sequenceId: newSeqId, eventId });
    }
    if (prevPos && auth) {
      setPositions((p) => ({ ...p, [eventId]: prevPos }));
      updateCardPosition({ userId: auth.userId, projectId: storyId, cardId: eventId, x: prevPos.x, y: prevPos.y }, auth.token).catch(() => {});
    }
  }, [storyId, auth]);
  /** Forward membership move (redo): nest the scene in `seqId`, optionally
   *  at a position. Mirrors the drag sites' optimistic apply. */
  const doContainsMove = useCallback((eventId: string, seqId: string, pos: Pos | null) => {
    if (!storyId) return;
    setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, contains: [...prev.edges.contains.filter((c) => c.to !== eventId), { from: seqId, to: eventId }] } } : prev));
    queueStructOpGlobal(storyId, { kind: 'contains_move', sequenceId: seqId, eventId });
    if (pos && auth) {
      setPositions((p) => ({ ...p, [eventId]: pos }));
      updateCardPosition({ userId: auth.userId, projectId: storyId, cardId: eventId, x: pos.x, y: pos.y }, auth.token).catch(() => {});
    }
  }, [storyId, auth]);
  /** Forward PRECEDES tag (redo), with the local reverse-flip mirror. */
  const doPrecedesTag = useCallback((from: string, to: string) => {
    if (!storyId) return;
    setData((prev) => {
      if (!prev) return prev;
      const a = prev.entities.find((x) => x.id === from)?.type, b = prev.entities.find((x) => x.id === to)?.type;
      const key = a === 'sequence' && b === 'sequence' ? 'sequence_precedes' : (a === 'sequence' || b === 'sequence') ? 'cross_precedes' : 'precedes';
      const cur = (((prev.edges as any)[key] ?? []) as Array<{ from: string; to: string }>).filter((p) => !(p.from === to && p.to === from));
      return { ...prev, edges: { ...prev.edges, [key]: [...cur, { from, to }] } };
    });
    queueStructOpGlobal(storyId, { kind: 'precedes_tag', from, to });
  }, [storyId]);
  /** Inverse of an orb-drawn PRECEDES: drop it, and put back the reverse
   *  edge the server's auto-flip replaced, if there was one. */
  const undoPrecedesTag = useCallback((from: string, to: string, hadReverse: boolean) => {
    if (!storyId) return;
    setData((prev) => {
      if (!prev) return prev;
      const next: any = { ...prev.edges };
      for (const key of ['precedes', 'sequence_precedes', 'cross_precedes']) {
        const cur = (next[key] ?? []) as Array<{ from: string; to: string }>;
        next[key] = cur.filter((p) => !(p.from === from && p.to === to));
      }
      if (hadReverse) {
        const a = prev.entities.find((x) => x.id === from)?.type, b = prev.entities.find((x) => x.id === to)?.type;
        const key = a === 'sequence' && b === 'sequence' ? 'sequence_precedes' : (a === 'sequence' || b === 'sequence') ? 'cross_precedes' : 'precedes';
        next[key] = [...(next[key] ?? []), { from: to, to: from }];
      }
      return { ...prev, edges: next };
    });
    queueStructOpGlobal(storyId, { kind: 'precedes_untag', from, to });
    if (hadReverse) queueStructOpGlobal(storyId, { kind: 'precedes_tag', from: to, to: from });
  }, [storyId]);

  const reorderBeatOnDrop = useCallback(
    (cardId: string, dropPos: Pos | null) => {
      if (!storyId || !dropPos || viewMode !== 'throughline') return;
      const entById = new Map((data?.entities ?? []).map((e) => [e.id, e]));
      if (entById.get(cardId)?.type !== 'event') return;
      // Same spine the layout used: backstory sits outside audience-time and
      // isn't part of the reading order, so it never takes part in a reorder.
      const spine = eventOrder.filter((id) => entById.get(id)?.narrative_status !== 'backstory');
      const from = spine.indexOf(cardId);
      if (from < 0) return;

      const dropCx = dropPos.x + EVENT_CARD_W / 2;
      const dropCy = dropPos.y + COLLAPSED_H / 2;
      // Half a card of slack decides "same row" — wide enough that a drop
      // nudged off the row's baseline still counts, tight enough that the row
      // above never does.
      const rowTol = COLLAPSED_H * 0.6;
      const rest = spine.filter((id) => id !== cardId);
      let to = 0;
      for (const id of rest) {
        const pos = ballEffects.overrides.get(id)?.pos;
        if (!pos) continue;
        const cx = pos.x + EVENT_CARD_W / 2;
        const cy = pos.y + COLLAPSED_H / 2;
        const readsBefore =
          cy < dropCy - rowTol || (Math.abs(cy - dropCy) <= rowTol && cx < dropCx);
        if (readsBefore) to++;
      }
      // Dropping a card back where it started is not an edit — clear the
      // transient offset so it snaps home and leave the chain alone.
      if (to === from) {
        setWebDrag((w) => {
          if (!(cardId in w)) return w;
          const next = { ...w };
          delete next[cardId];
          return next;
        });
        return;
      }

      const oldPrev = spine[from - 1] ?? null;
      const oldNext = spine[from + 1] ?? null;
      const newPrev = rest[to - 1] ?? null;
      const newNext = rest[to] ?? null;

      // Optimistic edge surgery + the queued op (shared with undo).
      applyPrecedesMove(cardId, oldPrev, oldNext, newPrev, newNext);
      // Drop the transient offset in the same beat as the reorder: the card
      // takes its position from the NEW layout, not from where the hand let go.
      setWebDrag((w) => {
        if (!(cardId in w)) return w;
        const next = { ...w };
        delete next[cardId];
        return next;
      });
      // The inverse is the same move with the roles swapped.
      noticeWithUndo(`Moved to scene ${to + 1}`, 'Move undone',
        () => applyPrecedesMove(cardId, newPrev, newNext, oldPrev, oldNext),
        () => applyPrecedesMove(cardId, oldPrev, oldNext, newPrev, newNext));
    },
    [storyId, viewMode, data, eventOrder, ballEffects, applyPrecedesMove, noticeWithUndo],
  );

  useEffect(() => {
    if (!draggingId) return;
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const dx = e.clientX - d.mouseStart.x;
      const dy = e.clientY - d.mouseStart.y;
      if (!d.moved && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD_PX) return;
      d.moved = true;
      const z = zoomRef.current || 1; // client px → board px under zoom
      const nextPos = {
        x: Math.max(0, d.cardStart.x + dx / z),
        y: Math.max(0, d.cardStart.y + dy / z),
      };
      d.lastPos = nextPos;
      // A dealt-out card moves transiently via webDrag (feeds the ball override,
      // so edges follow); everything else moves its stored position.
      if (d.isWeb) {
        setWebDrag((w) => ({ ...w, [d.cardId]: nextPos }));
      } else {
        setPositions((p) => ({ ...p, [d.cardId]: nextPos }));
      }
    };
    const onUp = () => {
      const d = dragRef.current;
      dragRef.current = null;
      setDraggingId(null);
      if (!d) return;
      if (!d.moved) {
        // Click → toggle. A category ball toggles its cluster's expand state;
        // any other id toggles card expansion. Expanding captures the current
        // scroll-Y (canvas coords) as the deal-out anchor so the dealt cards
        // land in view and don't re-flow while scrolling.
        if (CLUSTER_META[d.cardId]) {
          setBallExpanded((cur) => {
            const next = { ...cur };
            if (next[d.cardId] != null) {
              delete next[d.cardId];
            } else {
              const rect = canvasRef.current?.getBoundingClientRect();
              next[d.cardId] = rect ? Math.max(rect.top, 0) - rect.top : 0;
            }
            return next;
          });
          return;
        }
        const ent = data?.entities.find((x) => x.id === d.cardId);
        // D'-8 — shift / meta-click on an Event card toggles multi-select
        // membership (for the "Create arc from N events" flow). Doesn't
        // change expand state. Non-event cards ignore the modifier.
        if ((d.shiftKey || d.metaKey) && ent?.type === 'event') {
          setSelectedEventIds((cur) => {
            const next = new Set(cur);
            if (next.has(d.cardId)) next.delete(d.cardId);
            else next.add(d.cardId);
            return next;
          });
          return;
        }
        // D'-8 — plain click on an Arc card toggles canvas-level highlight
        // of its EVOKING events. Re-click same arc clears.
        if (ent?.type === 'arc') {
          setHighlightedArcId((cur) => (cur === d.cardId ? null : d.cardId));
          // Still toggle expand so the writer can read the card.
          setExpandedCardId((prev) => (prev === d.cardId ? null : d.cardId));
          return;
        }
        // Plain click on a regular card → clear any selection / highlight
        // first, then toggle its expand. If clicking the already-expanded
        // card, collapse (and dismiss its peer). If clicking another card,
        // expand that one; leave any open peer alone unless it belonged to
        // the previously-expanded card.
        if (selectedEventIds.size > 0) setSelectedEventIds(new Set());
        if (highlightedArcId) setHighlightedArcId(null);
        setExpandedCardId((prev) => {
          if (prev === d.cardId) {
            setPeerForCardId((peerId) => (peerId === d.cardId ? null : peerId));
            return null;
          }
          return d.cardId;
        });
        return;
      }
      // Drag → persist final position. Dealt-out (web) drags are transient —
      // they live in webDrag and reset when the card re-bunches, so skip persist.
      if (d.isWeb) {
        reorderBeatOnDrop(d.cardId, d.lastPos ?? null);
        return;
      }
      if (!auth || !storyId) return;
      setPositions((p) => {
        const final = p[d.cardId];
        if (final) {
          updateCardPosition(
            { userId: auth.userId, projectId: storyId, cardId: d.cardId, x: final.x, y: final.y },
            auth.token,
          ).catch((err) => console.warn('[corkboard] save position failed:', err));
        }
        return p;
      });

      // Sequence membership via bodily card-drag (event cards only): dropping an
      // event inside a DIFFERENT container's box moves/nests it there. Dragging a
      // member out is intentionally NOT a thing here (too easy to do by accident);
      // removal is a manual control on the card (see the EventSheet Sequence tile).
      const evt = data?.entities.find((x) => x.id === d.cardId);
      const fp = d.lastPos;
      if (evt?.type === 'event' && fp) {
        const cx = fp.x + EVENT_CARD_W / 2;
        const cy = fp.y + COLLAPSED_H / 2;
        const contains = data?.edges?.contains ?? [];
        const curSeqId = contains.find((c) => c.to === d.cardId)?.from ?? null;
        const eid = d.cardId;
        let dropSeqId: string | null = null;
        for (const b of ballEffects.sequenceBoxes) {
          if (b.seqId === curSeqId) continue;
          if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) { dropSeqId = b.seqId; break; }
        }
        if (dropSeqId && dropSeqId !== curSeqId) {
          // FIL-518 structural queue: local apply is the state; the op
          // persists + pushes in the background (no revert path).
          setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, contains: [...prev.edges.contains.filter((c) => c.to !== eid), { from: dropSeqId!, to: eid }] } } : prev));
          queueStructOpGlobal(storyId, { kind: 'contains_move', sequenceId: dropSeqId, eventId: eid });
          const startPos = { ...d.cardStart };
          const endPos = { ...fp };
          noticeWithUndo(
            curSeqId ? 'Scene moved to sequence' : 'Scene added to sequence',
            curSeqId ? 'Scene moved back' : 'Scene taken out of sequence',
            () => undoContainsMove(eid, dropSeqId!, curSeqId, startPos),
            () => doContainsMove(eid, dropSeqId!, endPos),
          );
        }
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [draggingId, auth, storyId, reorderBeatOnDrop, noticeWithUndo, undoContainsMove, doContainsMove]);

  // -------- Sequence container drag (header / border → move whole shape) --------
  const onSeqContainerMouseDown = useCallback((e: React.MouseEvent, seqId: string) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const starts = new Map<string, Pos>();
    const sp = positions[seqId];
    if (sp) starts.set(seqId, { x: sp.x, y: sp.y });
    for (const c of data?.edges?.contains ?? []) {
      if (c.from !== seqId) continue;
      const mp = positions[c.to];
      if (mp) starts.set(c.to, { x: mp.x, y: mp.y });
    }
    seqDragRef.current = { seqId, mouseStart: { x: e.clientX, y: e.clientY }, starts, moved: false };
    setDraggingSeqId(seqId);
  }, [positions, data?.edges?.contains]);

  useEffect(() => {
    if (!draggingSeqId) return;
    const onMove = (e: MouseEvent) => {
      const d = seqDragRef.current;
      if (!d) return;
      const dx = e.clientX - d.mouseStart.x;
      const dy = e.clientY - d.mouseStart.y;
      if (!d.moved && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD_PX) return;
      d.moved = true;
      const z = zoomRef.current || 1; // client px → board px under zoom
      setPositions((p) => {
        const next = { ...p };
        for (const [id, s] of d.starts) {
          next[id] = { x: Math.max(0, s.x + dx / z), y: Math.max(0, s.y + dy / z) };
        }
        return next;
      });
    };
    const onUp = () => {
      const d = seqDragRef.current;
      seqDragRef.current = null;
      setDraggingSeqId(null);
      if (!d || !d.moved || !auth || !storyId) return;
      setPositions((p) => {
        for (const id of d.starts.keys()) {
          const fp = p[id];
          if (fp) {
            updateCardPosition(
              { userId: auth.userId, projectId: storyId, cardId: id, x: fp.x, y: fp.y },
              auth.token,
            ).catch((err) => console.warn('[corkboard] save seq position failed:', err));
          }
        }
        return p;
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [draggingSeqId, auth, storyId]);

  // -------- Link drag (Event drag-to-connect → PRECEDES) --------

  const onLinkHandleMouseDown = useCallback((e: React.MouseEvent, cardId: string) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const z = zoomRef.current || 1;
    const mouseCanvas = {
      x: (e.clientX - rect.left) / z,
      y: (e.clientY - rect.top) / z,
    };
    setLinkDrag({
      fromCardId: cardId,
      mouseCanvas,
      moved: false,
      overCardId: null,
      overEdgeKey: null,
    });
    setLinkError(null);
  }, []);

  useEffect(() => {
    if (!linkDrag) return;
    const rectOf = (e: ProjectEntity, p: Pos) => {
      const isExp = expandedCardId === e.id;
      const sz = collapsedSizeOf(e.type); // characters collapse to the name pill
      const w = isExp ? EXPANDED_W : sz.w;
      const h = isExp && expandedCardH > 0 ? expandedCardH : sz.h;
      return { x: p.x, y: p.y, w, h, cx: p.x + w / 2, cy: p.y + h / 2 };
    };
    const positionOf = (entId: string): Pos | null => {
      const natural = positions[entId];
      if (!natural) return null;
      const override = ballEffects.overrides.get(entId);
      const displacement = ballEffects.displacements.get(entId);
      return override
        ? override.pos
        : displacement
        ? { x: natural.x + displacement.dx, y: natural.y + displacement.dy }
        : natural;
    };
    const eventRect = (entId: string) => {
      const ent = aliveEntities.find((x) => x.id === entId);
      if (!ent) return null;
      if (ballEffects.hiddenIds.has(entId)) return null;
      const p = positionOf(entId);
      if (!p) return null;
      return rectOf(ent, p);
    };
    // Mirror ConnectorLayer's edge-point clamp: where does the line from
    // `from` toward `to` exit the from-rect? Used to compute the visible
    // segment for arrow hit-testing.
    const edgePoint = (
      from: { cx: number; cy: number; w: number; h: number },
      to: { cx: number; cy: number },
    ) => {
      const dx = to.cx - from.cx;
      const dy = to.cy - from.cy;
      if (dx === 0 && dy === 0) return { x: from.cx, y: from.cy };
      const tx = dx === 0 ? Infinity : (from.w / 2) / Math.abs(dx);
      const ty = dy === 0 ? Infinity : (from.h / 2) / Math.abs(dy);
      const t = Math.min(tx, ty);
      return { x: from.cx + dx * t, y: from.cy + dy * t };
    };
    // Distance from point p to segment ab. Used for arrow hit-testing.
    const distToSegment = (p: Pos, a: Pos, b: Pos) => {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
      let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
      t = Math.max(0, Math.min(1, t));
      const cx = a.x + t * dx;
      const cy = a.y + t * dy;
      return Math.hypot(p.x - cx, p.y - cy);
    };

    // Drop targets: Event cards (→ PRECEDES) and Arc cards (→ EVOKES).
    // The link handle lives on Event cards only, so the source is always
    // an event; the target type determines which edge gets written.
    const hitTestCard = (canvasPos: Pos): string | null => {
      // Cards first (event / arc / character, and member-LESS sequences which
      // render as a normal card) so a drop on a member scene inside a container
      // targets the scene, not the box. Minimized container sequences render as a
      // box and are hit-tested in the box loop below.
      for (const ent of aliveEntities) {
        const isCardTarget =
          ent.type === 'event' ||
          ent.type === 'arc' ||
          ent.type === 'character' ||
          (ent.type === 'sequence' && !ballEffects.minimizedSeqIds.has(ent.id));
        if (!isCardTarget) continue;
        if (ent.id === linkDrag.fromCardId) continue;
        if (ballEffects.hiddenIds.has(ent.id)) continue;
        const naturalPos = positions[ent.id];
        if (!naturalPos) continue;
        const override = ballEffects.overrides.get(ent.id);
        const displacement = ballEffects.displacements.get(ent.id);
        const pos = override
          ? override.pos
          : displacement
          ? { x: naturalPos.x + displacement.dx, y: naturalPos.y + displacement.dy }
          : naturalPos;
        const r = rectOf(ent, pos);
        if (
          canvasPos.x >= r.x &&
          canvasPos.x <= r.x + r.w &&
          canvasPos.y >= r.y &&
          canvasPos.y <= r.y + r.h
        ) {
          return ent.id;
        }
      }
      // No card hit — a drop inside a sequence container's box targets the
      // sequence (→ add the dragged event as a member).
      for (const b of ballEffects.sequenceBoxes) {
        if (b.seqId === linkDrag.fromCardId) continue;
        if (canvasPos.x >= b.x && canvasPos.x <= b.x + b.w && canvasPos.y >= b.y && canvasPos.y <= b.y + b.h) {
          return b.seqId;
        }
      }
      return null;
    };

    /** Returns the `${from}|${to}` key of the nearest PRECEDES edge
     *  within hitThreshold pixels of canvasPos, excluding any edge that
     *  has the dragged event as an endpoint (splicing onto an edge
     *  touching yourself would self-loop). Null if none match. */
    const hitTestEdge = (canvasPos: Pos): string | null => {
      const hitThreshold = 10;
      let best: { key: string; dist: number } | null = null;
      for (const e of data?.edges.precedes ?? []) {
        if (e.from === linkDrag.fromCardId || e.to === linkDrag.fromCardId) continue;
        const fr = eventRect(e.from);
        const tr = eventRect(e.to);
        if (!fr || !tr) continue;
        const p1 = edgePoint(fr, tr);
        const p2 = edgePoint(tr, fr);
        const d = distToSegment(canvasPos, p1, p2);
        if (d <= hitThreshold && (!best || d < best.dist)) {
          best = { key: `${e.from}|${e.to}`, dist: d };
        }
      }
      return best?.key ?? null;
    };

    const onMove = (e: MouseEvent) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const z = zoomRef.current || 1;
      const canvasPos = { x: (e.clientX - rect.left) / z, y: (e.clientY - rect.top) / z };
      setLinkDrag((cur) => {
        if (!cur) return cur;
        const dx = canvasPos.x - cur.mouseCanvas.x;
        const dy = canvasPos.y - cur.mouseCanvas.y;
        const moved = cur.moved || Math.abs(dx) + Math.abs(dy) > DRAG_THRESHOLD_PX;
        const overCardId = moved ? hitTestCard(canvasPos) : null;
        // Card hit takes priority over edge hit — if cursor is on top of
        // an event card, treat it as a connect target, not a splice.
        const overEdgeKey =
          moved && !overCardId ? hitTestEdge(canvasPos) : null;
        return { ...cur, mouseCanvas: canvasPos, moved, overCardId, overEdgeKey };
      });
    };

    const onUp = (e: MouseEvent) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const z = zoomRef.current || 1;
      const canvasPos = rect
        ? { x: (e.clientX - rect.left) / z, y: (e.clientY - rect.top) / z }
        : null;
      const target = canvasPos ? hitTestCard(canvasPos) : null;
      const edgeKey = canvasPos && !target ? hitTestEdge(canvasPos) : null;
      const from = linkDrag.fromCardId;
      // Always clear the drag state first; API calls are async.
      setLinkDrag(null);
      if (!auth || !storyId) return;

      // Branch 1: dropped on a card → connect. Target type determines
      // edge type. Event target → PRECEDES (with reverse-auto-flip).
      // Arc target → EVOKES with empty transition / state (writer can
      // refine via the EventSheet "Evokes arcs" panel or ArcSheet timeline).
      if (target && target !== from) {
        const targetEnt = data?.entities.find((e) => e.id === target);
        if (!targetEnt) return;

        const fromEnt = data?.entities.find((x) => x.id === from);
        const sType = fromEnt?.type;
        const tType = targetEnt.type;

        // Character → Character: a structural tie. Create it (so the line appears
        // and persists) with a neutral placeholder, then immediately pop the
        // label editor at the drop point so the writer names the relationship
        // instead of it silently defaulting to a misleading 'related'.
        if (sType === 'character' && tType === 'character') {
          if ((data?.edges.structural ?? []).some((s) => s.from === from && s.to === target)) return;
          const predicate = 'related';
          setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, structural: [...prev.edges.structural, { from, to: target, predicate }] } } : prev));
          // Queued (not sync) so the label editor's rename queues BEHIND this
          // placeholder in FIFO order — a sync rename could land first and be
          // overwritten by a late placeholder push.
          queueStructOpGlobal(storyId, { kind: 'structural_set', from, to: target, predicate });
          setEditStructural({ from, to: target, predicate, mx: e.clientX, my: e.clientY, isNew: true });
          setStructDraft('');
          return;
        }

        // Character ↔ Event: add the character to the event's cast (INVOLVES).
        // No connector is drawn for INVOLVES; a toast confirms it.
        if ((sType === 'character' && tType === 'event') || (sType === 'event' && tType === 'character')) {
          const eventId = sType === 'event' ? from : target;
          const characterId = sType === 'character' ? from : target;
          if ((data?.edges.involves ?? []).some((i) => i.from === eventId && i.to === characterId)) {
            setLinkNotice('Character already in this scene');
            return;
          }
          setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, involves: [...prev.edges.involves, { from: eventId, to: characterId }] } } : prev));
          queueStructOpGlobal(storyId, { kind: 'involves_tag', eventId, characterId });
          setLinkNotice('Character added to this scene');
          return;
        }

        // Event → Sequence: add the event as a member scene (CONTAINS, disjoint
        // server-side — a scene is in at most one sequence). Dropping a member of
        // sequence A onto B MOVES it (drops A's membership, adds B's).
        // DIRECTIONAL (mixed spine, 2026-08-22): the reverse drag, sequence →
        // scene, is ORDER (the scene follows the sequence), handled below.
        if (sType === 'event' && tType === 'sequence') {
          const sequenceId = target;
          const eventId = from;
          if ((data?.edges.contains ?? []).some((c) => c.from === sequenceId && c.to === eventId)) return;
          const prevSeqId = (data?.edges.contains ?? []).find((c) => c.to === eventId)?.from ?? null;
          const wasMember = prevSeqId != null;
          const prevPos = positions[eventId] ? { ...positions[eventId] } : null;
          setData((prev) => (prev ? { ...prev, edges: { ...prev.edges, contains: [...prev.edges.contains.filter((c) => c.to !== eventId), { from: sequenceId, to: eventId }] } } : prev));
          // Reposition the event to where it was dropped (inside the new box) so it
          // nests there and leaves the old container, instead of the box stretching
          // back to the event's old spot. Only when the event was the dragged source.
          if (canvasPos) {
            const np = { x: Math.max(0, canvasPos.x - EVENT_CARD_W / 2), y: Math.max(0, canvasPos.y - COLLAPSED_H / 2) };
            setPositions((p) => ({ ...p, [eventId]: np }));
            updateCardPosition({ userId: auth.userId, projectId: storyId, cardId: eventId, x: np.x, y: np.y }, auth.token).catch(() => {});
          }
          queueStructOpGlobal(storyId, { kind: 'contains_move', sequenceId, eventId });
          const droppedPos = canvasPos ? { x: Math.max(0, canvasPos.x - EVENT_CARD_W / 2), y: Math.max(0, canvasPos.y - COLLAPSED_H / 2) } : null;
          noticeWithUndo(
            wasMember ? 'Scene moved to sequence' : 'Scene added to sequence',
            wasMember ? 'Scene moved back' : 'Scene taken out of sequence',
            () => undoContainsMove(eventId, sequenceId, prevSeqId, prevPos),
            () => doContainsMove(eventId, sequenceId, droppedPos),
          );
          return;
        }

        // MIXED SPINE (2026-08-22): PRECEDES may start or end on a Sequence.
        // Sequence→Sequence / Sequence↔Event land in their own edge lists.
        if (sType === 'sequence' && (targetEnt.type === 'event' || targetEnt.type === 'sequence')) {
          const listKey = targetEnt.type === 'sequence' ? 'sequence_precedes' : 'cross_precedes';
          const exists = ((data?.edges as any)?.[listKey] ?? []).some((p: { from: string; to: string }) => p.from === from && p.to === target);
          if (exists) return;
          const hadReverse = ((data?.edges as any)?.[listKey] ?? []).some((p: { from: string; to: string }) => p.from === target && p.to === from);
          setData((prev) => {
            if (!prev) return prev;
            const cur = ((prev.edges as any)[listKey] ?? []) as Array<{ from: string; to: string }>;
            return { ...prev, edges: { ...prev.edges, [listKey]: [...cur.filter((p) => !(p.from === target && p.to === from)), { from, to: target }] } };
          });
          queueStructOpGlobal(storyId, { kind: 'precedes_tag', from, to: target });
          noticeWithUndo(
            `“${String(targetEnt.working_title ?? targetEnt.working_name ?? '')}” now follows the sequence`,
            'Order link removed',
            () => undoPrecedesTag(from, target, hadReverse),
            () => doPrecedesTag(from, target),
          );
          return;
        }
        // Only Events are valid sources for the remaining edge types (PRECEDES /
        // EVOKES). Anything else (e.g. character → arc) is a no-op.
        if (sType !== 'event') return;

        if (targetEnt.type === 'event') {
          const exists = (data?.edges.precedes ?? []).some(
            (p) => p.from === from && p.to === target,
          );
          if (exists) return;
          const hadReverseEE = (data?.edges.precedes ?? []).some((p) => p.from === target && p.to === from);
          setData((prev) =>
            prev
              ? {
                  ...prev,
                  edges: {
                    ...prev.edges,
                    precedes: [
                      ...prev.edges.precedes.filter(
                        (p) => !(p.from === target && p.to === from),
                      ),
                      { from, to: target },
                    ],
                  },
                }
              : prev,
          );
          // Local apply above mirrors the server's reverse-auto-flip; the
          // queued op's overlay transform does the same on refetches.
          queueStructOpGlobal(storyId, { kind: 'precedes_tag', from, to: target });
          noticeWithUndo('Order set', 'Order link removed', () => undoPrecedesTag(from, target, hadReverseEE), () => doPrecedesTag(from, target));
          return;
        }

        if (targetEnt.type === 'arc') {
          const exists = (data?.edges.evokes ?? []).some(
            (e) => e.event_id === from && e.arc_id === target,
          );
          if (exists) return;
          setData((prev) =>
            prev
              ? {
                  ...prev,
                  edges: {
                    ...prev.edges,
                    evokes: [
                      ...prev.edges.evokes,
                      {
                        event_id: from,
                        arc_id: target,
                        state_at_event: '',
                        transition: '',
                        evidence_quote: '',
                      },
                    ],
                  },
                }
              : prev,
          );
          queueStructOpGlobal(storyId, { kind: 'evokes_tag', eventId: from, arcId: target });
          setLinkNotice('Event now evokes arc');
          return;
        }
        return;
      }

      // Branch 2: dropped on an existing PRECEDES arrow → splice the
      // dragged event in. A→C becomes A→B + B→C atomically (sequential
      // API calls; revert all if any leg fails). Event sources only (splicing inserts into the
      // PRECEDES chain — a character/other source has nothing to splice).
      const fromIsEvent = data?.entities.find((x) => x.id === from)?.type === 'event';
      if (edgeKey && fromIsEvent) {
        const [oldFrom, oldTo] = edgeKey.split('|');
        if (!oldFrom || !oldTo) return;
        if (oldFrom === from || oldTo === from) return; // belt + suspenders
        // Optimistic: drop old, add two new.
        setData((prev) =>
          prev
            ? {
                ...prev,
                edges: {
                  ...prev.edges,
                  precedes: [
                    ...prev.edges.precedes.filter(
                      (p) => !(p.from === oldFrom && p.to === oldTo),
                    ),
                    { from: oldFrom, to: from },
                    { from, to: oldTo },
                  ],
                },
              }
            : prev,
        );
        // FIL-518 structural queue: the splice queues as ONE atomic op
        // (untag + tag + tag expand at push time), so a reload can never
        // replay half of it and a failed push retries instead of reverting.
        queueStructOpGlobal(storyId, { kind: 'precedes_splice', anchorFrom: oldFrom, anchorTo: oldTo, insertId: from });
        noticeWithUndo('Scene spliced in', 'Splice undone', () => {
          setData((prev) => prev ? { ...prev, edges: { ...prev.edges, precedes: [
            ...prev.edges.precedes.filter((p) => !((p.from === oldFrom && p.to === from) || (p.from === from && p.to === oldTo))),
            { from: oldFrom, to: oldTo },
          ] } } : prev);
          queueStructOpGlobal(storyId, { kind: 'precedes_untag', from: oldFrom, to: from });
          queueStructOpGlobal(storyId, { kind: 'precedes_untag', from, to: oldTo });
          queueStructOpGlobal(storyId, { kind: 'precedes_tag', from: oldFrom, to: oldTo });
        }, () => {
          setData((prev) => prev ? { ...prev, edges: { ...prev.edges, precedes: [
            ...prev.edges.precedes.filter((p) => !(p.from === oldFrom && p.to === oldTo)),
            { from: oldFrom, to: from }, { from, to: oldTo },
          ] } } : prev);
          queueStructOpGlobal(storyId, { kind: 'precedes_splice', anchorFrom: oldFrom, anchorTo: oldTo, insertId: from });
        });
        return;
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [
    linkDrag,
    auth,
    storyId,
    data,
    aliveEntities,
    positions,
    expandedCardId,
    expandedCardH,
    ballEffects,
  ]);

  // Drop an existing PRECEDES edge. Wired into the connector layer's
  // arrow-click handler.
  const onRemovePrecedes = useCallback(
    (fromId: string, toId: string) => {
      if (!auth || !storyId) return;
      setData((prev) =>
        prev
          ? {
              ...prev,
              edges: {
                ...prev.edges,
                precedes: prev.edges.precedes.filter(
                  (p) => !(p.from === fromId && p.to === toId),
                ),
              },
            }
          : prev,
      );
      queueStructOpGlobal(storyId, { kind: 'precedes_untag', from: fromId, to: toId });
    },
    [auth, storyId],
  );

  // Click on empty canvas → collapse + dismiss peer + close both balls +
  // clear D'-8 multi-select + arc highlight.
  const onCanvasMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.target !== e.currentTarget) return;
    setExpandedCardId(null);
    setPeerForCardId(null);
    setBallExpanded({}); // collapse all category balls
    setSelectedEventIds(new Set());
    setHighlightedArcId(null);
  }, []);

  // -------- Braindump submit --------

  // Shared submit core: enqueue extract-braindump for a block of prose (writer
  // braindump OR parsed screenplay text) + the fallback polls. Callers validate
  // length first.
  // Placement Control v1c — the dock intent. Compose-time declaration of
  // where this dump's new cards go: a tapped spot on the board, the strip
  // ('aside'), or the default (the system decides; ambiguity stages). Ref-
  // mirrored so runBraindumpExtraction reads it without re-binding.
  const [dockIntent, setDockIntent] = useState<
    | { mode: 'auto' }
    | { mode: 'aside' }
    | { mode: 'picking' }
    | { mode: 'spot'; targetId: string; targetTitle: string; containment?: 'none'; position?: 'before'; action?: 'merge' }
  >({ mode: 'auto' });
  const dockIntentRef = useRef(dockIntent);
  useEffect(() => { dockIntentRef.current = dockIntent; }, [dockIntent]);
  // Spot picking is the GRID placement surface (concept B, Ben 2026-08-20):
  // an overlay morphs the scenes into a reading-order wall whose gutters are
  // the slots. The real board and the writer's saved layout are never
  // touched; the overlay handles its own Esc.
  const handleDockIntent = useCallback((next: typeof dockIntent) => {
    setDockIntent(next);
  }, []);
  // The wall stays MOUNTED through its exit: any close path (cancel, pick,
  // drop, row collapse, answer) flips gridOpen false, the cells fly back to
  // their board positions while the backdrop fades, then onExited unmounts.
  const gridOpen = dockIntent.mode === 'picking' || placingStaged !== null || stagedSpotlight !== null || wrapSeq !== null || arcTag !== null;
  const [gridMounted, setGridMounted] = useState(false);
  useEffect(() => { if (gridOpen) setGridMounted(true); }, [gridOpen]);

  // RUN WATCHER: the polls, liveness deadline and backstops that carry a
  // run to its resolution. One function for a fresh run AND for a run the
  // board resumes after the writer went to the script and came back
  // (getActiveRun in the story session), so both behave the same. Held in a
  // ref and re-bound every render: it reads refs and stable setters, plus
  // the meter helpers, which must be the current render's.
  const watchRunRef = useRef<(idAtSubmit: string, isWindowed: boolean, startAt: number, proseLength: number, resumed: boolean) => void>(() => {});
  watchRunRef.current = (idAtSubmit, isWindowed, startAt, proseLength, resumed) => {
    if (isWindowed) {
      // Windowed import: minutes long, and the WS socket does not survive it —
      // so POLL. Refetch every 15s so the board builds window-by-window
      // regardless of WS. The interval self-terminates when the run resolves
      // (inflight cleared by braindump_complete or the backstop). WS
      // progress/complete, when they do arrive, are a fast path on top.
      if (!resumed) setBraindumpMsg('Reading the script. This can take a few minutes; cards appear as each part is processed.');
      if (windowedPollRef.current) window.clearInterval(windowedPollRef.current);
      const STABLE_MS = 45000; // graph unchanged this long ⇒ the run is done
      let lastSig = '';
      let stableSince = Date.now();
      const resolveWindowed = () => {
        if (!mountedRef.current) return;
        clearActiveRun(storyId!, idAtSubmit);
        inflightBraindumpRef.current = null;
        markWindowed(false);
        if (windowedPollRef.current) { window.clearInterval(windowedPollRef.current); windowedPollRef.current = null; }
        endWriteSettling();
        streamedEdgesRef.current = [];
        setWeaving(null);
        setBraindumpPhase('done'); // stops the shimmer + tracker + meter
        setBraindumpMsg('Done reading the script.');
        setBraindumpText('');
        dockAutoCloseRef.current = true;
        resetWinMeter();
        relayoutWindowedRef.current = true; // snap the board into the clean layout
        refreshEntitiesRef.current();
        refreshArcSuggestionsRef.current();
      };
      windowedPollRef.current = window.setInterval(() => {
        if (inflightBraindumpRef.current !== idAtSubmit) {
          if (windowedPollRef.current) { window.clearInterval(windowedPollRef.current); windowedPollRef.current = null; }
          return;
        }
        refreshEntitiesRef.current();
        // Also re-pull arc suggestions — the worker writes them (+ EVOKES
        // edges) AFTER the graph lands, so this is the only way the Panel fills
        // and the only way the completion check can see them still arriving.
        refreshArcSuggestionsRef.current();
        // Completion by STABILITY, over the WHOLE result — entities AND edges AND
        // arc suggestions. Watching entity count alone resolved the moment the
        // last window's cards landed, dropping the tracker while the PRECEDES
        // spine and arc suggestions were still being written (the
        // "didn't wait for arcs / out a sequence" drop). Two guards before we
        // call it done: the graph must be non-empty AND the PRECEDES spine must
        // have landed (edges grew past submit), so we never resolve during the
        // pre-spine fill lull.
        const n = (dataRef.current?.entities ?? []).length;
        const e = edgeCountOf(dataRef.current);
        const s = arcSuggestionCountRef.current;
        const sig = `${n}:${e}:${s}`;
        const spineLanded = e > edgeCountAtSubmitRef.current;
        if (sig !== lastSig) { lastSig = sig; stableSince = Date.now(); }
        // Resolve on stability ONLY as a lost-WS BACKSTOP: if the socket is
        // still alive (braindump_progress phase pings, import_pages, cards
        // all bump wsActivityRef), braindump_complete is coming and is the
        // authoritative resolve — don't drop the meter during the lull
        // between window writes and the global spine + arcs tail (the "meter
        // went away before the edges completed" bug). Quiet socket for
        // STABLE_MS + a stable graph = the WS truly died; then we resolve.
        else if (
          n > 0 && spineLanded &&
          Date.now() - stableSince > STABLE_MS &&
          Date.now() - wsActivityRef.current > STABLE_MS
        ) { resolveWindowed(); }
      }, 15000);
      // Hard backstop past the Lambda ceiling, in case the graph never stabilizes.
      window.setTimeout(() => {
        if (inflightBraindumpRef.current === idAtSubmit) resolveWindowed();
      }, Math.max(60000, 960000 - (Date.now() - startAt)));
    } else {
      if (!resumed) setBraindumpMsg('Extracting, usually 15-30s. New cards will appear when ready.');
      // LIVENESS deadline, not a fixed clock (the 20pp-import lesson: a
      // legitimate single-call extraction streams for 2-3 minutes, and the
      // old fixed 100s stop dropped the meter mid-run and left an edgeless
      // board). Base ceiling scales with input size; any WS sign of life
      // (streamed cards, extraction_progress ticks) extends 60s past itself.
      wsActivityRef.current = Date.now();
      const HARD_MS = Math.max(100000, Math.min(330000, proseLength * 8));
      // Steady fallback poll while inflight (every 8s): keeps the board filling
      // even when the braindump_complete WS is lost, gives the stability
      // belt the consecutive reads it needs to judge "settled" instead of
      // resolving on the first partial mid-write read, and checks the
      // liveness deadline. Self-terminates when the run resolves.
      if (runPollRef.current) window.clearInterval(runPollRef.current);
      const pollIv = window.setInterval(() => {
        if (inflightBraindumpRef.current !== idAtSubmit) {
          window.clearInterval(pollIv);
          return;
        }
        refreshEntitiesRef.current();
        const deadline = Math.max(startAt + HARD_MS, wsActivityRef.current + 60000);
        if (Date.now() > deadline) {
          // Truly dead run (no WS activity for 60s past the scaled ceiling):
          // resolve authoritatively instead of hanging forever.
          clearActiveRun(storyId!, idAtSubmit);
          inflightBraindumpRef.current = null;
          endWriteSettling();
          setBraindumpPhase('done');
          setBraindumpMsg('Extraction took longer than expected. Check for new cards.');
          setBraindumpText('');
          dockAutoCloseRef.current = true;
          streamedEdgesRef.current = [];
          setWeaving(null);
          refreshEntitiesRef.current();
        }
      }, 8000);
      runPollRef.current = pollIv;
      // At 45s, keep the writer informed — but DON'T flip to done, and don't
      // clobber a live "weaving" tick (recent WS activity means the meter
      // already carries better information than this generic line).
      window.setTimeout(() => {
        if (inflightBraindumpRef.current === idAtSubmit && Date.now() - wsActivityRef.current > 20000) {
          setBraindumpMsg('Still working. A big idea can take a minute…');
        }
      }, 45000);
    }
  };

  // Braindump run tracking, split in two so a job enqueued ELSEWHERE (the .fdx
  // cowork engine, lib/fdxSync) rides the SAME loading UI as a board-initiated
  // dump: inflight ref, meter, phase messages, refetch polls, windowed backstops
  // and the braindump_complete resolve. begin = before the enqueue (or right
  // after, for external jobs); track = after the enqueue succeeded.
  const beginBraindumpRun = useCallback((braindumpId: string, proseLength: number, windowed: boolean) => {
    void proseLength; // reserved: the meter may scale its copy by size later
    inflightBraindumpRef.current = braindumpId;
    // RECEIPT SNAPSHOT, taken HERE and not at braindump_complete. Streamed
    // cards fold into `data` as they arrive, so by the time the run completes
    // the board already holds most of what the dump produced and a "before"
    // taken then diffs to nothing (live, 2026-09-09: the receipt never fired).
    dumpSnapshotRef.current = {
      beforeIds: new Set((dataRef.current?.entities ?? []).filter((e) => !e.deleted_at).map((e) => e.id)),
      beforeInfoIds: new Set((dataRef.current?.information ?? []).map((f: any) => String(f.id ?? f.information_id ?? ''))),
      // What each character card said before this dump. A follow-up dump can
      // add to a character who is already on the board (traits and aliases
      // merge without asking); their id does not change, so without this the
      // receipt had no way to notice and said nothing.
      beforeChars: new Map(
        (dataRef.current?.entities ?? [])
          .filter((e) => e.type === 'character' && !e.deleted_at)
          .map((e) => [e.id, {
            traits: Array.isArray(e.established_traits) ? e.established_traits.map(String) : [],
            aliases: Array.isArray((e as any).aliases) ? (e as any).aliases.map(String) : [],
          }] as [string, { traits: string[]; aliases: string[] }]),
      ),
    };
    // Large screenplay imports (> ~25pp) run the windowed backend path — multi-
    // minute, window-by-window. Mark it so the fast give-up timers + edge belt
    // don't resolve it early; it resolves on braindump_complete (or a long backstop).
    const isWindowed = windowed;
    markWindowed(isWindowed);
    edgeCountAtSubmitRef.current = edgeCountOf(dataRef.current); // baseline for the lost-WS belt
    deltaEdgesRef.current = 0; // FIL-516: fresh run, the belt stands ready until a delta arrives
    beginWriteSettling(); // peer gate holds until braindump_complete (done-split)
    cardCountAtSubmitRef.current = (dataRef.current?.entities ?? []).filter((e) => !e.deleted_at).length;
    // No saved position on any live card (empty board, or a board the writer
    // never arranged) → full story-order layout when this run lands.
    noSavedLayoutAtSubmitRef.current = !(dataRef.current?.entities ?? [])
      .some((e) => !e.deleted_at && e.staged !== '1' && !!layoutsRef.current[e.id]);
    if (isWindowed) {
      windowedStartRef.current = Date.now();
      winLastAliveRef.current = cardCountAtSubmitRef.current;
      winLastGrowthRef.current = Date.now();
      resetWinMeter();
      bumpWinPhase('reading');
    } else {
      resetWinMeter();
    }
    setBraindumpPhase('submitting');
    setBraindumpMsg('Queueing extraction…');
  }, [markWindowed]); // refs + stable setters only

  const trackBraindumpRun = useCallback((braindumpId: string, proseLength: number) => {
    const isWindowed = windowedRunRef.current;
    setBraindumpPhase('extracting');
    // The story session keeps the run across route switches (the writer goes
    // to the script and comes back): the RESUME block in the WS effect puts
    // the meter back from this record and watches again.
    if (storyId) {
      setActiveRun(storyId, {
        braindumpId,
        startedAt: Date.now(),
        windowed: isWindowed,
        proseLength,
        snapshot: dumpSnapshotRef.current ? {
          beforeIds: [...dumpSnapshotRef.current.beforeIds],
          beforeInfoIds: [...dumpSnapshotRef.current.beforeInfoIds],
          beforeChars: [...dumpSnapshotRef.current.beforeChars.entries()],
        } : null,
        edgeCountAtSubmit: edgeCountAtSubmitRef.current,
        cardCountAtSubmit: cardCountAtSubmitRef.current,
        noSavedLayoutAtSubmit: noSavedLayoutAtSubmitRef.current,
        msg: isWindowed
          ? 'Reading the script. This can take a few minutes; cards appear as each part is processed.'
          : 'Extracting, usually 15-30s. New cards will appear when ready.',
        deltaApplied: false,
        completed: null,
      });
    }
    watchRunRef.current(braindumpId, isWindowed, Date.now(), proseLength, false);
  }, [storyId]); // refs + stable setters otherwise

  // Cowork .fdx: the engine enqueued a screenplay braindump on its own — show it
  // exactly like a board-initiated dump (idempotent per braindumpId, so a
  // remount mid-run re-attaches the meter instead of restarting it).
  const trackExternalBraindump = useCallback((braindumpId: string, proseLength: number) => {
    if (inflightBraindumpRef.current === braindumpId) return;
    beginBraindumpRun(braindumpId, proseLength, proseLength > WINDOWED_SCRIPT_CHARS);
    trackBraindumpRun(braindumpId, proseLength);
  }, [beginBraindumpRun, trackBraindumpRun]);

  const runBraindumpExtraction = useCallback(async (prose: string, opts?: { sourceFormat?: 'screenplay'; layout?: 'typed'; wow?: boolean }) => {
    if (!auth || !storyId) return;
    const braindumpId = `bd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    // Large screenplay imports (> ~25pp) run the windowed backend path — multi-
    // minute, window-by-window. beginBraindumpRun marks it so the fast give-up
    // timers + edge belt don't resolve it early.
    const isWindowed = opts?.sourceFormat === 'screenplay' && prose.length > WINDOWED_SCRIPT_CHARS;
    beginBraindumpRun(braindumpId, prose.length, isWindowed);
    try {
      await enqueueExtractionJob(
        {
          jobType: 'extract-braindump',
          userId: auth.userId,
          projectId: storyId,
          braindumpId,
          prose,
          ...(opts?.sourceFormat ? { sourceFormat: opts.sourceFormat } : {}),
          ...(opts?.layout ? { layout: opts.layout } : {}),
          ...(() => {
            if (opts?.sourceFormat) return {};
            const it = dockIntentRef.current;
            if (it.mode === 'aside') return { declaredPlacement: 'aside' as const };
            if (it.mode === 'spot') {
              return {
                declaredPlacement: {
                  targetId: it.targetId,
                  ...(it.containment ? { containment: it.containment } : {}),
                  ...(it.position ? { position: it.position } : {}),
                  ...(it.action ? { action: it.action } : {}),
                },
              };
            }
            return {};
          })(),
          // Dev-only: stream entities in card-by-card (REACT_APP_FREEFORM_STREAMING
          // is set in .env.development only; prod runs the batch path). The wow
          // flow (FIL-506) forces streaming regardless of env — the card-by-card
          // reveal IS the wow; the non-streaming recovery path backstops failures.
          ...(process.env.REACT_APP_FREEFORM_STREAMING === 'true' || opts?.wow ? { streaming: true } : {}),
          // The first-run tour's sample must never raise an altitude question
          // (the wow yield is contracted; a "scene or section?" ask mid-tour
          // is noise). Every other prose dump gets the two-reader vote.
          ...(opts?.wow ? { skipAltitudeVote: true } : {}),
        },
        auth.token,
      );
      trackBraindumpRun(braindumpId, prose.length);
    } catch (err: any) {
      setBraindumpPhase('error');
      setBraindumpMsg(err.message ?? String(err));
      inflightBraindumpRef.current = null;
    }
  }, [auth, storyId, beginBraindumpRun, trackBraindumpRun]);

  const onSubmitBraindump = useCallback(async () => {
    const prose = braindumpText.trim();
    if (prose.length < 20) {
      setBraindumpMsg('Need at least 20 characters.');
      setBraindumpPhase('error');
      return;
    }
    // Collapse the dock the moment you Process, so the board — streaming cards +
    // the meter — is the focus, not the composer you just finished with. The
    // text stays in state (the meter carries progress from here); the dock's
    // own done-and-empty auto-close is now a no-op on this path.
    setBraindumpOpen(false);
    // During the wow, force the card-by-card streaming reveal regardless of env.
    await runBraindumpExtraction(prose, { wow: wowActive });
    setDockIntent({ mode: 'auto' }); // the intent was for that dump only
  }, [braindumpText, runBraindumpExtraction, wowActive]);

  // AUTO-START (2026-11-17): a brainstorm brought over from the Home's "Build
  // Your Story" is processed on arrival, without a second click. Fires once:
  // it waits for auth, and marks the seed as processed for this session, so a
  // refresh (router state survives it) cannot run the extraction again. If the
  // enqueue fails, the text is still in the open dock and Process retries it.
  useEffect(() => {
    const seed = autoRunSeedRef.current;
    if (!seed || !auth || !storyId) return;
    autoRunSeedRef.current = null;
    markSeedProcessed(storyId);
    void runBraindumpExtraction(seed, { wow: wowActive });
  }, [auth, storyId, runBraindumpExtraction, wowActive]);

  // -------- Script (PDF) drop → extraction --------

  // Drop a PDF screenplay anywhere on the board: parse its text client-side,
  // then auto-submit it through the same extract-braindump pipeline. Thin v1
  // (FIL-511): short scripts/excerpts; chunking + a screenplay-specific
  // segmentation prompt are phase 2. Scanned/image PDFs yield no text.
  const [scriptDragOver, setScriptDragOver] = useState(false);
  const scriptInputRef = useRef<HTMLInputElement | null>(null);

  const handleScriptFile = useCallback(async (file: File) => {
    if (!auth || !storyId) return;
    if (braindumpPhase === 'submitting' || braindumpPhase === 'extracting') return;
    const name = file.name.toLowerCase();
    const isPdf = file.type === 'application/pdf' || name.endsWith('.pdf');
    // Final Draft's and Fade In's own files: typed paragraphs, so nothing
    // is guessed from layout.
    const isFdx = name.endsWith('.fdx');
    const isFadeIn = name.endsWith('.fadein');
    // Fountain (.fountain): texto puro com marcação. O parser próprio
    // (lib/fountain) devolve os mesmos blocos tipados de um .fdx.
    const isFountain = name.endsWith('.fountain');
    const isNative = isFdx || isFadeIn || isFountain;
    const kind = isFdx ? 'Final Draft file' : isFadeIn ? 'Fade In file' : isFountain ? 'Fountain file' : 'PDF';
    if (!isPdf && !isNative) {
      setBraindumpPhase('error');
      setBraindumpMsg('Drop a PDF, Final Draft (.fdx), Fade In (.fadein) or Fountain (.fountain) screenplay.');
      return;
    }
    // A coworked story's screenplay IS the cowork file: a second script
    // imported here would mint its own scenes and pages next to the file's.
    const coworkFile = fdxCoworkFileFor(storyId);
    if (coworkFile) {
      setBraindumpPhase('error');
      setBraindumpMsg(`This story is coworking with ${coworkFile}, so its screenplay is kept in step with that file. Stop the cowork to import another script.`);
      return;
    }
    setBraindumpOpen(false);
    setBraindumpPhase('submitting');
    setBraindumpMsg(`Reading ${file.name}…`);
    try {
      let text: string;
      if (isNative) {
        const { fdxToBlocks, fadeInFileToBlocks, blocksToIndentedText } = await import('../../lib/screenplayExport');
        const blocks = isFountain
          ? (await import('../../lib/fountain')).fountainFileToBlocks(await file.arrayBuffer())
          : isFdx ? fdxToBlocks(await file.text()) : await fadeInFileToBlocks(await file.arrayBuffer());
        text = blocksToIndentedText(blocks);
      } else {
        const { parsePdfToText } = await import('../../lib/pdfText');
        text = await parsePdfToText(file, (p, total) =>
          setBraindumpMsg(`Reading ${file.name}… page ${p}/${total}`),
        );
      }
      const prose = text.trim();
      if (prose.length < 40) {
        setBraindumpPhase('error');
        setBraindumpMsg(isNative
          ? `That ${kind} has no script text in it.`
          : 'Could not read text from that PDF (is it a scanned image?).');
        return;
      }
      await runBraindumpExtraction(prose, { sourceFormat: 'screenplay', ...(isNative ? { layout: 'typed' as const } : {}) });
    } catch (err: any) {
      setBraindumpPhase('error');
      setBraindumpMsg(`Could not read that ${kind}: ${err?.message ?? String(err)}`);
    }
  }, [auth, storyId, braindumpPhase, runBraindumpExtraction]);

  // Window-level file drag/drop so a screenplay can be dropped anywhere on the
  // board (and so the browser doesn't navigate to the file on a stray drop).
  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const onDragOver = (e: DragEvent) => { if (hasFiles(e)) { e.preventDefault(); setScriptDragOver(true); } };
    const onDragLeave = (e: DragEvent) => { if (e.relatedTarget === null) setScriptDragOver(false); };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setScriptDragOver(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) handleScriptFile(file);
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [handleScriptFile]);

  // -------- Manual card creation --------

  // Default "Follows" — tail of the longest existing on_screen PRECEDES
  // chain. We look for events that have no outgoing PRECEDES edge (i.e.,
  // nothing follows them yet), prefer on_screen narrative_status, and
  // among those pick the one with the most predecessors so the new event
  // extends the deepest existing chain. Empty string when there are no
  // events or the heuristic finds nothing reasonable.
  const computeFollowsDefault = useCallback((): string => {
    if (!data) return '';
    const events = data.entities.filter((e) => e.type === 'event' && !e.deleted_at && e.staged !== '1');
    if (events.length === 0) return '';
    const hasOutgoing = new Set<string>();
    for (const p of data.edges.precedes) hasOutgoing.add(p.from);
    const indegree = new Map<string, number>();
    for (const p of data.edges.precedes) {
      indegree.set(p.to, (indegree.get(p.to) ?? 0) + 1);
    }
    const tails = events.filter((e) => !hasOutgoing.has(e.id));
    // Score: prefer on_screen, then by indegree (deepest chain), then by
    // most recent created_at.
    const scored = tails.map((e) => ({
      e,
      onScreen: e.narrative_status === 'on_screen' ? 1 : 0,
      indeg: indegree.get(e.id) ?? 0,
      created: e.created_at ?? '',
    }));
    scored.sort((a, b) =>
      b.onScreen - a.onScreen ||
      b.indeg - a.indeg ||
      String(b.created).localeCompare(String(a.created)),
    );
    return scored[0]?.e.id ?? '';
  }, [data]);

  const openCreateModal = useCallback((kind: CreateModalKind) => {
    setCreateKind(kind);
    setCreateName('');
    setCreateDesc('');
    setCreateError(null);
    setCreateCollision(null);
    setCreateArcKind('audience_question'); // reset default each open
    // No follows-default any more (Ben 2026-08-23): ordering comes from the
    // wall placement after create, so a prefilled predecessor would silently
    // chain the scene and skip the picker.
    setCreatePrecededBy('');
    setCreateIntoSequenceId(null);
    setNewMenuOpen(false);
  }, []);
  // A scene born INSIDE an empty sequence (Beats grid). No "follows" default:
  // an empty sequence has no neighbour to chain from, and the sequence's own
  // order already places it.
  const openCreateSceneInSequence = useCallback((seqId: string) => {
    setCreateKind('event');
    setCreateName('');
    setCreateDesc('');
    setCreateError(null);
    setCreateCollision(null);
    setCreatePrecededBy('');
    setCreateIntoSequenceId(seqId);
    setNewMenuOpen(false);
  }, []);

  const closeCreateModal = useCallback(() => {
    setCreateKind(null);
    setCreateIntoSequenceId(null);
    setCreateName('');
    setCreateDesc('');
    setCreateError(null);
    setCreateCollision(null);
    setCreatePrecededBy('');
  }, []);

  // + New → Information. A fact needs an establishing scene (the backend
  // requires it — facts are established somewhere, never free-floating), so
  // this is its own small modal: summary + scene picker. Seeds the picker with
  // the currently-expanded event when there is one.
  const [createInfoOpen, setCreateInfoOpen] = useState(false);
  const [createInfoSummary, setCreateInfoSummary] = useState('');
  const [createInfoEventId, setCreateInfoEventId] = useState('');
  const [createInfoError, setCreateInfoError] = useState<string | null>(null);
  const [createInfoSubmitting, setCreateInfoSubmitting] = useState(false);
  const openCreateInfoModal = useCallback(() => {
    setCreateInfoSummary('');
    const exp = expandedCardId
      ? data?.entities.find((e) => e.id === expandedCardId && e.type === 'event')
      : undefined;
    setCreateInfoEventId(exp?.id ?? '');
    setCreateInfoError(null);
    setCreateInfoOpen(true);
    setNewMenuOpen(false);
  }, [expandedCardId, data]);
  const onSubmitCreateInfo = useCallback(async () => {
    if (!auth || !storyId) return;
    const summary = createInfoSummary.trim();
    if (!summary) { setCreateInfoError('The fact itself is required.'); return; }
    if (!createInfoEventId) { setCreateInfoError('Pick the scene where this is established.'); return; }
    setCreateInfoSubmitting(true);
    setCreateInfoError(null);
    try {
      await createInformation(
        { projectId: storyId, eventId: createInfoEventId, summary },
        auth.token,
      );
      setCreateInfoOpen(false);
      refreshEntitiesRef.current();
    } catch (err: any) {
      setCreateInfoError(err.message ?? String(err));
    } finally {
      setCreateInfoSubmitting(false);
    }
  }, [auth, storyId, createInfoSummary, createInfoEventId]);

  // D'-8 — open / close "Create arc from N events" modal.
  const openCreateArcFromEventsModal = useCallback(() => {
    setCreateArcFromEventsName('');
    setCreateArcFromEventsDesc('');
    setCreateArcFromEventsKind('audience_question');
    setCreateArcFromEventsError(null);
    setCreateArcFromEventsOpen(true);
  }, []);
  const closeCreateArcFromEventsModal = useCallback(() => {
    setCreateArcFromEventsOpen(false);
    setCreateArcFromEventsName('');
    setCreateArcFromEventsDesc('');
    setCreateArcFromEventsError(null);
  }, []);
  const onSubmitArcFromEvents = useCallback(async () => {
    if (!auth || !storyId) return;
    const name = createArcFromEventsName.trim();
    if (!name) {
      setCreateArcFromEventsError('Name required.');
      return;
    }
    const eventIds = Array.from(selectedEventIds);
    if (eventIds.length === 0) {
      setCreateArcFromEventsError('Select at least one event first.');
      return;
    }
    setCreateArcFromEventsSubmitting(true);
    setCreateArcFromEventsError(null);
    try {
      const result = await createArcFromEvents(
        {
          projectId: storyId,
          userId: auth.userId,
          workingName: name,
          kind: createArcFromEventsKind,
          description: createArcFromEventsDesc.trim() || undefined,
          eventIds,
        },
        auth.token,
      );
      // Optimistic state: add the new Arc entity + the EVOKES edges so
      // the canvas reflects it immediately. refreshEntities still fires
      // for backfill (sub_events etc. surfaced from the entity loader).
      setData((prev) => {
        if (!prev) return prev;
        const newEvokesEdges = eventIds.map((eid) => ({
          event_id: eid,
          arc_id: result.entity.id,
          state_at_event: '',
          transition: (result.eventDetails.find((d) => d.event_id === eid)
            ?.transition ?? '') as EvokesTransition | '',
          evidence_quote: '',
        }));
        return {
          ...prev,
          entities: withEntity(prev.entities, result.entity),
          edges: {
            ...prev.edges,
            evokes: [...prev.edges.evokes, ...newEvokesEdges],
          },
        };
      });
      // Auto-position the new arc near the centroid of its events so it
      // doesn't land at (0,0).
      const centroid = (() => {
        const valid = eventIds
          .map((id) => positions[id])
          .filter((p): p is Pos => !!p);
        if (valid.length === 0) return { x: CANVAS_PAD, y: CANVAS_PAD };
        return {
          x: Math.round(valid.reduce((s, p) => s + p.x, 0) / valid.length),
          y: Math.round(
            valid.reduce((s, p) => s + p.y, 0) / valid.length +
              COLLAPSED_H +
              ROW_GAP,
          ),
        };
      })();
      setPositions((p) => ({ ...p, [result.entity.id]: centroid }));
      updateCardPosition(
        {
          userId: auth.userId,
          projectId: storyId,
          cardId: result.entity.id,
          x: centroid.x,
          y: centroid.y,
        },
        auth.token,
      ).catch((err) =>
        console.warn('[corkboard] arc-from-events position save failed:', err),
      );
      setSelectedEventIds(new Set());
      closeCreateArcFromEventsModal();
    } catch (err: any) {
      setCreateArcFromEventsError(err?.message ?? String(err));
    } finally {
      setCreateArcFromEventsSubmitting(false);
    }
  }, [
    auth,
    storyId,
    createArcFromEventsName,
    createArcFromEventsKind,
    createArcFromEventsDesc,
    selectedEventIds,
    positions,
    closeCreateArcFromEventsModal,
  ]);

  // D'-9 — accept an arc suggestion. Calls the backend which creates the
  // Arcs spawn in their own lane RIGHT of the throughline (matching the
  // auto-layout), stacked below any existing arcs so a new one never lands
  // mid-board on top of another. (Plain top-down createArc + accepted
  // suggestions; create-from-events keeps its centroid placement near the
  // selected scenes.)
  const computeNewArcPosition = useCallback((): Pos => {
    const boardW = typeof window !== 'undefined' ? window.innerWidth : 1400;
    const centerX = Math.round(boardW / 2 - EVENT_CARD_W / 2);
    const arcX = centerX + EVENT_CARD_W + COL_GAP; // one lane right of the spine
    const arcCount = (data?.entities ?? []).filter((e) => e.type === 'arc' && !e.deleted_at).length;
    return { x: arcX, y: CANVAS_PAD + arcCount * (COLLAPSED_H + ROW_GAP) };
  }, [data]);

  // Arc vertex via createArc semantics + marks the suggestion accepted.
  // Optimistic: drop the suggestion from in-memory list immediately + add
  // the new arc entity. Accepted arcs land in the ARC LANE right of the
  // throughline, stacked below existing arcs (same rule as manual create) —
  // viewport-center placement piled every accepted arc onto the same spot
  // mid-board.
  const onAcceptArcSuggestion = useCallback(
    async (suggestionId: string) => {
      if (!auth || !storyId) return;
      const sug = arcSuggestions.find((s) => s.suggestionId === suggestionId);
      if (!sug) return;
      // Optimistic — drop suggestion immediately.
      setArcSuggestions((cur) => cur.filter((s) => s.suggestionId !== suggestionId));
      const pos = computeNewArcPosition();
      try {
        const res = await acceptArcSuggestion(
          {
            projectId: storyId,
            userId: auth.userId,
            suggestionId,
            position: pos,
          },
          auth.token,
        );
        if (res.entity) {
          setData((prev) =>
            prev ? { ...prev, entities: withEntity(prev.entities, res.entity!) } : prev,
          );
          setPositions((p) => ({ ...p, [res.entity!.id]: pos }));
          setLayouts((l) => ({
            ...l,
            [res.entity!.id]: {
              cardId: res.entity!.id,
              x: pos.x,
              y: pos.y,
              updatedAt: new Date().toISOString(),
            },
          }));
        } else {
          // Already-existed case → refetch for the canonical entity.
          refreshEntitiesRef.current().catch(() => {});
        }
      } catch (err: any) {
        // Revert by re-adding the suggestion.
        setArcSuggestions((cur) =>
          cur.some((s) => s.suggestionId === suggestionId) ? cur : [sug, ...cur],
        );
        console.warn('[corkboard] accept-arc-suggestion failed:', err);
      }
    },
    [auth, storyId, arcSuggestions, computeNewArcPosition],
  );

  const onDismissArcSuggestion = useCallback(
    async (suggestionId: string) => {
      if (!auth || !storyId) return;
      const sug = arcSuggestions.find((s) => s.suggestionId === suggestionId);
      setArcSuggestions((cur) => cur.filter((s) => s.suggestionId !== suggestionId));
      try {
        await dismissArcSuggestion(
          { projectId: storyId, suggestionId },
          auth.token,
        );
      } catch (err) {
        if (sug) {
          setArcSuggestions((cur) =>
            cur.some((s) => s.suggestionId === suggestionId) ? cur : [sug, ...cur],
          );
        }
        console.warn('[corkboard] dismiss-arc-suggestion failed:', err);
      }
    },
    [auth, storyId, arcSuggestions],
  );

  // Placement Control v1b — the strip's two answers. Optimistic-remove-then-
  // revert, same shape as the arc-suggestion pair above.
  //
  // 'merge': the staged card folds into its target server-side (edges, anchors,
  // provenance move; its title becomes an alias; it lands in the trash with
  // merge provenance). The refetch reconciles the board.
  //
  // 'keep': keep both — the card un-stages CLEAN onto the board and negative
  // memory (not_same_as) is written on both cards so the pair never re-asks.
  // We flip the staged flag locally so the card appears instantly, then let
  // the refetch confirm.
  const onAnswerStaged = useCallback(
    async (cardId: string, answer: 'merge' | 'keep' | 'convert' | 'replace') => {
      if (!auth || !storyId) return;
      const row = stagedQuestions.find((q) => q.cardId === cardId);
      setStagedQuestions((cur) => cur.filter((q) => q.cardId !== cardId));
      markAnswering(cardId);
      // Altitude rows hold the card staged like any other question: 'keep'
      // un-stages it in place (the ordinary keep path), 'convert' re-mints it
      // at the other altitude (new vertex, un-staged; the refetch swaps it
      // in, the old one lands in the trash).
      // A character row is a question ABOUT a live card: nothing is staged,
      // nothing needs a slot. The refetch below shows the answer.
      if (answer === 'keep' && row?.kind !== 'character' && row?.kind !== 'story') {
        setData((prev) =>
          prev
            ? {
                ...prev,
                entities: prev.entities.map((e) =>
                  e.id === cardId ? { ...e, staged: undefined } : e,
                ),
              }
            : prev,
        );
        // Staged cards never got an auto-layout slot (autoPositions covers the
        // canvas lens only), so the initial positions pass parked them at 0,0.
        // Drop the kept card beside the card it was compared against — the
        // writer's eye is already there.
        setPositions((p) => {
          const cur = p[cardId];
          if (cur && (cur.x !== 0 || cur.y !== 0)) return p;
          const anchor = row?.target_vid ? p[row.target_vid] : undefined;
          const pos = anchor
            ? { x: anchor.x + 340, y: anchor.y + 48 }
            : { x: 260, y: 220 };
          return { ...p, [cardId]: pos };
        });
      }
      try {
        const res = await answerStagedQuestion(
          { projectId: storyId, userId: auth.userId, cardId, answer },
          auth.token,
        );
        // Cowork .fdx: an answer that moves the card (merge into the target,
        // re-mint at the other altitude) must carry the file's scene records
        // with it, or the next sync sees a dead card and re-sends the scene
        // to the AI. No-op when the card holds no .fdx scene.
        if (res.merge?.targetId) remapFdxSyncCard(cardId, res.merge.targetId);
        if (answer === 'convert' && res.convert?.toId) {
          remapFdxSyncCard([cardId, ...(res.convert.mergedMembers ?? [])], res.convert.toId);
        }
        if (answer === 'convert' && res.convert) {
          const c = res.convert;
          const entName = (id: string) => {
            const e = (dataRef.current?.entities ?? []).find((x) => x.id === id);
            return e ? String(e.working_title ?? e.working_name ?? id) : id;
          };
          // A held card had no layout slot: give the converted card a spot so
          // the refetch doesn't park it at 0,0 (same default as 'keep').
          setPositions((p) => {
            const cur = p[cardId];
            const pos = cur && (cur.x !== 0 || cur.y !== 0) ? cur : { x: 260, y: 220 };
            return p[c.toId] ? p : { ...p, [c.toId]: pos };
          });
          const r = c.retracted ?? { ordering: 0, containment: 0, involves: 0, occursIn: 0, other: 0 };
          const dropped = r.ordering + r.containment + r.involves + r.occursIn + r.other;
          const merged = c.mergedMembers?.length ?? 0;
          const orphans = c.orphanedMembers?.length ?? 0;
          const word = c.toLabel === 'Sequence' ? 'section' : 'scene';
          setLinkNotice(
            // A FOLD means the card at the other altitude was already on the
            // board (extraction can mint the same beat twice, once per
            // altitude), so nothing new was created and saying "is now a
            // scene" would misdescribe it.
            (c.folded
              ? `Kept the ${word} already on the board; the duplicate ${c.fromLabel === 'Sequence' ? 'section' : 'scene'} is in the trash.`
              : `“${entName(cardId)}” is now a ${word}.`)
            + (merged ? ` ${merged} scene${merged === 1 ? '' : 's'} merged into it.` : '')
            + (dropped ? ` ${dropped} link${dropped === 1 ? '' : 's'} retracted.` : '')
            + (orphans ? ` ${orphans} scene${orphans === 1 ? '' : 's'} left without a section.` : ''),
          );
        }
        if (answer === 'keep' && res.heldForPlacement) {
          // THE FLIP: keep settled the ALTITUDE, not the position. Nothing
          // on the board anchors this section, so the server kept it held
          // and its row returns as a placement ask. Refetch so the strip
          // shows that instead of optimistically dropping the row.
          refreshStagedQuestionsRef.current();
          setLinkNotice('Kept as a sequence. Nothing on the board anchors it yet, so place it when you’re ready.');
        }
        if (boardIsAutoManaged()) relayoutFirstDumpRef.current = true; else relayoutSpineRef.current = true;
        refreshEntitiesRef.current().catch(() => {}).finally(() => clearAnswering(cardId));
      } catch (err) {
        clearAnswering(cardId);
        // REFETCH THE TRUTH, never guess (2026-08-31). This catch used to
        // blindly revert: re-add the row and re-stage the card locally. But a
        // request can FAIL CLIENT-SIDE while succeeding on the server (a
        // sleep, a dropped connection) — then the revert resurrects an
        // already-answered row AND locally re-flags a card the server just
        // unstaged, which the master lens then HIDES. Observed live: a kept
        // sequence vanished from the board while its undead row 409'd
        // ('question already answered') on every retry, and each 409 ran this
        // same wrong revert again. The server knows what happened; ask it.
        refreshStagedQuestionsRef.current();
        refreshEntitiesRef.current().catch(() => {});
        const why = String((err as any)?.message ?? err ?? '').trim();
        setLinkNotice(
          `Couldn't ${answer === 'merge' ? 'merge' : answer === 'convert' ? 'convert' : answer === 'replace' ? 'update' : 'keep'} that card${why ? `: ${why}` : '. Please try again.'}`,
        );
        console.warn('[corkboard] answer-staged-question failed:', err);
      }
    },
    [auth, storyId, stagedQuestions, markAnswering, clearAnswering],
  );

  // Placement Control v1c, the spine drop lands. Optimistic like the answer
  // pair above: the question leaves the strip, a placed card joins the board
  // beside its target (staged cards never got an auto-layout slot), a merged
  // one stays gone until the refetch confirms the fold. The toast names the
  // one link a between-drop replaced; displacement is always shown.
  const onPlaceStagedDrop = useCallback(
    async (pick: GridPick) => {
      const cardId = placingStaged?.cardId;
      setPlacingStaged(null);
      if (!auth || !storyId || !cardId) return;
      setStagedSpotlight(null);
      // FIL-641: a PARKED card placed from the sandbox takes the slot through
      // place-parked-card (state drops, the same edges are written).
      const parkedEnt = (dataRef.current?.entities ?? []).find((e) => e.id === cardId && e.state === 'parked');
      if (parkedEnt && pick.action !== 'merge') {
        const title = String(parkedEnt.working_title ?? parkedEnt.working_name ?? cardId);
        setData((prev) => prev ? { ...prev, entities: prev.entities.map((e) => (e.id === cardId ? { ...e, state: undefined } : e)) } : prev);
        setPositions((p) => { const anchor = p[pick.targetId]; return { ...p, [cardId]: anchor ? { x: anchor.x + 340, y: anchor.y + 48 } : { x: 260, y: 220 } }; });
        try {
          const res = await placeParkedCard({ projectId: storyId, userId: auth.userId, cardId, placement: { targetId: pick.targetId, ...(pick.position ? { position: pick.position } : {}), ...(pick.containment ? { containment: pick.containment } : {}), ...(pick.nextId ? { nextId: pick.nextId } : {}) } }, auth.token);
          setLinkNotice(res.retracted ? `Placed “${title}” ${pick.targetTitle}, replacing one link.` : `Placed “${title}” ${pick.targetTitle}.`);
          if (boardIsAutoManaged()) relayoutFirstDumpRef.current = true; else relayoutSpineRef.current = true;
          refreshEntitiesRef.current().catch(() => {});
        } catch (err) {
          refreshEntitiesRef.current().catch(() => {});
          setLinkError('Placing the card failed; it stays on the sandbox board.');
          console.warn('[corkboard] place-parked-card failed:', err);
        }
        return;
      }
      const row = stagedQuestions.find((q) => q.cardId === cardId);
      const entName = (id: string) => {
        const e = (dataRef.current?.entities ?? []).find((x) => x.id === id);
        return e ? String(e.working_title ?? e.working_name ?? id) : id;
      };
      const cardTitle = entName(cardId);
      setStagedQuestions((cur) => cur.filter((q) => q.cardId !== cardId));
      // Same in-flight guard as onAnswerStaged: a MERGE drop resolves the card
      // server-side, so its staged flag can't be cleared locally and the
      // strip's defensive union would otherwise synthesize a phantom row.
      markAnswering(cardId);
      if (pick.action !== 'merge') {
        setData((prev) =>
          prev
            ? {
                ...prev,
                entities: prev.entities.map((e) =>
                  e.id === cardId ? { ...e, staged: undefined } : e,
                ),
              }
            : prev,
        );
        setPositions((p) => {
          const cur = p[cardId];
          if (cur && (cur.x !== 0 || cur.y !== 0)) return p;
          const anchor = p[pick.targetId];
          return { ...p, [cardId]: anchor ? { x: anchor.x + 340, y: anchor.y + 48 } : { x: 260, y: 220 } };
        });
      }
      try {
        const res = await placeStagedCard(
          {
            projectId: storyId, userId: auth.userId, cardId,
            placement: {
              targetId: pick.targetId,
              ...(pick.position ? { position: pick.position } : {}),
              ...(pick.containment ? { containment: pick.containment } : {}),
              ...(pick.nextId ? { nextId: pick.nextId } : {}),
              ...(pick.action ? { action: pick.action } : {}),
            },
          },
          auth.token,
        );
        // Cowork .fdx: a drop ON a card folds it — the file's scene records
        // follow the survivor (see onAnswerStaged).
        if (pick.action === 'merge') remapFdxSyncCard(cardId, res.merge?.targetId ?? pick.targetId);
        setLinkNotice(
          pick.action === 'merge'
            ? `Merged “${cardTitle}” into “${entName(pick.targetId)}”.`
            : res.retracted
              ? `Placed “${cardTitle}” ${pick.targetTitle}. Replaced the “${entName(res.retracted.from)}” → “${entName(res.retracted.to)}” link.`
              : `Placed “${cardTitle}” ${pick.targetTitle}.`,
        );
        if (boardIsAutoManaged()) relayoutFirstDumpRef.current = true; else relayoutSpineRef.current = true;
        refreshEntitiesRef.current().catch(() => {}).finally(() => clearAnswering(cardId));
      } catch (err) {
        clearAnswering(cardId);
        // Refetch the truth, never guess — same rule as onAnswerStaged's
        // catch (2026-08-31): a client-side failure can mask a server-side
        // success, and a blind revert then resurrects the row and locally
        // hides the placed card behind a stale staged flag.
        refreshStagedQuestionsRef.current();
        refreshEntitiesRef.current().catch(() => {});
        setLinkError('Placing the card failed. If it left the strip, it landed; otherwise it stays there.');
        console.warn('[corkboard] place-staged-card failed:', err);
      }
    },
    [auth, storyId, placingStaged, stagedQuestions, markAnswering, clearAnswering],
  );

  // Order ask, the "keep it where it sits" answer (Ben 2026-09-02): the live
  // member scene renders at a definite slot in its section (wallEventOrder
  // puts unordered members at the end of the run), so confirming writes the
  // chain edge that slot implies - chain after the member shown above it, or
  // before the first when it happens to render first. Same lane as a morph
  // tap: place-staged-card, so the row settles and supersession rules hold.
  const onConfirmSlot = useCallback(
    async (cardId: string) => {
      if (!auth || !storyId) return;
      const d = dataRef.current;
      const entById = new Map((d?.entities ?? []).map((e) => [e.id, e]));
      const aliveIn = (id: string) => { const e = entById.get(id); return !!e && !e.deleted_at; };
      const contains = (d?.edges?.contains ?? []).filter((c) => aliveIn(c.from) && aliveIn(c.to));
      const parent = contains.find((c) => c.to === cardId && entById.get(c.from)?.type === 'sequence')?.from;
      if (!parent) return;
      const memberSet = new Set(contains.filter((c) => c.from === parent).map((c) => c.to));
      const group = wallEventOrder.filter((id) => memberSet.has(id));
      const idx = group.indexOf(cardId);
      const pick = idx > 0
        ? { targetId: group[idx - 1] }
        : group.length > 1
          ? { targetId: group[1], position: 'before' as const }
          : null;
      if (!pick) return;
      const entName = (id: string) => {
        const e = entById.get(id);
        return e ? String(e.working_title ?? e.working_name ?? id) : id;
      };
      setStagedSpotlight(null);
      setStagedQuestions((cur) => cur.filter((q) => q.cardId !== cardId));
      markAnswering(cardId);
      try {
        await placeStagedCard(
          { projectId: storyId, userId: auth.userId, cardId, placement: pick },
          auth.token,
        );
        setLinkNotice(`Kept “${entName(cardId)}” where it sits in “${entName(parent)}”.`);
        refreshEntitiesRef.current().catch(() => {}).finally(() => clearAnswering(cardId));
      } catch (err) {
        clearAnswering(cardId);
        // Refetch the truth, never guess (same rule as the other answer paths).
        refreshStagedQuestionsRef.current();
        refreshEntitiesRef.current().catch(() => {});
        setLinkError('Confirming the spot failed. If the row is gone, it landed; otherwise it stays there.');
        console.warn('[corkboard] confirm-slot failed:', err);
      }
    },
    [auth, storyId, wallEventOrder, markAnswering, clearAnswering],
  );

  // New → Sequence: create (optionally with the picked scenes as members).
  const onCreateWrapSequence = useCallback(async (withMembers: boolean) => {
    if (!auth || !storyId || !wrapSeq) return;
    const name = wrapSeq.name.trim();
    if (!name) { setLinkError('Give the sequence a name first.'); return; }
    const members = withMembers ? [...wrapSeq.selected] : [];
    setWrapSeq((w) => (w ? { ...w, busy: true } : w));
    try {
      const res = await createSequence(
        { projectId: storyId, userId: auth.userId, workingName: name, memberEventIds: members.length ? members : undefined },
        auth.token,
      );
      if ('exists' in res) {
        setLinkError(`A sequence called “${name}” already exists.`);
        setWrapSeq((w) => (w ? { ...w, busy: false } : w));
        return;
      }
      const ent = res.entity;
      // Optimistic: the card + its CONTAINS edges on this frame.
      setData((prev) => prev ? {
        ...prev,
        entities: withEntity(prev.entities, ent),
        edges: { ...prev.edges, contains: [...(prev.edges.contains ?? []), ...members.map((m) => ({ from: ent.id, to: m }))] },
      } : prev);
      setWrapSeq(null);
      if (members.length) {
        noticeWithUndo(
          `Sequence “${name}” created around ${members.length} scene${members.length === 1 ? '' : 's'}.`,
          `“${name}” removed; scenes ungrouped`,
          () => { deleteCardRef.current(ent.id).catch(() => {}); },
          () => { restoreCardRef.current(ent.id).catch(() => {}); },
        );
        if (boardIsAutoManaged()) relayoutFirstDumpRef.current = true; else relayoutSpineRef.current = true;
        refreshEntitiesRef.current().catch(() => {});
      } else {
        // An EMPTY sequence has no members to place it by: ask where it goes,
        // on the same wall, the way the braindump dock does (tap a seam).
        setPlacingStaged({ cardId: ent.id, fresh: true });
        setLinkNotice(`“${name}” created. Tap where it goes in the story.`);
      }
    } catch (err) {
      console.warn('[corkboard] create-sequence failed:', err);
      setLinkError('Creating the sequence failed.');
      setWrapSeq((w) => (w ? { ...w, busy: false } : w));
    }
  }, [auth, storyId, wrapSeq, boardIsAutoManaged, noticeWithUndo]);

  // Place new card near the viewport center, expressed in canvas coords.
  // Cheap heuristic — writer can drag if it's not where they want it.
  const computeNewCardPosition = useCallback((): Pos => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: CANVAS_PAD, y: CANVAS_PAD };
    const z = zoomRef.current || 1;
    const vx = (window.innerWidth / 2 - rect.left) / z;
    const vy = (window.innerHeight / 2 - rect.top) / z;
    return {
      x: Math.max(CANVAS_PAD, Math.round(vx - COLLAPSED_W / 2)),
      y: Math.max(CANVAS_PAD, Math.round(vy - COLLAPSED_H / 2)),
    };
  }, []);

  const onSubmitCreate = useCallback(async () => {
    if (!auth || !storyId || !createKind) return;
    const name = createName.trim();
    if (!name) {
      setCreateError('Name required.');
      return;
    }
    setCreateError(null);

    // Pre-flight slug check against in-memory entities (alive + deleted —
    // both surface from list-project-entities). Avoids a round-trip for the
    // common "writer typed an existing name" case + prevents creating a stray
    // manual-source Braindump vertex on the server. Deleted-match routes to
    // "Restore?" via the modal (§9).
    const prefix =
      createKind === 'character' ? 'char'
        : createKind === 'event' ? 'evt'
        : createKind === 'arc' ? 'arc'
        : 'loc';
    const expectedId = `${prefix}_${slugForCard(name)}_${slugForCard(storyId)}`;
    const existing = data?.entities.find((e) => e.id === expectedId);
    if (existing) {
      setCreateCollision({
        cardId: existing.id,
        name: existing.working_name ?? existing.working_title ?? name,
        deleted: !!existing.deleted_at,
      });
      return;
    }

    setCreateSubmitting(true);
    try {
      const pos = createKind === 'arc' ? computeNewArcPosition() : computeNewCardPosition();
      let newEntity: ProjectEntity;
      if (createKind === 'arc') {
        // D'-1 — top-down arc creation via createArc (separate from createCard).
        const result = await createArc(
          {
            projectId: storyId,
            userId: auth.userId,
            workingName: name,
            kind: createArcKind,
            description: createDesc.trim() || undefined,
            position: pos,
          },
          auth.token,
        );
        if ('exists' in result) {
          setCreateCollision({ cardId: result.cardId, name, deleted: result.deleted });
          return;
        }
        newEntity = result.entity;
      } else {
        const result = await createCard(
          {
            kind: createKind,
            projectId: storyId,
            userId: auth.userId,
            workingName: name,
            description: createDesc.trim() || undefined,
            position: pos,
            precededByEventId:
              createKind === 'event' && createPrecededBy
                ? createPrecededBy
                : undefined,
          },
          auth.token,
        );
        if ('exists' in result) {
          setCreateCollision({ cardId: result.cardId, name, deleted: result.deleted });
          return;
        }
        newEntity = result.entity;
        // Optimistic PRECEDES edge: surface the new edge in data.edges so
        // the throughline UI and slice see it immediately.
        if (
          createKind === 'event' &&
          createPrecededBy &&
          result.precedesEdgeWritten
        ) {
          setData((prev) =>
            prev
              ? {
                  ...prev,
                  edges: {
                    ...prev.edges,
                    precedes: [
                      ...prev.edges.precedes,
                      { from: createPrecededBy, to: newEntity.id },
                    ],
                  },
                }
              : prev,
          );
        }
        // Born inside an empty sequence (Beats grid): nest it. Optimistic
        // CONTAINS so the wall's region picks it up on this frame.
        if (createKind === 'event' && createIntoSequenceId) {
          const seqId = createIntoSequenceId;
          const evtId = newEntity.id;
          setData((prev) =>
            prev
              ? { ...prev, edges: { ...prev.edges, contains: [...(prev.edges.contains ?? []), { from: seqId, to: evtId }] } }
              : prev,
          );
          tagSequenceContains({ projectId: storyId, sequenceId: seqId, eventId: evtId }, auth.token)
            .catch((e) => { console.warn('[corkboard] nest-in-sequence failed:', e); refreshEntitiesRef.current(); });
        }
        // Fire full extraction over the description: enriches the focal
        // card's fields AND creates any other entities the writer mentioned
        // (other characters, locations, edges). Backend dedups by hash so
        // re-firing on the same description is a cheap no-op. Only runs
        // for Character/Event/Location (Arc is handled in the other branch).
        kickExtractionRef.current(newEntity.id, createDesc.trim());
      }
      setData((prev) =>
        prev ? { ...prev, entities: withEntity(prev.entities, newEntity) } : prev,
      );
      setPositions((p) => ({ ...p, [newEntity.id]: pos }));
      setLayouts((l) => ({
        ...l,
        [newEntity.id]: {
          cardId: newEntity.id,
          x: pos.x,
          y: pos.y,
          updatedAt: new Date().toISOString(),
        },
      }));
      if (createKind === 'event' && !createIntoSequenceId && !createPrecededBy) {
        // New Scene places on the WALL, like the empty-sequence flow (Ben
        // 2026-08-23): the board morphs into the picker and the writer taps
        // the seam where the scene goes — no dropdown.
        closeCreateModal();
        setPlacingStaged({ cardId: newEntity.id, fresh: true });
        setLinkNotice(`“${String(newEntity.working_title ?? newEntity.working_name ?? name)}” created. Tap where it goes in the story.`);
        return;
      }
      setExpandedCardId(newEntity.id);
      closeCreateModal();
    } catch (err: any) {
      setCreateError(err?.message ?? String(err));
    } finally {
      setCreateSubmitting(false);
    }
  }, [
    auth,
    storyId,
    createKind,
    createArcKind,
    createName,
    createDesc,
    createPrecededBy,
    createIntoSequenceId,
    data,
    computeNewCardPosition,
    computeNewArcPosition,
    closeCreateModal,
  ]);

  const onOpenCollision = useCallback(async () => {
    if (!createCollision || !auth || !storyId) return;
    if (createCollision.deleted) {
      // Restore the soft-deleted vertex before opening it. Dispatch by the
      // createKind currently in the modal — arc collisions route to
      // restoreArc; card collisions to restoreCard.
      try {
        if (createKind === 'arc') {
          await restoreArc({ arcId: createCollision.cardId, projectId: storyId }, auth.token);
        } else {
          await restoreCard({ cardId: createCollision.cardId, projectId: storyId }, auth.token);
        }
        setData((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            entities: prev.entities.map((e) =>
              e.id === createCollision.cardId ? { ...e, deleted_at: undefined } : e,
            ),
          };
        });
        refreshEntities();
      } catch (err: any) {
        setCreateError(err?.message ?? String(err));
        return;
      }
    }
    setExpandedCardId(createCollision.cardId);
    closeCreateModal();
  }, [createCollision, createKind, auth, storyId, refreshEntities, closeCreateModal]);

  // -------- Soft delete + restore (§9) --------

  const onDeleteCard = useCallback(
    async (cardId: string) => {
      if (!auth || !storyId) return;
      const nowIso = new Date().toISOString();
      // D'-5 — dispatch by entity type. Arcs route to deleteArc; cards route
      // to deleteCard. The backend handlers are distinct because Arc isn't in
      // ALLOWED_KINDS for delete-card.
      const entity = data?.entities.find((e) => e.id === cardId);
      const isArc = entity?.type === 'arc';
      // Optimistic stamp + close any UI surface tied to the card.
      setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          entities: prev.entities.map((e) =>
            e.id === cardId ? { ...e, deleted_at: nowIso } : e,
          ),
        };
      });
      setExpandedCardId((cur) => (cur === cardId ? null : cur));
      setPeerForCardId((cur) => (cur === cardId ? null : cur));
      setSheetCardId((cur) => (cur === cardId ? null : cur));
      try {
        if (isArc) {
          await deleteArc({ arcId: cardId, projectId: storyId }, auth.token);
        } else {
          await deleteCard({ cardId, projectId: storyId }, auth.token);
        }
        const label = String(entity?.working_title ?? entity?.working_name ?? '').trim();
        noticeWithUndo(
          label ? `“${label.slice(0, 40)}” moved to trash` : 'Moved to trash',
          'Restored from trash',
          () => { restoreCardRef.current(cardId).catch(() => {}); },
          () => { deleteCardRef.current(cardId).catch(() => {}); },
        );
      } catch (err) {
        console.warn('[corkboard] delete failed, reverting:', err);
        setData((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            entities: prev.entities.map((e) =>
              e.id === cardId ? { ...e, deleted_at: undefined } : e,
            ),
          };
        });
      }
    },
    [auth, storyId, data, noticeWithUndo],
  );
  deleteCardRef.current = onDeleteCard;

  const onRenameCard = useCallback(
    async (cardId: string, newName: string) => {
      if (!auth || !storyId) throw new Error('Not authenticated');
      const trimmed = newName.trim();
      if (!trimmed) throw new Error('Name required');

      // Optimistic update — apply locally before the backend round-trip so
      // the EditableName exits edit mode immediately.
      const previous = data?.entities.find((e) => e.id === cardId);
      const isArc = previous?.type === 'arc';
      const prevName = previous?.working_name ?? previous?.working_title ?? '';
      setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          entities: prev.entities.map((e) => {
            if (e.id !== cardId) return e;
            const next = { ...e, working_name: trimmed };
            if (e.working_title !== undefined) next.working_title = trimmed;
            return next;
          }),
        };
      });

      try {
        if (isArc) {
          // D'-1 — arc rename routes through update-arc (backend's
          // update-card-name only handles Character/Event/Location).
          const result = await updateArc(
            { arcId: cardId, projectId: storyId, workingName: trimmed },
            auth.token,
          );
          if (result.aliases) {
            setData((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                entities: prev.entities.map((e) =>
                  e.id === cardId ? { ...e, aliases: result.aliases } : e,
                ),
              };
            });
          }
        } else {
          const result = await updateCardName(
            { cardId, projectId: storyId, workingName: trimmed },
            auth.token,
          );
          // Backend echoes the canonical aliases array — patch it onto the
          // local entity so future renames carry forward the full history.
          setData((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              entities: prev.entities.map((e) =>
                e.id === cardId ? { ...e, aliases: result.aliases } : e,
              ),
            };
          });
          // If Relationship vertices were updated to reflect the new name in
          // their character_a/character_b strings, refresh entities so the
          // Relationship cards re-render with the new endpoint name.
          if (result.relationshipsAffected > 0) {
            refreshEntities();
          }
        }
      } catch (err) {
        // FIL-518 stage 3: a failed rename push ENQUEUES instead of
        // reverting — the optimistic value stays, the session retries in
        // the background (persisted across reload), and the belt reverts
        // visibly if it never lands.
        storySessionRef.current?.queueEdit({ cardId, field: 'working_name', value: trimmed });
        console.warn('[corkboard] rename push failed; queued for retry', err);
      }
    },
    [auth, storyId, data, refreshEntities],
  );

  // Kick the background extraction LLM pass for a card whose description
  // was just (re)written. Triggers the full extraction pipeline — the
  // focal vertex gets its enrichment fields populated AND any other
  // entities the writer mentioned (other characters, locations, edges)
  // are created via the resolver. Backend gates type + length + dedup, so
  // we just need a length precheck here to avoid wasting an SQS round-trip
  // on bare creates. Don't read from `data` — freshly-created cards may
  // not be in state yet when this fires from onSubmitCreate.
  const kickExtraction = useCallback(
    (cardId: string, description: string) => {
      if (!auth || !storyId) return;
      if (description.trim().length < 40) return;
      enqueueCardExtraction(
        { cardId, projectId: storyId, userId: auth.userId },
        auth.token,
      ).catch((err) => {
        console.warn('[corkboard] extraction enqueue failed:', err);
      });
      // Fallback polls in case the card_extracted WS event drops. Each
      // refetches list-project-entities. Extraction usually lands at 8-20s
      // (LLM + Neptune writes), so the polls give us coverage both sides.
      window.setTimeout(() => {
        refreshEntitiesRef.current().catch(() => {});
      }, 15000);
      window.setTimeout(() => {
        refreshEntitiesRef.current().catch(() => {});
      }, 35000);
      console.info('[corkboard] extraction kicked for', cardId);
    },
    [auth, storyId],
  );
  useEffect(() => {
    kickExtractionRef.current = kickExtraction;
  }, [kickExtraction]);

  // D'-5b — update a card's description (or Event's summary). Optimistic
  // update with revert on error. Mirrors onRenameCard's contract: throws so
  // the EditableDescription can revert its draft locally.
  const onUpdateDescription = useCallback(
    async (cardId: string, newDescription: string) => {
      if (!auth || !storyId) throw new Error('Not authenticated');
      const previous = data?.entities.find((e) => e.id === cardId);
      const prevDesc = previous?.description ?? '';
      const prevSummary = previous?.summary ?? '';
      const isEvent = previous?.type === 'event';
      // Optimistic: write the new value to both description + summary (for
      // events) so the card body re-renders immediately.
      setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          entities: prev.entities.map((e) => {
            if (e.id !== cardId) return e;
            const next = { ...e, description: newDescription };
            if (isEvent) next.summary = newDescription;
            return next;
          }),
        };
      });
      try {
        await updateCardDescription(
          { cardId, projectId: storyId, description: newDescription },
          auth.token,
        );
        // Description committed — kick full extraction (focal enrichment +
        // any newly-mentioned entities + edges). Backend dedups by hash so
        // re-saves of the same content cost nothing.
        kickExtraction(cardId, newDescription);
      } catch (err) {
        // FIL-518 stage 3: a failed description push ENQUEUES instead of
        // reverting — optimistic value stays, session retries (persisted),
        // the extraction kick rides the eventual push, belt reverts visibly
        // if it never lands.
        storySessionRef.current?.queueEdit(
          { cardId, field: 'description', value: newDescription },
          { onPushed: () => kickExtraction(cardId, newDescription) },
        );
        console.warn('[corkboard] description push failed; queued for retry', err);
      }
    },
    [auth, storyId, data, kickExtraction],
  );

  const onChangeNarrativeStatus = useCallback(
    async (cardId: string, next: NarrativeStatus) => {
      if (!auth || !storyId) return;
      const prev = data?.entities.find((e) => e.id === cardId)?.narrative_status;
      if (prev === next) return;
      // Optimistic update.
      setData((p) => {
        if (!p) return p;
        return {
          ...p,
          entities: p.entities.map((e) =>
            e.id === cardId ? { ...e, narrative_status: next } : e,
          ),
        };
      });
      try {
        await updateCardNarrativeStatus(
          { cardId, projectId: storyId, narrativeStatus: next },
          auth.token,
        );
      } catch (err) {
        // D'-10 — backend returned 409 with violations. Revert the
        // optimistic state and open the supersession modal so the writer
        // can choose how to resolve each Q7-violating EVOKES edge before
        // the flip commits.
        if (err instanceof SupersessionRequiredError) {
          setData((p) => {
            if (!p) return p;
            return {
              ...p,
              entities: p.entities.map((e) =>
                e.id === cardId ? { ...e, narrative_status: prev } : e,
              ),
            };
          });
          setSupersession(err.payload);
          return;
        }
        console.warn('[corkboard] narrative_status update failed, reverting:', err);
        setData((p) => {
          if (!p) return p;
          return {
            ...p,
            entities: p.entities.map((e) =>
              e.id === cardId ? { ...e, narrative_status: prev } : e,
            ),
          };
        });
      }
    },
    [auth, storyId, data],
  );

  // D'-10 — supersession modal state. Set when updateCardNarrativeStatus
  // throws SupersessionRequiredError. Cleared by the modal (cancel or
  // after successful resolveNarrativeStatusFlip).
  const [supersession, setSupersession] = useState<SupersessionRequiredResponse | null>(null);
  const onResolveSupersession = useCallback(
    async (resolutions: Array<{ arcId: string; action: 'demote' | 'remove' }>) => {
      if (!auth || !storyId || !supersession) return;
      const { cardId, narrativeStatus } = supersession;
      // Optimistic: apply the resolutions to local edge state + flip the
      // event's narrative_status. Revert all on error.
      const beforeEdges = data?.edges.evokes ?? [];
      const removeArcIds = new Set(
        resolutions.filter((r) => r.action === 'remove').map((r) => r.arcId),
      );
      const demoteArcIds = new Set(
        resolutions.filter((r) => r.action === 'demote').map((r) => r.arcId),
      );
      setData((p) => {
        if (!p) return p;
        return {
          ...p,
          entities: p.entities.map((e) =>
            e.id === cardId ? { ...e, narrative_status: narrativeStatus } : e,
          ),
          edges: {
            ...p.edges,
            evokes: p.edges.evokes
              .filter((ev) => !(ev.event_id === cardId && removeArcIds.has(ev.arc_id)))
              .map((ev) =>
                ev.event_id === cardId && demoteArcIds.has(ev.arc_id)
                  ? { ...ev, transition: 'touches' as EvokesTransition }
                  : ev,
              ),
          },
        };
      });
      try {
        await resolveNarrativeStatusFlip(
          {
            cardId,
            projectId: storyId,
            narrativeStatus,
            resolutions,
          },
          auth.token,
        );
        setSupersession(null);
      } catch (err: any) {
        // Revert.
        setData((p) => {
          if (!p) return p;
          const prev = supersession.violations.length > 0 ? 'on_screen' : narrativeStatus;
          return {
            ...p,
            entities: p.entities.map((e) =>
              e.id === cardId ? { ...e, narrative_status: prev } : e,
            ),
            edges: { ...p.edges, evokes: beforeEdges },
          };
        });
        console.warn('[corkboard] resolve-narrative-status-flip failed:', err);
        alert(err?.message ?? 'Resolution failed — try again');
      }
    },
    [auth, storyId, supersession, data],
  );

  const onRestoreCard = useCallback(
    async (cardId: string) => {
      if (!auth || !storyId) return;
      const entity = data?.entities.find((e) => e.id === cardId);
      const prevDeletedAt = entity?.deleted_at;
      const isArc = entity?.type === 'arc';
      // Optimistic clear.
      setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          entities: prev.entities.map((e) =>
            e.id === cardId ? { ...e, deleted_at: undefined } : e,
          ),
        };
      });
      try {
        if (isArc) {
          await restoreArc({ arcId: cardId, projectId: storyId }, auth.token);
        } else {
          await restoreCard({ cardId, projectId: storyId }, auth.token);
        }
        // Refetch so edges to/from the restored card resurface (project-reads
        // filters edges by alive endpoints; we need to re-pull now that the
        // endpoint is alive again).
        refreshEntities();
      } catch (err) {
        console.warn('[corkboard] restore failed, reverting:', err);
        setData((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            entities: prev.entities.map((e) =>
              e.id === cardId ? { ...e, deleted_at: prevDeletedAt } : e,
            ),
          };
        });
      }
    },
    [auth, storyId, data, refreshEntities],
  );
  restoreCardRef.current = onRestoreCard;

  // -------- WS subscription for braindump_complete events --------
  //
  // Stale-closure-safe: stash the latest refreshEntities + auth in refs so the
  // WS handler always calls the current version without forcing the effect to
  // re-run on auth token rotation. Prior bug: WS effect depended on
  // `refreshEntities` identity, which changed whenever auth changed (inside
  // refreshEntities a token rotate calls setAuth). Result: WS reconnected
  // mid-stream and braindump_complete events arriving during the reconnect
  // gap were silently lost.
  const refreshEntitiesRef = useRef(refreshEntities);
  useEffect(() => { refreshEntitiesRef.current = refreshEntities; }, [refreshEntities]);

  // kickExtraction is declared further down — use a ref so callers above
  // (onSubmitCreate) can dispatch through the always-current instance
  // without participating in their memoization deps. Default is a no-op
  // until the real kickExtraction is assigned.
  const kickExtractionRef = useRef<(cardId: string, description: string) => void>(
    () => {},
  );
  const userIdForWs = auth?.userId ?? null;
  const storySessionRef = useRef<StorySessionHandle | null>(null);
  // Cross-view extraction pulse (script-side syncs/extractions): while the
  // stamp is live the board's cards shimmer exactly like a board-initiated
  // run. Expiry re-render is scheduled below; braindump_complete clears early.
  const [scriptPulseUntil, setScriptPulseUntil] = useState(0);
  const scriptExtractionActive = scriptPulseUntil > Date.now();
  useEffect(() => {
    if (scriptPulseUntil <= Date.now()) return;
    const t = window.setTimeout(() => setScriptPulseUntil((v) => (v <= Date.now() ? 0 : v - 1)), scriptPulseUntil - Date.now() + 150);
    return () => window.clearTimeout(t);
  }, [scriptPulseUntil]);

  useEffect(() => {
    if (!userIdForWs || !storyId) return;

    // FIL-518 stage 3 — the story SESSION owns the WebSocket now (it
    // survives board↔script switches, applies graph_delta to the local
    // copy + shelf even while this view is unmounted, and runs the writer-
    // edit queue). This view subscribes for its own concerns: meter,
    // done-split, streamed cards, refetch nudges.
    const session = acquireStorySession(
      storyId,
      auth ? { userId: userIdForWs, token: auth.token } : null,
    );
    storySessionRef.current = session;
    setScriptPulseUntil(session.extractionPulseUntil());
    const offPulse = session.onExtractionPulse(() => setScriptPulseUntil(session.extractionPulseUntil()));

    let cancelled = false;
    const offMessage = session.onMessage((msg: any) => {
      if (cancelled) return;

      // LIVENESS (windowed meter): ANY WS traffic during an inflight run proves
      // the socket is alive, so the stability belt defers to braindump_complete
      // instead of dropping the meter early. Covers the arc-suggestion tail
      // (arc_suggestion carries no braindumpId + evokes/causes) that lands AFTER
      // the 'wiring' phase and can exceed the stability window. The session is
      // per-story, so any traffic here is this story's. Per-type bumps below are
      // redundant with this but harmless.
      if (inflightBraindumpRef.current) {
        wsActivityRef.current = Date.now();
      }

      // Dev streaming: a vertex finished extracting — drop its card on the
      // board immediately (card-by-card reveal). The final braindump_complete
      // refetch reconciles edges + authoritative fields. Ids match the backend
      // (slug), so the refetch dedups instead of duplicating.
      // FIL-516 — the graph delta channel: the resolved extraction (cards,
      // edges, facts, final vids) arrives at model-complete, BEFORE the
      // Neptune write. Apply it to the local graph — the board is reading
      // local state, so everything renders now; the flush lands behind it
      // and the completion refetch dedupes to a no-op.
      if (msg.type === 'graph_delta' && msg.delta) {
        const delta = msg.delta as GraphDelta;
        const freshEdges = countFreshDeltaEdges(dataRef.current, delta);
        deltaEdgesRef.current += freshEdges;
        pendingDeltasRef.current.push({ at: Date.now(), delta });
        setData((prev) => (prev ? overlayPending(storyId!, mergeGraphDelta(prev, delta)) : prev));
        // Shelf save happens in the story session (which also applies this
        // delta to its own payload copy) — no duplicate write here.
        // DONE-SPLIT: the board is now visually complete — resolve the run's
        // user-facing state (meter finishes, shimmer clears, the wow tour
        // proceeds) without waiting out the Neptune burst (measured 36s on a
        // cold cluster). inflight stays SET (additive preservation + the 8s
        // reconciliation poll keep running) and writeSettling keeps the peer
        // gated until braindump_complete says the write truly landed.
        if (inflightBraindumpRef.current && msg.braindumpId === inflightBraindumpRef.current && !windowedRunRef.current) {
          setBraindumpPhase('done');
          setBraindumpMsg('On your board. Saving in the background…');
          setBraindumpText('');
          dockAutoCloseRef.current = true;
        }
        console.info('[graph-delta] applied', {
          entities: delta.entities?.length ?? 0,
          information: delta.information?.length ?? 0,
          freshEdges,
        });
        return;
      }

      if (msg.type === 'entity_streamed' && msg.entity?.id) {
        const e = msg.entity;
        wsActivityRef.current = Date.now();
        streamedIdsRef.current.add(e.id);
        noteStreamedEdges(e);
        setData((prev) => {
          if (!prev) return prev;
          if (prev.entities.some((x) => x.id === e.id)) return mergeStreamedEdges(prev);
          const ent = {
            id: e.id,
            type: e.type,
            working_name: e.working_name,
            working_title: e.working_title,
            narrative_status: e.narrative_status,
            description: e.description ?? e.summary ?? '',
            int_ext: e.int_ext,
          } as ProjectEntity;
          return mergeStreamedEdges({ ...prev, entities: withEntity(prev.entities, ent) });
        });
        return;
      }

      if (msg.type === 'extraction_progress') {
        // The tail of a big extraction (information / relationships /
        // knowledge) streams no cards; these throttled counts keep the meter
        // alive and honest through the otherwise-silent minutes, and count as
        // liveness for the hard-stop deadline.
        if (inflightBraindumpRef.current) {
          wsActivityRef.current = Date.now();
          const c = msg.counts ?? {};
          setWeaving({
            information: c.information ?? 0,
            relationships: c.relationships ?? 0,
            knowledge_edges: c.knowledge_edges ?? 0,
          });
        }
        return;
      }

      if (msg.type === 'braindump_progress') {
        // Windowed import: a phase transition (reading → structuring → processing
        // → wiring) and/or a window's cards landing. Keep the run alive (tracker +
        // shimmer stay on — it IS still processing), name the phase on the meter,
        // and refetch so the board builds window-by-window. These pings are the
        // fast path; the FE ticker carries the meter when the socket has died.
        if (inflightBraindumpRef.current) {
          // Liveness: a phase ping proves the socket is alive, so the windowed
          // stability belt must NOT resolve on it (braindump_complete will).
          wsActivityRef.current = Date.now();
          // The SERVER decides windowed (its own length cutoff). A phase ping
          // on a run the board treated as single-pass means the board guessed
          // wrong: switch the meter and the watcher over now, so the elapsed
          // ticker runs and the single-pass deadline cannot close it early.
          if (!windowedRunRef.current) {
            const id = inflightBraindumpRef.current;
            const run = getActiveRun(storyId!);
            const startAt = run?.braindumpId === id ? run.startedAt : Date.now();
            markWindowed(true);
            windowedStartRef.current = startAt;
            winLastAliveRef.current = cardCountAtSubmitRef.current;
            winLastGrowthRef.current = Date.now();
            if (runPollRef.current) { window.clearInterval(runPollRef.current); runPollRef.current = null; }
            patchActiveRun(storyId!, id, { windowed: true });
            watchRunRef.current(id, true, startAt, run?.proseLength ?? 0, true);
          }
          if (msg.phase && ['reading', 'structuring', 'processing', 'wiring'].includes(msg.phase)) {
            bumpWinPhase(msg.phase as WinPhase);
          }
          if (msg.window || msg.total) {
            setWinProg({ window: msg.window, total: msg.total });
            winLastGrowthRef.current = Date.now(); // a window just wrote ⇒ still growing
          }
          if (msg.window && (msg.total ?? 0) > 1) {
            setBraindumpMsg(`Processing the script: part ${msg.window}/${msg.total}…`);
          }
          refreshEntitiesRef.current();
        }
        return;
      }

      if (msg.type === 'import_pages') {
        // FIL-532: a window's script pages were written server-side. Liveness
        // ping (keeps the windowed meter alive through the page-writing tail),
        // and a refetch so a board watcher sees the run is still progressing.
        if (inflightBraindumpRef.current) {
          wsActivityRef.current = Date.now();
          winLastGrowthRef.current = Date.now();
          refreshEntitiesRef.current();
        }
        return;
      }

      if (msg.type === 'braindump_complete') {
        const counts = msg.counts ?? {};
        // The cowork's own job (`fdx_…`): tell the engine the extraction is
        // over, so its pending state resolves now — adopting what landed, or
        // releasing the scenes after a short grace — instead of sitting on
        // "Extracting…" until its own 6/16-minute timeout.
        if (String(msg.braindumpId ?? '').startsWith('fdx_')) {
          notifyFdxJobComplete(String(msg.braindumpId), typeof counts.events === 'number' ? { events: counts.events } : undefined);
        }
        const total =
          (counts.characters ?? 0) +
          (counts.events ?? 0) +
          (counts.locations ?? 0) +
          (counts.relationships ?? 0);
        endWriteSettling(); // the write landed — the peer may slice Neptune again
        setBraindumpPhase('done');
        // Completion beat (Placement Control): the count of staged questions
        // rides the payload so the moment of hottest context names the wait,
        // without holding the write hostage.
        const stagedN = Number(msg.staged ?? 0);
        const stagedNote = stagedN > 0
          ? ` ${stagedN === 1 ? '1 card is' : `${stagedN} cards are`} waiting for you in the panel.`
          : '';
        setBraindumpMsg(
          total === 0
            ? (stagedN > 0 ? `Nothing new landed on the board.${stagedNote}` : 'Extraction returned no new entities.')
            : `Done. Extracted ${counts.characters ?? 0} char · ${counts.events ?? 0} event · ${counts.locations ?? 0} loc.${stagedNote}`,
        );
        setBraindumpText('');
        dockAutoCloseRef.current = true;
        // Questions raised by this dump open the panel on their own (Ben
        // 2026-08-22): the writer should not have to notice a badge.
        // The panel no longer opens itself (Ben, 2026-09-09). It is a
        // full-screen scrim, so it opened over the board at exactly the moment
        // the receipt had something to say and buried it. The receipt now
        // carries the count and opens the panel on request: one surface
        // announces a dump, and the writer chooses when to answer.
        void stagedN;
        if (windowedRunRef.current) relayoutWindowedRef.current = true; // snap into the clean layout
        else if (noSavedLayoutAtSubmitRef.current) relayoutFirstDumpRef.current = true; // first-dump rule
        noSavedLayoutAtSubmitRef.current = false;
        if (msg.braindumpId) clearActiveRun(storyId!, String(msg.braindumpId));
        inflightBraindumpRef.current = null;
        markWindowed(false); // windowed run resolved
        resetWinMeter();
        refreshArcSuggestionsRef.current(); // arcs were written just before this WS
        refreshStagedQuestionsRef.current(); // strip rows persisted just before this WS
        void refreshBraindumpsRef.current(); // the log now carries this dump's timestamp
        if (windowedPollRef.current) { window.clearInterval(windowedPollRef.current); windowedPollRef.current = null; }
        // Streamed cards were positioned in ARRIVAL order (PRECEDES didn't exist
        // yet). Stash them so the effect below re-stacks them in PRECEDES (story)
        // order ONCE the edge-bearing refetch lands — doing it here would race
        // the refetch and re-place them in arrival order again.
        if (streamedIdsRef.current.size) {
          relayoutAfterStreamRef.current = [...streamedIdsRef.current];
        }
        streamedIdsRef.current.clear();
        streamedEdgesRef.current = [];
        setWeaving(null);
        // RECEIPT (Ben, 2026-09-09). A braindump lands cards while the writer
        // is looking somewhere else, and until now the only account of what it
        // did was a counts string in the dock that closes itself. Snapshot the
        // board here, then the effect below diffs it against the refetch and
        // raises the same toast a cascade raises. Armed before the refetch so
        // the "before" is genuinely before.
        // Promote the submit-time snapshot; the effect consumes it on the
        // first board state that lands after the authoritative refetch.
        const snap = dumpSnapshotRef.current;
        dumpSnapshotRef.current = null;
        dumpReceiptRef.current = snap
          ? { ...snap, staged: stagedN, at: new Date().toISOString() }
          : null;
        refreshEntitiesRef.current();
        return;
      }

      if (msg.type === 'cascade_complete') {
        // Card-response extraction landed — refetch entities + mark the
        // originating response as extracted so the composer can show "done."
        console.info(
          '[corkboard] cascade_complete WS:',
          msg.cardResponseId,
          '· new:', msg.newEntities?.length ?? 0,
          '· cross:', msg.crossCardLandings?.length ?? 0,
        );
        setPendingCascades((c) => Math.max(0, c - 1));
        if (msg.cardResponseId) {
          setCompletedResponseIds((prev) => {
            const next = new Set(prev);
            next.add(msg.cardResponseId);
            return next;
          });
          // Release the response-submission queue: the next queued answer
          // (if any) submits now that this one's extraction has landed.
          notifyResponseExtracted(msg.cardResponseId);
        }
        // Immediate refresh + delayed safety net in case Neptune replicas
        // haven't fully synced yet at the moment we get the WS event.
        refreshEntitiesRef.current();
        window.setTimeout(() => refreshEntitiesRef.current(), 2500);
        return;
      }

      if (msg.type === 'card_enriched') {
        // Single-vertex enrichment pass landed (internal building block,
        // not the primary manual-create / edit trigger anymore). Refetch
        // so the focal card's new fields land.
        console.info(
          '[corkboard] card_enriched WS:',
          msg.cardId,
          msg.label,
          '· applied:', msg.applied,
        );
        refreshEntitiesRef.current();
        window.setTimeout(() => refreshEntitiesRef.current(), 2500);
        return;
      }

      if (msg.type === 'card_extracted') {
        // Full extraction from a manual card's description landed. The
        // focal card's fields are populated AND new entities mentioned in
        // the description (waitress, locations, edges, etc.) are in the
        // graph. Refetch list-project-entities so the canvas sees them.
        console.info(
          '[corkboard] card_extracted WS:',
          msg.cardId,
          msg.label,
          '· counts:', msg.counts,
        );
        refreshEntitiesRef.current();
        window.setTimeout(() => refreshEntitiesRef.current(), 2500);
        return;
      }

      if (msg.type === 'arc_suggestion') {
        // D'-9 — an arc candidate has crossed the surface threshold
        // (>=2 braindumps mentioning it). Add or update the in-memory
        // suggestion list so the toast / tray surfaces it. wasNew=false
        // means we're updating an already-pending suggestion with new
        // evidence; merge rather than duplicate.
        console.info(
          '[corkboard] arc_suggestion WS:',
          msg.suggestionId,
          msg.suggestedName,
          '· mentions:', msg.mentionCount,
        );
        setArcSuggestions((cur) => {
          const idx = cur.findIndex((s) => s.suggestionId === msg.suggestionId);
          const next: ArcSuggestion = {
            suggestionId: msg.suggestionId,
            projectId: storyId ?? '',
            suggestedName: msg.suggestedName,
            suggestedKind: msg.suggestedKind,
            description: msg.description ?? '',
            evidenceQuotes: msg.evidenceQuotes ?? [],
            sourceBraindumpIds: [],
            mentionCount: msg.mentionCount ?? 0,
            status: 'pending',
          };
          if (idx === -1) return [next, ...cur];
          const merged = [...cur];
          merged[idx] = { ...merged[idx], ...next };
          return merged;
        });
        return;
      }
    });

    // RESUME (Ben, 2026-10-02: "when i have an import going and i flip
    // screens, it seems to drop it"). The board's run state died with the
    // last mount; the story session kept tracking the run. Still going: put
    // the meter back exactly where it is and start watching again. Finished
    // while away: land it the way a live braindump_complete would (receipt,
    // relayout, refetches) so the writer still sees what the dump did.
    const run = getActiveRun(storyId);
    if (run && !inflightBraindumpRef.current) {
      const snap = run.snapshot ? {
        beforeIds: new Set(run.snapshot.beforeIds),
        beforeInfoIds: new Set(run.snapshot.beforeInfoIds),
        beforeChars: new Map(run.snapshot.beforeChars),
      } : null;
      if (run.completed) {
        const c = run.completed.counts ?? {};
        const total = (c.characters ?? 0) + (c.events ?? 0) + (c.locations ?? 0) + (c.relationships ?? 0);
        const staged = run.completed.staged;
        clearActiveRun(storyId, run.braindumpId);
        // Same hand-off as the live braindump_complete, for a cowork job that
        // finished while the writer was on another screen.
        if (run.braindumpId.startsWith('fdx_')) {
          notifyFdxJobComplete(run.braindumpId, typeof c.events === 'number' ? { events: c.events } : undefined);
        }
        setBraindumpPhase('done');
        setBraindumpMsg(total === 0
          ? 'Extraction returned no new entities.'
          : `Done. Extracted ${c.characters ?? 0} char · ${c.events ?? 0} event · ${c.locations ?? 0} loc.${staged > 0 ? ` ${staged === 1 ? '1 card is' : `${staged} cards are`} waiting for you in the panel.` : ''}`);
        if (run.windowed) relayoutWindowedRef.current = true;
        else if (run.noSavedLayoutAtSubmit) relayoutFirstDumpRef.current = true;
        dumpReceiptRef.current = snap ? { ...snap, staged, at: new Date(run.completed.at).toISOString() } : null;
        refreshArcSuggestionsRef.current();
        refreshStagedQuestionsRef.current();
        void refreshBraindumpsRef.current();
        refreshEntitiesRef.current();
      } else {
        inflightBraindumpRef.current = run.braindumpId;
        markWindowed(run.windowed);
        dumpSnapshotRef.current = snap;
        edgeCountAtSubmitRef.current = run.edgeCountAtSubmit;
        cardCountAtSubmitRef.current = run.cardCountAtSubmit;
        noSavedLayoutAtSubmitRef.current = run.noSavedLayoutAtSubmit;
        deltaEdgesRef.current = 0;
        beginWriteSettling();
        resetWinMeter();
        if (run.windowed) {
          windowedStartRef.current = run.startedAt;
          winLastAliveRef.current = run.cardCountAtSubmit;
          winLastGrowthRef.current = Date.now();
          bumpWinPhase((['reading', 'structuring', 'processing', 'wiring'].includes(run.winPhase ?? '') ? run.winPhase : 'reading') as WinPhase);
          if (run.winProg) setWinProg(run.winProg);
        }
        if (run.deltaApplied && !run.windowed) {
          // The done-split already happened: the cards are on the board and
          // the write is finishing behind them.
          setBraindumpPhase('done');
          setBraindumpMsg('On your board. Saving in the background…');
        } else {
          setBraindumpPhase('extracting');
          setBraindumpMsg(run.msg);
        }
        watchRunRef.current(run.braindumpId, run.windowed, run.startedAt, run.proseLength, true);
        refreshEntitiesRef.current();
      }
    }

    return () => {
      cancelled = true;
      offMessage();
      offPulse();
      storySessionRef.current = null;
      session.release(); // linger keeps the socket alive across view swaps
    };
    // Deps: only userId + storyId. NOT auth (which rotates on token refresh;
    // the session gets fresh tokens via setAuth below) and NOT refreshEntities
    // (invoked via ref). This keeps the subscription stable across token
    // rotations — prior bug had reconnects mid-stream losing WS events.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userIdForWs, storyId]);

  // Token rotation → the session's background pushes keep working.
  useEffect(() => {
    if (auth && userIdForWs) storySessionRef.current?.setAuth({ userId: userIdForWs, token: auth.token });
  }, [auth, userIdForWs]);

  // Mirror the freshest payload into the session (quiet: this view already
  // renders it) so the script view and the shelf see the same local truth.
  useEffect(() => {
    if (data) storySessionRef.current?.setPayload(data, { quiet: true });
  }, [data]);

  // FIL-518 (last piece) — streamed-card replay: cards that streamed while
  // this view was UNMOUNTED sit in the session's provisional side-buffer.
  // Fold them in exactly like live entity_streamed messages (same minimal
  // shape, same dedup, same relayout tracking) so hopping to the board
  // mid-run shows the reveal instead of an empty board until the delta.
  // Idempotent: already-present ids fold to a no-op, and the buffer clears
  // itself at graph_delta / braindump_complete.
  useEffect(() => {
    if (!data) return;
    const buffered = storySessionRef.current?.getStreamedEntities() ?? [];
    if (!buffered.length) return;
    const fresh = buffered.filter((e: any) => e?.id && !data.entities.some((x) => x.id === e.id));
    if (!fresh.length) return;
    for (const e of fresh) { streamedIdsRef.current.add(e.id); noteStreamedEdges(e); }
    setData((prev) => {
      if (!prev) return prev;
      const add = fresh
        .filter((e: any) => !prev.entities.some((x) => x.id === e.id))
        .map((e: any) => ({
          id: e.id,
          type: e.type,
          working_name: e.working_name,
          working_title: e.working_title,
          narrative_status: e.narrative_status,
          description: e.description ?? e.summary ?? '',
          int_ext: e.int_ext,
        } as ProjectEntity));
      if (!add.length) return prev;
      console.info('[graph-store] replayed streamed cards from session buffer', { count: add.length });
      return mergeStreamedEdges({ ...prev, entities: [...prev.entities, ...add] });
    });
  }, [data, noteStreamedEdges, mergeStreamedEdges]);

  // -------- Lazy fetch per-card questions when expanded --------

  const refreshCardQuestions = useCallback(
    async (cardId: string) => {
      if (!auth) return;
      try {
        const res = await listCardQuestions({ cardId, withOpenThreads: true }, auth.token);
        setCardQuestionsCache((prev) => ({ ...prev, [cardId]: res.questions }));
      } catch (err) {
        console.warn('[corkboard] listCardQuestions failed:', err);
      }
    },
    [auth],
  );

  useEffect(() => {
    if (!expandedCardId || !auth) return;
    if (cardQuestionsCache[expandedCardId]) return; // cached
    refreshCardQuestions(expandedCardId);
  }, [expandedCardId, auth, cardQuestionsCache, refreshCardQuestions]);

  // Also refresh the card's questions when a cascade completes that originated
  // from this card — so the "answered" count bumps in real time.
  useEffect(() => {
    if (!expandedCardId) return;
    refreshCardQuestions(expandedCardId);
  }, [completedResponseIds, expandedCardId, refreshCardQuestions]);

  // -------- Compute focus-mode anchor (canvas coords) --------

  useEffect(() => {
    if (!peerForCardId) {
      setPeerFocusPos(null);
      // Keep position transitions on briefly so the focal + displaced cards
      // glide back to their stored spots instead of snapping.
      setFocusExiting(true);
      const t = window.setTimeout(() => setFocusExiting(false), BALL_TRANSITION_MS + 80);
      return () => window.clearTimeout(t);
    }
    // Anchor the focal+peer pair on the BOARD, centered in the region the
    // writer is currently looking at. Computed once per open (no scroll/resize
    // tracking — the pair is board-native and scrolls with the canvas).
    const el = canvasRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const z = zoomRef.current || 1;
    const combinedW = EXPANDED_W + PEER_GAP + PEER_CARD_W;
    // Viewport-centered x, translated into canvas coords (÷zoom).
    const x = Math.max(CANVAS_PAD, ((window.innerWidth - combinedW * z) / 2 - rect.left) / z);
    // Below the toolbar with breathing room; clamp inside the canvas.
    const toolbarBottom = toolbarRef.current?.getBoundingClientRect().bottom ?? 0;
    const yViewport = Math.max(toolbarBottom + 24, window.innerHeight * 0.1);
    const y = Math.max(CANVAS_PAD, (yViewport - rect.top) / z);
    setPeerFocusPos({ x, y });
  }, [peerForCardId]);

  // -------- Measure expanded card height (drives canvas height) --------

  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!expandedCardId) {
      setExpandedCardH(0);
      return;
    }
    const el = cardRefs.current[expandedCardId];
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      setExpandedCardH(entry.contentRect.height + 28); // +padding (14*2)
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [expandedCardId]);

  // -------- Story rename --------
  // Any story that has a persisted works record can be renamed (demo + wow
  // stories have records too); the works-presence check is the real gate.
  const canRename = !!storyId && !!appUser?.works?.[storyId];
  const renameStory = async (newTitle: string) => {
    const title = newTitle.trim();
    if (!storyId || !auth || !title || title === workTitle) return;
    const prevTitle = workTitle;
    // Optimistic: update the local works record so the header reflects it now.
    const patchTitle = (t?: string) => setUser((u: any) =>
      u?.works?.[storyId] ? { ...u, works: { ...u.works, [storyId]: { ...u.works[storyId], title: t } } } : u);
    patchTitle(title);
    try {
      const session = await fetchAuthSession();
      const tk = session.tokens?.idToken?.toString() ?? auth.token;
      // The works "save" event upserts by storyId (same path the outline editor's
      // title change uses) and returns the refreshed works map. Freeform records
      // carry no outline fields, so the empty S1-S9 are a no-op; workflow must be
      // re-sent so the freeform routing tag survives the write.
      const res = await axios.post(`${process.env.REACT_APP_URL}/works`, {
        event: 'save', title, userId: auth.userId, storyId, workflow: 'freeform',
        M: '', T: '', G: '', CQ: '', SUM: '', BRAINSTORM: '',
        S1: '', S2: '', S3: '', S4: '', S5: '', S6: '', S7: '', S8: '', S9: '',
      }, { headers: { Authorization: tk } });
      const works = res?.data?.body?.works ?? res?.data?.works;
      if (works) setUser((u: any) => (u ? { ...u, works } : u));
    } catch (err) {
      console.warn('[corkboard] rename failed, reverting:', err);
      patchTitle(prevTitle);
    }
  };

  // -------- Render --------

  if (loading) return <ThemeCtx.Provider value={theme}><Shell storyId={storyId} title={workTitle}><CorkboardLoading /></Shell></ThemeCtx.Provider>;
  if (error) return <ThemeCtx.Provider value={theme}><Shell storyId={storyId} title={workTitle}><div style={{ color: 'crimson' }}>Error: {error}</div></Shell></ThemeCtx.Provider>;
  if (!data) return <ThemeCtx.Provider value={theme}><Shell storyId={storyId} title={workTitle}>No data.</Shell></ThemeCtx.Provider>;

  // Peer card position: beside the focus anchor once it's computed; falls
  // back to next-to-parent for the single pre-anchor frame so the card lifts
  // from the focal and glides into place. peer-for-deleted should never
  // happen (delete closes peer), but guard via aliveEntities lookup.
  const peerEntity = peerForCardId ? aliveEntities.find((e) => e.id === peerForCardId) : null;
  const peerPos = peerEntity
    ? peerFocusPos
      ? { x: peerFocusPos.x + EXPANDED_W + PEER_GAP, y: peerFocusPos.y }
      : computePeerPosition(positions[peerEntity.id], peerEntity)
    : null;

  // Throughline grid — the wall shows ORDER only: no PRECEDES lines, no arc
  // threads (the SC numbers carry the throughline; row-wrap arrows are noise).
  const gridActive = viewMode === 'throughline' && throughlineLayout === 'grid';
  const PAD_OUT_GRID = 8; // mirrors the layout's PAD_OUT (region padding past a cell)

  const typeOfCard = (cardId: string) => data.entities.find((e) => e.id === cardId)?.type;
  const heightOf = (cardId: string) =>
    expandedCardId === cardId && expandedCardH > 0 ? expandedCardH : collapsedSizeOf(typeOfCard(cardId)).h;
  const widthOf = (cardId: string) =>
    expandedCardId === cardId ? EXPANDED_W : collapsedSizeOf(typeOfCard(cardId)).w;

  // Effective position for sizing: the view/ball override when present, else the
  // stored position PLUS any nudge displacement — must mirror the render exactly
  // so a card pushed down/right by a sequence-box nudge grows the board instead
  // of sliding off it. Hidden entities don't stretch the canvas (a focused view
  // shouldn't inherit the master board's sprawl).
  const sizePosOf = (id: string): Pos | null => {
    if (ballEffects.hiddenIds.has(id)) return null;
    const ov = ballEffects.overrides.get(id)?.pos;
    if (ov) return ov;
    const base = positions[id];
    if (!base) return null;
    const d = ballEffects.displacements.get(id);
    return d ? { x: base.x + d.dx, y: base.y + d.dy } : base;
  };
  // Board floors: fill the viewport under the toolbar (48 = Shell side
  // padding; 24 = breathing room at the bottom). Content extends it further.
  const canvasMinH = Math.max(480, viewportWH.h - canvasDocTop - 24);
  const canvasMinW = Math.max(800, viewportWH.w - 48);
  // In the Characters view the frame measures only what is drawn where it is
  // drawn: the hidden scenes keep their master positions, and relationship
  // pills render at their characters' midpoint (always inside the web) while
  // their STORED spot is a master one. Counting either stretched the frame off
  // the web's center and left empty board around it.
  const measured = (e: { id: string; type: string }) =>
    !(viewMode === 'characters' && (ballEffects.hiddenIds.has(e.id) || e.type === 'relationship'));
  const canvasH = Math.max(
    canvasMinH,
    ...aliveEntities.filter(measured).map((e) => {
      const p = sizePosOf(e.id);
      return p ? p.y + heightOf(e.id) + CANVAS_PAD : 0;
    }),
    ...(peerPos ? [peerPos.y + 800] : []),
  );
  const canvasW = Math.max(
    canvasMinW,
    ...aliveEntities.filter(measured).map((e) => {
      const p = sizePosOf(e.id);
      return p ? p.x + widthOf(e.id) + CANVAS_PAD : 0;
    }),
    ...(peerPos ? [peerPos.x + PEER_CARD_W + CANVAS_PAD] : []),
  );

  // ABOUT THIS STORY: the story's own list of facts, on the title row. The
  // writer's add / reword / remove go straight to the list (their hand is a
  // declaration, no question); the refetch is the confirmation.
  const storyFacts = data?.storyFacts ?? [];
  const pendingStoryQuestions = stagedRows.filter((r) => r.kind === 'story').length;
  const onSaveStoryFact = async (f: { id?: string; kind: StoryFactKind; text: string }) => {
    if (!auth || !storyId) return;
    try {
      await saveStoryFact({ projectId: storyId, userId: auth.userId, ...f }, auth.token);
      await refreshEntitiesRef.current();
    } catch (err) {
      console.warn('[corkboard] save-story-fact failed:', err);
      setLinkNotice('Couldn\u2019t save that. Please try again.');
    }
  };
  const onDeleteStoryFact = async (id: string) => {
    if (!auth || !storyId) return;
    try {
      await deleteStoryFact({ projectId: storyId, userId: auth.userId, id }, auth.token);
      await refreshEntitiesRef.current();
    } catch (err) {
      console.warn('[corkboard] delete-story-fact failed:', err);
      setLinkNotice('Couldn\u2019t remove that. Please try again.');
    }
  };

  return (
    <ThemeCtx.Provider value={theme}>
    <Shell
      storyId={storyId}
      title={workTitle}
      canRename={canRename}
      onRename={renameStory}
      headerExtra={storyId ? (
        <StoryFactsStrip
          facts={storyFacts}
          pending={pendingStoryQuestions}
          canEdit={canRename}
          onSave={onSaveStoryFact}
          onDelete={onDeleteStoryFact}
          onOpenQuestions={() => { panelAutoRef.current = false; setRightPanelOpen(true); }}
        />
      ) : undefined}
      headerRight={SHARE_LINKS_ENABLED && storyId && auth && canRename ? (
        <button
          type="button"
          data-tour="toolbar-share"
          onClick={() => setShareOpen(true)}
          title="Share a read-only preview of this story with a link"
          style={{
            background: 'transparent', border: 'none', padding: 0, marginRight: 18, cursor: 'pointer', fontFamily: 'inherit',
            color: theme === 'dark' ? '#c9c9d1' : '#4a4a45', fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap',
          }}
        >
          Share
        </button>
      ) : undefined}
      onOpenScript={storyId ? () => playPageWipe('right', () => routerNavigate(`/freeform/${storyId}/script`)) : undefined}
      onPrefetchScript={storyId && auth ? () => prefetchScriptData(storyId, auth.token) : undefined}
    >
      {SHARE_LINKS_ENABLED && shareOpen && storyId && auth ? (
        <ShareStoryDialog storyId={storyId} title={workTitle ?? ''} auth={auth} dark={theme === 'dark'} onClose={() => setShareOpen(false)} />
      ) : null}
      {isDesktop() && auth && storyId ? (
        <FdxCoworkControl
          storyId={storyId}
          auth={auth}
          // A round that adopted the AI's cards (the engine's own landing
          // detection, which works even when the braindump_complete WS was
          // lost) also means the strip rows it persisted are readable now.
          onSynced={() => { void refreshEntities(); void refreshStagedQuestions(); }}
          onAiJob={trackExternalBraindump}
          // The cowork's own docket: the same strip rows and answer lanes the
          // right panel uses, filtered inside to the questions the .fdx raised.
          strip={{
            rows: stagedRowsOrdered,
            braindumps,
            onAnswer: (cardId, answer) => { setStagedSpotlight(null); onAnswerStaged(cardId, answer); },
            onSpotlight: onStagedSpotlight,
            // The right panel owns the spotlight while it is open (it scrims
            // the cowork window anyway).
            spotlight: !rightPanelOpen,
            onPlaceDragStart: (cardId) => { setStagedSpotlight(null); setPlacingStaged({ cardId }); },
            onPlaceDragEnd: () => setPlacingStaged(null),
            onConfirmSlot,
            onOpenCard: (cardId) => setSheetCardId(cardId),
            hidden: placingStaged !== null,
          }}
        />
      ) : null}
      {/* Toolbar — one cohesive control strip: stats on the left, controls on
          the right. Manually sticky (an app-shell overflow ancestor defeats
          position:sticky): the wrapper holds the bar's slot in flow; once it
          scrolls past, the bar snaps to position:fixed at the viewport top.
          The pinned category balls hang below its bottom edge. */}
      <div
        ref={toolbarHomeRef}
        style={{ height: toolbarStuck ? toolbarBox.height : undefined, marginBottom: braindumpOpen ? 0 : 12 }}
      >
      {!(toolbarStuck && toolbarHidden) && (
      <div
        ref={setToolbarNode}
        // The right panel's scrim covers the viewport; this marks the strip it
        // must not swallow clicks from, so the toolbar keeps working while the
        // panel is open (see RightPanel's outside-click listener).
        data-corkboard-toolbar
        style={{
          ...(toolbarStuck
            ? {
                top: 12,
                left: toolbarBox.left,
                width: toolbarBox.width,
                boxSizing: 'border-box' as const,
              }
            : null),
          zIndex: 140,
          position: toolbarStuck ? 'fixed' : 'relative',
          padding: '8px 10px',
          background: dark ? '#141417' : '#fff',
          border: dark ? '1px solid #26262b' : '1px solid #ece5d7',
          // While the braindump field hangs below, the FIELD's top border is
          // the line under the bar (one element draws the whole frame) — the
          // bar contributes no bottom border of its own.
          borderBottom: braindumpOpen
            ? 'none'
            : dark ? '1px solid #26262b' : '1px solid #ece5d7',
          transition: 'border-color 200ms ease',
          borderRadius: braindumpOpen ? '10px 10px 0 0' : 10,
          boxShadow: braindumpOpen
            ? braindumpFocused
              ? '0 0 10px rgba(255,140,0,0.4), 0 0 25px rgba(255,140,0,0.2), 0 0 50px rgba(255,140,0,0.1)'
              : '0 0 15px rgba(255,107,53,0.12), 0 0 35px rgba(255,107,53,0.06)'
            : toolbarStuck
            ? dark ? '0 6px 24px rgba(0,0,0,0.55)' : '0 6px 20px rgba(120,90,40,0.14)'
            : dark ? '0 2px 10px rgba(0,0,0,0.4)' : '0 2px 10px rgba(120,90,40,0.07)',
          display: 'flex',
          alignItems: 'center',
          flexWrap: toolbarFit === 2 ? 'wrap' : 'nowrap',
          gap: 8,
          rowGap: 6,
          fontFamily: 'system-ui, sans-serif',
        }}
      >
        {/* The create group owns the LEFT edge — the two actions that put
            something on the board (New, Braindump) read as filled buttons
            ahead of the view switches, which only re-project what's already
            there. Both used to sit far right, New last of all and Braindump
            pressed against Trash, so neither got found. (FIL-587, Marko) */}
        <div style={{ position: 'relative' }}>
          <ToolbarButton
            label="New"
            icon="+"
            tourId="toolbar-new"
            trailing={
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block', opacity: 0.75 }}>
                <path d="m6 9 6 6 6-6" />
              </svg>
            }
            onClick={() => setNewMenuOpen((v) => !v)}
            active={newMenuOpen}
            accent="#475569"
            prominent
            title="Add a card by hand: character, scene, location, arc, or a story fact"
          />
          {newMenuOpen && (
            <>
              <div
                onClick={() => setNewMenuOpen(false)}
                style={{
                  position: 'fixed',
                  inset: 0,
                  zIndex: 50,
                  background: 'transparent',
                }}
              />
              <div
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  left: 0,
                  zIndex: 51,
                  minWidth: 150,
                  background: dark ? '#1a1a1e' : '#fff',
                  border: dark ? '1px solid #2a2a30' : '1px solid #e3e5ea',
                  borderRadius: 8,
                  boxShadow: '0 8px 24px rgba(15,18,30,0.12)',
                  padding: 5,
                  fontFamily: 'system-ui, sans-serif',
                }}
              >
                {/* Writer-facing order (Ben 2026-08-23): Scene first (their
                    word for Event), then Character, Sequence, Arc, Location.
                    Sequence is not a modal — the WALL is the picker (wrap
                    scenes or create empty); it renders inline mid-list. */}
                {([
                  { kind: 'event' as CreateModalKind, label: 'Scene' },
                  { kind: 'character' as CreateModalKind, label: 'Character' },
                  null, // the Sequence slot
                  { kind: 'arc' as CreateModalKind, label: 'Arc' },
                  { kind: 'location' as CreateModalKind, label: 'Location' },
                ]).map((item, ii) => item === null ? (
                  <button
                    key="sequence"
                    onClick={() => { setNewMenuOpen(false); setWrapSeq({ selected: new Set(), name: '', busy: false }); }}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                      background: 'transparent', border: 'none', padding: '7px 10px', fontSize: 12, fontWeight: 500,
                      color: dark ? '#d6d6de' : '#2c3140', cursor: 'pointer', borderRadius: 6, fontFamily: 'inherit',
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = dark ? '#26262c' : '#f4f5f7')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  >
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: getEntityColor('sequence'), flexShrink: 0 }} />
                    Sequence
                  </button>
                ) : (
                  <button
                    key={item.kind}
                    onClick={() => openCreateModal(item.kind)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      width: '100%',
                      textAlign: 'left',
                      background: 'transparent',
                      border: 'none',
                      padding: '7px 10px',
                      fontSize: 12,
                      fontWeight: 500,
                      color: dark ? '#d6d6de' : '#2c3140',
                      cursor: 'pointer',
                      borderRadius: 6,
                      fontFamily: 'inherit',
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = dark ? '#26262c' : '#f4f5f7')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  >
                    <span
                      style={{
                        width: 8, height: 8, borderRadius: '50%',
                        background: getEntityColor(item.kind), flexShrink: 0,
                      }}
                    />
                    {item.label}
                  </button>
                ))}
                <button
                  onClick={openCreateInfoModal}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    width: '100%',
                    textAlign: 'left',
                    background: 'transparent',
                    border: 'none',
                    padding: '7px 10px',
                    fontSize: 12,
                    fontWeight: 500,
                    color: dark ? '#d6d6de' : '#2c3140',
                    cursor: 'pointer',
                    borderRadius: 6,
                    fontFamily: 'inherit',
                  }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = dark ? '#26262c' : '#f4f5f7')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  title="A story fact — established in a scene, trackable by who knows it"
                >
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: INFO_ACCENT, flexShrink: 0 }} />
                  Information
                </button>
              </div>
            </>
          )}
        </div>
        <ToolbarButton
          label={
            braindumpPhase === 'extracting' || braindumpPhase === 'submitting'
              ? 'Braindump · running'
              : 'Braindump'
          }
          icon={
            braindumpPhase === 'extracting' || braindumpPhase === 'submitting' ? (
              <span
                style={{
                  width: 7, height: 7, borderRadius: '50%', background: '#ea580c',
                  display: 'inline-block', animation: 'cb-pulse 1.2s ease-in-out infinite',
                }}
              />
            ) : (
<BraindumpIcon size={15} />
            )
          }
          onClick={() => setBraindumpOpen((v) => !v)}
          active={braindumpOpen}
          accent={dark ? '#ff6b35' : '#d9480f'}
          prominent
          title="Dump an idea; extraction turns it into cards (⌘↵ to process)"
        />
        {/* Import rides with the create group: it is the third way material
            gets ON the board (type it, dump it, or bring pages you already
            wrote), so it belongs beside Braindump rather than off in the
            right-hand utilities. Left outlined, not filled — three solid
            buttons in a row and none of them reads as primary. */}
        <ToolbarButton
          label="Import"
          tourId="toolbar-import"
          large
          icon={
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <path d="M17 8l-5-5-5 5" />
              <path d="M12 3v12" />
            </svg>
          }
          onClick={() => scriptInputRef.current?.click()}
          title="Import a screenplay (PDF, Final Draft, Fade In or Fountain); it is read into cards (or drop one anywhere on the board)"
        />
        <input
          ref={scriptInputRef}
          type="file"
          accept="application/pdf,.pdf,.fdx,.fadein,.fountain"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) handleScriptFile(f);
            e.currentTarget.value = '';
          }}
        />
        <div style={{ width: 1, height: 20, background: dark ? '#26262b' : '#ece5d7', margin: '0 4px' }} />
        {/* Focused views — layout projections over the same graph. Master is
            the free-form board; the others are transient (nothing persists). */}
        <ToolbarButton
          label="Master"
          collapsed={toolbarCompact}
          icon="▦"
          tourId="toolbar-views"
          onClick={() => switchView('master')}
          active={viewMode === 'master'}
          accent={viewMode === 'master' && dark ? '#ea580c' : undefined}
          title="The full free-form board with your stored layout"
        />
        <ToolbarButton
          label="Characters"
          collapsed={toolbarCompact}
          icon="◎"
          onClick={() => switchView('characters')}
          active={viewMode === 'characters'}
          accent={viewMode === 'characters' && dark ? '#ea580c' : undefined}
          title="Splay the characters out to read their relationships; events step aside"
        />
        {/* "Beats" is the writer-facing name (the beat cards: scenes in story
            order); the internal viewMode key stays 'throughline'. To a writer
            "outline" means a prose summary, not a card view — calling this
            view Outline cost every new user a translation step. "Outline" is
            reserved for an actual nutshell summary. (FIL-587, Paul) */}
        <ToolbarButton
          label="Beats"
          collapsed={toolbarCompact}
          icon={
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
              <path d="M12 3v18" />
              <path d="M8 7l4-4 4 4" />
              <path d="M8 17l4 4 4-4" />
            </svg>
          }
          onClick={() => switchView('throughline')}
          active={viewMode === 'throughline'}
          accent={viewMode === 'throughline' && dark ? '#ea580c' : undefined}
          title="Your beats: every scene as a card, in story order"
        />
        {/* Throughline sub-layout — column (spine + threads) | grid (the
            writers-room wall: reading-order notecards wrapping into rows). */}
        {viewMode === 'throughline' && (
          <div
            style={{
              display: 'flex', gap: 2, padding: 2, borderRadius: 8,
              border: `1px solid ${dark ? '#2a2a30' : '#e8e0d2'}`,
              background: dark ? '#101013' : '#faf6ee',
            }}
          >
            {(['column', 'grid'] as const).map((m) => {
              const active = throughlineLayout === m;
              return (
                <button
                  key={m}
                  onClick={() => switchThroughlineLayout(m)}
                  title={m === 'column'
                    ? 'One vertical spine in story order, arc threads alongside'
                    : 'The writers-room wall: numbered notecards in reading order, wrapping into rows'}
                  style={{
                    border: 'none', cursor: 'pointer', borderRadius: 6,
                    padding: '4px 9px', fontSize: 11, fontWeight: active ? 800 : 600,
                    fontFamily: 'system-ui, sans-serif',
                    background: active ? '#ea580c' : 'transparent',
                    color: active ? '#fff' : dark ? 'rgba(255,255,255,0.66)' : '#555',
                    display: 'flex', alignItems: 'center', gap: 5,
                  }}
                >
                  {m === 'column' ? (
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
                      <rect x="7" y="3" width="10" height="5" rx="1" />
                      <rect x="7" y="10" width="10" height="5" rx="1" />
                      <rect x="7" y="17" width="10" height="5" rx="1" />
                    </svg>
                  ) : (
                    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
                      <rect x="3" y="3" width="8" height="6" rx="1" />
                      <rect x="13" y="3" width="8" height="6" rx="1" />
                      <rect x="3" y="12" width="8" height="6" rx="1" />
                      <rect x="13" y="12" width="8" height="6" rx="1" />
                    </svg>
                  )}
                  {m === 'column' ? 'Column' : 'Grid'}
                </button>
              );
            })}
          </div>
        )}
        {aliveEntities.some((e) => e.type === 'sequence') && viewMode !== 'characters' && (
          <ToolbarButton
            label={hideSequences ? 'Show sequences' : 'Hide sequences'}
            collapsed={toolbarCompact}
            icon={
              hideSequences ? (
                // eye-off — sequences currently hidden
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
                  <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                  <line x1="1" y1="1" x2="23" y2="23" />
                </svg>
              ) : (
                // eye — sequences currently shown
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              )
            }
            onClick={() => setHideSequences((v) => !v)}
            active={hideSequences}
            accent={hideSequences && dark ? '#ea580c' : undefined}
            title="Hide the sequence containers to see just the event scenes"
          />
        )}
        <ToolbarButton
          label="Arrange"
          collapsed={toolbarCompact}
          icon={
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
              <path d="M21 6H3" />
              <path d="M15 12H3" />
              <path d="M9 18H3" />
            </svg>
          }
          onClick={arrangeChronologically}
          title="Re-stack the board: events in story (PRECEDES) order. Overrides manual card positions."
        />
        {isMockMode && (
          <span style={{ fontSize: 11, fontWeight: 700, color: '#b45309', padding: '0 6px' }}>
            MOCK DATA
          </span>
        )}
        <div style={{ flex: 1 }} />

        {/* Undo / redo (Ben 2026-08-23). Icon-only pair; the toast still
            offers Undo for the act just committed. historyTick re-renders. */}
        <div style={{ display: 'inline-flex', gap: 4 }} data-history-tick={historyTick}>
          <ToolbarButton
            label="Undo"
            collapsed
            icon={
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
                <path d="M9 14 4 9l5-5" />
                <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
              </svg>
            }
            onClick={() => { undoLast(); }}
            disabled={undoRef.current.length === 0}
            title={undoRef.current.length ? `Undo: ${undoRef.current[undoRef.current.length - 1].redoLabel ?? 'last change'} (⌘Z)` : 'Nothing to undo'}
          />
          <ToolbarButton
            label="Redo"
            collapsed
            icon={
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
                <path d="m15 14 5-5-5-5" />
                <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
              </svg>
            }
            onClick={() => { redoLast(); }}
            disabled={redoRef.current.length === 0}
            title={redoRef.current.length ? `Redo: ${redoRef.current[redoRef.current.length - 1].redoLabel ?? 'last undone change'} (⇧⌘Z)` : 'Nothing to redo'}
          />
        </div>

        <ToolbarButton
          // Questions-first (Ben 2026-08-22): while a braindump left things to
          // confirm, the button IS the question count, in braindump orange.
          label={(() => {
            const q = stagedRows.length;
            if (q > 0) return `Confirm · ${q}`;
            const n = arcSuggestions.length;
            return n > 0 ? `Arcs · ${n}` : 'Panel';
          })()}
          icon="ⓘ"
          collapsed={toolbarCompact}
          onClick={() => { panelAutoRef.current = false; setRightPanelOpen(true); }}
          accent={
            stagedRows.length > 0
              ? (dark ? '#ff8c42' : '#c2410c')
              : arcSuggestions.length > 0
                ? getEntityColor('arc')
                : undefined
          }
          title={stagedRows.length > 0
            ? 'Things to confirm from your last braindump'
            : arcSuggestions.length > 0
              ? 'Arc suggestions to accept or dismiss'
              : 'Open the side panel: information, arcs, locations, braindumps'}
        />

        <ToolbarButton
          label={deletedEntities.length > 0 ? `Trash · ${deletedEntities.length}` : 'Trash'}
          collapsed
          icon={
            <svg width="14" height="14" viewBox="0 0 15 15" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
              <path
                d="M5.5 1C5.22386 1 5 1.22386 5 1.5C5 1.77614 5.22386 2 5.5 2H9.5C9.77614 2 10 1.77614 10 1.5C10 1.22386 9.77614 1 9.5 1H5.5ZM3 3.5C3 3.22386 3.22386 3 3.5 3H5H10H11.5C11.7761 3 12 3.22386 12 3.5C12 3.77614 11.7761 4 11.5 4H11V12C11 12.5523 10.5523 13 10 13H5C4.44772 13 4 12.5523 4 12V4L3.5 4C3.22386 4 3 3.77614 3 3.5ZM5 4H10V12H5V4Z"
                fill="currentColor"
                fillRule="evenodd"
                clipRule="evenodd"
              />
            </svg>
          }
          onClick={() => setTrashOpen(true)}
          disabled={deletedEntities.length === 0}
          title={
            deletedEntities.length === 0
              ? 'No deleted cards'
              : `${deletedEntities.length} deleted card${deletedEntities.length === 1 ? '' : 's'}, view and restore`
          }
        />


        {/* Demo-project reset — only on demo_ projectIds (server-side gate
            requires this prefix anyway). Two-click confirm to avoid accidents. */}
        {storyId?.startsWith('demo_') && auth && (
          <ResetProjectButton
            projectId={storyId}
            token={auth.token}
            onCleared={async () => {
              // Wipe all local UI state tied to the project so the canvas is
              // truly fresh — refetch entities + clear layout/peer/sheet state.
              setExpandedCardId(null);
              setPeerForCardId(null);
              setSheetCardId(null);
              setTrashOpen(false);
              setPositions({});
              setLayouts({});
              setCardQuestionsCache({});
              setCompletedResponseIds(new Set());
              await refreshEntities();
            }}
          />
        )}

        {/* Theme toggle — moon in light mode (switch to dark), sun in dark. */}
        <ToolbarButton
          label=""
          icon={dark ? SunIcon : MoonIcon}
          onClick={toggleTheme}
          title={dark ? 'Switch to light mode' : 'Switch to dark mode'}
        />

        {toolbarStuck && (
          <>
            <div style={{ width: 1, height: 18, background: dark ? '#26262b' : '#ece5d7', margin: '0 2px' }} />
            <ToolbarButton
              label="Top"
              collapsed={toolbarCompact}
              icon={
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
                  <path d="M12 19V5" />
                  <path d="m5 12 7-7 7 7" />
                </svg>
              }
              onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
              title="Jump back to the top of the board"
            />
            <ToolbarButton
              label="Hide"
              collapsed={toolbarCompact}
              icon={
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  xmlns="http://www.w3.org/2000/svg"
                  style={{ display: 'block' }}
                >
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              }
              onClick={() => setToolbarHidden(true)}
              title="Hide the toolbar while scrolling; a small tab stays top-right"
            />
          </>
        )}
      </div>
      )}
      </div>

      {/* Mini tab — replaces the hidden floating toolbar: re-show + jump-to-top. */}
      {toolbarStuck && toolbarHidden && (
        <div
          style={{
            position: 'fixed', top: 12, right: 24, zIndex: 140,
            display: 'flex', gap: 6,
            fontFamily: 'system-ui, sans-serif',
          }}
        >
          <button
            onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
            title="Jump back to the top of the board"
            style={{
              width: 32, height: 32, borderRadius: 16,
              border: dark ? '1px solid #2a2a30' : '1px solid #ece5d7',
              background: dark ? '#1a1a1e' : '#fff', color: dark ? '#c8c8d0' : '#3d4250',
              fontSize: 14, fontWeight: 700,
              cursor: 'pointer',
              boxShadow: dark ? '0 4px 14px rgba(0,0,0,0.5)' : '0 4px 14px rgba(120,90,40,0.14)',
            }}
          >
            ↑
          </button>
          <button
            onClick={() => setToolbarHidden(false)}
            title="Show the toolbar"
            style={{
              width: 32, height: 32, borderRadius: 16,
              border: dark ? '1px solid #2a2a30' : '1px solid #ece5d7',
              background: dark ? '#1a1a1e' : '#fff', color: dark ? '#c8c8d0' : '#3d4250',
              fontSize: 13,
              cursor: 'pointer',
              boxShadow: dark ? '0 4px 14px rgba(0,0,0,0.5)' : '0 4px 14px rgba(120,90,40,0.14)',
            }}
          >
            ☰
          </button>
        </div>
      )}

      <BraindumpDock
        open={braindumpOpen}
        text={braindumpText}
        setText={setBraindumpText}
        phase={braindumpPhase}
        message={braindumpMsg}
        onSubmit={onSubmitBraindump}
        onClose={() => setBraindumpOpen(false)}
        intent={dockIntent}
        onIntentChange={handleDockIntent}
        showIntent={aliveEntities.some((e) => e.type === 'event' || e.type === 'sequence')}
        onFocusChange={setBraindumpFocused}
        floating={
          toolbarStuck
            ? { top: 12 + toolbarBox.height, left: toolbarBox.left, width: toolbarBox.width }
            : null
        }
      />

      {/* Staged braindump meter (draggable) — shown while any braindump extracts,
          not just the wow. Streamed-card count, then edge/throughline wiring. */}
      {edgesGenerating && (
        <BraindumpMeter
          aliveCount={Math.max(0, aliveEntities.length - cardCountAtSubmitRef.current)}
          edgeCount={Math.max(0, edgeCountOf(data) - edgeCountAtSubmitRef.current)}
          winPhase={winPhase}
          winProg={winProg}
          elapsedMs={winElapsed}
          weaving={weaving}
        />
      )}

      {/* Card colours (2026-10-09): the legend, once any scene is coloured. */}
      {data && <ColorLegend set={data.labelSet} counts={colorCountsHere} active={colorFilter} dark={dark} onToggle={toggleFilter} onClear={() => setColorFilter(new Set())} onName={onNameColor} onHeading={onHeading} />}

      {/* In-board zoom control — a small floating segmented control at the board's
          bottom-right (the canonical canvas-zoom spot, reads as part of the board).
          Discrete levels only; page scroll still pans. */}
      <div
        style={{
          position: 'fixed', bottom: 20, right: 20, zIndex: 130,
          display: 'flex', alignItems: 'center', gap: 2, padding: 3,
          borderRadius: 10, userSelect: 'none',
          background: dark ? 'rgba(20,21,26,0.92)' : 'rgba(255,255,255,0.94)',
          border: `1px solid ${dark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.1)'}`,
          boxShadow: '0 6px 20px rgba(0,0,0,0.28)',
          fontFamily: 'system-ui, sans-serif', fontSize: 12, fontWeight: 600,
        }}
      >
        {[0.25, 0.5, 0.75, 1].map((z) => {
          const active = Math.abs(zoom - z) < 0.005;
          return (
            <button
              key={z}
              onClick={() => setZoom(z)}
              title={`Zoom ${Math.round(z * 100)}%`}
              style={{
                border: 'none', cursor: 'pointer', borderRadius: 7,
                padding: '5px 9px', minWidth: 40,
                background: active ? (dark ? '#ff6b35' : '#1d2230') : 'transparent',
                color: active ? '#fff' : dark ? 'rgba(255,255,255,0.72)' : '#333',
                fontWeight: active ? 800 : 600,
              }}
            >
              {Math.round(z * 100)}%
            </button>
          );
        })}
      </div>

      {/* Top-of-page background-work toast — a peer answer still being woven in.
          Reassures the writer that work is happening instead of a card sitting
          silently on "extracting". */}
      {bgProcessing && (
        <div
          style={{
            position: 'fixed', top: 16, left: '50%', transform: 'translateX(-50%)',
            zIndex: 9994, display: 'flex', alignItems: 'center', gap: 10,
            padding: '9px 16px', borderRadius: 999,
            background: dark ? 'rgba(20,21,26,0.96)' : 'rgba(255,255,255,0.97)',
            border: dark ? '1px solid #2a2a30' : '1px solid #e2e8f0',
            boxShadow: '0 8px 24px rgba(0,0,0,0.28)',
            fontFamily: 'system-ui, sans-serif', pointerEvents: 'none',
          }}
        >
          <span
            style={{
              width: 13, height: 13, borderRadius: 999, flexShrink: 0,
              border: '2px solid rgba(234,88,12,0.3)', borderTopColor: '#ea580c',
              display: 'inline-block', animation: 'cb-spin 0.8s linear infinite',
            }}
          />
          <span style={{ fontSize: 12.5, fontWeight: 600, color: dark ? '#e6e6ea' : '#333' }}>
            {bgProcessingLabel}
          </span>
        </div>
      )}

      {/* FIL-506 — corkboard half of the wow (review sample → reveal → spotlight → peer). */}
      <WowFlow
        active={wowActive}
        data={data}
        braindumpPhase={braindumpPhase}
        onPrefillSample={(text) => {
          setBraindumpText(text);
          setBraindumpOpen(true);
        }}
        onSetPanel={(open) => { panelAutoRef.current = false; setRightPanelOpen(open); }}
        onOpenPanelSection={(id) => { panelAutoRef.current = false; setRightPanelOpen(true); setPanelForceSection(id); }}
        onTourGate={setTourGate}
        onHighlightTie={setWowTie}
        onOpenSheet={(id) => setSheetCardId(id)}
        sheetOpenId={sheetCardId}
        expandedCardId={expandedCardId}
        peerOpenCardId={peerForCardId}
        submissionCount={submissionCount}
        onComplete={completeWow}
      />

      <div
        ref={canvasRef}
        onMouseDown={onCanvasMouseDown}
        className="cb-noselect"
        style={{
          position: 'relative',
          width: canvasW,
          height: canvasH,
          // Scroll anchoring OFF for the canvas subtree: Chrome picks a card
          // as its scroll anchor, and during extraction cards move constantly
          // (stream placement, nudges, SC renumbering, position transitions),
          // so the browser counter-scrolls after the moving anchor and fights
          // every wheel input — the "board shakes and won't scroll while
          // processing" bug. Cards are absolutely positioned; anchoring buys
          // nothing here.
          overflowAnchor: 'none',
          // In-board zoom: CSS `zoom` scales the whole board and its used size, so
          // page scroll still pans and fixed chrome (toolbar/panels) is untouched.
          zoom,
          // Zoomed out, the shrunk board CENTERS in the viewport instead of
          // hugging the left edge (auto margins compute on the zoomed layout
          // size; coordinate math already reads rect.left, so drags stay exact).
          margin: zoom < 0.999 ? '0 auto' : undefined,
          // The board surface — JUST the dot grid (subtle, scrolls with the
          // board). The lamp + vignette wash is global on the Shell and reads
          // through the board's transparent fill, so the gradient is seamless
          // across toolbar, margins, and board. Light: dots over a translucent
          // white veil over the Shell's cream wash.
          backgroundImage: dark
            ? 'radial-gradient(circle, rgba(255,107,53,0.18) 1px, transparent 1px)'
            // Warm NEUTRAL dots on the cream board — orange is reserved for the
            // create actions, so the grid stops competing with them.
            : 'radial-gradient(circle, rgba(70,55,35,0.14) 1px, transparent 1.4px)',
          backgroundSize: dark ? '40px 40px' : '26px 26px',
          backgroundPosition: '8px 8px',
          backgroundColor: dark ? 'transparent' : 'rgba(255,255,255,0.6)',
          border: dark ? '1px solid #232328' : '1px solid #f0e8da',
          borderRadius: 10,
          boxShadow: dark
            ? 'none'
            : 'inset 0 1px 0 rgba(255,255,255,0.8), 0 1px 6px rgba(120,90,40,0.05)',
          overflow: 'hidden',
          userSelect: 'none',
          cursor: draggingId ? 'grabbing' : 'default',
        }}
      >
        {/* First screen on an empty board — the two ways in, in the middle of
            the screen instead of buried in toolbar chrome. Suppressed while
            the wow tour is driving (it has its own script), while a braindump
            is mid-flight (cards are seconds away — offering "start here" then
            reads as if the run failed), and while the dock is already open
            with the writer typing into it. (FIL-587) */}
        {aliveEntities.length === 0 &&
          !wowActive &&
          braindumpPhase !== 'submitting' &&
          braindumpPhase !== 'extracting' &&
          !braindumpOpen && (
            // "Already have a screenplay?" — two doors: the one-shot import
            // (the toolbar's same file input: PDF/.fdx/.fadein/.fountain read into cards
            // once) everywhere, plus the .fdx/.fountain cowork on desktop (same gate that
            // mounts FdxCoworkControl, which binds the engine).
            <BoardEmptyState
              onBraindump={() => setBraindumpOpen(true)}
              onCreate={openCreateModal}
              onImport={() => scriptInputRef.current?.click()}
              {...(isDesktop() && auth && storyId
                ? {
                    onCowork: () => void startFdxCowork(),
                    coworkTitle: "Watch a Final Draft (.fdx) or Fountain (.fountain) screenplay: every save becomes a per-scene save + extraction on this board, like the script editor's auto-sync",
                  }
                : {})}
            />
          )}
        {/* SVG overlay — PRECEDES + structural connectors. Sits behind cards
            (rendered first, lower z-index). pointer-events: none so it
            doesn't block card drags. Dimmed during focus mode. */}
        <ConnectorLayer
          width={canvasW}
          height={canvasH}
          entities={aliveEntities}
          positions={positions}
          edges={gridActive ? { ...(aliveEdges ?? data.edges), precedes: [], sequence_precedes: [] } : (aliveEdges ?? data.edges)}
          expandedCardId={expandedCardId}
          hoveredCardId={hoveredCardId}
          forcedTie={wowTie}
          expandedCardH={expandedCardH}
          focusMode={peerForCardId !== null}
          hiddenIds={ballEffects.hiddenIds}
          displacements={ballEffects.displacements}
          overrides={connectorOverrides}
          linkDrag={linkDrag}
          onRemovePrecedes={onRemovePrecedes}
          relMidpoints={relMidpoints}
          hoveredRelationshipId={hoveredRelId}
          onHoverRelationship={setRelHover}
          reifiedPairs={reifiedPairs}
          onEditStructural={openStructuralEditor}
          arcThreadGeo={arcThreadGeo}
          backstorySplit={viewMode === 'throughline'}
          sequenceBoxRects={new Map(ballEffects.sequenceBoxes.map((b) => [b.seqId, { x: b.x, y: b.y, w: b.w, h: b.h }]))}
        />
        {/* Throughline grid — cosmetic reading-order chevrons in the gaps
            between same-row neighbors. Non-interactive eye-guides only. */}
        {ballEffects.gridArrows.length > 0 && (
          <svg
            width={canvasW}
            height={canvasH}
            style={{ position: 'absolute', left: 0, top: 0, pointerEvents: 'none', zIndex: 0 }}
          >
            {ballEffects.gridArrows.map((a, i) => (
              <path
                key={`gridarrow-${i}`}
                d={`M ${a.x - 3} ${a.y - 5} L ${a.x + 3} ${a.y} L ${a.x - 3} ${a.y + 5}`}
                fill="none"
                stroke={dark ? 'rgba(255,255,255,0.3)' : 'rgba(0,0,0,0.28)'}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
          </svg>
        )}
        {/* Throughline grid — sequence overlays draped over the cohesive wall:
            a tinted region traced around each sequence's member cells (rows
            fuse into one shape), name chip riding the top border. Renders
            behind the cards; the chip opens the sequence's full sheet. */}
        {ballEffects.gridSeqRegions.length > 0 && (
          <svg
            width={canvasW}
            height={canvasH}
            style={{ position: 'absolute', left: 0, top: 0, pointerEvents: 'none', zIndex: 0 }}
          >
            {ballEffects.gridSeqRegions.map((g) => (
              <path
                key={`gridseq-${g.runKey}`}
                d={gridRegionPath(g.spans)}
                fill={hexToRgba(g.color, g.empty ? 0.03 : 0.05)}
                stroke={hexToRgba(g.color, 0.45)}
                strokeWidth={1.5}
                strokeDasharray={g.empty ? '6 5' : undefined}
                strokeLinejoin="round"
              />
            ))}
          </svg>
        )}
        {ballEffects.gridSeqRegions.filter((g) => g.labeled).map((g) => {
          const hovered = hoveredSeqId === g.seqId;
          const seqEnt = data.entities.find((e) => e.id === g.seqId);
          const summary = (seqEnt?.summary ?? seqEnt?.description ?? '').trim();
          const chipX = g.spans[0].x0 + 12;
          const chipY = g.spans[0].y0 - 10;
          return (
            <React.Fragment key={`gridseqlbl-${g.seqId}`}>
              <div
                onClick={() => setSheetCardId(g.seqId)}
                onMouseEnter={() => enterSeqHover(g.seqId)}
                onMouseLeave={() => leaveSeqHover(g.seqId)}
                title="Open the sequence"
                style={{
                  position: 'absolute', left: chipX, top: chipY,
                  zIndex: 2, cursor: 'pointer', padding: '2px 9px', borderRadius: 999,
                  fontSize: 10.5, fontWeight: 800, letterSpacing: 0.5,
                  fontFamily: 'system-ui, sans-serif', whiteSpace: 'nowrap',
                  maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis',
                  background: dark ? '#141417' : '#fff',
                  border: `1px solid ${hexToRgba(g.color, 0.55)}`,
                  color: g.color,
                }}
              >
                {g.name || 'Sequence'}
              </div>
              {g.empty && (
                <div style={{
                  position: 'absolute', left: g.spans[0].x0 + PAD_OUT_GRID + 12, top: g.spans[0].y0 + PAD_OUT_GRID + 38,
                  display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8,
                  fontFamily: 'system-ui, sans-serif', zIndex: 2,
                }}>
                  <span style={{ fontSize: 11, color: dark ? '#6e6e78' : '#aaa' }}>no scenes yet</span>
                  <button
                    onClick={() => openCreateSceneInSequence(g.seqId)}
                    style={{
                      fontSize: 11.5, fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer',
                      padding: '4px 10px', borderRadius: 999,
                      border: `1px solid ${hexToRgba(g.color, 0.6)}`, color: g.color,
                      background: dark ? '#141417' : '#fff',
                    }}
                  >
                    + Add a scene
                  </button>
                </div>
              )}
              {/* Hover card — same header card the master container shows,
                  dropped below the chip. */}
              <div
                onMouseEnter={() => enterSeqHover(g.seqId)}
                onMouseLeave={() => leaveSeqHover(g.seqId)}
                style={{
                  position: 'absolute', left: chipX, top: chipY + 26,
                  width: 250, zIndex: 33,
                  background: dark ? '#1a1a1e' : '#fff',
                  border: `1px solid ${hexToRgba(g.color, 0.4)}`, borderRadius: 10,
                  padding: 12, boxShadow: '0 8px 28px rgba(0,0,0,0.22)',
                  opacity: hovered ? 1 : 0,
                  transform: hovered ? 'translateY(0)' : 'translateY(-6px)',
                  pointerEvents: hovered ? 'auto' : 'none',
                  transition: 'opacity 150ms ease, transform 150ms ease',
                }}
              >
                <div style={{ fontSize: 9, letterSpacing: 0.6, textTransform: 'uppercase', color: g.color, fontWeight: 700, marginBottom: 4 }}>
                  Sequence · {g.count} scene{g.count === 1 ? '' : 's'}
                </div>
                <div style={{ fontSize: 13, fontWeight: 600, color: dark ? '#e6e6ea' : '#1a1a1a', marginBottom: summary ? 6 : 8, lineHeight: 1.3 }}>
                  {g.name || 'Sequence'}
                </div>
                {summary && (
                  <p style={{ fontSize: 11.5, lineHeight: 1.5, color: dark ? '#aeaeb6' : '#555', margin: '0 0 8px' }}>
                    {summary.length > 170 ? summary.slice(0, 170) + '…' : summary}
                  </p>
                )}
                <button
                  onClick={() => setSheetCardId(g.seqId)}
                  style={{
                    height: 26, padding: '0 12px', borderRadius: 7, cursor: 'pointer',
                    border: `1px solid ${hexToRgba(g.color, 0.5)}`, background: hexToRgba(g.color, 0.14),
                    color: g.color, fontSize: 11.5, fontWeight: 600,
                  }}
                >
                  Open ↗
                </button>
              </div>
            </React.Fragment>
          );
        })}
        {/* Sequence containers — the box wraps its freely-draggable member scenes
            (events are the focus); the sequence shows as a minimal name label that
            reveals a header on hover. Box renders behind the cards (DOM order). */}
        {ballEffects.sequenceBoxes.map((b) => {
          const seqEnt = data.entities.find((e) => e.id === b.seqId);
          const hovered = hoveredSeqId === b.seqId;
          // Suppress the box's grow/shrink transition during ANY live drag that
          // moves it — the container drag (draggingSeqId) OR an individual member
          // scene being dragged (draggingId ∈ members) — so the border tracks 1:1
          // instead of trailing the cards and catching up at the end.
          const memberDragging = !!draggingId && (data.edges?.contains ?? []).some((c) => c.from === b.seqId && c.to === draggingId);
          const liveMove = draggingSeqId === b.seqId || memberDragging;
          // Opaque tinted header bg (tint layered over a solid surface) so PRECEDES
          // arrows passing behind the header don't show through it.
          const headerBg = `linear-gradient(${hexToRgba(b.color, 0.18)}, ${hexToRgba(b.color, 0.18)}), ${theme === 'dark' ? '#1a1a1e' : '#fff'}`;
          // Link-drag target: the box is the current drop target while dragging an
          // arrow over it → highlight the border + a ring so the writer sees it.
          const isLinkTarget = !!linkDrag?.moved && linkDrag.overCardId === b.seqId && linkDrag.fromCardId !== b.seqId;
          const HEADER_W = 250;
          const boardW = typeof window !== 'undefined' ? window.innerWidth : 1400;
          const slideLeft = boardW - (b.x + b.w) < HEADER_W + 40;
          const summary = (seqEnt?.summary ?? seqEnt?.description ?? '').trim();
          const onEnter = () => enterSeqHover(b.seqId);
          const onLeave = () => leaveSeqHover(b.seqId);
          return (
            <React.Fragment key={`seqbox-${b.seqId}`}>
              <div
                // Same anchor the member-less SequenceCompact card uses, so the
                // wow tour's sequence beat resolves whether the sequence renders
                // as a card or (once it has a member scene) as this container.
                data-tour={`card-${b.seqId}`}
                onMouseDown={b.collapsed ? undefined : (e) => onSeqContainerMouseDown(e, b.seqId)}
                onMouseEnter={onEnter}
                onMouseLeave={onLeave}
                style={{
                  position: 'absolute', left: b.x, top: b.y, width: b.w, height: b.h,
                  border: `${isLinkTarget ? 2.5 : 1.5}px ${b.collapsed ? 'dashed' : 'solid'} ${hexToRgba(b.color, hovered || isLinkTarget || draggingSeqId === b.seqId ? 0.9 : 0.4)}`,
                  borderRadius: 14, background: hexToRgba(b.color, isLinkTarget ? 0.14 : draggingSeqId === b.seqId ? 0.1 : 0.05),
                  boxShadow: isLinkTarget ? `0 0 0 4px ${hexToRgba(b.color, 0.22)}` : undefined,
                  // Expanded: the whole box is a drag surface (the dead area moves
                  // the container); the member cards sit above it (higher z / later
                  // in the DOM) so they stay interactive. Collapsed: click-through.
                  pointerEvents: b.collapsed ? 'none' : 'auto',
                  cursor: b.collapsed ? 'default' : 'move',
                  zIndex: 0,
                  // Entrance: scale up from the top-left so a sequence becoming a
                  // container expands out of the card's spot instead of popping.
                  // Plays once when the box element mounts (conversion / load).
                  animation: b.collapsed ? undefined : 'cb-seqbox-in 260ms cubic-bezier(0.22,1,0.36,1)',
                  transformOrigin: 'top left',
                  // Grow/shrink in place on collapse/expand (top-left stays put), so
                  // the container animates instead of popping. Suppressed while
                  // dragging this box so the move tracks the cursor 1:1.
                  transition: liveMove
                    ? 'none'
                    : 'width 220ms cubic-bezier(0.22,1,0.36,1), height 220ms cubic-bezier(0.22,1,0.36,1), left 220ms cubic-bezier(0.22,1,0.36,1), top 220ms cubic-bezier(0.22,1,0.36,1), border-color 140ms ease',
                }}
              />
              {/* Border drag-strips — drag any edge to move the whole container.
                  Only the ~10px edges are handles; the interior stays click-through
                  so the member scene cards remain interactive. */}
              {!b.collapsed && ([
                { k: 't', x: b.x, y: b.y, w: b.w, h: 10 },
                { k: 'b', x: b.x, y: b.y + b.h - 10, w: b.w, h: 10 },
                { k: 'l', x: b.x, y: b.y, w: 10, h: b.h },
                { k: 'r', x: b.x + b.w - 10, y: b.y, w: 10, h: b.h },
              ]).map((s) => (
                <div
                  key={s.k}
                  onMouseDown={(e) => onSeqContainerMouseDown(e, b.seqId)}
                  style={{ position: 'absolute', left: s.x, top: s.y, width: s.w, height: s.h, cursor: 'move', zIndex: 1 }}
                />
              ))}
              {/* Minimal label = drag handle (header text). Toggle stays a click;
                  open the sheet from the hover header's "Open ↗". */}
              <div
                onMouseEnter={onEnter}
                onMouseLeave={onLeave}
                onMouseDown={(e) => onSeqContainerMouseDown(e, b.seqId)}
                title="Drag to move the sequence"
                style={{ position: 'absolute', left: b.x + 10, top: b.y + 6, zIndex: 32, display: 'flex', alignItems: 'center', gap: 6, cursor: 'move' }}
              >
                <button
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => setSequenceCollapsed((c) => ({ ...c, [b.seqId]: !b.collapsed }))}
                  title={b.collapsed ? 'Expand sequence' : 'Collapse sequence'}
                  style={{
                    height: 20, minWidth: 20, padding: '0 5px', borderRadius: 6,
                    border: `1px solid ${hexToRgba(b.color, 0.4)}`, background: headerBg,
                    color: b.color, fontSize: 11, fontWeight: 700, lineHeight: 1, cursor: 'pointer',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 3,
                  }}
                >
                  {b.collapsed ? `▸ ${b.count}` : '▾'}
                </button>
                <span
                  style={{
                    maxWidth: 220, height: 20, padding: '0 8px', borderRadius: 6,
                    background: headerBg, color: b.color,
                    fontSize: 11, fontWeight: 600, lineHeight: '20px',
                    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                    display: 'inline-block', userSelect: 'none',
                  }}
                >
                  {b.name || 'Sequence'}
                </span>
                <button
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => setSheetCardId(b.seqId)}
                  title="Open full sequence card"
                  style={{
                    height: 20, width: 22, borderRadius: 6,
                    border: `1px solid ${hexToRgba(b.color, 0.4)}`, background: headerBg,
                    color: b.color, fontSize: 12, fontWeight: 700, lineHeight: 1, cursor: 'pointer',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                  }}
                >
                  ↗
                </button>
              </div>
              {/* Hover header — slides out to the side with available space. */}
              <div
                onMouseEnter={onEnter}
                onMouseLeave={onLeave}
                style={{
                  position: 'absolute', top: b.y,
                  left: slideLeft ? b.x - HEADER_W - 10 : b.x + b.w + 10,
                  width: HEADER_W, zIndex: 33,
                  background: dark ? '#1a1a1e' : '#fff',
                  border: `1px solid ${hexToRgba(b.color, 0.4)}`, borderRadius: 10,
                  padding: 12, boxShadow: '0 8px 28px rgba(0,0,0,0.22)',
                  opacity: hovered ? 1 : 0,
                  transform: hovered ? 'translateX(0)' : `translateX(${slideLeft ? 8 : -8}px)`,
                  pointerEvents: hovered ? 'auto' : 'none',
                  transition: 'opacity 150ms ease, transform 150ms ease',
                }}
              >
                <div style={{ fontSize: 9, letterSpacing: 0.6, textTransform: 'uppercase', color: b.color, fontWeight: 700, marginBottom: 4 }}>
                  Sequence · {b.count} scene{b.count === 1 ? '' : 's'}
                </div>
                <div style={{ fontSize: 13, fontWeight: 600, color: dark ? '#e6e6ea' : '#1a1a1a', marginBottom: summary ? 6 : 8, lineHeight: 1.3 }}>
                  {b.name || 'Sequence'}
                </div>
                {summary && (
                  <p style={{ fontSize: 11.5, lineHeight: 1.5, color: dark ? '#aeaeb6' : '#555', margin: '0 0 8px' }}>
                    {summary.length > 170 ? summary.slice(0, 170) + '…' : summary}
                  </p>
                )}
                <button
                  onClick={() => setSheetCardId(b.seqId)}
                  style={{
                    height: 26, padding: '0 12px', borderRadius: 7, cursor: 'pointer',
                    border: `1px solid ${hexToRgba(b.color, 0.5)}`, background: hexToRgba(b.color, 0.14),
                    color: b.color, fontSize: 11.5, fontWeight: 600,
                  }}
                >
                  Open ↗
                </button>
              </div>
            </React.Fragment>
          );
        })}
        {aliveEntities.map((entity) => {
          if (ballEffects.hiddenIds.has(entity.id)) return null;
          // A sequence that owns scenes is a container: the full card is replaced
          // by the minimal name label rendered in the box layer above.
          if (ballEffects.minimizedSeqIds.has(entity.id)) return null;
          // Reified relationships render at the midpoint of their two
          // characters (tracking them), not at a stored position.
          const relMid = relMidpoints.get(entity.id);
          // Hide the bubble until it has clear space (no overlap at the midpoint).
          // A hovered line (or pill) always shows its badge, raised (below).
          if (relMid && expandedCardId !== entity.id && relOccluded.has(entity.id) && hoveredRelId !== entity.id) return null;
          // Arcs with a thread ride a ball anchored ON the thread (instead of a
          // free-floating card).
          const arcBall = entity.type === 'arc' ? arcBallById.get(entity.id) : undefined;
          const naturalPos = positions[entity.id];
          if (!naturalPos && !relMid && !arcBall) return null;
          const expanded = expandedCardId === entity.id;
          const override = ballEffects.overrides.get(entity.id);
          const displacement = ballEffects.displacements.get(entity.id);
          let renderPos: Pos;
          if (relMid) {
            renderPos = { x: relMid.x, y: relMid.y };
          } else if (arcBall) {
            // Center the ball (or, when expanded, the card) on the thread anchor.
            // While scrolling it's a small dot; at rest, the labeled pill.
            const compactBall = (arcsMoving || !!draggingId || !!draggingSeqId) && !expanded;
            const bw = expanded ? EXPANDED_W : compactBall ? ARC_DOT : ARC_BALL_W;
            const bh = expanded ? (expandedCardH > 0 ? expandedCardH : 200) : compactBall ? ARC_DOT : ARC_BALL_H;
            renderPos = { x: arcBall.pos.x - bw / 2, y: arcBall.pos.y - bh / 2 };
          } else if (override) {
            renderPos = override.pos;
          } else if (displacement) {
            renderPos = { x: naturalPos!.x + displacement.dx, y: naturalPos!.y + displacement.dy };
          } else {
            renderPos = naturalPos!;
          }
          // Board-native focus mode: the focal card glides to the anchor;
          // cards in the cleared zone shift sideways (transient, animated).
          const isFocalCard = peerForCardId === entity.id;
          if (isFocalCard && peerFocusPos) {
            renderPos = peerFocusPos;
          } else {
            const pd = peerClear.get(entity.id);
            if (pd) renderPos = pd;
          }
          return (
            <CardBox
              key={entity.id}
              entity={entity}
              pos={renderPos}
              expanded={expanded}
              isDragging={draggingId === entity.id}
              hasPeerOpen={peerForCardId === entity.id}
              isFocusMode={peerForCardId !== null}
              isFocal={isFocalCard}
              signal={signals[entity.id]}
              cardQuestions={expanded ? cardQuestionsCache[entity.id] : undefined}
              auth={auth}
              projectId={storyId}
              completedResponseIds={completedResponseIds}
              animatePosition={!!(override || displacement || relMid || (arcBall && !draggingId && !draggingSeqId) || peerClear.has(entity.id) || (isFocalCard && peerFocusPos) || focusExiting)}
              ballColor={arcBall?.color}
              ballCompact={!!arcBall && (arcsMoving || !!draggingId || !!draggingSeqId) && !expanded}
              processing={(edgesGenerating || scriptExtractionActive) && !expanded}
              onMouseDown={(e) => { if (tourBlocks('expand')) return; onCardMouseDown(e, entity.id); }}
              sceneNo={entity.type === 'event' ? sceneNoById.get(entity.id) : undefined}
              onHoverChange={
                entity.type === 'character'
                  ? (hovering) => setHoveredCardId((cur) => (hovering ? entity.id : cur === entity.id ? null : cur))
                  : entity.type === 'relationship'
                  ? (hovering) => setRelHover(hovering ? entity.id : null)
                  : undefined
              }
              raised={entity.type === 'relationship' && hoveredRelId === entity.id}
              onLinkHandleMouseDown={
                // The grid wall is about the order that's already set — no
                // drag-to-connect there (write PRECEDES from column/master).
                tourGate.active || gridActive
                  ? undefined
                  : entity.type === 'event' || entity.type === 'character' || entity.type === 'sequence'
                  ? (e) => onLinkHandleMouseDown(e, entity.id)
                  : undefined
              }
              isLinkSource={linkDrag?.fromCardId === entity.id}
              isLinkTarget={
                !!linkDrag &&
                linkDrag.moved &&
                linkDrag.overCardId === entity.id &&
                linkDrag.fromCardId !== entity.id
              }
              isSelected={selectedEventIds.has(entity.id)}
              lensColor={cardColor(entity)}
              lensDim={entity.type === 'event' || entity.type === 'sequence' ? !colorMatches(entity, colorFilter) : false}
              colorSet={data?.labelSet}
              onSetColor={entity.type === 'event' || entity.type === 'sequence' ? (c) => onSetColor(entity.id, c) : undefined}
              isArcHighlighted={
                !!highlightedArcId &&
                (entity.id === highlightedArcId ||
                  (entity.type === 'event' &&
                    (data?.edges.evokes ?? []).some(
                      (ev) =>
                        ev.event_id === entity.id && ev.arc_id === highlightedArcId,
                    )))
              }
              onAskPeer={() => { if (tourBlocks('ask')) return; setPeerForCardId(entity.id); }}
              onOpenSheet={() => { if (tourBlocks('fullcard')) return; setSheetCardId(entity.id); }}
              onDelete={() => { if (tourGate.active) return; onDeleteCard(entity.id); }}
              onPark={sandboxOn && (entity.type === 'event' || entity.type === 'character' || entity.type === 'location' || entity.type === 'sequence') ? () => { if (tourGate.active) return; onParkCard(entity.id); } : undefined}
              onRename={(newName) => { if (tourGate.active) return Promise.resolve(); return onRenameCard(entity.id, newName); }}
              onUpdateDescription={(d) => { if (tourGate.active) return Promise.resolve(); return onUpdateDescription(entity.id, d); }}
              onChangeNarrativeStatus={(next) => { if (tourGate.active) return; onChangeNarrativeStatus(entity.id, next); }}
              onQuestionsChanged={() => refreshCardQuestions(entity.id)}
              cardRef={(el) => {
                cardRefs.current[entity.id] = el;
              }}
            />
          );
        })}
        {/* R4 — structural-tie edit popover, anchored at the clicked edge's
            midpoint. Relabel / promote-to-relationship / delete. */}
        {editStructural && (
          <div
            onMouseDown={(e) => e.stopPropagation()}
            style={{
              position: 'absolute',
              left: editStructural.mx,
              top: editStructural.my,
              transform: 'translate(-50%, 10px)',
              zIndex: 130,
              width: 252,
              background: dark ? '#1a1a1e' : '#fff',
              border: dark ? '1px solid #2a2a30' : '1px solid #e2e8f0',
              borderRadius: 8,
              boxShadow: '0 8px 24px rgba(0,0,0,0.14)',
              padding: 12,
              fontFamily: 'system-ui, sans-serif',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <span style={{ fontSize: 9, letterSpacing: 0.5, textTransform: 'uppercase', color: '#94a3b8', fontWeight: 600 }}>
                {editStructural.isNew ? 'Label this tie' : 'Edit tie'}
              </span>
              <button onClick={closeStructuralEditor} style={{ border: 'none', background: 'none', cursor: 'pointer', color: dark ? '#63636d' : '#bbb', fontSize: 14, lineHeight: 1, padding: 0 }}>✕</button>
            </div>
            <input
              value={structDraft}
              onChange={(e) => setStructDraft(e.target.value)}
              placeholder="e.g. mentor of, rival, sibling"
              autoFocus
              onKeyDown={(e) => {
                if (e.key === 'Enter' && structDraft.trim() && !structBusy) {
                  queueStructuralSet(editStructural.from, editStructural.to, structDraft.trim());
                }
              }}
              style={{ width: '100%', boxSizing: 'border-box', padding: '6px 8px', fontSize: 12, border: dark ? '1px solid #2a2a30' : '1px solid #e2e8f0', borderRadius: 6, outline: 'none', color: dark ? '#e6e6ea' : '#222' }}
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 10 }}>
              <button
                disabled={structBusy || !structDraft.trim()}
                onClick={() => queueStructuralSet(editStructural.from, editStructural.to, structDraft.trim())}
                style={{ padding: '5px 12px', fontSize: 11.5, fontWeight: 500, border: 'none', borderRadius: 6, background: structBusy || !structDraft.trim() ? '#eee' : PEER_BLUE, color: structBusy || !structDraft.trim() ? '#999' : '#fff', cursor: structBusy || !structDraft.trim() ? 'not-allowed' : 'pointer' }}
              >
                Save
              </button>
              <button
                disabled={structBusy}
                onClick={() => runStructural(() => promoteStructuralToRelationship({ projectId: storyId!, fromId: editStructural.from, toId: editStructural.to, kind: structDraft.trim() || undefined }, auth!.token))}
                title="Turn this tie into a reified relationship card"
                style={{ padding: '5px 10px', fontSize: 11.5, fontWeight: 500, border: `1px solid ${hexToRgba(getEntityColor('relationship'), 0.5)}`, borderRadius: 6, background: dark ? '#1a1a1e' : '#fff', color: getEntityColor('relationship'), cursor: structBusy ? 'not-allowed' : 'pointer' }}
              >
                Promote ↗
              </button>
              <button
                disabled={structBusy}
                onClick={() => queueStructuralDelete(editStructural.from, editStructural.to)}
                style={{ marginLeft: 'auto', padding: '5px 10px', fontSize: 11.5, fontWeight: 500, border: 'none', borderRadius: 6, background: 'none', color: '#dc2626', cursor: structBusy ? 'not-allowed' : 'pointer' }}
              >
                Delete
              </button>
            </div>
          </div>
        )}
        {/* Category balls — Characters / Arcs / Locations / Backstory. Pinned
            to the top of the visible canvas (position:fixed → smooth as you
            scroll). Shown only when the category is balled (Locations/Backstory
            always; Characters/Arcs once scrolled past their cards). Drag to slide
            along the row; click to deal the members out into view. */}
        {ballEffects.clusters.map((c) => {
          if (!c.balled || c.count === 0) return null;
          const stored = c.pos ?? positions[c.id];
          if (!stored) return null;
          // Pinned → fixed at the viewport top; free → absolute at canvas pos
          // (a projection-specific c.pos wins over the stored draggable spot).
          const pos = c.pinned
            ? { x: canvasLeftPx + stored.x, y: stickyTopPx + BALL_RAIL_PAD }
            : { x: stored.x, y: stored.y };
          return (
            <BallChip
              key={c.id}
              label={c.label}
              noun={CLUSTER_META[c.id].noun}
              color={c.color}
              count={c.count}
              pos={pos}
              pinned={c.pinned}
              expanded={c.expanded}
              isDragging={draggingId === c.id}
              isFocusMode={peerForCardId !== null}
              onMouseDown={(e) => onCardMouseDown(e, c.id)}
            />
          );
        })}

        {/* Grid placement surface (Placement Control v1c) — canvas-local so
            the toolbar and the braindump dock stay visible and usable. Also
            mounts mid-drag as the spine drop's surface (same seams, drops
            instead of taps). */}
        {gridMounted && data && (() => {
          // Wall geometry = the VISIBLE canvas slice in canvas coords, not the
          // canvas element: canvasW tracks content extent and can be far wider
          // than the screen (the clipped-right-margin bug). CSS zoom scales
          // rects, so divide back. The grid freezes these at mount.
          const z = zoomRef.current || 1;
          const rect = canvasRef.current?.getBoundingClientRect();
          const winW = typeof window !== 'undefined' ? window.innerWidth : 1400;
          const viewW = rect
            ? Math.max(0, Math.min(rect.right, winW) - Math.max(rect.left, 0)) / z
            : winW;
          const viewOrigin = rect
            ? { x: Math.max(0, -rect.left) / z, y: Math.max(0, -rect.top) / z }
            : { x: 0, y: 0 };
          // Compare focus (a strip row is expanded): the wall goes view-only,
          // centered on the target. The panel drawer covers the right 420
          // visual px, so the wall wraps in what remains. A live drag wins
          // over focus (drag start clears the spotlight).
          const focusInfo = !placingStaged && stagedSpotlight
            ? {
                id: stagedSpotlight.targetId,
                // SELF-focus (an altitude row looking at its own card): no
                // ghost pill — there is no incoming card, the card on the
                // wall IS the subject.
                ghostTitle: stagedSpotlight.targetId === stagedSpotlight.cardId
                  ? undefined
                  : stagedRows.find((r) => r.cardId === stagedSpotlight.cardId)?.title,
              }
            : null;
          const effViewW = focusInfo ? Math.max(0, viewW - 420 / z) : viewW;
          return (
          <PlacementGrid
            open={gridOpen}
            onExited={() => setGridMounted(false)}
            select={wrapSeq
              ? { selectedIds: wrapSeq.selected, onToggle: toggleWrapSelect }
              : arcTag
                ? { selectedIds: arcTag.selected, onToggle: toggleArcTag, anyScene: true, accent: getEntityColor('arc') }
                : null}
            dropCard={placingStaged
              ? {
                  title: placingStagedRow?.title ?? String((data.entities.find((e) => e.id === placingStaged.cardId) ?? {}).working_title ?? ''),
                  // Sections get chain semantics on the wall (no nest, no merge).
                  kind: (placingStagedRow?.kind
                    ?? ((data.entities.find((e) => e.id === placingStaged.cardId) ?? {}).type === 'sequence' ? 'section' : 'scene')) as 'scene' | 'section',
                }
              : null}
            onDrop={onPlaceStagedDrop}
            noMerge={!!placingStaged?.fresh}
            onLeaveUnplaced={placingStaged?.fresh ? () => {
              setPlacingStaged(null);
              setLinkNotice('Left unplaced — connect it any time with the link orb.');
            } : undefined}
            viewOrigin={viewOrigin}
            focus={focusInfo}
            entities={placingStaged ? aliveEntities.filter((e) => e.id !== placingStaged.cardId) : aliveEntities}
            contains={data.edges?.contains ?? []}
            seqChain={[
              ...(data.edges?.sequence_precedes ?? []),
              ...(data.edges?.precedes ?? []),
              ...(data.edges?.cross_precedes ?? []),
            ]}
            eventOrder={(() => {
              const scenes = aliveEntities.filter((e) => e.type === 'event');
              const base = scenes
                .map((e) => e.id)
                .sort((a, b) => (sceneNoById.get(a) ?? 1e9) - (sceneNoById.get(b) ?? 1e9) || eventOrder.indexOf(a) - eventOrder.indexOf(b));
              // Regroup members with their section (Ben 2026-09-02): an
              // unordered member has no SC number, sorts to the tail, and the
              // drape then traces its section as two separate runs. Pulling
              // members contiguous keeps one drape; unordered members land at
              // the END of their run - the slot "Keep it where it sits"
              // confirms.
              const entById = new Map(aliveEntities.map((e) => [e.id, e]));
              const containerOf = new Map<string, string>();
              for (const c of data.edges?.contains ?? []) {
                if (entById.get(c.from)?.type === 'sequence' && entById.get(c.to)?.type === 'event') {
                  containerOf.set(c.to, c.from);
                }
              }
              const emitted = new Set<string>();
              const out: string[] = [];
              for (const id of base) {
                if (emitted.has(id)) continue;
                const seq = containerOf.get(id);
                if (!seq) { out.push(id); emitted.add(id); continue; }
                for (const m of base.filter((x) => containerOf.get(x) === seq && !emitted.has(x))) {
                  out.push(m); emitted.add(m);
                }
              }
              return out;
            })()}
            positions={positions}
            canvasWidth={effViewW}
            onPick={(pick) => placingStaged ? onPlaceStagedDrop(pick) : setDockIntent({
              mode: 'spot', targetId: pick.targetId, targetTitle: pick.targetTitle,
              ...(pick.containment ? { containment: pick.containment } : {}),
              ...(pick.position ? { position: pick.position } : {}),
              ...(pick.action ? { action: pick.action } : {}),
            })}
            onCancel={() => {
              setPlacingStaged(null);
              setStagedSpotlight(null);
              setWrapSeq(null);
              setArcTag((a) => { if (a) setSheetCardId(a.arcId); return null; }); // back to the sheet untouched
              setDockIntent((cur) => (cur.mode === 'picking' ? { mode: 'auto' } : cur));
            }}
            dark={dark}
          />
          );
        })()}

        {/* Strip spotlight: the compare view is now the WALL in focus mode
            (mounted above with the placement grid) - the board morphs into
            reading order, the target cell rings peer-blue, and the viewport
            centers on it. The old on-board vignette + ghost went with it. */}

        {/* Focus scrim — BOARD-scoped (inside the canvas, so the toolbar and
            panels stay live). Sits above ordinary cards (z 1/20), below the
            focal+peer pair (145). A blue ambient lamp radiates from the pair
            (the peer's analog of the orange dock glow) over a soft vignette.
            Pointer-events: none — dimmed cards already disable their own. */}
        {peerEntity && peerFocusPos && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              pointerEvents: 'none',
              background: dark
                ? `radial-gradient(ellipse 880px 580px at ${peerFocusPos.x + (EXPANDED_W + PEER_GAP + PEER_CARD_W) / 2}px ${peerFocusPos.y + 280}px, ${hexToRgba(PEER_BLUE, 0.07)} 0%, transparent 60%), radial-gradient(ellipse 1100px 760px at ${peerFocusPos.x + (EXPANDED_W + PEER_GAP + PEER_CARD_W) / 2}px ${peerFocusPos.y + 280}px, rgba(8,9,13,0.26) 0%, rgba(8,9,13,0.44) 60%, rgba(8,9,13,0.58) 100%)`
                : `radial-gradient(ellipse 880px 580px at ${peerFocusPos.x + (EXPANDED_W + PEER_GAP + PEER_CARD_W) / 2}px ${peerFocusPos.y + 280}px, ${hexToRgba(PEER_BLUE, 0.06)} 0%, transparent 60%), radial-gradient(ellipse 1100px 760px at ${peerFocusPos.x + (EXPANDED_W + PEER_GAP + PEER_CARD_W) / 2}px ${peerFocusPos.y + 280}px, rgba(250,246,238,0.38) 0%, rgba(244,236,222,0.52) 60%, rgba(238,228,210,0.66) 100%)`,
              zIndex: 100,
              transition: 'opacity 280ms ease-out',
            }}
          />
        )}

        {peerEntity && peerPos && auth && storyId && (
          <FloatingPeerCard
            key={peerEntity.id}
            entity={peerEntity}
            projectId={storyId}
            userId={auth.userId}
            token={auth.token}
            pos={peerPos}
            onClose={() => setPeerForCardId(null)}
            completedResponseIds={completedResponseIds}
            onCardQuestionsChanged={() => refreshCardQuestions(peerEntity.id)}
            onCascadeFallbackRefresh={() => refreshEntitiesRef.current()}
            onResponseSubmitted={() => { setSubmissionCount((c) => c + 1); setPendingCascades((c) => c + 1); }}
            getGraphPayload={() => dataRef.current}
            getFocalStreaming={(id) => streamedIdsRef.current.has(id)}
          />
        )}
      </div>

      {/* New → Sequence form over the wall picker. */}
      {arcTag && (
        <div
          style={{
            position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
            zIndex: 160, display: 'flex', alignItems: 'center', gap: 10,
            padding: '10px 14px', borderRadius: 12,
            background: theme === 'dark' ? 'rgba(20,22,28,0.97)' : 'rgba(255,255,255,0.98)',
            border: `1.5px solid ${getEntityColor('arc')}`, boxShadow: '0 8px 28px rgba(0,0,0,0.3)',
            fontFamily: 'system-ui, sans-serif', fontSize: 12.5, color: theme === 'dark' ? '#e8e8ec' : '#222',
          }}
        >
          <span style={{ color: theme === 'dark' ? '#8b8b96' : '#777', whiteSpace: 'nowrap' }}>
            {arcTag.busy
              ? 'Tagging…'
              : arcTag.selected.size > 0
                ? `${arcTag.selected.size} scene${arcTag.selected.size === 1 ? '' : 's'} on this arc`
                : 'Tap the scenes this arc runs through'}
          </span>
          <button
            onClick={async () => {
              if (!auth || !storyId || arcTag.busy) return;
              const a = arcTag;
              setArcTag({ ...a, busy: true });
              const already = new Set(
                (dataRef.current?.edges?.evokes ?? []).filter((e) => e.arc_id === a.arcId).map((e) => e.event_id),
              );
              try {
                for (const id of a.selected) {
                  if (already.has(id)) continue;
                  await tagEventEvokes({ eventId: id, arcId: a.arcId, projectId: storyId }, auth.token);
                }
                await refreshEntities();
              } catch (err) {
                setLinkError('Some tags failed to save; the timeline shows what landed.');
                console.warn('[corkboard] arc tagging failed:', err);
              }
              setArcTag(null);
              setSheetCardId(a.arcId); // back to the sheet, timeline populated
            }}
            disabled={arcTag.busy || arcTag.selected.size === 0}
            style={{
              padding: '7px 12px', borderRadius: 8, border: 'none', fontWeight: 700, fontSize: 12.5, cursor: 'pointer', fontFamily: 'inherit',
              background: getEntityColor('arc'), color: '#fff',
              opacity: arcTag.selected.size === 0 ? 0.45 : arcTag.busy ? 0.7 : 1, whiteSpace: 'nowrap',
            }}
          >
            {arcTag.busy ? 'Tagging…' : `Tag ${arcTag.selected.size || ''}`.trim()}
          </button>
          <button
            onClick={() => { const id = arcTag.arcId; setArcTag(null); setSheetCardId(id); }}
            style={{ background: 'transparent', border: 'none', color: theme === 'dark' ? '#8b8b96' : '#777', cursor: 'pointer', fontSize: 12.5, fontFamily: 'inherit', whiteSpace: 'nowrap' }}
          >
            cancel (Esc)
          </button>
        </div>
      )}

      {wrapSeq && (
        <div
          style={{
            position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
            zIndex: 160, display: 'flex', alignItems: 'center', gap: 10,
            padding: '10px 14px', borderRadius: 12,
            background: theme === 'dark' ? 'rgba(20,22,28,0.97)' : 'rgba(255,255,255,0.98)',
            border: `1.5px solid ${getEntityColor('sequence')}`, boxShadow: '0 8px 28px rgba(0,0,0,0.3)',
            fontFamily: 'system-ui, sans-serif', fontSize: 12.5, color: theme === 'dark' ? '#e8e8ec' : '#222',
          }}
        >
          <span style={{ color: theme === 'dark' ? '#8b8b96' : '#777', whiteSpace: 'nowrap' }}>
            {wrapSeq.busy
              ? 'Creating…'
              : wrapSeq.selected.size > 0
                ? `${wrapSeq.selected.size} scene${wrapSeq.selected.size === 1 ? '' : 's'} picked`
                : 'Tap loose scenes, or create it empty'}
          </span>
          <input
            autoFocus
            value={wrapSeq.name}
            onChange={(e) => setWrapSeq((w) => (w ? { ...w, name: e.target.value } : w))}
            onKeyDown={(e) => { if (e.key === 'Enter' && !wrapSeq.busy) onCreateWrapSequence(wrapSeq.selected.size > 0); }}
            disabled={wrapSeq.busy}
            placeholder="Sequence name"
            className="cb-cc-field"
            style={{
              width: 240, padding: '7px 10px', borderRadius: 8, fontSize: 13, fontFamily: 'inherit',
              border: `1px solid ${hexToRgba(getEntityColor('sequence'), 0.55)}`, outline: 'none',
              background: theme === 'dark' ? '#15161b' : '#fff', color: 'inherit',
            }}
          />
          <button
            onClick={() => onCreateWrapSequence(true)}
            disabled={wrapSeq.busy || wrapSeq.selected.size === 0}
            style={{
              padding: '7px 12px', borderRadius: 8, border: 'none', fontWeight: 700, fontSize: 12.5, cursor: 'pointer', fontFamily: 'inherit',
              background: getEntityColor('sequence'), color: '#fff',
              opacity: wrapSeq.selected.size === 0 ? 0.45 : wrapSeq.busy ? 0.7 : 1,
              whiteSpace: 'nowrap', transform: wrapSeq.busy ? 'scale(0.97)' : 'none', transition: 'transform 80ms, opacity 120ms',
            }}
          >
            {wrapSeq.busy && wrapSeq.selected.size > 0 ? 'Wrapping…' : wrapSeq.selected.size > 0 ? `Wrap ${wrapSeq.selected.size}` : 'Wrap'}
          </button>
          <button
            onClick={() => onCreateWrapSequence(false)}
            disabled={wrapSeq.busy}
            style={{
              padding: '7px 12px', borderRadius: 8, fontWeight: 600, fontSize: 12.5, cursor: 'pointer', fontFamily: 'inherit',
              background: 'transparent', color: getEntityColor('sequence'), border: `1px solid ${getEntityColor('sequence')}`,
              whiteSpace: 'nowrap', opacity: wrapSeq.busy ? 0.7 : 1,
              transform: wrapSeq.busy ? 'scale(0.97)' : 'none', transition: 'transform 80ms, opacity 120ms',
            }}
          >
            {wrapSeq.busy && wrapSeq.selected.size === 0 ? 'Creating…' : 'Create empty'}
          </button>
          <button
            onClick={() => setWrapSeq(null)}
            style={{ background: 'transparent', border: 'none', color: theme === 'dark' ? '#8b8b96' : '#777', cursor: 'pointer', fontSize: 12.5, fontFamily: 'inherit', whiteSpace: 'nowrap' }}
          >
            cancel (Esc)
          </button>
        </div>
      )}

      {/* Link-action toast — confirms drag-to-connect actions that leave no
          connector on the board (cast adds, structural ties), and surfaces link
          errors. Bottom-center, auto-clears. */}
      {(linkNotice || linkError) && (
        <div
          style={{
            position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
            zIndex: 160, padding: '10px 16px', borderRadius: 10,
            background: linkError ? (theme === 'dark' ? '#3a1d1d' : '#fee2e2') : (theme === 'dark' ? '#1c2a1f' : '#ecfdf3'),
            color: linkError ? (theme === 'dark' ? '#fca5a5' : '#b91c1c') : (theme === 'dark' ? '#86efac' : '#15803d'),
            border: `1px solid ${linkError ? (theme === 'dark' ? '#7f1d1d' : '#fecaca') : (theme === 'dark' ? '#2f5e2f' : '#bbf7d0')}`,
            fontSize: 13, fontWeight: 600, boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
            maxWidth: 440, textAlign: 'center',
          }}
          onClick={() => { setLinkNotice(null); setLinkError(null); }}
        >
          {linkError ?? linkNotice}
          {!linkError && linkNoticeAction && (
            <button
              onClick={(e) => { e.stopPropagation(); linkNoticeAction.run(); }}
              style={{
                marginLeft: 12, background: 'transparent', border: `1px solid ${theme === 'dark' ? '#2f5e2f' : '#bbf7d0'}`,
                color: 'inherit', borderRadius: 6, padding: '2px 9px', fontSize: 12, fontWeight: 700,
                cursor: 'pointer', fontFamily: 'inherit',
              }}
            >
              {linkNoticeAction.label}
            </button>
          )}
        </div>
      )}

      {/* THE BRAINDUMP RECEIPT. Sits ON the board, never over it: no scrim, no
          drawer, the cards stay workable underneath. Above the panel's z so it
          is readable even when the writer opens the questions, and beside the
          drawer rather than on top of it. */}
      {/* Hidden while the questions panel or the placement wall is up, back the
          moment either closes (Ben, 2026-09-09). Answering is a full-surface
          act: the panel scrims the board and the wall morphs it, and a receipt
          floating over either one is in the way of the thing it sent you to
          do. It is not dismissed, only stood down, so its state survives. */}
      {receipt && !rightPanelOpen && placingStaged === null && (() => {
        // stagedRows already holds only pending rows, so the count falls to
        // zero on its own as the writer answers: the receipt tracks the dump
        // rather than describing the instant it finished.
        const pending = stagedRows.length;
        return (
          <div
            style={{
              position: 'fixed', zIndex: 200,
              // Parked: exactly where the writer left it. Unparked: the default
              // berth, which rides stickyTopPx so it sits under the toolbar in
              // both its in-flow and stuck states rather than over it.
              ...(receiptPos
                ? { left: receiptPos.x, top: receiptPos.y }
                : { top: stickyTopPx + 8, right: 20, transition: 'top 140ms linear' }),
            }}
          >
            <Receipt
              dragging={receiptDragging}
              onHandleDown={(e) => {
                const box = (e.currentTarget as HTMLElement).closest('[data-receipt]') as HTMLElement | null;
                const host = box?.parentElement ?? null;
                if (!host) return;
                const r = host.getBoundingClientRect();
                receiptDragRef.current = { dx: e.clientX - r.left, dy: e.clientY - r.top };
                setReceiptPos({ x: r.left, y: r.top });
                setReceiptDragging(true);
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                e.preventDefault();
              }}
              onHandleMove={(e) => {
                const d = receiptDragRef.current;
                if (!d) return;
                // Clamped so it can never be parked off-screen; a receipt the
                // writer cannot reach is worse than one in the way.
                const w = 336, h = 120;
                setReceiptPos({
                  x: Math.min(Math.max(8, e.clientX - d.dx), window.innerWidth - w - 8),
                  y: Math.min(Math.max(8, e.clientY - d.dy), window.innerHeight - h),
                });
              }}
              onHandleUp={(e) => {
                receiptDragRef.current = null;
                setReceiptDragging(false);
                try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* already released */ }
              }}
              groups={receipt.groups}
              tail={receipt.tail}
              bars={receipt.bars}
              pending={pending}
              eyebrow={receipt.eyebrow}
              ledeEmpty={receipt.ledeEmpty}
              mintedSequences={receipt.mintedSequences}
              onJump={(cardId) => {
                // The card carries data-tour="card-<id>" (cards.tsx), which is
                // the only stable handle on a canvas that positions by
                // transform rather than scroll. Logged because a silent no-op
                // here is indistinguishable from a dead click (live, 2026-09-09).
                const el = document.querySelector(`[data-tour="card-${cardId}"]`);
                if (!el) { setExpandedCardId(cardId); return; }
                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                // Mark it while the scroll lands. The class is safe to set by
                // hand: CardBox sets style and data-tour but never className,
                // so React has nothing to clobber it with.
                document.querySelectorAll('.ff-jump-hit').forEach((n) => n.classList.remove('ff-jump-hit'));
                if (jumpHitTimerRef.current) window.clearTimeout(jumpHitTimerRef.current);
                el.classList.add('ff-jump-hit');
                jumpHitTimerRef.current = window.setTimeout(() => {
                  el.classList.remove('ff-jump-hit');
                  jumpHitTimerRef.current = null;
                }, 1900);
              }}
              onAnswer={() => { setPanelForceSection('staged'); setRightPanelOpen(true); }}
              onLater={dismissReceipt}
              onDone={dismissReceipt}
            />
          </div>
        );
      })()}

      {/* Receipts — top-right, stacked. Cascades and braindumps both land here.
          Arc suggestions used to stack here too; they now live in a right-side
          drawer opened from the toolbar badge. */}
      {cascadeState.activeToasts.length > 0 && (
        <div
          style={{
            position: 'fixed',
            top: 20,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            // ABOVE the questions panel, and beside it (Ben, 2026-09-09). The
            // panel is a full-screen scrim at z-180 that auto-opens whenever a
            // dump raises a question, so at z-150 the receipt for that same
            // dump was covered the instant it appeared. It also slides clear of
            // the drawer rather than sitting on top of it: both are answers to
            // "what just happened", and they should be readable together.
            zIndex: 200,
            right: rightPanelOpen ? 420 + 24 : 20,
            transition: 'right 180ms cubic-bezier(0.32,0.72,0,1)',
            maxWidth: 380,
          }}
        >
          {cascadeState.activeToasts.map((toast) => (
            <CascadeToast
              key={toast.cardResponseId}
              source={toast.source ?? 'cascade'}
              factCount={toast.factCount ?? 0}
              newEntities={
                toast.crossCardLandings.length > 0
                  ? toast.crossCardLandings
                  : toast.newEntities
              }
              onCollapseToTray={() => cascadeState.dismissToast(toast.cardResponseId)}
              onViewDetails={() => cascadeState.openSummaryPanel(toast)}
            />
          ))}
        </div>
      )}

      {/* FIL-642 — the sandbox's doorway, left side, opposite the confirm
          panel. Behind `ff-sandbox` (localStorage). Read-only: counts and
          stickies; nothing is answered from the master. Hidden while a spine
          drop is mid-drag so the grid keeps the whole board. */}
      {sandboxOn && placingStaged === null && (
        <SandboxDoorway
          fragments={data.fragments ?? []}
          badges={data.badges ?? []}
          entities={aliveEntities}
          onOpenCard={(cardId) => setSheetCardId(cardId)}
          onOpenBoard={() => playPageWipe('right', () => routerNavigate(`/freeform/${storyId}/sandbox`))}
          top={stickyTopPx + 8}
        />
      )}

      {/* D'-9 — arc-suggestion right-side drawer. Toolbar badge toggles. */}
      {rightPanelOpen && (
        <RightPanel
          information={data.information ?? []}
          suggestions={arcSuggestions}
          staged={stagedRowsOrdered}
          onAnswerStaged={(cardId, answer) => { setStagedSpotlight(null); onAnswerStaged(cardId, answer); }}
          onStagedSpotlight={onStagedSpotlight}
          onPlaceDragStart={(cardId) => { setStagedSpotlight(null); setPlacingStaged({ cardId }); }}
          onConfirmSlot={onConfirmSlot}
          onPark={sandboxOn ? onParkCard : undefined}
          onPlaceDragEnd={() => setPlacingStaged(null)}
          hidden={placingStaged !== null}
          arcs={aliveEntities.filter((e) => e.type === 'arc' && !String((e as any).character_id ?? ''))}
          locations={aliveEntities.filter((e) => e.type === 'location')}
          occursIn={data.edges?.occurs_in ?? []}
          signals={signals}
          entities={aliveEntities}
          auth={auth}
          projectId={storyId ?? ''}
          onAcceptSuggestion={onAcceptArcSuggestion}
          onDismissSuggestion={onDismissArcSuggestion}
          onOpenCard={(cardId) => setSheetCardId(cardId)}
          onEntitiesChanged={refreshEntities}
          onClose={() => { panelAutoRef.current = false; setStagedSpotlight(null); setRightPanelOpen(false); }}
          openSection={panelForceSection}
        />
      )}

      {/* Recent updates tray — bottom-right corner. */}
      {cascadeState.trayEntries.length > 0 && (
        <div
          style={{
            position: 'fixed',
            bottom: 20,
            right: 20,
            zIndex: 140,
            maxWidth: 380,
          }}
        >
          <RecentUpdatesTray
            entries={cascadeState.trayEntries}
            onEntryClick={cascadeState.openSummaryPanel}
            onClearViewed={cascadeState.clearViewedFromTray}
          />
        </div>
      )}

      {/* Cascade summary panel — opens when writer clicks a toast or tray
          entry. Centered modal. */}
      {cascadeState.summaryPanelTarget && (
        <div
          onClick={cascadeState.closeSummaryPanel}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.4)',
            zIndex: 180,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 32,
          }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ maxWidth: 560, width: '100%' }}>
            <CascadeSummaryPanel
              event={cascadeState.summaryPanelTarget}
              originatingCardLabel={resolveCardLabel(
                cascadeState.summaryPanelTarget.originatingCardId,
              )}
              onClose={cascadeState.closeSummaryPanel}
            />
          </div>
        </div>
      )}

      {/* Script-drop overlay — shown while a file is dragged over the board.
          pointer-events:none so the drop still reaches the window handler. */}
      {scriptDragOver && (
        <div
          style={{
            position: 'fixed', inset: 0, zIndex: 300, pointerEvents: 'none',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: dark ? 'rgba(10,10,12,0.72)' : 'rgba(250,250,250,0.78)',
            backdropFilter: 'blur(2px)', WebkitBackdropFilter: 'blur(2px)',
          }}
        >
          <div
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14,
              padding: '40px 56px', borderRadius: 18,
              border: `2px dashed ${hexToRgba('#ff6b35', 0.7)}`,
              background: dark ? 'rgba(23,23,27,0.85)' : 'rgba(255,255,255,0.9)',
              boxShadow: `0 0 60px ${hexToRgba('#ff6b35', 0.18)}`,
              textAlign: 'center', fontFamily: 'system-ui, sans-serif',
            }}
          >
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#ff6b35" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2Z" />
              <path d="M14 2v6h6" />
              <path d="M12 18v-6" />
              <path d="m9 15 3-3 3 3" />
            </svg>
            <div style={{ fontSize: 17, fontWeight: 600, color: dark ? '#ededf1' : '#1d2230' }}>
              Drop your screenplay
            </div>
            <div style={{ fontSize: 12.5, color: dark ? '#9a9aa4' : '#777', maxWidth: 280, lineHeight: 1.5 }}>
              We’ll read the PDF, Final Draft, Fade In or Fountain file and extract its scenes, characters, and locations into cards.
            </div>
          </div>
        </div>
      )}

      {/* Trash overlay (§9). */}
      {trashOpen && (
        <TrashOverlay
          entities={deletedEntities}
          onRestore={(cardId) => {
            onRestoreCard(cardId);
          }}
          onClose={() => setTrashOpen(false)}
        />
      )}

      {/* D'-8 — floating "Create arc from N events" action. Surfaces only
          when at least one Event is selected via shift / meta-click. */}
      {selectedEventIds.size > 0 && (
        <div
          style={{
            position: 'fixed',
            top: 20,
            right: 20,
            zIndex: 130,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            background: dark ? '#1a1a1e' : '#fff',
            border: `2px solid ${getEntityColor('arc')}`,
            borderRadius: 6,
            padding: '8px 12px',
            boxShadow: '0 4px 14px rgba(0,0,0,0.12)',
            fontFamily: 'system-ui, sans-serif',
          }}
        >
          <span style={{ fontSize: 12, color: dark ? '#c2c2ca' : '#444' }}>
            {selectedEventIds.size} event{selectedEventIds.size === 1 ? '' : 's'} selected
          </span>
          <button
            type="button"
            onClick={openCreateArcFromEventsModal}
            style={{
              fontSize: 12,
              fontWeight: 500,
              padding: '5px 10px',
              borderRadius: 4,
              border: 'none',
              background: getEntityColor('arc'),
              color: '#fff',
              cursor: 'pointer',
              fontFamily: 'system-ui, sans-serif',
            }}
            title="Create a new Arc card from the selected events"
          >
            + Create arc
          </button>
          <button
            type="button"
            onClick={() => setSelectedEventIds(new Set())}
            style={{
              fontSize: 11,
              color: dark ? '#82828c' : '#888',
              background: 'transparent',
              border: 'none',
              cursor: 'pointer',
              padding: 0,
            }}
            title="Clear selection"
          >
            clear
          </button>
        </div>
      )}

      {/* D'-8 — "Create arc from N events" modal. */}
      {createArcFromEventsOpen && (
        <CreateArcFromEventsModal
          arcKind={createArcFromEventsKind}
          setArcKind={setCreateArcFromEventsKind}
          name={createArcFromEventsName}
          setName={setCreateArcFromEventsName}
          description={createArcFromEventsDesc}
          setDescription={setCreateArcFromEventsDesc}
          eventLabels={Array.from(selectedEventIds).map((id) => {
            const e = data?.entities.find((x) => x.id === id);
            return {
              id,
              label: e?.working_title ?? e?.working_name ?? id,
              narrativeStatus: e?.narrative_status,
            };
          })}
          submitting={createArcFromEventsSubmitting}
          error={createArcFromEventsError}
          onSubmit={onSubmitArcFromEvents}
          onCancel={closeCreateArcFromEventsModal}
        />
      )}

      {/* D'-10 — supersession modal opens when flipping an event to
          backstory would invalidate existing EVOKES per Q7. Writer picks
          per-arc resolution (demote to touches OR remove) before the
          flip commits. */}
      {supersession && (
        <SupersessionModal
          payload={supersession}
          eventTitle={
            data?.entities.find((e) => e.id === supersession.cardId)?.working_title ??
            data?.entities.find((e) => e.id === supersession.cardId)?.working_name ??
            supersession.cardId
          }
          onCancel={() => setSupersession(null)}
          onResolve={onResolveSupersession}
        />
      )}

      {/* Create-card modal (§7) — also handles Arc creation (D'-5) via the
          same chrome, with an ArcKind picker rendered when kind === 'arc'.
          For kind='event', surfaces a "Follows" picker so the new beat
          lands in the throughline immediately. */}
      {createKind && (
        <CreateCardModal
          kind={createKind}
          arcKind={createArcKind}
          setArcKind={setCreateArcKind}
          name={createName}
          setName={setCreateName}
          description={createDesc}
          setDescription={setCreateDesc}
          precededBy={createPrecededBy}
          setPrecededBy={setCreatePrecededBy}
          insideSequence={createIntoSequenceId ? (() => {
            const sq = (data?.entities ?? []).find((e) => e.id === createIntoSequenceId);
            return { id: createIntoSequenceId, name: String(sq?.working_title ?? sq?.working_name ?? '') };
          })() : null}
          eventOptions={(data?.entities ?? [])
            .filter((e) => e.type === 'event' && !e.deleted_at && e.staged !== '1')
            .map((e) => ({
              id: e.id,
              label: e.working_title ?? e.working_name ?? e.id,
              narrativeStatus: e.narrative_status,
            }))
            .sort((a, b) => a.label.localeCompare(b.label))}
          submitting={createSubmitting}
          error={createError}
          collision={createCollision}
          onSubmit={onSubmitCreate}
          onOpenCollision={onOpenCollision}
          onCancel={closeCreateModal}
        />
      )}

      {/* + New → Information modal — fact summary + establishing scene. */}
      {createInfoOpen && (
        <div
          onClick={(e) => { if (e.target === e.currentTarget) setCreateInfoOpen(false); }}
          style={{
            position: 'fixed', inset: 0, zIndex: 190, background: 'rgba(20,20,20,0.32)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontFamily: 'system-ui, sans-serif',
          }}
        >
          <div style={{ width: 460, background: dark ? '#1a1a1e' : '#fff', borderRadius: 12, border: dark ? '1px solid #2a2a30' : '1px solid #ece5d7', boxShadow: '0 18px 50px rgba(15,18,30,0.22)', padding: 18 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <span style={{ width: 9, height: 9, borderRadius: '50%', background: INFO_ACCENT }} />
              <span style={{ fontSize: 13, fontWeight: 700, color: dark ? '#e6e6ea' : '#1d2230' }}>New information</span>
            </div>
            <textarea
              value={createInfoSummary}
              onChange={(e) => setCreateInfoSummary(e.target.value)}
              autoFocus
              placeholder="The fact itself — e.g. 'The Wife is having an affair'"
              rows={3}
              style={{
                width: '100%', boxSizing: 'border-box', resize: 'vertical', minHeight: 64,
                padding: '9px 11px', fontSize: 13, lineHeight: 1.5, fontFamily: 'inherit',
                border: dark ? '1px solid #2a2a30' : '1px solid #e3e5ea', borderRadius: 8, outline: 'none',
                background: dark ? '#1d1d22' : '#f7f8fa', color: dark ? '#e6e6ea' : '#1d2230', marginBottom: 10,
              }}
            />
            <div style={{ fontSize: 10, letterSpacing: 0.5, textTransform: 'uppercase', color: dark ? '#82828c' : '#888', fontWeight: 600, marginBottom: 4 }}>
              Established in
            </div>
            <select
              value={createInfoEventId}
              onChange={(e) => setCreateInfoEventId(e.target.value)}
              style={{
                width: '100%', boxSizing: 'border-box', padding: '7px 9px', fontSize: 12.5,
                border: dark ? '1px solid #2a2a30' : '1px solid #e3e5ea', borderRadius: 8, background: dark ? '#1a1a1e' : '#fff',
                color: createInfoEventId ? '#1d2230' : '#999', fontFamily: 'inherit', marginBottom: 12,
              }}
            >
              <option value="">Choose the scene where this is established…</option>
              {(data?.entities ?? [])
                .filter((e) => e.type === 'event' && !e.deleted_at && e.staged !== '1')
                .map((e) => ({ id: e.id, label: e.working_title ?? e.working_name ?? e.id }))
                .sort((a, b) => a.label.localeCompare(b.label))
                .map((o) => (
                  <option key={o.id} value={o.id}>{o.label}</option>
                ))}
            </select>
            {createInfoError && (
              <div style={{ fontSize: 11.5, color: '#dc2626', marginBottom: 10 }}>{createInfoError}</div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                onClick={() => setCreateInfoOpen(false)}
                style={{ height: 30, padding: '0 12px', fontSize: 12, fontWeight: 600, border: dark ? '1px solid #2a2a30' : '1px solid #e3e5ea', borderRadius: 7, background: dark ? '#1a1a1e' : '#fff', color: dark ? '#9a9aa4' : '#6b7080', cursor: 'pointer', fontFamily: 'inherit' }}
              >
                Cancel
              </button>
              <button
                onClick={onSubmitCreateInfo}
                disabled={createInfoSubmitting}
                style={{
                  height: 30, padding: '0 16px', fontSize: 12, fontWeight: 600, border: 'none',
                  borderRadius: 7, background: createInfoSubmitting ? '#e8eaef' : INFO_ACCENT,
                  color: createInfoSubmitting ? '#9aa0ad' : '#fff',
                  cursor: createInfoSubmitting ? 'not-allowed' : 'pointer', fontFamily: 'inherit',
                }}
              >
                {createInfoSubmitting ? 'Creating…' : 'Create fact'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Level-3 sheet overlay — dispatches by entity type. */}
      {sheetCardId && auth && storyId && (() => {
        // FIL-653: a world entry opened from a character's "Before the story".
        const w = sandboxOn ? (data.world ?? []).find((x) => x.id === sheetCardId) : undefined;
        if (w) {
          return (
            <WorldSheet
              entry={w} entities={data.entities} fragments={data.fragments ?? []} dark={dark}
              onClose={() => setSheetCardId(null)} onOpenCard={(id) => setSheetCardId(id)}
              onMakeScene={() => { makeSceneFromWorld({ projectId: storyId, userId: auth.userId, id: w.id }, auth.token).then(() => { setSheetCardId(null); refreshEntitiesRef.current().catch(() => {}); }).catch(() => {}); }}
              onEstablish={(cardId, undo) => { establishWorldEntry({ projectId: storyId, id: w.id, cardId, undo }, auth.token).then(() => refreshEntitiesRef.current().catch(() => {})).catch(() => {}); }}
            />
          );
        }
        const e = data.entities.find((x) => x.id === sheetCardId);
        if (!e) return null;
        if (e.type === 'event') {
          return (
            <EventSheet
              key={sheetCardId}
              entity={e}
              signal={signals[sheetCardId] ?? {}}
              allEntities={data.entities}
              edges={data.edges}
              information={data.information}
              auth={auth}
              projectId={storyId}
              completedResponseIds={completedResponseIds}
              onClose={() => setSheetCardId(null)}
              onEntitiesChanged={refreshEntities}
              onChangeNarrativeStatus={(next) => onChangeNarrativeStatus(sheetCardId, next)}
              onOpenCard={(cardId) => setSheetCardId(cardId)}
              labelSet={data.labelSet}
              onSetColor={(c) => onSetColor(sheetCardId, c)}
            />
          );
        }
        if (e.type === 'location') {
          return (
            <LocationSheet
              key={sheetCardId}
              entity={e}
              allEntities={data.entities}
              edges={data.edges}
              onClose={() => setSheetCardId(null)}
            />
          );
        }
        if (e.type === 'relationship') {
          return (
            <RelationshipSheet
              key={sheetCardId}
              entity={e}
              allEntities={data.entities}
              edges={data.edges}
              auth={auth}
              projectId={storyId}
              onClose={() => setSheetCardId(null)}
              onUpdateDescription={(d) => onUpdateDescription(sheetCardId, d)}
              onEntitiesChanged={refreshEntities}
              onOpenCard={(id) => setSheetCardId(id)}
            />
          );
        }
        if (e.type === 'sequence') {
          return (
            <SequenceSheet
              key={sheetCardId}
              entity={e}
              allEntities={data.entities}
              edges={data.edges}
              auth={auth}
              projectId={storyId}
              completedResponseIds={completedResponseIds}
              onClose={() => setSheetCardId(null)}
              onEntitiesChanged={refreshEntities}
              onOpenCard={(cardId) => setSheetCardId(cardId)}
              onUpdateDescription={(d) => onUpdateDescription(sheetCardId, d)}
            />
          );
        }
        if (e.type === 'arc') {
          return (
            <ArcSheet
              key={sheetCardId}
              entity={e}
              signal={signals[sheetCardId] ?? {}}
              allEntities={data.entities}
              edges={data.edges}
              auth={auth}
              projectId={storyId}
              completedResponseIds={completedResponseIds}
              onClose={() => setSheetCardId(null)}
              onRename={(newName) => onRenameCard(sheetCardId, newName)}
              onUpdateDescription={(d) => onUpdateDescription(sheetCardId, d)}
              onOpenCard={(cardId) => setSheetCardId(cardId)}
              onEntitiesChanged={refreshEntities}
              onTagScenes={() => openArcTagging(sheetCardId)}
            />
          );
        }
        return (
          <CharacterSheet
            key={sheetCardId}
            entity={e}
            signal={signals[sheetCardId] ?? {}}
            allEntities={data.entities}
            information={data.information ?? []}
            edges={data.edges}
            precedesEdges={data.edges.precedes ?? []}
            auth={auth}
            projectId={storyId}
            completedResponseIds={completedResponseIds}
            onClose={() => setSheetCardId(null)}
            onEntitiesChanged={refreshEntities}
            onOpenCard={(cardId) => setSheetCardId(cardId)}
            fragments={sandboxOn ? (data.fragments ?? []) : undefined}
            world={sandboxOn ? (data.world ?? []) : undefined}
          />
        );
      })()}
    </Shell>
    </ThemeCtx.Provider>
  );
}
