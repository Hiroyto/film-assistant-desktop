// returnPath — where a sign-in goes back to when it started on a shared link.
//
// The sign-in opens over the share page (components/Share/SharedFeedback), so
// with email and password the reader never leaves it. "Continue with Google"
// does leave: Cognito comes back to the site's root, and a signed-in visitor
// there is sent to the dashboard. The share page leaves its address here
// first, and the login and landing routes (App.tsx) read it.
//
// Leaving the page also drops what was in it, so the note goes along: what was
// written, what it was about, and the tab the reader was on.
//
// Only a share link is ever accepted, so nothing stored here can send a
// signed-in visitor anywhere else. sessionStorage: it dies with the tab.
import type { FeedbackTarget } from './shareLinks';

/** What the reader was doing when they left to sign in. */
export interface ReturnNote { draft: string; about: FeedbackTarget | null; tab: 'board' | 'script' }

const KEY = 'fa.auth.returnTo';
const SHARE_PATH = /^\/share\/[A-Za-z0-9_-]{1,64}$/;
/** An abandoned sign-in does not redirect a later one. */
const MAX_AGE_MS = 30 * 60 * 1000;

export function rememberReturnPath(path: string, note?: ReturnNote, now: number = Date.now()): void {
  if (!SHARE_PATH.test(path)) return;
  try { sessionStorage.setItem(KEY, JSON.stringify({ path, at: now, ...(note ? { note } : {}) })); } catch { /* no storage: the dashboard, as before */ }
}

/** The link to go back to, or null. Reading does not clear it: the share page
 *  does, when the visitor is there again (an effect may run twice). */
export function returnPath(now: number = Date.now()): string | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { path?: unknown; at?: unknown } | null;
    if (!v || typeof v.path !== 'string' || !SHARE_PATH.test(v.path)) return null;
    if (typeof v.at !== 'number' || now - v.at > MAX_AGE_MS || now < v.at) return null;
    return v.path;
  } catch { return null; }
}

/** The note left with that link, or null. */
export function returnNote(): ReturnNote | null {
  if (!returnPath()) return null;
  try {
    const n = (JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as { note?: Partial<ReturnNote> } | null)?.note;
    if (!n || typeof n.draft !== 'string') return null;
    const a = n.about;
    const about = a && typeof a.id === 'string' && typeof a.kind === 'string' && typeof a.title === 'string' ? a : null;
    return { draft: n.draft, about, tab: n.tab === 'script' ? 'script' : 'board' };
  } catch { return null; }
}

export function clearReturnPath(): void {
  try { sessionStorage.removeItem(KEY); } catch { /* nothing stored */ }
}
