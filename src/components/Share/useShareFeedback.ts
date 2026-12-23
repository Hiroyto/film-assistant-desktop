// useShareFeedback — the feedback of a shared link, as this visitor may see it
// (2026-12-21): all of it for the writer, only their own for a reader, nothing
// when signed out (the service decides; see backend/share-links).
//
// The page holds it, not the panel: the marks on the board's cards and beside
// the script's scenes are there with the panel closed, and a note on its way
// survives the panel being closed.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchAuthSession } from 'aws-amplify/auth';
import { Hub } from 'aws-amplify/utils';
import {
  addShareFeedback, deleteShareFeedback, listShareFeedback,
  type FeedbackTarget, type ShareFeedback,
} from '../../lib/shareLinks';

export interface Session { token: string; name: string }

/** Who is signed in, with a token the API takes now (Amplify renews an expired
 *  one). Null is signed out. Failing to renew it (no network) is not: Amplify
 *  keeps the session and throws, and so does this. */
export async function currentSession(): Promise<Session | null> {
  let id;
  try { id = (await fetchAuthSession()).tokens?.idToken; } catch { throw new Error('Could not check your sign-in. Check your connection and try again.'); }
  const token = id?.toString();
  if (!token) return null;
  // The name the service will sign with (nameOf in backend/share-links).
  const p = (id?.payload ?? {}) as Record<string, unknown>;
  const email = typeof p.email === 'string' ? p.email.split('@')[0] : '';
  const name = [p.preferred_username, p.name, p.given_name, email]
    .map((v) => (typeof v === 'string' ? v.trim().replace(/^([^\s@]+)@\S+$/, '$1') : '')).find(Boolean) ?? '';
  return { token, name };
}

/** How many notes each card or scene has, by its id. Pure. */
export function feedbackMarks(items: ShareFeedback[] | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of items ?? []) if (f.target) out.set(f.target.id, (out.get(f.target.id) ?? 0) + 1);
  return out;
}

export interface ShareFeedbackStore {
  /** undefined: still finding out; null: signed out. */
  session: Session | null | undefined;
  /** Newest first; null until read. */
  items: ShareFeedback[] | null;
  /** The visitor is the writer: `items` is everyone's. */
  owner: boolean;
  loadError: string | null;
  sending: boolean;
  marks: Map<string, number>;
  load: () => Promise<void>;
  /** Stores a note. `onStored` runs in the same update that puts it in `items`.
   *  False: signed out. Throws what went wrong. */
  send: (text: string, target: FeedbackTarget | null, onStored: (item: ShareFeedback) => void) => Promise<boolean>;
  remove: (id: string) => Promise<void>;
}

export function useShareFeedback(shareToken: string, enabled: boolean): ShareFeedbackStore {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [items, setItems] = useState<ShareFeedback[] | null>(null);
  const [owner, setOwner] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  // Only the last read counts: another account may have signed in meanwhile.
  const turn = useRef(0);
  // What was sent and deleted here since that read began: its answer may be from before.
  const added = useRef<ShareFeedback[]>([]);
  const removed = useRef(new Set<string>());
  const load = useCallback(async () => {
    const mine = ++turn.current;
    added.current = [];
    removed.current = new Set();
    setLoadError(null);
    try {
      const who = await currentSession();
      if (mine !== turn.current) return;
      setSession(who);
      if (!who) { setItems(null); setOwner(false); return; }
      const got = await listShareFeedback({ token: shareToken }, who.token);
      if (mine !== turn.current) return;
      const known = new Set(got.feedback.map((f) => f.id));
      setItems([...added.current.filter((f) => !known.has(f.id)), ...got.feedback].filter((f) => !removed.current.has(f.id)));
      setOwner(got.owner);
    } catch (e) {
      if (mine === turn.current) setLoadError((e as Error).message || 'Could not load the feedback.');
    }
  }, [shareToken]);
  useEffect(() => {
    if (!enabled) return undefined;
    void load();
    return () => { turn.current += 1; };
  }, [enabled, load]);
  // Signing in happens over the page; another account is another set of notes.
  useEffect(() => {
    if (!enabled) return undefined;
    return Hub.listen('auth', ({ payload }) => {
      if (payload.event === 'signedIn' || payload.event === 'signedOut') { setItems(null); setOwner(false); void load(); }
    });
  }, [enabled, load]);

  const busy = useRef(false);
  const send = useCallback(async (text: string, target: FeedbackTarget | null, onStored: (item: ShareFeedback) => void): Promise<boolean> => {
    if (busy.current) return true;
    busy.current = true;
    setSending(true);
    try {
      const who = await currentSession();
      if (!who) { setSession(null); return false; }
      const item = await addShareFeedback({ token: shareToken, text, ...(target ? { target } : {}) }, who.token);
      added.current = [item, ...added.current];
      setItems((cur) => [item, ...(cur ?? []).filter((f) => f.id !== item.id)]);
      onStored(item);
      return true;
    } finally {
      busy.current = false;
      setSending(false);
    }
  }, [shareToken]);

  const remove = useCallback(async (id: string): Promise<void> => {
    const who = await currentSession();
    if (!who) { setSession(null); return; }
    await deleteShareFeedback({ token: shareToken, id }, who.token);
    removed.current.add(id);
    setItems((cur) => (cur ?? []).filter((f) => f.id !== id));
  }, [shareToken]);

  const marks = useMemo(() => feedbackMarks(items), [items]);
  return { session, items, owner, loadError, sending, marks, load, send, remove };
}
