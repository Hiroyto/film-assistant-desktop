// SharedSandbox — o board de um link compartilhado, com a cara do Sandbox.
//
// Desde que o Sandbox virou o board da história (web, 14/nov/2026; aqui no sync
// de 26/nov), é ele que o link mostra: o MESMO componente do app
// (corkboard/sandboxBoard SandboxBoard), montado só com o que lê, sem nenhum
// handler de escrita. O board só mostra um campo, um menu ou um "+" quando o
// handler correspondente existe, então sem eles nada aqui é editável: dá para
// arrastar (só nesta tela), abrir um card (o foco, com Esc para fechar), trocar
// de vista (Board; Scenes com Grid, Columns e Timeline; Characters; World), e só.
//
// Os itens saem do retrato (`SharedSandbox`, lib/shareSnapshot) do mesmo jeito
// que a página do Sandbox (pages/app/freeform-sandbox) os monta da leitura da
// história: beats em ordem (sequencesInOrder + beatLine), cada cena com o seu
// beat e cada carta com o tamanho que o roteirista deu (size#), stickies,
// grupos e mundo (stageItemsFrom), as posições guardadas por cima do layout
// padrão (defaultLayout + beatSpots). O que o visitante move fica só no
// navegador dele, por link (`memoryKey`), com "Reset cards" para voltar.
//
// NO CELULAR (2026-12-15): um dedo ROLA o board, inclusive em cima das
// cartas (no app a carta segura o toque para ser arrastada; aqui o toque não
// chega ao board, e um toque parado abre a carta); dois dedos dão zoom. Numa
// tela estreita a barra das vistas fica sobre a nota, e a carta abre numa
// folha de baixo (SharedCardSheet), não no zoom de 560px do board.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectEdges, ProjectEntity, SandboxFragment } from '../../lib/freeformApi';
import type { FeedbackKind, FeedbackTarget, SharedSandbox as SharedSandboxData } from '../../lib/shareLinks';
import { ThemeCtx } from '../Freeform/corkboard/theme';
import { ViewSwitcher, type ViewChoice } from '../Freeform/corkboard/toolbar';
import { SandboxBoard, cardSize, defaultLayout, itemSize, stageItemsFrom, type Pos, type StageItem } from '../Freeform/corkboard/sandboxBoard';
import { beatLine, beatSpots } from '../Freeform/corkboard/sandboxBeats';
import { MAIN_SET, sequencesInOrder } from '../Freeform/corkboard/storylineLabels';
import { SharedCardSheet } from './SharedCardSheet';
import { useNarrow } from './useNarrow';
import { feedbackMarksCss } from './feedbackMotion';

/** Um dedo no palco rola e dá zoom; o board não recebe o toque (ver onTouch*). */
const TOUCH_CSS = '[data-shared-stage] *{touch-action:manipulation!important}[data-views-row]::-webkit-scrollbar{display:none}';
/** Até quanto um dedo pode andar e ainda ser um toque (px). */
const TAP_SLOP = 10;

export type SandboxView = 'board' | 'scenes' | 'characters' | 'world';
export type ScenesLayout = 'grid' | 'columns' | 'timeline';
type Link = { from: string; to: string };

/** A cor de um beat sem cor própria: a da página do Sandbox (BEAT_PURPLE). */
const BEAT_PURPLE = '#5b21b6';
const HEX6 = /^#[0-9a-f]{6}$/;
const FONT = 'system-ui, sans-serif';

/** O que o visitante mexeu neste link, guardado no navegador dele. */
function readStore(key: string | undefined): Record<string, Pos> {
  if (!key) return {};
  try {
    const raw = localStorage.getItem(key);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    if (!v || typeof v !== 'object') return {};
    const out: Record<string, Pos> = {};
    for (const [k, p] of Object.entries(v as Record<string, unknown>)) {
      const q = p as { x?: unknown; y?: unknown } | null;
      if (q && typeof q.x === 'number' && typeof q.y === 'number' && Number.isFinite(q.x) && Number.isFinite(q.y)) out[k] = { x: q.x, y: q.y };
    }
    return out;
  } catch { return {}; }
}
function writeStore(key: string | undefined, v: Record<string, Pos>): void {
  if (!key) return;
  try {
    if (Object.keys(v).length) localStorage.setItem(key, JSON.stringify(v));
    else localStorage.removeItem(key);
  } catch { /* sem storage: vale só para esta visita */ }
}

