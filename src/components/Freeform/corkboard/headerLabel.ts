// components/Freeform/corkboard/headerLabel.ts
//
// WHAT THE PURPLE HEADER IS CALLED (FIL-738). One place, so the word can be
// changed, or become the story's own, without hunting for it.
//
// Ben, 2026-12-12: it goes back to "Sequence". The headers the app makes from
// a script or a braindump are sequence sized (a run of a few scenes with one
// small goal), so "Act" would be wrong on every imported story, and "Beat"
// told writers nothing. A template's headers really are acts, and say so.
// Only the label: the kind underneath is, and always was, a sequence.

export const HEADER = { one: 'Sequence', lower: 'sequence', many: 'Sequences', manyLower: 'sequences' };

/** The words offered for a header on its right-click menu; the writer can
 *  also type their own (Ben, 2026-12-14). */
export const HEADER_WORDS = ['Sequence', 'Act', 'Beat', 'Chapter'];
export const HEADER_WORD_MAX = 24;

/** The small word over a header's name: the one the writer gave it, else a
 *  template's are its acts, else the default. Only a label: every header is
 *  the same kind underneath, whatever it is called. */
export const headerKicker = (e: { id?: string | null; header_label?: string | null } | undefined | null): string => {
  const own = String((e as any)?.header_label ?? '').trim();
  if (own) return own;
  return String(e?.id ?? '').startsWith('seq_tpl_') ? 'Act' : HEADER.one;
};

/** The stand-in name a new header is minted under until the writer names it. */
export const UNNAMED_HEADER_NAME = `Unnamed ${HEADER.lower}`;

/** A header nobody has named: the stand-in name, numbered ("... 2"), or with
 *  "(2)" when one of that name sits in the trash. Covers the names minted
 *  while it was called a beat, which stories still hold. */
export const UNNAMED_HEADER = /^Unnamed (beat|sequence)( \d+)?( \(\d+\))?$/;
