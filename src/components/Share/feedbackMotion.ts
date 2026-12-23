// feedbackMotion — the movement of a shared link's feedback (2026-12-21): the
// text box that drops down the panel and becomes the note, the send button, and
// the marks on the cards that have feedback. All of it is skipped for someone
// who asked their system for less motion.

export const lessMotion = (): boolean => typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Slow to leave, soft to land: the drop has to be seen.
const EASE = 'cubic-bezier(.5,.05,.2,1)';
export const DROP_MS = 950;

/** THE BOX BECOMES THE NOTE. The new note starts exactly over the text box
 *  (same place, height, border and type, only the text showing), drops to its
 *  own spot in the list, and there its date, subject and button unfold. The
 *  notes under it make room as it comes. `from` is where the text box was. */
export function dropIntoList(li: HTMLElement, from: { top: number; height: number }, glow: string): void {
  const box = li.querySelector<HTMLElement>('[data-note-box]');
  if (!box || typeof box.animate !== 'function' || lessMotion()) return;
  const to = box.getBoundingClientRect();
  if (!to.height || !from.height) return; // no layout to move over
  const dy = from.top - to.top;
  const all: KeyframeAnimationOptions = { duration: DROP_MS, easing: EASE, fill: 'backwards' };

  li.animate([{ height: '0px', marginBottom: '-8px' }, { height: `${to.height}px`, marginBottom: '0px' }], { ...all, duration: DROP_MS * 0.8 });
  const drop = box.animate([
    { transform: `translateY(${dy}px)`, height: `${from.height}px`, boxShadow: '0 0 0 0 transparent' },
    { boxShadow: '0 14px 30px rgba(0,0,0,.20)', offset: 0.35 },
    { transform: 'translateY(0)', height: `${to.height}px`, boxShadow: `0 0 0 3px ${glow}`, offset: 0.85 },
    { transform: 'translateY(0)', height: `${to.height}px`, boxShadow: '0 0 0 0 transparent' },
  ], all);
  box.querySelectorAll<HTMLElement>('[data-note-extra]').forEach((el) => {
    const h = el.getBoundingClientRect().height;
    const { marginTop } = getComputedStyle(el);
    el.animate([
      { height: '0px', marginTop: '0px', opacity: 0, overflow: 'hidden' },
      { height: '0px', marginTop: '0px', opacity: 0, overflow: 'hidden', offset: 0.45 },
      { height: `${h}px`, marginTop, opacity: 1, overflow: 'hidden' },
    ], all);
  });
  // The text sits a little lower in a note than in the box: it starts where it was typed.
  box.querySelectorAll<HTMLElement>('[data-note-text]').forEach((el) => {
    el.animate([{ marginTop: '0px' }, { marginTop: '0px', offset: 0.45 }, { marginTop: getComputedStyle(el).marginTop }], all);
  });
  // Over the form while it passes; back to the ordinary flow when it lands.
  li.style.position = 'relative';
  li.style.zIndex = '3';
  box.style.overflow = 'hidden';
  const settle = (): void => { li.style.position = ''; li.style.zIndex = ''; box.style.overflow = ''; };
  drop.onfinish = settle;
  drop.oncancel = settle;
}

/** The send button and the empty text box that takes the old one's place. */
export const FEEDBACK_CSS = `
.ff-fb-send{transition:background 220ms ease,opacity 200ms ease,transform 140ms ease}
.ff-fb-send:not(:disabled):hover .ff-fb-plane{transform:translate(2px,-2px)}
.ff-fb-send:not(:disabled):active{transform:scale(.96)}
.ff-fb-plane{display:inline-flex;transition:transform 160ms ease}
.ff-fb-send[data-phase=sending] .ff-fb-plane{animation:ff-fb-fly 900ms ease-in-out infinite}
.ff-fb-send[data-phase=sent]{animation:ff-fb-pop 420ms cubic-bezier(.3,1.6,.5,1)}
.ff-fb-check path{stroke-dasharray:22;animation:ff-fb-draw 340ms 90ms ease-out both}
.ff-fb-field[data-fresh]{animation:ff-fb-fresh 460ms 200ms ease-out both}
@keyframes ff-fb-fly{0%{transform:none;opacity:1}45%{transform:translate(14px,-12px);opacity:0}46%{transform:translate(-12px,10px);opacity:0}100%{transform:none;opacity:1}}
@keyframes ff-fb-pop{0%{transform:scale(.94)}55%{transform:scale(1.06)}100%{transform:none}}
@keyframes ff-fb-draw{from{stroke-dashoffset:22}to{stroke-dashoffset:0}}
@keyframes ff-fb-fresh{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion: reduce){.ff-fb-send,.ff-fb-send *,.ff-fb-field{animation:none!important;transition:none!important}}
`;

/** An id as a CSS attribute value: everything but letters, digits, _ and - goes
 *  in escaped, so an id from a story can never be anything but a string here. */
const cssString = (id: string): string => Array.from(id, (ch) => (/[A-Za-z0-9_-]/.test(ch) ? ch : `\\${ch.codePointAt(0)!.toString(16)} `)).join('');

/** THE MARK on a card that has feedback: a small bubble with how many, on its
 *  corner. It is drawn by CSS on the board's own element for the card, so it
 *  goes wherever the card goes (dragged, opened, in Scenes or Characters)
 *  and the board itself, shared with the app, does not change. Pure. */
export function feedbackMarksCss(marks: Map<string, number>, dark: boolean): string {
  if (!marks.size) return '';
  const at = (id: string): string => `[data-shared-stage] [data-stage-item="${cssString(id)}"]::after`;
  const rules = [...marks].map(([id, n]) => {
    const shown = n > 99 ? '99+' : String(n);
    // The second `content` also names it for a screen reader, where that is understood.
    return `${at(id)}{content:"${shown}";content:"${shown}" / "${n} feedback"}`;
  });
  return `${[...marks.keys()].map(at).join(',')}{position:absolute;top:-9px;right:-9px;z-index:2;box-sizing:border-box;min-width:22px;height:20px;padding:0 6px;display:flex;align-items:center;justify-content:center;`
    + `border-radius:10px 10px 10px 3px;background:${dark ? '#ff8c42' : '#c2410c'};color:${dark ? '#1a0d06' : '#fff'};border:2px solid ${dark ? '#0f0f11' : '#fffdf8'};`
    + 'font:700 11px/1 system-ui,sans-serif;font-variant-numeric:tabular-nums;pointer-events:none;box-shadow:0 2px 6px rgba(0,0,0,.22);animation:ff-fb-mark 420ms cubic-bezier(.3,1.6,.5,1) both}'
    + rules.join('')
    + '@keyframes ff-fb-mark{from{transform:scale(0);opacity:0}to{transform:none;opacity:1}}@media (prefers-reduced-motion: reduce){[data-stage-item]::after{animation:none!important}}';
}