/** O palco de um retrato: os itens e onde cada um está, montados como a página
 *  do Sandbox monta os dela. `saved` são as posições guardadas (as do dono, com
 *  as do visitante por cima), nas chaves do Sandbox sem o prefixo. Pura. */
export function sandboxStage(sb: SharedSandboxData, saved: Record<string, Pos>, boardW: number): {
  items: StageItem[]; positions: Record<string, Pos>; lineLinks: Link[]; beatColor: Map<string, string>;
} {
  const entities = sb.entities ?? [];
  const edges = (sb.edges ?? {}) as ProjectEdges;
  const own = (e: ProjectEntity | undefined): string => { const c = String(e?.color ?? '').toLowerCase(); return HEX6.test(c) ? c : ''; };
  const byId = new Map(entities.map((e) => [e.id, e]));
  // Beats em ordem de história, roxos até o roteirista dar uma cor.
  const seqChips = sequencesInOrder(entities, edges).map((c) => ({ ...c, color: own(byId.get(c.id)) || BEAT_PURPLE }));
  const sceneIds = entities.filter((e) => !e.deleted_at && e.state === 'parked' && e.type === 'event').map((e) => e.id);
  const precedes: Link[] = edges.precedes ?? [];
  // A ordem que o roteirista deu à mão na grade (order#, FIL-747), como a
  // página do Sandbox passa: sem ela, cenas sem link caem noutra ordem aqui.
  const writerOrder = Object.entries(saved).filter(([k]) => k.startsWith('order#')).sort((a, b) => a[1].x - b[1].x).map(([k]) => k.slice('order#'.length));
  const beatRes = beatLine(seqChips.map((c) => ({ id: c.id, color: c.color, scenes: c.scenes })), sceneIds, precedes, edges.cross_precedes ?? [], writerOrder);
  const lineLinks: Link[] = [...precedes, ...beatRes.links];
  const colorOf = new Map(seqChips.map((c) => [c.id, c.color]));
  const coded = new Set(entities.filter((e) => e.type === 'sequence' && own(e)).map((e) => e.id));
  // Cada cena veste o seu beat; um beat, a cor, quantas cenas tem e se foi
  // marcado como feito; uma carta redimensionada, o tamanho (size#).
  const sized: ProjectEntity[] = entities.map((e) => {
    const z = e.type === 'event' || e.type === 'character' ? saved[`size#${e.id}`] : undefined;
    let out: ProjectEntity = z ? ({ ...e, card_size: { w: z.x, h: z.y } } as ProjectEntity) : e;
    const b = e.type === 'event' ? beatRes.beatOf.get(e.id) : undefined;
    if (b) out = { ...out, beat_id: b, beat_color: coded.has(b) ? (colorOf.get(b) ?? '') : '' } as ProjectEntity;
    if (e.type === 'sequence' && colorOf.has(e.id)) out = { ...out, beat_color: colorOf.get(e.id), beat_coded: coded.has(e.id), beat_count: beatRes.scenesOf.get(e.id)?.length ?? 0 } as ProjectEntity;
    return out;
  });
  const fragments: SandboxFragment[] = (sb.fragments ?? []).map((f) => { const z = saved[`size#${f.id}`]; return z ? { ...f, size: { w: z.x, h: z.y } } : f; });
  const sceneSeqColor = new Map<string, string>();
  for (const c of seqChips) for (const sid of c.scenes) sceneSeqColor.set(sid, c.color);
  const items = stageItemsFrom({ entities: sized, fragments, badges: [], precedes: lineLinks, world: sb.world ?? [], sequenceColors: sceneSeqColor });
  const base = defaultLayout(items, saved, { w: boardW });
  // Um beat sem lugar seu senta ao lado da primeira cena dele (beatSpots).
  const onBoard = seqChips.filter((c) => items.some((i) => i.id === c.id));
  const unsaved = onBoard.filter((c) => !saved[c.id]);
  let positions = base;
  if (unsaved.length) {
    const placed: Record<string, { x: number; y: number; w: number; h: number }> = {};
    for (const it of items) { if (it.kind === 'token' || unsaved.some((c) => c.id === it.id)) continue; const p = base[it.id]; if (p) placed[it.id] = { ...p, ...itemSize(it) }; }
    const sizeOf = (id: string) => { const it = items.find((i) => i.id === id); return it ? itemSize(it) : cardSize('sequence'); };
    const spots = beatSpots({ beats: onBoard.map((c) => ({ id: c.id, color: c.color, scenes: beatRes.scenesOf.get(c.id) ?? [] })), placed, sizeOf, scenes: sceneIds, precedes, boardW });
    positions = { ...base, ...spots };
  }
  return { items, positions, lineLinks, beatColor: colorOf };
}

