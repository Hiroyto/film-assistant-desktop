import React, { useState, useContext, useEffect, useCallback, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { UserContext } from '../App';
import { toast, Toaster } from 'react-hot-toast';
import { useMutation } from "react-query";
import Header from './header';
import Footer from './footer';
import StoriesHome from './Profile/StoriesHome';
import { useBoardSummaries } from '../lib/useBoardSummaries';
import NewStoryModal from './Home/NewStoryModal';
import './HomePage.css';
import axios from 'axios';
import { User } from '../models/user';
import { ErrorModal } from './ui/ErrorModal';
import { useError } from './Error/useError';
import { markStoryWorkflow, resolveStoryWorkflow } from '../lib/storyWorkflows';
import { isLocalFirst } from '../lib/localFirst';
import { brainstormForBuild, MIN_BUILD_CHARS } from '../lib/brainstormSeed';
import { saveStory } from '../features/story-workspace/model/storySave';
import { cacheDataToCanonical } from '../features/story-workspace/model/cacheDataAdapter';
import { worksFromLocal } from '../features/story-workspace/model/worksFromLocal';
import { storyRepo } from '../data/local-db/repositories';
import { flushPushNow } from '../data/desktop-lifecycle';
import { stashImport } from '../lib/pendingImport';
import { SandboxCoach, type CoachStep } from './Freeform/corkboard/sandboxTour';
import { isWowSeen, markWowSeen } from './Freeform/corkboard/wowShared';

/**
 * HOMEPAGE COMPONENT
 * 
 * This is the new landing page that users see when they log in.
 * It provides two main pathways:
 * 
 * 1. Start a new story - Write in the brainstorm field and click "Build Your Story"
 * 2. Continue existing work - Click on any story card to load it
 * 
 * ARCHITECTURE INTEGRATION:
 * - Uses UserContext from App.tsx for global state
 * - Navigates to /home (the main editor) when user selects/creates a story
 * - Auto-saves current work before switching stories (prevents data loss)
 * - Integrates with existing save/load architecture from Profile.tsx
 * 
 * ROUTING FLOW:
 * /dashboard (this component) → User chooses story → /home (main editor)
 * 
 * LAYOUT STRUCTURE:
 * - Pure CSS layout without Radix UI for complete control
 * - Hero banner uses CSS Grid for perfect centering
 * - Projects and Tips sections use max-width containers for consistent centering
 */

interface HomePageProps { }

// ============================================================
// EXAMPLE PROMPTS FOR AUTO-TYPING (moved outside component)
// ============================================================
const EXAMPLE_PROMPTS = [
  "A detective discovers their partner is the serial killer they've been hunting...",
  "In a world where memories can be bought and sold, a memory thief steals the wrong past...",
  "A chef inherits a restaurant with a magical recipe book that brings dishes to life...",
  "Two time travelers from opposite timelines fall in love and threaten to unravel history...",
  "A teenager hears the final thoughts of the dead and must solve their parent's murder...",
  "An AI becomes self-aware and creates a utopia that humanity never asked for...",
  "A retired superhero must train their ex-nemesis's child who inherited devastating powers...",
  "Astronauts discover an ancient alien artifact during the moon landing...",
  "A musician trades fame for the ability to enjoy music...",
  "A Victorian scientist creates a serum to experience other lives but becomes addicted..."
];

const LAST_STORY_COUNT_KEY = (userId: string) => `fa-home-story-count:${userId}`;

function readLastStoryCount(userId: string | undefined): number | null {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(LAST_STORY_COUNT_KEY(userId));
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

function writeLastStoryCount(userId: string, n: number) {
  try { localStorage.setItem(LAST_STORY_COUNT_KEY(userId), String(n)); } catch { /* storage unavailable */ }
}

export function HomePage(props: HomePageProps) {
  const STORIES_LIMIT = 35;
  // ============================================================
  // CONTEXT & GLOBAL STATE
  // ============================================================
  const {
    user,
    setUser,
    signOut,
    token,
    data,
    setData,
    debouncedSave
  } = useContext(UserContext);

  const navigate = useNavigate();
  // FIL-506 — first sign-in picks the writer up on the dashboard, welcomes them,
  // points at "Build Your Story", then hands off into the corkboard wow (a
  // per-user sandbox) with the sample prefilled + editable. Re-armed by clearing
  // site data; the corkboard marks it seen when the flow finishes.
  const wowOnboardStartedRef = useRef(false);
  // While the onboarding tour is live, clicking the real "Build Your Story"
  // button routes into the wow sample instead of the normal new-story flow.
  // Holds the action (or null when onboarding isn't active).
  const onboardingBuildRef = useRef<null | (() => void)>(null);
  // General first-run welcome overlay (prompts to start the guided tour).
  const [showWowWelcome, setShowWowWelcome] = useState(false);
  // The new story modal was opened by the first-run tour: it opens titled.
  const [firstStory, setFirstStory] = useState(false);
  // The tour's first step is up: the coach card on Start blank.
  const [startCoach, setStartCoach] = useState(false);

  // ============================================================
  // LOCAL STATE
  // ============================================================
  const [brainstormText, setBrainstormText] = useState('');
  const [isTyping, setIsTyping] = useState(true);
  const [userHasInteracted, setUserHasInteracted] = useState(false);
  const [currentPromptIndex, setCurrentPromptIndex] = useState(0);
  const [isInputFocused, setIsInputFocused] = useState(false);
  const { showError } = useError();
  const [openNewStory, setOpenNewStory] = useState(false);
  const pendingBrainstormRef = useRef<string>("");
  const [loading, setLoading] = useState(false);
  const [loadingWorks, setLoadingWorks] = useState(true);
  // Read straight off the works list (not mirrored into state) so the layout
  // never renders a frame with the list loaded and a stale count of zero.
  const storiesCount = Object.keys(user?.works ?? {}).length;
  // How many stories this writer had last visit, per browser: picks the right
  // layout before the list arrives (full front page for none) and gives the
  // stories skeleton their shape. null = never seen, assume a returning writer.
  const homeUserId: string | undefined = token?.payload?.['cognito:username'];
  const [lastStoryCount] = useState<number | null>(() => readLastStoryCount(homeUserId));
  useEffect(() => {
    if (!loadingWorks && homeUserId) writeLastStoryCount(homeUserId, storiesCount);
  }, [loadingWorks, homeUserId, storiesCount]);
  // A writer with stories gets the hero as a compact bar with their stories
  // right under it. With no stories saved (first
  // login, or every story deleted) the full front page shows. While the list
  // loads we assume a returning writer (most visits), so a new writer sees a
  // brief skeleton rather than a returning writer seeing the hero jump away.
  const returning = storiesCount > 0 || (loadingWorks && lastStoryCount !== 0);
  const atStoryLimit = storiesCount >= STORIES_LIMIT;

  const canCreateStory = useCallback(() => {
    const currentCount = user?.works ? Object.keys(user.works).length : 0;
    if (currentCount >= STORIES_LIMIT) {
      showError({
        title: "Storage limit reached",
        message: `You've reached the maximum of ${STORIES_LIMIT} stories. Please delete one first.`,
      });
      return false;
    }
    return true;
  }, [user?.works, showError]);

  // ============================================================
  // AUTO-TYPING EFFECT - FIXED VERSION
  // ============================================================
  useEffect(() => {
    if (userHasInteracted) return;

    let index = 0;
    let typingInterval: NodeJS.Timeout | null = null;
    let pauseTimeout: NodeJS.Timeout | null = null;
    const currentPrompt = EXAMPLE_PROMPTS[currentPromptIndex];

    // Start typing
    setIsTyping(true);
    typingInterval = setInterval(() => {
      if (userHasInteracted) {
        if (typingInterval) clearInterval(typingInterval);
        if (pauseTimeout) clearTimeout(pauseTimeout);
        return;
      }

      if (index < currentPrompt.length) {
        setBrainstormText(currentPrompt.substring(0, index + 1));
        index++;
      } else {
        // Finished typing this prompt
        if (typingInterval) clearInterval(typingInterval);
        setIsTyping(false);

        // Wait 3 seconds then cycle to next prompt
        pauseTimeout = setTimeout(() => {
          if (!userHasInteracted) {
            setBrainstormText('');
            setCurrentPromptIndex((prev) => (prev + 1) % EXAMPLE_PROMPTS.length);
            setIsTyping(true);
          }
        }, 3000);
      }
    }, 25);

    return () => {
      if (typingInterval) clearInterval(typingInterval);
      if (pauseTimeout) clearTimeout(pauseTimeout);
    };
  }, [currentPromptIndex, userHasInteracted]);

  // ============================================================
  // BRAINSTORM INPUT HANDLERS
  // ============================================================
  const handleBrainstormFocus = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setUserHasInteracted(true);
    setIsTyping(false); // Stop the typing animation immediately
    setIsInputFocused(true);
    // Text is preserved - user can continue typing or editing
  };

  const handleBrainstormChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setUserHasInteracted(true);
    setBrainstormText(e.target.value);
  };

  const handleBrainstormBlur = () => {
    setIsInputFocused(false);
    if (brainstormText.trim() === '') {
      setUserHasInteracted(false);
      setCurrentPromptIndex(Math.floor(Math.random() * EXAMPLE_PROMPTS.length));
      setBrainstormText('');
      setIsTyping(true);
    }
  };

  const handleClearBrainstorm = () => {
    setBrainstormText('');
    // Keep userHasInteracted true so autofill doesn't restart
  };

  // ============================================================
  // CREATE NEW STORY FROM BRAINSTORM
  // ============================================================
  const handleBuildStory = useCallback(() => {
    // The first-run tour points at "Start blank" (Ben, 2026-11-16: this
    // button is the path that carries the hero text, the tour must not
    // compete with it). A writer who builds from their text instead has
    // started on their own: the tour steps aside.
    if (onboardingBuildRef.current) {
      onboardingBuildRef.current = null;
      setStartCoach(false);
      markWowSeen();
    }
    if (!canCreateStory()) return;

    // The writer's own text — or, when they never touched the field, the WHOLE
    // example idea that is typing itself there (the animation may be mid-word,
    // or between two ideas). Either way this is what lands in the corkboard's
    // braindump field and starts processing on arrival.
    const brainstormContent = brainstormForBuild(brainstormText, userHasInteracted, EXAMPLE_PROMPTS[currentPromptIndex]);

    if (brainstormContent.length < MIN_BUILD_CHARS) {
      toast.error(`Please write at least ${MIN_BUILD_CHARS} characters before building your story`);
      return;
    }

    // An example idea that was still animating: show all of it and stop the
    // animation, so the field reads what is about to be built.
    if (!userHasInteracted) {
      setUserHasInteracted(true);
      setIsTyping(false);
      setBrainstormText(brainstormContent);
    }

    pendingBrainstormRef.current = brainstormContent;
    setOpenNewStory(true);
  }, [brainstormText, canCreateStory, userHasInteracted, currentPromptIndex]);

  // ============================================================
  // CREATE NEW EMPTY STORY (Jump to Outline)
  // ============================================================
  const saveNewStory = async (data: any) => {
    const title =
      data?.title && data.title.trim() !== ""
        ? data.title
        : `Story ${new Date()
          .toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
          })
          .replace(/:/g, "-")
        }`;

    const payload: any = {
      event: "save", title, userId: token?.payload["cognito:username"],
      // Send the client-generated storyId so the works record is keyed by the
      // SAME id the corkboard navigates to (and writes its graph under). Without
      // this the backend minted its own id, so the grid record and the corkboard
      // project diverged — data orphaned, blank on re-entry.
      ...(data?.storyId ? { storyId: data.storyId } : {}),
      // Which pathway this story opens in (outline editor vs corkboard).
      workflow: data?.workflow ?? 'outline',
      M: "", T: "", G: "", CQ: "", SUM: "", BRAINSTORM: "", S1: "", S2: "", S3: "", S4: "", S5: "", S6: "", S7: "", S8: "", S9: ""
    };
    try {
      const response = await axios.post(
        `${process.env.REACT_APP_URL}/works`,
        payload,
        { headers: { Authorization: token.toString() } }
      );
      return response;
    } catch (error) {
      console.error("💥 saveNewStory axios error:", error);
      throw error;
    }
  };

  const mutateCreateStory = useMutation({
    mutationFn: (data: any) => {
      return saveNewStory(data);
    },

    onSuccess: (res: any) => {
      if (res.data.statusCode === 200) {
        if (res.data.body?.works) {
          setUser((prevUser: any) => {
            if (!prevUser) return prevUser;
            return {
              ...prevUser,
              works: res.data.body.works,
            };
          });
        }

        if (res.data.body?.storyId) {
          setData((prev: any) => ({
            ...prev,
            storyId: res.data.body.storyId,
          }));
        }

      } else {
        showError({
          title: "Storage limit reached",
          message: "Ran out of space. Please delete a saved work",
        });
        navigate('/dashboard');
      }
    },

    onError: () => {
      toast.error("Error creating story");
    },
  });

  const createNewStory = useCallback(
    async (data: any) => {
      try {
        const result = await mutateCreateStory.mutateAsync(data);
        return result;
      } catch (error) {
        console.error("💥 Create story error:", error);
        throw error;
      }
    },
    [mutateCreateStory]
  );

  // The /works create response does NOT return the backend-minted storyId; it
  // only surfaces via the /user works list. After creating a corkboard story,
  // refetch that list and return the newly-added record's key — the real
  // storyId the grid uses, which the corkboard must navigate to (and write its
  // graph under) so the story isn't orphaned. Brief retry covers read-after-
  // write lag; falls back to the client id if it never appears.
  // NOTE: web-only path. On desktop the story is written to the local SQLite
  // under the client id (see the freeform branch below), so that id IS the
  // canonical key and this cloud refetch is neither needed nor reachable (CORS).
  const resolveCreatedStoryId = useCallback(
    async (title: string, prevKeys: Set<string>, clientFallback: string): Promise<string> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await axios.post(
            `${process.env.REACT_APP_URL}/user`,
            { email: token?.payload.email, userId: token?.payload['cognito:username'] },
            { headers: { Authorization: token.toString() } },
          );
          const freshWorks: Record<string, any> = res?.data?.body?.works ?? {};
          const added = Object.keys(freshWorks).filter((k) => !prevKeys.has(k));
          const match = added.find((k) => freshWorks[k]?.title === title) ?? added[0];
          if (match) {
            setUser((u: any) => (u ? { ...u, works: freshWorks } : u));
            return match;
          }
        } catch {
          /* network blip — retry */
        }
        await new Promise((r) => setTimeout(r, 600));
      }
      console.warn('[create] minted storyId never appeared in works; using client id', clientFallback);
      return clientFallback;
    },
    [token, setUser],
  );

  type FormStoryData = {
    title: string;
    primaryGenre: string;
    secondaryGenre?: string;
    theme: string;
    workflow: 'outline' | 'freeform';
    /** The modal's door: a blank board, or one built from `file`. */
    start?: 'scratch' | 'import';
    file?: File;
  };

  // Creates the story record then forks by workflow: outline → the structured
  // editor at /home (existing behavior); freeform → the corkboard at
  // /freeform/:storyId. Freeform stories live in the same works registry
  // (same grid, same limit) — their actual story data lives in the freeform
  // backend keyed by projectId === storyId; the work record carries the title
  // + workflow tag. The hero brainstorm text seeds the corkboard's braindump
  // dock via navigation state.
  // Resolves true once the story is made and its page is opening, false when
  // it was not made: the modal stays up on false, with what the writer
  // entered (and the script they picked) still in it.
  const handleJumpToOutline = useCallback(async (form: FormStoryData): Promise<boolean> => {
    if (!canCreateStory()) return false;

    const timestamp = new Date().toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }).replace(/:/g, '-');

    const newTitle = `Story ${timestamp}`;
    const newStoryId = `story_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

    const newData = {
      title: form.title || `Untitled Story ${timestamp}`,
      storyId: newStoryId,
      workflow: form.workflow,
      BRAINSTORM: "",
      M: "", T: "", G: "", CQ: "", SUM: "",
      S1: "", S2: "", S3: "", S4: "", S5: "",
      S6: "", S7: "", S8: "", S9: ""
    };

    if (form.workflow === 'freeform') {
      // FIL-514: seed the corkboard braindump ONLY from pendingBrainstormRef
      // (set by "Build Your Story"). "Start blank" / "+ New Story" leave it
      // empty, so they open a blank corkboard instead of inheriting the rotating
      // hero placeholder or leftover text. (Reading brainstormText was the bug.)
      // A story started from a script (the modal's import door) opens on the
      // import, not on the hero text: the board picks the file up.
      const importFile = form.start === 'import' ? form.file : undefined;
      const seed = importFile ? '' : pendingBrainstormRef.current.trim();
      pendingBrainstormRef.current = '';

      // What the board picks up on arrival, parked under the story's FINAL id:
      // the script picked in the modal (lib/pendingImport), or the brainstorm
      // seed. Belt as well as braces for the seed (FIL-585): router state is
      // the fast path, but it dies on a refresh and on any redirect that lands
      // on the board a second time — and the spark is the writer's FIRST
      // sentence about their story. The board clears the key once it consumes it.
      const parkArrival = (id: string) => {
        if (importFile) stashImport(id, importFile);
        if (!seed) return;
        try {
          sessionStorage.setItem(`ff-braindump-seed:${id}`, seed);
        } catch {
          /* private mode / quota — router state still carries it */
        }
      };

      // The corkboard owns its own state (freeform backend, keyed by storyId),
      // but the WORK RECORD (title + workflow tag) must land in the same store
      // the grid reads, so a corkboard story shows up beside outline stories and
      // survives a restart. On desktop the tag is persisted in the local
      // `stories.workflow` column (carried by cacheDataToCanonical → saveStory)
      // and mirrored to /works by the push; markStoryWorkflow (localStorage) is
      // the per-device fallback for rows written before that column existed.
      if (isLocalFirst()) {
        // Local-first (mirrors App.save): SQLite is the source of truth, keyed by
        // the client id — so THAT id is canonical (no server-minted id to
        // resolve) and corkboard project == grid id. The push queue mirrors to
        // /works in the background. Feeds worksFromLocal → the Home/Profile grid.
        markStoryWorkflow(newStoryId, 'freeform');
        try {
          const userId = token?.payload['cognito:username'] as string;
          await saveStory(cacheDataToCanonical(newData), userId, { forceImmediate: true });
          const works = await worksFromLocal(userId);
          setUser((prev: any) => (prev ? { ...prev, works } : prev));
          // O corkboard abre em seguida e a PRIMEIRA coisa que ele faz é ler o
          // backend do freeform — que nega (403) enquanto a story não existir no
          // /works. `forceImmediate` só ENFILEIRA o push; sem drenar a fila aqui,
          // a story chega ao backend depois do board, e o board abre em 403.
          await flushPushNow();
        } catch (e) {
          console.error('freeform local save failed', e);
        }
        parkArrival(newStoryId);
        navigate(`/freeform/${newStoryId}`, {
          state: { justCreated: true, ...(seed ? { braindump: seed } : null) },
        });
        toast.success(`Created story: ${newData.title}`);
        return true;
      } else {
        // Web: the works backend mints its OWN storyId (not returned by create),
        // so resolve it from the /user works list — otherwise the corkboard would
        // write its graph under the client id while the grid record lives under
        // the minted id, orphaning the data (blank on re-entry). FIL-513.
        try {
          const prevWorkKeys = new Set(Object.keys(user?.works ?? {}));
          const result = await createNewStory(newData);
          if (result?.data?.statusCode !== 200) return false; // limit error already surfaced
          const corkboardId = await resolveCreatedStoryId(newData.title, prevWorkKeys, newStoryId);
          markStoryWorkflow(corkboardId, 'freeform');
          parkArrival(corkboardId);
          navigate(`/freeform/${corkboardId}`, {
            state: { justCreated: true, ...(seed ? { braindump: seed } : null) },
          });
          toast.success(`Created story: ${newData.title}`);
          return true;
        } catch {
          /* create failed — error toast already shown by the mutation */
          return false;
        }
      }
    }

    setData(newData);
    debouncedSave(newData);
    createNewStory(newData);

    navigate('/home');
    toast.success(`Created new story: ${newTitle}`);
    return true;
  }, [
    canCreateStory,
    setData,
    debouncedSave,
    createNewStory,
    navigate,
    token,
    setUser,
    user,
    resolveCreatedStoryId
  ]);




  // ============================================================
  // LOAD EXISTING STORY
  // ============================================================
  const handleLoadStory = useCallback((storyId: string) => {
    const storyData = user?.works?.[storyId];

    if (!storyData) {
      toast.error('Story not found');
      return;
    }

    // Freeform stories open on the corkboard — their state lives in the
    // freeform backend, not the outline editor's data context.
    if (resolveStoryWorkflow(storyData, storyId) === 'freeform') {
      navigate(`/freeform/${storyId}`);
      return;
    }

    setData(storyData);
    debouncedSave(storyData);

    // Navigate to main editor
    navigate('/home');
    toast.success(`Loaded story: ${storyData.title}`);
  }, [user, setData, debouncedSave, navigate]);

  const boardSummaries = useBoardSummaries(token, user?.works);

  // The list's New story tile: up to the new-story bar, ready to type.
  const handleNewStoryFromList = useCallback(() => {
    const box = document.querySelector<HTMLTextAreaElement>('[data-tour="hero-brainstorm"] textarea');
    box?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    box?.focus({ preventScroll: true });
  }, []);

  // First sign-in: show a general welcome overlay (prompts to start a tour).
  useEffect(() => {
    if (wowOnboardStartedRef.current) return;
    if (!token?.payload) return;
    if (isWowSeen()) return;
    wowOnboardStartedRef.current = true;
    setShowWowWelcome(true);
  }, [token]);

  // Accept the tour → coach the writer to click the real "Start blank"
  // button, which opens the new story modal: its two doors (start from
  // scratch, import your script) are the first choice of the tour, and the
  // board walks whichever they take (Ben, 2026-11-16: the tour pulled him
  // straight into a first story and The Matrix, past both doors).
  const beginWowTour = useCallback(() => {
    setShowWowWelcome(false);
    onboardingBuildRef.current = () => {
      onboardingBuildRef.current = null;
      setStartCoach(false);
      markWowSeen();
      pendingBrainstormRef.current = '';
      setFirstStory(true);
      setOpenNewStory(true);
    };
    setStartCoach(true);
  }, []);
  // The tour's first step, in the board guide's own card (Ben, 2026-11-16:
  // the whole tour should look like one thing): it rings Start blank and
  // waits for the click.
  const startCoachSteps = useMemo<CoachStep[]>(() => [{
    id: 'start-blank',
    target: () => document.querySelector('[data-tour="start-blank"]'),
    title: 'Start here',
    body: "Start from scratch or bring a script, and we'll walk you through the board.",
    cue: 'Click Start blank to begin.',
    actions: [],
  }], []);
  const endStartCoach = useCallback(() => {
    onboardingBuildRef.current = null;
    setStartCoach(false);
    markWowSeen();
  }, []);

  const skipWowTour = useCallback(() => {
    setShowWowWelcome(false);
    onboardingBuildRef.current = null;
    markWowSeen();
  }, []);

  const handleDynamoUser = useCallback(async () => {
    if (!token?.payload) return; // 🔥 proteção

    setLoadingWorks(true);

    try {
      const res = await axios.post(
        `${process.env.REACT_APP_URL}/user`,
        {
          email: token.payload.email,
          userId: token.payload["cognito:username"],
        },
        { headers: { Authorization: token.toString() } }
      );

      setUser((prev: User) => ({
        ...prev,
        // Desktop: `works` é fonte-LOCAL (SQLite via worksFromLocal) — o backend
        // NÃO sobrescreve, igual ao handleDynamoUser do App.tsx. Este efeito roda
        // a cada mount da Home (inclusive na volta do corkboard), então sem a
        // guarda o mapa da nuvem substituía a grade local-first: uma story que
        // ainda não subiu some da grade, e um work record da nuvem com
        // `workflow` errado reabria uma story de corkboard no editor de outline.
        ...(isLocalFirst() ? {} : { works: res.data.body.works ?? {} }),
        cap: res.data.body.cap,
        subscription: res.data.body.subscription,
        sign_up_date: res.data.body.sign_up_date,
        privacy: res.data.body.privacy,
      }));
    } catch (error) {
      toast.error("Erro ao carregar dados do usuário");
    } finally {
      setLoadingWorks(false);
    }
  }, [setUser, token]);

  useEffect(() => {
    if (!token?.payload) return;
    handleDynamoUser();
  }, [token, handleDynamoUser]);

  const autoResizeTextarea = (el: HTMLTextAreaElement) => {
    el.style.height = 'auto';          // reseta
    // scrollHeight não conta a borda e o campo é border-box: sem somá-la ele
    // fica alguns px mais baixo que o texto e ganha uma barra de rolagem à toa
    // (a de uma linha só, com as setas espremidas). O teto é o max-height do CSS.
    const border = el.offsetHeight - el.clientHeight;
    el.style.height = `${el.scrollHeight + border}px`; // ajusta ao conteúdo
  };

  // ============================================================
  // RENDER
  // ============================================================
  return (
    <div className="homepage-wrapper">
      <Toaster position="top-center" reverseOrder={false} />
      <Header signOut={signOut} />

      <NewStoryModal
        isOpen={openNewStory}
        onClose={() => { setOpenNewStory(false); setFirstStory(false); pendingBrainstormRef.current = ''; }}
        initialTitle={firstStory ? 'My First Story' : undefined}
        guide={firstStory}
        onSubmit={handleJumpToOutline}
      />

      {startCoach && <SandboxCoach steps={startCoachSteps} dark onSkip={endStartCoach} />}

      {/* FIL-506 — general first-run welcome overlay → starts the guided tour. */}
      {showWowWelcome && (
        <div
          style={{
            position: 'fixed', inset: 0, zIndex: 10000,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'rgba(8,8,10,0.82)', backdropFilter: 'blur(6px)',
            fontFamily: 'system-ui, sans-serif',
            animation: 'wowWelcomeOverlayIn 420ms ease-out both',
          }}
        >
          <style>{`
            @keyframes wowWelcomeOverlayIn { from { opacity: 0; } to { opacity: 1; } }
            @keyframes wowWelcomeCardIn { from { opacity: 0; transform: translateY(14px) scale(0.97); } to { opacity: 1; transform: translateY(0) scale(1); } }
          `}</style>
          {/* THE WELCOME CARD, in the landing's look (Ben, 2026-11-16: "doesn't
              match our branding anymore"): the head mark, the display serif,
              a calm dark card with no glow. It says what
              the tour is now: the two ways in, then the board. */}
          <div
            data-welcome-card
            style={{
              width: 'min(480px, 92vw)', padding: '36px 36px 26px', borderRadius: 14,
              background: '#121214', border: '1px solid rgba(255,255,255,0.09)',
              boxShadow: '0 24px 70px rgba(0,0,0,0.6)',
              color: '#fff', textAlign: 'center', fontFamily: "'Inter', system-ui, sans-serif",
              animation: 'wowWelcomeCardIn 460ms cubic-bezier(0.16, 1, 0.3, 1) both',
            }}
          >
            <img src="/app-head-96.png" alt="" width={44} height={44} style={{ display: 'block', margin: '0 auto 18px', borderRadius: 10 }} />
            <h2 style={{ margin: '0 0 10px', fontFamily: '"adobe-thai", Georgia, serif', fontSize: 34, fontWeight: 400, lineHeight: 1.1, letterSpacing: '-0.01em' }}>
              Welcome to FilmAssistant
            </h2>
            <p style={{ margin: '0 auto 26px', maxWidth: 360, fontSize: 14.5, lineHeight: 1.6, color: 'rgba(255,255,255,0.68)' }}>
              Start from scratch or bring a script you have. We'll show you how your story lays out on the board.
            </p>
            <button
              onClick={beginWowTour}
              data-welcome-start
              style={{
                width: '100%', padding: '13px 18px', borderRadius: 10, border: 'none', cursor: 'pointer',
                fontSize: 14.5, fontWeight: 600, color: '#fff', background: '#ff6b35', fontFamily: 'inherit',
              }}
            >
              Start the tour
            </button>
            <button
              onClick={skipWowTour}
              style={{
                marginTop: 12, padding: '6px 10px', background: 'none', border: 'none',
                color: 'rgba(255,255,255,0.5)', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit',
              }}
            >
              Maybe later
            </button>
          </div>
        </div>
      )}

      <div className="homepage-container">
        <div className="gradient-background"></div>
        <div className="gradient-mesh"></div>
        <div className="decoration decoration-1"></div>
        <div className="decoration decoration-2"></div>
        <div className="decoration decoration-3"></div>
        <div className="geometric-shapes">
          <div className="shape shape-circle"></div>
          <div className="shape shape-triangle"></div>
          <div className="shape shape-square"></div>
        </div>

        {/* ========================================
        HERO: full banner for a new writer; for a returning
        writer the same line, smaller, as a bar above the stories
        ======================================== */}
        <div className={returning ? 'hero-banner hero-banner--compact' : 'hero-banner'}>
          <div className="hero-content">
            <h1 className={returning ? 'hero-title hero-title--compact' : 'hero-title'}>
              Start with <span className="gradient-text">what you have</span>
            </h1>
            {!returning && (
              <p className="hero-subtitle">
                A line, a treatment, a finished draft. It all becomes your living outline.
              </p>
            )}

            {/* Brainstorm input field with auto-typing */}
            <div className="hero-input-container" data-tour="hero-brainstorm">
              <textarea
                className="hero-input"
                aria-label="Your story idea"
                placeholder="Let your creativity flow freely..."
                value={brainstormText}
                onChange={(e) => {
                  handleBrainstormChange(e);
                  autoResizeTextarea(e.currentTarget);
                }}
                onFocus={(e) => {
                  handleBrainstormFocus(e);
                  autoResizeTextarea(e.currentTarget);
                }}
                onBlur={handleBrainstormBlur}
                rows={1}
                style={{
                  color: userHasInteracted ? '#ffffff' : '#999'
                }}
              />
              {isInputFocused && brainstormText.trim() && (
                <button
                  className="btn-clear-input"
                  onClick={handleClearBrainstorm}
                  onMouseDown={(e) => e.preventDefault()}
                  aria-label="Clear text"
                >
                  Clear
                </button>
              )}
            </div>

            {/* Build Story button */}
            <div className="hero-button-container">
              <button
                className="btn-build-story"
                data-tour="build-story"
                onClick={handleBuildStory}
                disabled={atStoryLimit}
              >
                <span className="btn-story-text">Build Your Story</span>
              </button>

              <div className="button-divider">
                <span className="divider-text">or</span>
              </div>

              <button
                className="btn-jump-outline"
                data-tour="start-blank"
                onClick={() => {
                  // The first-run tour is waiting on this click.
                  if (onboardingBuildRef.current) { onboardingBuildRef.current(); return; }
                  pendingBrainstormRef.current = "";
                  setOpenNewStory(true);
                }}
                disabled={atStoryLimit}
              >
                Start blank
              </button>
            </div>

            {atStoryLimit && (
              <p className="hero-limit" role="status">
                You have {STORIES_LIMIT} stories, the most one account holds. Delete one in Profile to start another.
              </p>
            )}
          </div>
        </div>

        {/* ========================================
        STORIES (returning writer): right under the new-story bar
        ======================================== */}
        {returning && (
          <div className="projects-section projects-section--top">
            <StoriesHome
              works={user?.works}
              summaries={boardSummaries}
              loading={loadingWorks}
              expectedCount={storiesCount || lastStoryCount || undefined}
              onOpenStory={handleLoadStory}
              onNewStory={handleNewStoryFromList} />
          </div>
        )}

        {/* ========================================
        TIPS SECTION
        Quick links to resources
        ======================================== */}
        {/* <div className="tips-section">
          <div className="tips-container">
            <h3>💡 Need inspiration?</h3>
            <div className="tips-actions">
              <button className="tip-btn">🎬 Browse Templates</button>
              <button className="tip-btn">📚 Learn Save the Cat</button>
              <button className="tip-btn">🎓 Watch Tutorial</button>
            </div>
          </div>
        </div> */}
        <Footer />
      </div>
    </div>
  );
}

export default HomePage;
