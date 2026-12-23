// useNarrow — a phone-sized screen, for the share page (2026-12-15).
//
// The board of a shared link is the app's Sandbox, made for a desk: a 1200px
// stage, a card that opens 560px wide, a bar of views and a note side by side.
// On a phone the page folds: a short header, the views over the note, and a
// card opens as a sheet from the bottom instead of the zoom on the board.
import { useEffect, useState } from 'react';

/** Phones, and a desktop window dragged that narrow. */
export const NARROW_QUERY = '(max-width: 640px)';

function matches(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

export function useNarrow(query: string = NARROW_QUERY): boolean {
  const [on, setOn] = useState(() => matches(query));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(query);
    const sync = (): void => setOn(mq.matches);
    sync();
    // Safari before 14 only has the old listener API.
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', sync);
      return () => mq.removeEventListener('change', sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, [query]);
  return on;
}