const FEEDBACK_KIND: Record<string, FeedbackKind> = { event: 'scene', sequence: 'sequence', character: 'character', location: 'location' };
/** A carta aberta, como assunto de um feedback. Pura. */
export function feedbackTargetOf(items: StageItem[], id: string | null): FeedbackTarget | null {
  const it = id ? items.find((i) => i.id === id) : undefined;
  if (!it) return null;
  if (it.kind === 'world') return { kind: 'world', id: it.id, title: it.entry.title || 'Untitled' };
  if (it.kind !== 'card') return null;
  const title = String(it.entity.working_title || it.entity.working_name || '').trim();
  return { kind: FEEDBACK_KIND[String(it.entity.type)] ?? 'card', id: it.id, title: title || 'Untitled' };
}

const svg = (paths: string[]): JSX.Element => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
    {paths.map((d, i) => <path key={i} d={d} />)}
  </svg>
);
// Os ícones das vistas, os da barra do Sandbox.
const ICON = {
  board: svg(['M3 10.5 12 3l9 7.5', 'M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5']),
  scenes: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
      <rect x="3" y="4" width="7" height="7" rx="1" /><rect x="14" y="4" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" />
    </svg>
  ),
  characters: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
      <circle cx="12" cy="12" r="2.5" /><circle cx="5" cy="6" r="2" /><circle cx="19" cy="6" r="2" /><circle cx="5" cy="18" r="2" /><circle cx="19" cy="18" r="2" />
      <path d="M7 7.2 10 10.5M17 7.2 14 10.5M7 16.8 10 13.5M17 16.8 14 13.5" />
    </svg>
  ),
  world: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
      <circle cx="12" cy="12" r="10" /><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" /><path d="M2 12h20" />
    </svg>
  ),
};

