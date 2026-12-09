import React, { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence, easeOut } from "framer-motion";
import { SCRIPT_ACCEPT, isScriptFile } from "../Freeform/corkboard/sandboxImport";

export type StoryWorkflow = 'outline' | 'freeform';
/** The modal's two doors (Ben, 2026-11-15): a blank board, or a board built
 *  from the writer's script. */
export type StoryStart = 'scratch' | 'import';

/** A script's file name as a story title: "My Film - draft 3.fdx" reads "My Film - draft 3". */
export function titleFromFile(name: string): string {
    return name.replace(/\.(pdf|fdx|fadein|fountain|spmd)$/i, '').replace(/[_]+/g, ' ').trim();
}

interface NewStoryModalAppleProps {
    isOpen: boolean;
    onClose: () => void;
    /** The title the modal opens with (the first-run tour: "My First Story"). */
    initialTitle?: string;
    /** The first-run tour opened this: a guide card sits beside the modal. */
    guide?: boolean;
    onSubmit: (data: {
        title: string;
        primaryGenre: string;
        secondaryGenre?: string;
        theme: string;
        /** Which pathway this story lives in: the structured outline editor
         *  (/home) or the freeform corkboard (/freeform/:storyId). */
        workflow: StoryWorkflow;
        /** How the story starts; with 'import', the script to build it from. */
        start: StoryStart;
        file?: File;
    /** Resolves false when the story was not made: the modal stays open
     *  with the title and the picked script still in it. */
    }) => void | boolean | Promise<void | boolean>;
}

const GENRES = [
    "Action", "Adventure", "Comedy", "Drama", "Fantasy", "Horror",
    "Mystery", "Romance", "Sci-Fi", "Thriller", "Crime", "Historical", "Biography"
];

