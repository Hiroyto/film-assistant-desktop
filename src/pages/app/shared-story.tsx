// pages/app/shared-story.tsx — a página de um link compartilhado (/share/:token).
//
// Um PREVIEW somente leitura: lê o retrato que o dono gerou (lib/shareLinks) e
// o mostra. A história não é editável aqui e nenhuma chamada escreve nela: a
// original não é sequer alcançada, só a cópia guardada sob o token. Rota
// pública; se o serviço exigir login (REQUIRE_LOGIN), a página pede o sign-in.
//
// O que se vê é o que o app mostra ao roteirista, sem as ferramentas:
//   Board   o Sandbox (components/Share/SharedSandbox), o board da história
//           desde 26/nov/2026: as cartas onde ele as deixou, os beats, os
//           stickies, e as vistas do próprio Sandbox (Scenes com Grid/Columns/
//           Timeline, Characters, World). Um link de antes disso traz só o palco
//           do corkboard (SharedBoardCanvas): Master, ou Beats, as cenas em
//           ordem. Dá para arrumar; a arrumação fica só no navegador de quem a fez.
//   Script  o roteiro em folhas, paginado como no editor, com o painel de
//           navegação à esquerda (SharedScriptPages).
// O tema claro/escuro é o mesmo do board (`ff-theme`), com o mesmo botão.
//
// Um link pode ser um RETRATO (a história como estava quando ele foi criado) ou
// AO VIVO (o serviço lê a história a cada abertura). Para a página os dois
// chegam no mesmo formato; o ao vivo diz de quando é a leitura, tem um botão de
// atualizar e se atualiza sozinho quando o leitor volta para a aba.
//
// FEEDBACK (2026-12-21): o botão "Feedback" abre um painel ao lado da história
// (components/Share/SharedFeedback) para escrever ao autor, com login. É a única
// coisa que a página grava, e fica junto do link, não da história. O botão só
// existe quando o serviço diz que recebe feedback (`story.feedback`).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { AnimatePresence } from 'framer-motion';
import { fetchAuthSession } from 'aws-amplify/auth';
import { MoonIcon, SunIcon, THEME_STORE_KEY, storedTheme, type ThemeMode } from '../../components/Freeform/corkboard/theme';
import { SharedBeats, SharedBoardCanvas } from '../../components/Share/SharedBoardCanvas';
import { SharedSandbox } from '../../components/Share/SharedSandbox';
import { SharedScriptPages } from '../../components/Share/SharedScriptPages';
import { FeedbackIcon, sameTarget } from '../../components/Share/FeedbackList';
import { FeedbackPanel } from '../../components/Share/SharedFeedback';
import { useShareFeedback } from '../../components/Share/useShareFeedback';
import { SharedStoryError, fetchSharedStory, type FeedbackTarget, type SharedStory as SharedStoryData } from '../../lib/shareLinks';
import { clearReturnPath, rememberReturnPath, returnNote, returnPath } from '../../lib/returnPath';
import { isDesktop, openExternal } from '../../lib/ipcClient';
import { useNarrow } from '../../components/Share/useNarrow';
import FaLogo from '../../assets/images/fa-logo-nav.png';
import FaLogoBlack from '../../assets/images/lockup_FilmAssistant_black.png';

/** Where the logo in the header goes: the product's site. A visitor on the
 *  web is already there; in the desktop app it opens in the browser. */
const SITE_URL = 'https://filmassistant.io';

type View =
  | { status: 'loading' }
  | { status: 'ready'; story: SharedStoryData }
  | { status: 'error'; kind: 'not-found' | 'sign-in' | 'failed'; message: string };
type BoardView = 'master' | 'beats';

const FONT = 'system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
/** A altura da tela. No celular `100vh` inclui a barra de endereço e o rodapé do
 *  palco some atrás dela; `100dvh` é a parte que se vê. */
const FULL_H = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('height', '100dvh') ? '100dvh' : '100vh';