export function SharedSandbox({ sandbox, dark, memoryKey, note, marks, onCard, onFeedback }: {
  sandbox: SharedSandboxData;
  dark: boolean;
  /** Onde fica, no navegador do visitante, o que ele arrumou neste link. */
  memoryKey?: string;
  /** A linha sobre o link (retrato de quando, ao vivo, atualizar), à direita das vistas. */
  note?: React.ReactNode;
  /** Quantos feedbacks cada carta tem, por id: ela ganha uma marca no canto. */
  marks?: Map<string, number>;
  /** A carta que está aberta, ou null: o painel de feedback a oferece como assunto. */
  onCard?: (target: FeedbackTarget | null) => void;
  /** Dar feedback sobre uma carta, da folha do celular. Ausente = o link não recebe feedback. */
  onFeedback?: (target: FeedbackTarget) => void;
}): JSX.Element {
  const [view, setView] = useState<SandboxView>('board');
  const [scenesLayout, setScenesLayout] = useState<ScenesLayout>('grid');
  const [focusId, setFocusId] = useState<string | null>(null);
  const [mine, setMine] = useState<Record<string, Pos>>(() => readStore(memoryKey));
  const saved = useMemo(() => ({ ...(sandbox.positions ?? {}), ...mine }), [sandbox.positions, mine]);
  // A largura do board para o layout padrão: a da janela, como na página do Sandbox.
  const boardW = typeof window !== 'undefined' && window.innerWidth ? Math.max(600, window.innerWidth - 80) : 1400;
  const stage = useMemo(() => sandboxStage(sandbox, saved, boardW), [sandbox, saved, boardW]);

  const remember = useCallback((patch: Record<string, Pos>) => {
    setMine((cur) => { const next = { ...cur, ...patch }; writeStore(memoryKey, next); return next; });
  }, [memoryKey]);
  const onMove = useCallback((id: string, pos: Pos) => remember({ [id]: { x: Math.round(pos.x), y: Math.round(pos.y) } }), [remember]);
  // O web dos personagens, a grade das cenas e o que está em volta de um card
  // aberto: as mesmas chaves da página (web#<ger>#<id>, order#<id>, focusrel#<card>#<id>).
  const webGen = saved.webgen?.x ?? 0;
  const webSaved = useMemo(() => {
    const pre = `web#${webGen}#`;
    const out: Record<string, Pos> = {};
    for (const [k, v] of Object.entries(saved)) if (k.startsWith(pre)) out[k.slice(pre.length)] = v;
    return out;
  }, [saved, webGen]);
  const onMoveInWeb = useCallback((moves: Array<{ id: string; pos: Pos }>) => {
    const patch: Record<string, Pos> = {};
    for (const m of moves) patch[`web#${webGen}#${m.id}`] = { x: Math.round(m.pos.x), y: Math.round(m.pos.y) };
    remember(patch);
  }, [remember, webGen]);
  const gridOrder = useMemo(() => Object.entries(saved).filter(([k]) => k.startsWith('order#')).sort((a, b) => a[1].x - b[1].x).map(([k]) => k.slice('order#'.length)), [saved]);
  const focusLayout = useMemo(() => {
    if (!focusId) return undefined;
    const pre = `focusrel#${focusId}#`;
    const out: Record<string, Pos> = {};
    for (const [k, v] of Object.entries(saved)) if (k.startsWith(pre)) out[k.slice(pre.length)] = v;
    return out;
  }, [saved, focusId]);
  const onMoveInFocus = useCallback((focalId: string, itemId: string, pos: Pos) => remember({ [`focusrel#${focalId}#${itemId}`]: { x: Math.round(pos.x), y: Math.round(pos.y) } }), [remember]);
  const reset = (): void => { setMine({}); writeStore(memoryKey, {}); };
  const moved = Object.keys(mine).length > 0;

  // Numa tela estreita a carta abre na folha de baixo; numa larga, no zoom do
  // board. Mudou a largura (o celular girou, a janela encolheu): fecha o outro.
  const narrow = useNarrow();
  const [sheetId, setSheetId] = useState<string | null>(null);
  useEffect(() => { if (narrow) setFocusId(null); else setSheetId(null); }, [narrow]);
  const open = useCallback((id: string | null) => { if (narrow) setSheetId(id); else setFocusId(id); }, [narrow]);
  const closeSheet = useCallback(() => setSheetId(null), []);
  const scrollerRef = useRef<HTMLDivElement>(null);

  // O painel de feedback abre ao lado e estreita o palco. O board centra a carta
  // só quando ela abre: aqui a rolagem a mantém no meio quando a largura muda.
  useEffect(() => {
    const st = scrollerRef.current;
    if (!st || !focusId || typeof ResizeObserver === 'undefined') return undefined;
    let was = st.clientWidth;
    const ro = new ResizeObserver(() => {
      const now = st.clientWidth;
      if (now !== was) { st.scrollLeft += (was - now) / 2; was = now; }
    });
    ro.observe(st);
    return () => ro.disconnect();
  }, [focusId]);

  // Quem está aberta, para o painel de feedback. Só avisa quando muda a carta
  // (ou o nome dela): uma releitura de um link ao vivo não refaz a escolha do leitor.
  const target = feedbackTargetOf(stage.items, sheetId ?? focusId);
  const targetRef = useRef(target);
  targetRef.current = target;
  const targetKey = target ? `${target.kind}:${target.id}:${target.title}` : '';
  useEffect(() => { onCard?.(targetRef.current); }, [onCard, targetKey]);
  useEffect(() => () => onCard?.(null), [onCard]); // foi para o roteiro: nada aberto

  // O TOQUE. No app a carta segura o dedo para ser arrastada (touch-action
  // none), então num celular o board não rolava por cima das cartas. Aqui um
  // toque não chega ao board (parado na captura): o navegador rola e dá zoom
  // (TOUCH_CSS), e um toque parado, de um dedo só, abre a carta debaixo dele.
  // O mouse segue como no app: arrasta, e o clique abre.
  const fingers = useRef(new Set<number>());
  const tap = useRef<{ id: number; x: number; y: number } | null>(null);
  const onTouchDown = (e: React.PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    e.stopPropagation();
    fingers.current.add(e.pointerId);
    // Um segundo dedo é zoom, não toque.
    tap.current = fingers.current.size === 1 ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
  };
  const onTouchUp = (e: React.PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    e.stopPropagation();
    fingers.current.delete(e.pointerId);
    const t = tap.current;
    if (!t || t.id !== e.pointerId) return;
    tap.current = null;
    if (Math.hypot(e.clientX - t.x, e.clientY - t.y) > TAP_SLOP) return;
    const under = (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(e.clientX, e.clientY) : null) as HTMLElement | null;
    const el = under ?? (e.target as HTMLElement);
    // Um botão dentro da carta (o elenco a mais) faz o seu próprio clique.
    if (el.closest('button, a, input, textarea, select, [role="button"]')) return;
    const itemEl = el.closest('[data-stage-item]');
    const id = itemEl?.getAttribute('data-stage-item') ?? '';
    const it = id ? stage.items.find((i) => i.id === id) : undefined;
    if (it && (it.kind === 'card' || it.kind === 'world')) open(it.id);
    else if (!itemEl && focusId) setFocusId(null); // o toque no board vazio fecha a carta, como o clique
  };
  const onTouchCancel = (e: React.PointerEvent): void => {
    if (e.pointerType !== 'touch') return;
    e.stopPropagation();
    fingers.current.delete(e.pointerId);
    tap.current = null; // o navegador assumiu: rolou ou deu zoom
  };

  // As vistas, como na barra do Sandbox: Board é a casa; as outras alternam.
  const pick = (v: SandboxView): void => { setFocusId(null); setSheetId(null); setView((cur) => (v === 'board' || cur === v ? 'board' : v)); };

  // O web dos personagens é mais largo que um celular: ao abrir, a tela vai
  // para o meio dele (o mais ligado fica no centro), não para a borda esquerda.
  // Lê o destino de cada carta no estilo (a carta ainda está deslizando até lá).
  const isCharacter = useMemo(() => new Set(stage.items.filter((i) => i.kind === 'card' && i.entity.type === 'character').map((i) => i.id)), [stage.items]);
  useEffect(() => {
    if (!narrow || view !== 'characters') return undefined;
    const t = window.setTimeout(() => {
      const st = scrollerRef.current;
      if (!st) return;
      const xs: number[] = [];
      st.querySelectorAll<HTMLElement>('[data-stage-item]').forEach((el) => {
        if (!isCharacter.has(el.getAttribute('data-stage-item') ?? '')) return;
        const m = /translate\(\s*(-?[\d.]+)px/.exec(el.style.transform);
        if (m) xs.push(Number(m[1]), Number(m[1]) + el.offsetWidth);
      });
      if (xs.length) st.scrollLeft = Math.max(0, (Math.min(...xs) + Math.max(...xs)) / 2 - st.clientWidth / 2);
    }, 80);
    return () => window.clearTimeout(t);
  }, [narrow, view, isCharacter]);
  const scenesMode = view === 'scenes';
  const charactersMode = view === 'characters';
  const worldMode = view === 'world';
  const edges = sandbox.edges ?? {};
  const stripColorOf = useCallback((id: string) => stage.beatColor.get(id), [stage.beatColor]);

  const hair = dark ? '#232328' : '#f0e8da';
  const mute = dark ? '#8a8a93' : '#736b5e';
  const resetBtn: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', height: 30, padding: '0 12px', fontSize: 12, fontWeight: 600, fontFamily: FONT, whiteSpace: 'nowrap',
    border: `1px solid ${dark ? '#2a2a30' : '#e6dfd2'}`, borderRadius: 7, background: dark ? '#1a1a1e' : '#fff', color: dark ? '#c8c8d0' : '#3d4250', cursor: 'pointer',
  };
  const layoutPick = (
    <span role="group" aria-label="Scenes layout" data-scenes-layout style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
      {(['grid', 'columns', 'timeline'] as const).map((k) => {
        const on = scenesLayout === k;
        return (
          <button key={k} type="button" data-scenes-layout-pick={k} aria-pressed={on} onClick={() => setScenesLayout(k)}
            title={k === 'grid' ? 'Cards in rows, in story order.' : k === 'columns' ? 'A column per beat, its scenes stacked under it.' : 'One track, left to right, beats as bands over their scenes.'}
            style={{ font: 'inherit', fontFamily: FONT, fontSize: 12, fontWeight: 600, height: 22, padding: '0 10px', borderRadius: 6, cursor: 'pointer', border: 'none',
              background: on ? (dark ? '#16161a' : '#fff') : 'transparent',
              color: on ? (dark ? '#e6e6ea' : '#1d2230') : (dark ? 'rgba(22,22,26,.62)' : 'rgba(255,255,255,.7)') }}>
            {k === 'grid' ? 'Grid' : k === 'columns' ? 'Columns' : 'Timeline'}
          </button>
        );
      })}
    </span>
  );

  const views: ViewChoice[] = [
    { id: 'board', label: 'Board', icon: ICON.board, onClick: () => pick('board'), active: view === 'board', title: 'The board as the writer arranged it. Click a card to open it; Esc closes it.' },
    { id: 'scenes', label: 'Scenes', icon: ICON.scenes, onClick: () => pick('scenes'), active: scenesMode, extra: layoutPick, title: 'The scenes and beats in story order.' },
    { id: 'characters', label: 'Characters', icon: ICON.characters, onClick: () => pick('characters'), active: charactersMode, title: 'The characters alone: the most connected in the middle, every tie a labelled line.' },
    { id: 'world', label: 'World', icon: ICON.world, onClick: () => pick('world'), active: worldMode, title: "The story's world alone, a column per kind." },
  ];
  const resetButton = moved ? <button type="button" onClick={reset} title="Put everything back where the writer left it" style={resetBtn}>Reset cards</button> : null;

  return (
    <ThemeCtx.Provider value={dark ? 'dark' : 'light'}>
      <div data-testid="shared-sandbox" data-narrow={narrow ? '' : undefined} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        {narrow ? (
          // NUMA TELA ESTREITA as vistas ocupam a linha (só a ativa com nome; a
          // linha rola de lado se ainda faltar espaço) e a nota vai embaixo, com
          // o Reset ao lado: lado a lado, a nota virava uma coluna de 60px.
          <div data-testid="shared-sandbox-bar" style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
            <div data-views-row style={{ overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none' } as React.CSSProperties}>
              <div style={{ width: 'max-content', margin: '0 auto' }}><ViewSwitcher compact views={views} /></div>
            </div>
            {note || resetButton ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, flexWrap: 'wrap', textAlign: 'center' }}>
                {note}
                {resetButton}
              </div>
            ) : null}
          </div>
        ) : (
          // Barra de views centralizada (2026-12-07): grid de 3 colunas iguais
          // (1fr auto 1fr) — "Reset cards" à esquerda, o ViewSwitcher no centro e a
          // nota à direita. As colunas 1fr iguais deixam os botões Board/Scenes/
          // Characters/World no meio da linha, qualquer que seja a largura da nota.
          <div data-testid="shared-sandbox-bar" style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <div style={{ justifySelf: 'start', minWidth: 0 }}>{resetButton}</div>
            <ViewSwitcher views={views} />
            <div style={{ justifySelf: 'end', minWidth: 0 }}>{note}</div>
          </div>
        )}
        <style>{TOUCH_CSS}</style>
        {marks?.size ? <style data-testid="feedback-marks">{feedbackMarksCss(marks, dark)}</style> : null}
        <div
          className="cb-scroll"
          ref={scrollerRef}
          data-testid="shared-sandbox-stage"
          data-shared-stage
          onPointerDownCapture={onTouchDown}
          onPointerUpCapture={onTouchUp}
          onPointerCancelCapture={onTouchCancel}
          // 10px em cima: a marca de feedback sai pelo alto da carta, e uma carta
          // encostada no topo do board a teria cortada, sem rolagem que a mostrasse.
          style={{ flex: 1, minHeight: narrow ? 300 : 420, paddingTop: 10, boxSizing: 'border-box', position: 'relative', overflow: 'auto', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain', border: `1px solid ${hair}`, borderRadius: 10, background: dark ? 'transparent' : 'rgba(255,255,255,.6)' } as React.CSSProperties}
        >
          {stage.items.length === 0 ? (
            <p style={{ position: 'absolute', top: 24, left: 24, margin: 0, fontSize: 13, color: mute, fontFamily: FONT }}>Nothing on the board yet.</p>
          ) : null}
          <SandboxBoard
            items={stage.items}
            positions={stage.positions}
            onMove={onMove}
            focusId={focusId}
            onFocus={open}
            focusLayout={focusLayout}
            onMoveInFocus={onMoveInFocus}
            scenesMode={scenesMode}
            scenesLayout={scenesLayout}
            charactersMode={charactersMode}
            worldMode={worldMode}
            webSaved={webSaved}
            onMoveInWeb={onMoveInWeb}
            gridOrder={gridOrder}
            precedes={edges.precedes ?? []}
            lineLinks={stage.lineLinks}
            allEntities={sandbox.entities}
            edges={edges}
            world={sandbox.world ?? []}
            labelSet={sandbox.labelSet}
            colorSetId={MAIN_SET}
            paintSetId={sandbox.paintSet}
            stripColorOf={stripColorOf}
            hideEmptyHint
          />
        </div>
        {sheetId ? <SharedCardSheet sandbox={sandbox} items={stage.items} id={sheetId} dark={dark} onClose={closeSheet} onOpen={setSheetId} onFeedback={onFeedback && target ? () => onFeedback(target) : undefined} /> : null}
      </div>
    </ThemeCtx.Provider>
  );
}

export default SharedSandbox;