export default function NewStoryModalApple({
    isOpen,
    onClose,
    initialTitle,
    guide,
    onSubmit,
}: NewStoryModalAppleProps) {

    const [title, setTitle] = useState("");
    const [primaryGenre, setPrimaryGenre] = useState("");
    const [secondaryGenre, setSecondaryGenre] = useState("");
    const [theme, setTheme] = useState("");
    const [start, setStart] = useState<StoryStart>('scratch');
    const [file, setFile] = useState<File | null>(null);
    const [fileError, setFileError] = useState<string | null>(null);
    const [dropOver, setDropOver] = useState(false);
    const fileInput = useRef<HTMLInputElement | null>(null);
    // CREATING (Ben, 2026-11-17: "a bit of a delay once we get into the
    // story"). Making the story takes about two seconds on the server before
    // the board can open; the modal used to close at once and leave the
    // dashboard sitting there. It stays up and says so until the board opens.
    const [creating, setCreating] = useState(false);
    // The story was not made (the server refused, or the story limit): the
    // modal stays, nothing the writer entered is lost, and it says so.
    const [createFailed, setCreateFailed] = useState(false);
    // THE TOUR'S CARD ON THIS MODAL (Ben, 2026-11-16: "a popup that fits the
    // rest of the theme"). Shown when the first-run tour opened the modal, in
    // the board guide's look. It speaks to the door that is picked, and goes
    // beside the modal where there is room, above it where there is not.
    const [guideOpen, setGuideOpen] = useState(true);
    const [guideBeside, setGuideBeside] = useState(true);

    useEffect(() => {
        if (isOpen) {
            setTitle(initialTitle ?? "");
            setPrimaryGenre("");
            setSecondaryGenre("");
            setTheme("");
            setStart('scratch');
            setFile(null);
            setFileError(null);
            setDropOver(false);
            setCreating(false);
            setCreateFailed(false);
            setGuideOpen(true);
            setGuideBeside(window.innerWidth >= 1120);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen]);

    const importing = start === 'import';
    const fileTitle = file ? titleFromFile(file.name) : '';
    const canSubmit = !importing || !!file;

    const takeFile = (f: File | null | undefined) => {
        if (!f) return;
        if (!isScriptFile(f)) {
            setFileError('That is not a script file. Pick a PDF, Final Draft, Fade In or Fountain screenplay.');
            return;
        }
        setFileError(null);
        setFile(f);
        setStart('import');
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!canSubmit || creating) return;
        setCreating(true);
        setCreateFailed(false);
        setGuideOpen(false);
        let made: void | boolean = undefined;
        try { made = await onSubmit({
            // An imported story with no title takes its script's name.
            title: title.trim() || (importing ? fileTitle : ''),
            primaryGenre,
            secondaryGenre: secondaryGenre || undefined,
            theme,
            workflow: 'freeform',
            start,
            ...(importing && file ? { file } : null),
        }); } catch { made = false; }
        setCreating(false);
        if (made === false) setCreateFailed(true);
        else onClose();
    };

    const GUIDE: Record<StoryStart, { title: string; body: string }> = {
        scratch: {
            title: 'Start from scratch',
            body: "Your story opens on an empty board. We'll walk you through a film you know first, then the board is yours to fill.",
        },
        import: {
            title: 'Import your script',
            body: "Pick your file and your pages are laid out as scenes, characters and beats. It takes a minute, or a few for a full feature. Then we'll walk you round your own board.",
        },
    };

    const DOORS: Array<{ id: StoryStart; name: string; blurb: string }> = [
        { id: 'scratch', name: 'Start from scratch', blurb: 'A blank board. Braindump, add cards, and build it up.' },
        { id: 'import', name: 'Import your script', blurb: 'PDF, Final Draft, Fade In or Fountain. The board is built from your pages.' },
    ];

    const modalVariants = {
        hidden: { opacity: 0, y: 8, scale: 0.995 },
        visible: { opacity: 1, y: 0, scale: 1 },
        exit: { opacity: 0, y: 6, scale: 0.995 },
    };

    const fieldVariants = {
        hidden: { opacity: 0, y: -4 },
        visible: { opacity: 1, y: 0 }
    };

    const transition = { duration: 0.28, ease: easeOut };

    return (
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    className="fixed inset-0 z-[9999] flex items-center justify-center"
                    initial="hidden"
                    animate="visible"
                    exit="exit"
                >
                    <motion.div
                        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
                        variants={{
                            hidden: { opacity: 0 },
                            visible: { opacity: 1 },
                            exit: { opacity: 0 }
                        }}
                        transition={transition}
                        onClick={() => { if (!creating) onClose(); }}
                    />

                    <motion.div
                        className="relative w-[92vw] max-w-lg rounded-xl shadow-xl border border-[#ff8c42]/30 bg-gradient-to-br from-bgdark1 to-bgdark2 p-6"
                        variants={modalVariants}
                        initial="hidden"
                        animate="visible"
                        exit="exit"
                        transition={transition}
                        onClick={(e) => e.stopPropagation()}
                    >
                        {/* The board guide's card, dark (sandboxTour.tsx SandboxCoach):
                            same box, eyebrow, type, cue and button, so the tour
                            reads as one thing from here onto the board. */}
                        {guide && guideOpen && (
                            <div
                                data-new-story-guide={start}
                                role="note"
                                style={{
                                    position: 'absolute', zIndex: 2, boxSizing: 'border-box',
                                    ...(guideBeside
                                        ? { left: 'calc(100% + 22px)', top: 118, width: 320 }
                                        : { left: 0, right: 0, bottom: 'calc(100% + 14px)' }),
                                    padding: '14px 16px 12px', borderRadius: 12,
                                    background: '#1e1e22', border: '1px solid #2e2e35',
                                    boxShadow: '0 14px 40px rgba(0,0,0,.5)',
                                    fontFamily: 'system-ui, sans-serif', textAlign: 'left',
                                }}
                            >
                                <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: '.7px', textTransform: 'uppercase', color: '#ff6b35' }}>Two ways to begin</div>
                                <div style={{ fontSize: 15, fontWeight: 700, color: '#ececf0', marginTop: 4, lineHeight: 1.3 }}>
                                    {GUIDE[start].title}
                                </div>
                                <div style={{ fontSize: 13, color: '#a8a8b2', marginTop: 5, lineHeight: 1.5 }}>
                                    {GUIDE[start].body}
                                </div>
                                <div style={{ fontSize: 12, fontWeight: 650, color: '#ff6b35', marginTop: 8 }}>Click the other one to compare.</div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12 }}>
                                    <button
                                        type="button"
                                        data-new-story-guide-close
                                        onClick={() => setGuideOpen(false)}
                                        style={{ font: 'inherit', fontSize: 12.5, fontWeight: 650, padding: '6px 12px', borderRadius: 8, cursor: 'pointer', border: '1px solid #ff6b35', background: '#ff6b35', color: '#fff' }}
                                    >
                                        Got it
                                    </button>
                                </div>
                            </div>
                        )}
                        <h2 className="text-white text-2xl font-semibold mb-1">
                            Create New Story
                        </h2>
                        <p className="text-[#ff8c42]/80 text-sm mb-5">
                            Start a new screenplay
                        </p>

                        <form onSubmit={handleSubmit}>
                            <motion.div
                                className="space-y-4"
                                initial="hidden"
                                animate="visible"
                                exit="hidden"
                                transition={{ staggerChildren: 0.025 }} //
                            >
                                <motion.div variants={fieldVariants} transition={transition}>
                                    <label className="block text-sm text-[#ff8c42] mb-2 font-medium">
                                        How do you want to start?
                                    </label>
                                    <input
                                        ref={fileInput}
                                        type="file"
                                        accept={SCRIPT_ACCEPT}
                                        data-new-story-file
                                        className="hidden"
                                        onChange={(e) => { takeFile(e.target.files?.[0]); e.target.value = ''; }}
                                    />
                                    <div
                                        className="grid grid-cols-2 gap-3"
                                        // The guide's ring, as on the board: what the card is about.
                                        style={guide && guideOpen ? { borderRadius: 12, outline: '2.5px solid #ff6b35', outlineOffset: 6, boxShadow: '0 0 0 12px rgba(255,107,53,.22)' } : undefined}
                                    >
                                        {DOORS.map((d) => {
                                            const active = start === d.id;
                                            const isImport = d.id === 'import';
                                            return (
                                                <button
                                                    key={d.id}
                                                    type="button"
                                                    data-new-story-door={d.id}
                                                    aria-pressed={active}
                                                    onClick={() => {
                                                        setStart(d.id);
                                                        // The import door opens the file picker until a script is picked.
                                                        if (isImport && !file) fileInput.current?.click();
                                                    }}
                                                    onDragOver={isImport ? (e) => { e.preventDefault(); setDropOver(true); } : undefined}
                                                    onDragLeave={isImport ? () => setDropOver(false) : undefined}
                                                    onDrop={isImport ? (e) => { e.preventDefault(); setDropOver(false); takeFile(e.dataTransfer.files?.[0]); } : undefined}
                                                    className={
                                                        'text-left rounded-xl px-4 py-3 border-2 transition-all duration-200 ' +
                                                        (active || (isImport && dropOver)
                                                            ? 'border-[#ff6b35] bg-[#ff6b35]/15 shadow-[0_0_16px_rgba(255,107,53,0.18)]'
                                                            : 'border-[#ff8c42]/25 bg-black/30 hover:border-[#ff8c42]/50')
                                                    }
                                                >
                                                    <div className={'font-semibold text-sm ' + (active ? 'text-[#ff8c42]' : 'text-white/85')}>
                                                        {d.name}
                                                    </div>
                                                    <div className="text-xs text-white/40 mt-1 leading-snug">
                                                        {d.blurb}
                                                    </div>
                                                </button>
                                            );
                                        })}
                                    </div>
                                    {importing && (
                                        <div data-new-story-picked className="mt-3 flex items-center gap-3 rounded-lg border border-[#ff8c42]/25 bg-black/30 px-3 py-2">
                                            <span className="flex-1 min-w-0 truncate text-sm text-white/85">
                                                {file ? file.name : 'No script picked yet'}
                                            </span>
                                            <button
                                                type="button"
                                                data-new-story-pick
                                                onClick={() => fileInput.current?.click()}
                                                className="shrink-0 text-xs font-semibold text-[#ff8c42] hover:text-[#ffa565] transition"
                                            >
                                                {file ? 'Change' : 'Choose a file'}
                                            </button>
                                        </div>
                                    )}
                                    {fileError && (
                                        <p role="alert" className="mt-2 text-xs text-[#ff8c42]">{fileError}</p>
                                    )}
                                </motion.div>

                                <motion.div variants={fieldVariants} transition={transition}>
                                    <label className="block text-sm text-[#ff8c42] mb-1 font-medium">
                                        Title <span className="text-[#ff8c42]/60">(optional)</span>
                                    </label>
                                    <input
                                        value={title}
                                        onChange={(e) => setTitle(e.target.value)}
                                        placeholder={importing && fileTitle ? fileTitle : "Story title..."}
                                        autoFocus
                                        className="w-full px-5 py-4 rounded-xl bg-black/40 border-2 border-[#ff8c42]/50 text-white text-lg placeholder-white/30 
                                        outline-none
                                        focus:border-[#ff8c42] focus:shadow-[0_0_20px_rgba(255,140,66,0.15)]
                                        transition-all duration-300"
                                    />

                                    <p className="mt-2 text-xs text-white/20">
                                        {importing && fileTitle
                                            ? "Leave this empty and the story takes your script's name."
                                            : "Leave this empty and we’ll generate a title automatically."}
                                    </p>
                                </motion.div>

                                {/* 
                                <motion.div variants={fieldVariants} transition={transition} className="grid grid-cols-1 md:grid-cols-2 gap-4">

                                    <div>
                                        <label className="block text-sm text-[#ff8c42] mb-1 font-medium">
                                            Primary Genre
                                        </label>
                                        <select
                                            value={primaryGenre}
                                            onChange={(e) => setPrimaryGenre(e.target.value)}
                                            className="w-full px-3 py-2 rounded-md bg-[#ff6b35]/10 border border-[#ff8c42]/30 text-white focus:ring-2 
                                            focus:ring-[#ff6b35]/30 focus:border-[#ff6b35]"
                                        >
                                            <option value="">Select...</option>
                                            {GENRES.map((g) => (
                                                <option key={g} value={g} className="bg-black text-white">
                                                    {g}
                                                </option>
                                            ))}
                                        </select>
                                    </div>

                                    <div>
                                        <label className="block text-sm text-[#ff8c42] mb-1 font-medium">
                                            Secondary Genre (optional)
                                        </label>
                                        <select
                                            value={secondaryGenre}
                                            onChange={(e) => setSecondaryGenre(e.target.value)}
                                            className="w-full px-3 py-2 rounded-md bg-[#ff6b35]/10 border border-[#ff8c42]/30 text-white
                                            focus:ring-2 focus:ring-[#ff6b35]/30 focus:border-[#ff6b35]"
                                        >
                                            <option value="">None</option>
                                            {GENRES.map((g) => (
                                                <option key={g} value={g} className="bg-black text-white">
                                                    {g}
                                                </option>
                                            ))}
                                        </select>
                                    </div>
                                </motion.div>

                                <motion.div variants={fieldVariants} transition={transition}>
                                    <label className="block text-sm text-[#ff8c42] mb-1 font-medium">
                                        Theme
                                    </label>
                                    <input
                                        value={theme}
                                        onChange={(e) => setTheme(e.target.value)}
                                        placeholder="Central theme..."
                                        className="w-full px-3 py-2 rounded-md bg-[#ff6b35]/10 border border-[#ff8c42]/30 text-white placeholder-white/40 
                                        focus:ring-2 focus:ring-[#ff6b35]/30 focus:border-[#ff6b35]"
                                    />
                                </motion.div> */}

                                <motion.div variants={fieldVariants} transition={transition} className="flex justify-end gap-3 pt-2 mt-2">
                                    <button
                                        type="button"
                                        onClick={onClose}
                                        disabled={creating}
                                        className="px-4 py-2 rounded-md border border-[#ff8c42]/30 text-[#ff8c42] disabled:opacity-40
                                        hover:bg-[#ff8c42]/10 transition"
                                    >
                                        Cancel
                                    </button>

                                    <button
                                    type="submit"
                                    data-new-story-create
                                    disabled={!canSubmit || creating}
                                    aria-busy={creating}
                                    className="px-5 py-2.5 rounded-lg text-white font-medium
                                    disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:translate-y-0 disabled:hover:shadow-none
                                    bg-gradient-to-r from-[#ff6b35] to-[#ff8c42]
                                    hover:from-[#ff7b45] hover:to-[#ff9c52]
                                    hover:-translate-y-[2px] hover:shadow-[0_8px_24px_rgba(255,107,53,0.4)]
                                    active:translate-y-0 active:shadow-[0_2px_8px_rgba(255,107,53,0.3)]
                                    transition-all duration-200"
                                >
                                    {creating ? 'Opening your board…' : importing ? 'Import and Create' : 'Create Story'}
                                </button>
                                </motion.div>
                                {createFailed && (
                                    <p role="alert" data-new-story-failed className="mt-3 text-right text-xs text-[#ff8c42]">
                                        {importing && file
                                            ? 'The story was not created. Your title and script are still here; try again.'
                                            : 'The story was not created. What you entered is still here; try again.'}
                                    </p>
                                )}
                            </motion.div>
                        </form>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