function palette(dark: boolean) {
  return dark
    ? { panel: 'rgba(16,16,19,0.92)', ink: '#ededf1', mute: '#8a8a93', hair: '#26262b', accent: '#ff8c42', btn: '#1a1a1e', btnHair: '#2a2a30', btnInk: '#c8c8d0', on: '#d8d8de', onHair: '#d8d8de', onInk: '#16161a' }
    : { panel: 'rgba(255,255,255,0.94)', ink: '#1d2230', mute: '#736b5e', hair: '#ece5d7', accent: '#c2410c', btn: '#ffffff', btnHair: '#e6dfd2', btnInk: '#3d4250', on: '#ebe4d6', onHair: '#b5a98f', onInk: '#1d2230' };
}

/** As barras de rolagem da história (corkboard/shell .cb-scroll, a mesma do editor
 *  de roteiro): finas, sem trilho. As regras moram no Shell, que esta página não
 *  monta; sem elas o link mostrava a barra do sistema, branca no tema escuro. */
const scrollCss = (dark: boolean): string => {
  const thumb = dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.18)';
  return `.cb-scroll{scrollbar-width:thin;scrollbar-color:${thumb} transparent}`
    + '.cb-scroll::-webkit-scrollbar{width:6px;height:6px}'
    + '.cb-scroll::-webkit-scrollbar-track,.cb-scroll::-webkit-scrollbar-corner{background:transparent}'
    + `.cb-scroll::-webkit-scrollbar-thumb{background:${thumb};border-radius:3px}`
    + `.cb-scroll::-webkit-scrollbar-thumb:hover{background:${dark ? 'rgba(255,255,255,0.26)' : 'rgba(0,0,0,0.3)'}}`;
};

/** O fundo do Shell do corkboard: a lâmpada e a vinheta no escuro, o creme no claro. */
const stageWash = (dark: boolean): React.CSSProperties => (dark
  ? {
    backgroundColor: '#0a0a0b',
    backgroundImage: [
      'radial-gradient(ellipse 80% 60% at 15% 20%, rgba(255,147,30,0.05) 0%, rgba(255,107,53,0.02) 30%, transparent 70%)',
      'radial-gradient(ellipse 70% 60% at 50% 45%, rgba(255,255,255,0.04) 0%, rgba(255,255,255,0.02) 25%, transparent 55%)',
      'radial-gradient(ellipse 100% 100% at 50% 50%, transparent 40%, rgba(0,0,0,0.45) 100%)',
    ].join(', '),
    backgroundAttachment: 'fixed',
  }
  : { backgroundImage: 'linear-gradient(170deg, #ffffff 0%, #fffefb 55%, #faf4e9 100%)', backgroundAttachment: 'fixed' });

async function sessionToken(): Promise<string | null> {
  try {
    return (await fetchAuthSession()).tokens?.idToken?.toString() ?? null;
  } catch {
    return null; // sem sessão: o link público abre do mesmo jeito
  }
}

/** Voltando à aba, um link ao vivo só relê se a leitura tiver mais que isto. */
const STALE_MS = 30_000;
const readAt = (iso?: string): string => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';
};

const sharedOn = (iso: string): string => {
  const d = new Date(iso);
  // 'en-US' fixo: a frase em volta é em inglês, e a data no idioma do navegador
  // ("on 17 de novembro de 2026") ficava mestiça.
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { dateStyle: 'long' });
};

export default function SharedStory(): JSX.Element {
  const { token } = useParams<{ token: string }>();
  const [view, setView] = useState<View>({ status: 'loading' });
  const [tab, setTab] = useState<'board' | 'script'>('board');
  const [boardView, setBoardView] = useState<BoardView>('beats');
  const [theme, setTheme] = useState<ThemeMode>(() => storedTheme());
  const dark = theme === 'dark';
  const c = palette(dark);
  // A phone: a shorter header (logo, tabs and theme on a row, the title under).
  const narrow = useNarrow();

  const toggleTheme = (): void => {
    const next: ThemeMode = dark ? 'light' : 'dark';
    setTheme(next);
    try { localStorage.setItem(THEME_STORE_KEY, next); } catch { /* sem storage: vale só para esta visita */ }
  };

  // Quem saiu para entrar com o Google volta aqui numa página nova: o painel
  // reabre com o rascunho, o assunto e a aba que ele tinha (lib/returnPath).
  const [back] = useState(() => (returnPath() === `/share/${token}` ? returnNote() ?? { draft: '', about: null, tab: null } : null));
  useEffect(() => { clearReturnPath(); }, []);

  const load = useCallback(async () => {
    if (!token) { setView({ status: 'error', kind: 'not-found', message: 'This link is not available.' }); return; }
    setView({ status: 'loading' });
    try {
      const story = await fetchSharedStory(token, await sessionToken());
      setTab(!story.snapshot.board || (back?.tab === 'script' && story.snapshot.script) ? 'script' : 'board');
      // O palco pede largura: numa tela estreita a leitura começa pelos Beats.
      setBoardView(window.innerWidth > 720 ? 'master' : 'beats');
      setView({ status: 'ready', story });
    } catch (e) {
      const err = e instanceof SharedStoryError ? e : new SharedStoryError('failed', 'Could not open this link.');
      setView({ status: 'error', kind: err.kind, message: err.message });
    }
  }, [token, back]);
  useEffect(() => { void load(); }, [load]);

  // AO VIVO: reler a história sem sair de onde o leitor está (a aba, a vista e
  // o que ele arrumou ficam). Se o link deixou de existir, a página diz; uma
  // falha de rede não derruba o que já está na tela.
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const lastRead = useRef(0);
  const isLive = view.status === 'ready' && view.story.mode === 'live';
  useEffect(() => { if (view.status === 'ready') lastRead.current = Date.now(); }, [view]);
  const refresh = useCallback(async () => {
    if (!token) return;
    setRefreshing(true);
    setRefreshFailed(false);
    try {
      const story = await fetchSharedStory(token, await sessionToken());
      setView({ status: 'ready', story });
    } catch (e) {
      const err = e instanceof SharedStoryError ? e : new SharedStoryError('failed', 'Could not open this link.');
      if (err.kind === 'failed') setRefreshFailed(true);
      else setView({ status: 'error', kind: err.kind, message: err.message });
    } finally {
      setRefreshing(false);
    }
  }, [token]);
  useEffect(() => {
    if (!isLive) return undefined;
    const onVisible = (): void => {
      if (document.visibilityState === 'visible' && Date.now() - lastRead.current > STALE_MS) void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [isLive, refresh]);

  // FEEDBACK. O rascunho e o assunto moram aqui: fechar o painel não os perde.
  // O assunto acompanha a carta aberta no board enquanto nada foi escrito;
  // depois da primeira palavra só muda se o leitor escolher.
  const [feedbackOpen, setFeedbackOpen] = useState(!!back);
  const [draft, setDraft] = useState(back?.draft ?? '');
  const [about, setAbout] = useState<FeedbackTarget | null>(back?.about ?? null);
  // O que já foi deixado, para quem pode ver: marca as cartas e as cenas mesmo com o painel fechado.
  const feedback = useShareFeedback(token ?? '', view.status === 'ready' && view.story.feedback === true);
  const [openCard, setOpenCard] = useState<FeedbackTarget | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const openCardRef = useRef<FeedbackTarget | null>(null);
  const onCard = useCallback((t: FeedbackTarget | null) => {
    const before = openCardRef.current;
    openCardRef.current = t;
    setOpenCard(t);
    // Nada estava aberto e nada está (o board acabou de montar): o assunto fica.
    if (!draftRef.current.trim() && (t || before)) setAbout(t);
  }, []);
  // Enviado: o próximo é sobre a carta aberta agora, a não ser que o leitor já
  // tenha escolhido outro assunto enquanto o envio corria.
  const onSent = useCallback((sentAbout: FeedbackTarget | null) => {
    setDraft('');
    setAbout((cur) => (sameTarget(cur, sentAbout) ? openCardRef.current : cur));
  }, []);
  const giveFeedback = useCallback((t: FeedbackTarget) => { setAbout(t); setFeedbackOpen(true); }, []);

  // Um link privado não é assunto de buscador.
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    return () => { meta.remove(); };
  }, []);
  const title = view.status === 'ready' ? view.story.title || 'Untitled story' : '';
  useEffect(() => {
    if (!title) return undefined;
    const before = document.title;
    document.title = `${title} · FilmAssistant`;
    return () => { document.title = before; };
  }, [title]);

  /** O botão do toolbar do board: 30px, contorno fino; o ativo é a tinta neutra. */
  const button = (on: boolean): React.CSSProperties => ({
    display: 'inline-flex', alignItems: 'center', gap: 6, height: 30, padding: '0 12px', fontSize: 12, fontWeight: 600, letterSpacing: 0.1,
    border: `1px solid ${on ? c.onHair : c.btnHair}`, borderRadius: 7, background: on ? c.on : c.btn, color: on ? c.onInk : c.btnInk,
    cursor: 'pointer', fontFamily: FONT, whiteSpace: 'nowrap',
  });
  const themeToggle = (
    <button
      type="button"
      data-testid="shared-theme-toggle"
      onClick={toggleTheme}
      aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      title={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      style={{ ...button(false), padding: '0 9px' }}
    >
      {/* A lua no claro (ir para o escuro), o sol no escuro: como no board. */}
      <span style={{ display: 'inline-flex', lineHeight: 1 }}>{dark ? SunIcon : MoonIcon}</span>
    </button>
  );

  /** `head.title` is the story's name and its pills; `head.actions`, the Board/Script tabs. */
  const shell = (children: React.ReactNode, head?: { title: React.ReactNode; actions?: React.ReactNode }, fill = false): JSX.Element => (
    <div
      data-theme={theme}
      style={{ minHeight: FULL_H, height: fill ? FULL_H : undefined, display: 'flex', flexDirection: 'column', color: c.ink, fontFamily: FONT, ...stageWash(dark) }}
    >
      <style data-testid="shared-scroll-css">{scrollCss(dark)}</style>
      {/* O cabeçalho (2026-12-05): a faixa ocupa toda a largura — o fundo e a
          linha laranja vão de ponta a ponta — e o conteúdo fica num wrapper
          centralizado de 1400px com 2rem nas laterais: a mesma margem esquerda
          da Home (.header-wrapper). A linha laranja embaixo é o header::after da
          Home (gradiente #ff6b35→#ff8c42, 2px, opacity 0.6). */}
      <div
        style={{
          position: 'sticky', top: 0, zIndex: 150, flexShrink: 0,
          background: c.panel, borderBottom: `1px solid ${c.hair}`, backdropFilter: 'blur(8px)',
        }}
      >
        <div
          data-testid="shared-header"
          style={{ display: 'flex', alignItems: 'center', gap: narrow ? 8 : 12, flexWrap: 'wrap', maxWidth: 1400, margin: '0 auto', padding: narrow ? '8px 12px' : '10px 2rem' }}
        >
          {/* THE LOGO (2026-12-01): the lockup, as a link to the site. One file
              per theme (2026-12-04): on the dark theme the nav logo the home page
              wears, whose wordmark is white; on the light theme the black lockup,
              straight on the light header, no pill. */}
          <a
            href={SITE_URL}
            title="FilmAssistant"
            data-testid="shared-logo"
            onClick={(e) => { if (isDesktop()) { e.preventDefault(); void openExternal(SITE_URL); } }}
            style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0, lineHeight: 0 }}
          >
            {/* Same height as the home page's nav logo (.header-logo = 55px), so
                the two read at the same size (2026-12-02). */}
            <img src={dark ? FaLogo : FaLogoBlack} alt="FilmAssistant" style={{ display: 'block', height: narrow ? 34 : 55, width: 'auto' }} />
          </a>
          {narrow ? (
            // On a phone the title takes its own row under the logo, so the
            // header is two short rows instead of three wrapped ones.
            <>
              <span style={{ flex: 1 }} />
              {head?.actions}
              {themeToggle}
              {head ? <div style={{ flexBasis: '100%', minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 }}>{head.title}</div> : null}
            </>
          ) : (
            <>
              {head?.title}
              <span style={{ flex: 1 }} />
              {head?.actions}
              {themeToggle}
            </>
          )}
        </div>
        {/* Accent line at bottom — o header::after laranja da Home. */}
        <div
          aria-hidden
          style={{
            position: 'absolute', left: 0, right: 0, bottom: 0, height: 2, pointerEvents: 'none',
            background: 'linear-gradient(90deg, transparent 0%, #ff6b35 20%, #ff8c42 50%, #ff6b35 80%, transparent 100%)', opacity: 0.6,
          }}
        />
      </div>
      {children}
    </div>
  );
  const page: React.CSSProperties = { padding: '22px clamp(12px, 4vw, 22px) 60px' };

  if (view.status === 'loading') return shell(<main style={page}><p role="status" style={{ color: c.mute }}>Opening the shared story…</p></main>);

  if (view.status === 'error') {
    return shell(
      <main style={page}>
        <div role="alert" style={{ maxWidth: 520, margin: '60px auto', textAlign: 'center', lineHeight: 1.6 }}>
          <h1 style={{ fontSize: 20, margin: '0 0 8px' }}>
            {view.kind === 'not-found' ? 'This link is no longer available' : view.kind === 'sign-in' ? 'Sign in to open this link' : 'Could not open this link'}
          </h1>
          <p style={{ margin: 0, color: c.mute }}>
            {view.kind === 'not-found'
              ? 'The writer may have revoked it, or the address is incomplete.'
              : view.kind === 'sign-in'
                ? 'This story is shared with FilmAssistant accounts. Sign in, then open the link again.'
                : view.message}
          </p>
          <div style={{ marginTop: 18 }}>
            {view.kind === 'sign-in' ? (
              <Link to="/login" style={{ color: c.accent, fontWeight: 700 }}>Sign in</Link>
            ) : view.kind === 'failed' ? (
              <button type="button" onClick={() => void load()} style={{ ...button(false), color: c.accent, fontWeight: 700 }}>Try again</button>
            ) : null}
          </div>
        </div>
      </main>,
    );
  }

  const { story } = view;
  const { board, script } = story.snapshot;
  const both = !!board && !!script;
  const onBoard = tab === 'board' && !!board;
  // Um link novo traz o Sandbox; um antigo, só o palco do corkboard (Master/Beats).
  const sandbox = board?.sandbox;
  const master = onBoard && !sandbox && boardView === 'master';
  // O que o visitante arruma neste link fica no navegador dele, por link.
  const memory = (what: string): string => `ff-share-${what}:${story.token}`;
  const asOf = sharedOn(story.createdAt);
  const tabBtn = (id: 'board' | 'script', label: string): JSX.Element => (
    <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} style={button(tab === id)}>{label}</button>
  );
  const viewBtn = (id: BoardView, label: string, hint: string): JSX.Element => (
    <button key={id} type="button" aria-pressed={boardView === id} onClick={() => setBoardView(id)} title={hint} style={button(boardView === id)}>{label}</button>
  );
  const live = story.mode === 'live';
  const takesFeedback = story.feedback === true;
  const fill = (onBoard && !!sandbox) || master || (tab === 'script' && !!script);
  const note = live ? (
    <span style={{ fontSize: 12, color: c.mute, display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
      <span>
        A read-only preview of the story as it is now{readAt(story.asOf) ? ` (read at ${readAt(story.asOf)})` : ''}.
        {refreshFailed ? ' Could not refresh just now.' : ''}
      </span>
      <button type="button" onClick={() => void refresh()} disabled={refreshing} style={{ ...button(false), height: 26, padding: '0 10px', opacity: refreshing ? 0.6 : 1 }}>
        {refreshing ? 'Refreshing…' : 'Refresh'}
      </button>
    </span>
  ) : (
    <span style={{ fontSize: 12, color: c.mute }}>
      A read-only preview{asOf ? `, as the story was on ${asOf}` : ''}. Later changes are not shown here.
    </span>
  );

  const reading = (
    <>
      {onBoard && board && sandbox ? (
        // O board do Sandbox ocupa a tela: as vistas dele ficam na linha de cima
        // (dentro do componente), o palco rola abaixo.
        <main data-testid="shared-board" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', padding: '10px clamp(8px, 2vw, 14px) 12px' }}>
          <SharedSandbox sandbox={sandbox} dark={dark} memoryKey={memory('sandbox')} note={note} marks={feedback.marks} onCard={onCard} onFeedback={takesFeedback ? giveFeedback : undefined} />
        </main>
      ) : onBoard && board ? (
        <main
          data-testid="shared-board"
          style={master ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', padding: '10px clamp(8px, 2vw, 14px) 12px' } : page}
        >
          {/* As vistas do board, com os nomes do original. */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', gap: 8, marginBottom: master ? 10 : 18, maxWidth: master ? undefined : 1180, marginInline: master ? undefined : 'auto', width: '100%' }}>
            <div style={{ justifySelf: 'start', minWidth: 0 }} />
            <div role="group" aria-label="Board view" style={{ display: 'flex', gap: 6, justifySelf: 'center' }}>
              {viewBtn('master', 'Master', 'The board as the writer arranged it')}
              {viewBtn('beats', 'Beats', 'Every scene as a card, in story order')}
            </div>
            <div style={{ justifySelf: 'end', minWidth: 0 }}>{note}</div>
          </div>
          {master
            ? <SharedBoardCanvas board={board} dark={dark} memoryKey={memory('stage')} />
            : <SharedBeats board={board} dark={dark} memoryKey={memory('beats')} />}
        </main>
      ) : null}
      {tab === 'script' && script ? (
        // O roteiro ocupa a tela como no editor: o painel de navegação à esquerda
        // e as folhas rolando ao lado.
        <main style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          <SharedScriptPages script={script} dark={dark} board={board} footer={note} marks={feedback.marks} onFeedback={takesFeedback ? giveFeedback : undefined} />
        </main>
      ) : null}
    </>
  );
  const panel = takesFeedback && feedbackOpen ? (
    <FeedbackPanel
      key="feedback" store={feedback} dark={dark} narrow={narrow} draft={draft} onDraft={setDraft} about={about} onAbout={setAbout}
      opened={openCard} onSent={onSent}
      onSignIn={() => rememberReturnPath(`/share/${story.token}`, { draft, about, tab })}
      parts={{ board: !!sandbox, script: !!script }} onClose={() => setFeedbackOpen(false)}
    />
  ) : null;
  const beside = !!panel && !narrow;

  return shell(
    // A história e, ao lado, o painel. Uma vista que rola com a página (Beats de
    // um link antigo) rola na sua coluna enquanto ele está aberto, senão ele sairia da tela.
    <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
      <div className="cb-scroll" style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', ...(beside && !fill ? { overflowY: 'auto' } : {}) }}>{reading}</div>
      <AnimatePresence>{panel}</AnimatePresence>
    </div>,
    {
      title: (
        <>
          <h1
            title={narrow ? title : undefined}
            style={{
              margin: 0, fontSize: narrow ? 16 : 18, fontWeight: 600, letterSpacing: -0.2, color: c.ink,
              ...(narrow ? { minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } : {}),
            }}
          >
            {title}
          </h1>
          <span
            data-testid="shared-readonly"
            style={{ flexShrink: 0, fontSize: 10.5, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', padding: '2px 8px', borderRadius: 999, border: `1px solid ${c.hair}`, color: c.mute }}
          >
            {narrow ? 'Read-only' : 'Read-only preview'}
          </span>
          {live ? (
            <span
              data-testid="shared-live"
              title="This link always shows the current story"
              style={{ flexShrink: 0, fontSize: 10.5, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', padding: '2px 8px', borderRadius: 999, border: `1px solid ${c.accent}`, color: c.accent }}
            >
              Live
            </span>
          ) : null}
        </>
      ),
      actions: (
        <>
          {both ? <div role="tablist" aria-label="What to read" style={{ display: 'flex', gap: 6 }}>{tabBtn('board', 'Board')}{tabBtn('script', 'Script')}</div> : null}
          {takesFeedback ? (
            <button
              type="button"
              data-testid="shared-feedback-toggle"
              aria-expanded={feedbackOpen}
              aria-label="Feedback"
              title="Tell the writer what you think"
              onClick={() => setFeedbackOpen((v) => !v)}
              style={{ ...button(feedbackOpen), ...(narrow ? { padding: '0 9px' } : {}) }}
            >
              {FeedbackIcon}{narrow ? null : 'Feedback'}
            </button>
          ) : null}
        </>
      ),
    },
    fill || beside,
  );
}
