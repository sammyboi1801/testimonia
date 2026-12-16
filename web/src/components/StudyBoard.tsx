// A study's board: its points side by side, each with the reader's thoughts and the cards gathered under it. Cards
// are dragged by their grip (mouse or finger) within a point, between points, or in from beside the board (the
// topic's verses); every move can also be made from a card's menu. "+ Add" under a point finds a verse, a word, a
// topic or a passage of the early church, or keeps what was typed as a note or a question.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { chapterQuery, getJson, useMeta, useWord } from "../api";
import { osisLabel, parseOsis } from "../lib";
import { preferredTranslation, topicUrl, useTopics } from "../readingApi";
import { useSettings } from "../settings";
import { studies, type Card, type Point, type Study } from "../studies";
import { stepOf } from "../studyMethods";
import type { SearchResults } from "../types";
import { Answer } from "./Chat";
import { Peek, peekable, type PeekTarget } from "./VersePeek";
import { spanLabel } from "./SelectionToolbar";

export type NewCard = Omit<Card, "id" | "added">;

/** Open a verse, or a word, in the verse panel over the study (the reader's own panel). */
export const VerseActions = createContext<{ onSelect: (osis: string) => void; onWord: (strong: string, osis?: string) => void }>({ onSelect: () => {}, onWord: () => {} });

/** "Romans 8:15", "Romans 8:15–17" or "Romans 8:38 – 9:2" for a card's reference. */
export function useRefLabel(): (ref: string) => string {
  const books = useMeta().data?.books;
  return useCallback(
    (ref: string) => {
      const [a = "", b = a] = ref.split("-");
      const one = (o: string) => osisLabel(o, books);
      return a === b ? one(a) : spanLabel(a, b, one);
    },
    [books],
  );
}

// ----------------------------------------------------------------------------- dragging

type DragSrc = { point: string; card: string } | { card: NewCard };
interface DragState {
  src: DragSrc;
  label: string;
  x: number;
  y: number;
  over: { point: string; at: number } | null;
}

const Dnd = createContext<{ drag: DragState | null; start: (e: ReactPointerEvent, src: DragSrc, label: string) => void }>({ drag: null, start: () => {} });

/** Where a card dropped at (x, y) would go: the point under it, before the first card whose middle is below. */
function dropAt(x: number, y: number): DragState["over"] {
  const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop-point]");
  if (!el) return null;
  const cards = [...el.querySelectorAll<HTMLElement>("[data-card]")];
  const at = cards.findIndex((c) => {
    const r = c.getBoundingClientRect();
    return y < r.top + r.height / 2;
  });
  return { point: el.dataset.dropPoint!, at: at < 0 ? cards.length : at };
}

export function BoardDnd({ study, children }: { study: string; children: ReactNode }) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const live = useRef<DragState | null>(null);
  const start = useCallback(
    (e: ReactPointerEvent, src: DragSrc, label: string) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const x0 = e.clientX;
      const y0 = e.clientY;
      let lastY = y0;
      let moving = false;
      // near the top or bottom of the window, the page scrolls (it scrolls inside .page, not the window)
      const scroller = document.querySelector<HTMLElement>(".st-page") ?? document.scrollingElement;
      const tick = window.setInterval(() => {
        if (!moving || !scroller) return;
        const edge = 70;
        const by = lastY < edge ? -14 : lastY > window.innerHeight - edge ? 14 : 0;
        if (by) scroller.scrollBy(0, by);
      }, 30);
      const set = (d: DragState | null) => {
        live.current = d;
        setDrag(d);
      };
      const move = (ev: PointerEvent) => {
        if (!moving && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
        moving = true;
        lastY = ev.clientY;
        set({ src, label, x: ev.clientX, y: ev.clientY, over: dropAt(ev.clientX, ev.clientY) });
      };
      const end = (ev: PointerEvent) => {
        window.clearInterval(tick);
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        const d = live.current;
        set(null);
        if (!d?.over || ev.type === "pointercancel") return;
        if ("point" in d.src) studies.moveCard(study, d.src.point, d.src.card, d.over.point, d.over.at);
        else studies.addCard(study, d.over.point, d.src.card, d.over.at);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    },
    [study],
  );
  return (
    <Dnd.Provider value={{ drag, start }}>
      <div className={drag ? "sb-dragging" : undefined}>{children}</div>
      {drag &&
        createPortal(
          <div className="sb-ghost" style={{ left: drag.x, top: drag.y }} aria-hidden>
            {drag.label}
          </div>,
          document.body,
        )}
    </Dnd.Provider>
  );
}

/** The grip a card (or something beside the board) is dragged by. */
export function Grip({ src, label }: { src: DragSrc; label: string }) {
  const { start } = useContext(Dnd);
  return (
    <button className="sb-grip" onPointerDown={(e) => start(e, src, label)} aria-label={`Drag ${label}`} title="Drag to move" tabIndex={-1}>
      <svg viewBox="0 0 10 16" width="9" height="14" aria-hidden fill="currentColor">
        {[3, 8, 13].flatMap((y) => [<circle key={`a${y}`} cx="2.5" cy={y} r="1.4" />, <circle key={`b${y}`} cx="7.5" cy={y} r="1.4" />])}
      </svg>
    </button>
  );
}

// ----------------------------------------------------------------------------- small menus

/** A "⋯" button with a few actions under it; closes on a choice, a tap outside or Esc. */
export function MiniMenu({ label, icon = "⋯", className, children }: { label: string; icon?: ReactNode; className?: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", away);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", away);
    };
  }, [open]);
  return (
    <span className={`mini-menu${className ? ` ${className}` : ""}`} ref={box}>
      <button className="mm-btn" onClick={() => setOpen(!open)} aria-label={label} aria-expanded={open} title={label}>
        {icon}
      </button>
      {open && (
        <span className="mm-pop" role="menu">
          {children(() => setOpen(false))}
        </span>
      )}
    </span>
  );
}

// ----------------------------------------------------------------------------- the board

export function Board({ study }: { study: Study }) {
  const [fresh, setFresh] = useState<string | null>(null); // a point just added: its name is being typed
  return (
    <div className="sb-board">
      {study.points.map((p, i) => (
        <PointPanel key={p.id} study={study} point={p} index={i} naming={fresh === p.id} onNamed={() => setFresh(null)} />
      ))}
      <button className="sb-new-point" onClick={() => setFresh(studies.addPoint(study.id, ""))}>
        + Add a point
      </button>
    </div>
  );
}

function PointPanel({ study, point: p, index, naming, onNamed }: { study: Study; point: Point; index: number; naming: boolean; onNamed: () => void }) {
  const [renaming, setRenaming] = useState(naming);
  const step = stepOf(study, p);
  const remove = () => {
    if ((p.note?.trim() || p.cards.length) && !window.confirm(`Remove “${p.title || "this point"}” and everything under it?`)) return;
    studies.removePoint(study.id, p.id);
  };
  return (
    <section className="sb-point" aria-label={p.title || "New point"} data-drop-point={p.id}>
      <header className="sb-point-head">
        {renaming ? (
          <TitleInput
            value={p.title}
            onDone={(t) => {
              setRenaming(false);
              onNamed();
              if (t.trim()) studies.updatePoint(study.id, p.id, { title: t.trim() });
              else if (!p.title) studies.removePoint(study.id, p.id); // a new point left unnamed and empty
            }}
          />
        ) : (
          <h3 onDoubleClick={() => setRenaming(true)}>{p.title}</h3>
        )}
        <MiniMenu label={`Options for ${p.title}`}>
          {(close) => (
            <>
              <button role="menuitem" onClick={() => (close(), setRenaming(true))}>
                Rename
              </button>
              {index > 0 && (
                <button role="menuitem" onClick={() => (close(), studies.movePoint(study.id, p.id, -1))}>
                  Move earlier
                </button>
              )}
              {index < study.points.length - 1 && (
                <button role="menuitem" onClick={() => (close(), studies.movePoint(study.id, p.id, 1))}>
                  Move later
                </button>
              )}
              <button role="menuitem" className="danger" onClick={() => (close(), remove())}>
                Remove point
              </button>
            </>
          )}
        </MiniMenu>
      </header>
      <NoteBox compact value={p.note ?? ""} placeholder={step?.prompt ?? "Your thoughts…"} onSave={(v) => studies.updatePoint(study.id, p.id, { note: v })} label={`Your thoughts on ${p.title}`} />
      <PointCards study={study} point={p} />
    </section>
  );
}

function TitleInput({ value, onDone }: { value: string; onDone: (t: string) => void }) {
  const [t, setT] = useState(value);
  const done = useRef(false);
  const finish = (v: string) => {
    if (done.current) return;
    done.current = true;
    onDone(v);
  };
  return (
    <input
      className="sb-title-input"
      autoFocus
      value={t}
      placeholder="Name this point"
      onChange={(e) => setT(e.target.value)}
      onBlur={() => finish(t)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(t);
        if (e.key === "Escape") finish(value);
      }}
    />
  );
}

/** A point's cards, where cards can be dropped, and its "+ Add". Also used a point at a time when walking through. */
export function PointCards({ study, point: p }: { study: Study; point: Point }) {
  const { drag } = useContext(Dnd);
  const [adding, setAdding] = useState(false);
  const over = drag?.over?.point === p.id ? drag.over.at : null;
  return (
    <div className="sb-drop" data-drop-point={p.id}>
      <div className={`sb-cards${over === p.cards.length ? " drop-end" : ""}${!p.cards.length ? " empty" : ""}`}>
        {p.cards.map((c, i) => (
          <CardView key={c.id} study={study} point={p} card={c} dropBefore={over === i} dragging={!!drag && "point" in drag.src && drag.src.card === c.id} />
        ))}
      </div>
      {adding ? (
        <CardFinder
          onAdd={(c) => {
            studies.addCard(study.id, p.id, c);
          }}
          onClose={() => setAdding(false)}
        />
      ) : (
        <button className="sb-add" onClick={() => setAdding(true)}>
          + Add
        </button>
      )}
    </div>
  );
}

// ----------------------------------------------------------------------------- cards

function CardView({ study, point, card: c, dropBefore, dragging }: { study: Study; point: Point; card: Card; dropBefore?: boolean; dragging?: boolean }) {
  const label = useCardLabel(c);
  return (
    <article className={`sb-card k-${c.kind}${c.by ? " by-ai" : ""}${dropBefore ? " drop-before" : ""}${dragging ? " lifted" : ""}`} data-card={c.id}>
      <Grip src={{ point: point.id, card: c.id }} label={label} />
      <div className="sb-card-body">
        <CardBody study={study} point={point} card={c} />
      </div>
      <MiniMenu label={`Options for ${label}`} className="sb-card-menu">
        {(close) => (
          <>
            {study.points.length > 1 && <span className="mm-head">Move to</span>}
            {study.points
              .filter((p) => p.id !== point.id)
              .map((p) => (
                <button key={p.id} role="menuitem" onClick={() => (close(), studies.moveCard(study.id, point.id, c.id, p.id, p.cards.length))}>
                  {p.title || "Untitled point"}
                </button>
              ))}
            <button role="menuitem" className="danger" onClick={() => (close(), studies.removeCard(study.id, point.id, c.id))}>
              Remove
            </button>
          </>
        )}
      </MiniMenu>
    </article>
  );
}

/** A card shown where it cannot be moved (the review). */
export function StillCard({ study, point, card: c }: { study: Study; point: Point; card: Card }) {
  return (
    <article className={`sb-card still k-${c.kind}${c.by ? " by-ai" : ""}`}>
      <div className="sb-card-body">
        <CardBody study={study} point={point} card={c} still />
      </div>
    </article>
  );
}

function useCardLabel(c: Card): string {
  const ref = useRefLabel();
  if (c.kind === "verse" && c.ref) return ref(c.ref);
  if (c.kind === "note" || c.kind === "question") return (c.text ?? "").slice(0, 40) || c.kind;
  return c.title ?? c.ref ?? c.kind;
}

function CardBody({ study, point, card: c, still }: { study: Study; point: Point; card: Card; still?: boolean }) {
  switch (c.kind) {
    case "verse":
      return <VerseBody card={c} />;
    case "word":
      return <WordBody card={c} />;
    case "quote":
      return <QuoteBody card={c} />;
    case "note":
    case "question":
      return <TextBody study={study} point={point} card={c} still={still} />;
    default: {
      const to = c.kind === "topic" ? topicUrl(c.ref ?? "") : `/${c.kind}/${encodeURIComponent(c.ref ?? "")}`;
      return (
        <Link className={`sb-entity ${c.kind}`} to={to}>
          <span className="sb-kind">{c.kind === "topic" ? "Topic" : c.kind === "person" ? "Person" : "Place"}</span>
          {c.title ?? c.ref}
          {c.kind === "topic" && <span className="muted"> · all its verses →</span>}
        </Link>
      );
    }
  }
}

/** The verses of a card's reference in the reader's translation (at most three chapters are read). */
function useVerses(ref: string, ed: string) {
  const [a = "", b = a] = ref.split("-");
  const pa = parseOsis(a);
  const pb = parseOsis(b);
  const last = pa && pb && pb.book === pa.book ? Math.min(pb.chapter, pa.chapter + 2) : (pa?.chapter ?? 1);
  const chapters = pa ? Array.from({ length: Math.max(1, last - pa.chapter + 1) }, (_, i) => pa.chapter + i) : [];
  const qs = useQueries({ queries: chapters.map((ch) => chapterQuery(pa!.book, ch, [ed])) });
  const lo = pa ? pa.chapter * 1000 + (pa.verse || 1) : 0;
  const hi = pb && pb.book === pa?.book ? pb.chapter * 1000 + (pb.verse || 999) : lo;
  const verses = qs.flatMap((q) => (q.data?.verses ?? []).filter((v) => {
    const p = parseOsis(v.osis);
    const k = p ? p.chapter * 1000 + p.verse : -1;
    return k >= lo && k <= hi && v.texts[ed]?.text;
  }));
  return { verses, loading: qs.some((q) => q.isLoading), first: a };
}

function VerseBody({ card: c }: { card: Card }) {
  const { settings } = useSettings();
  const ed = preferredTranslation(settings.editions);
  const label = useRefLabel()(c.ref ?? "");
  const verse = useContext(VerseActions);
  const { verses, loading, first } = useVerses(c.ref ?? "", ed);
  const [all, setAll] = useState(false);
  const shown = all ? verses : verses.slice(0, 4);
  return (
    <>
      <button className="sb-ref" onClick={() => verse.onSelect(first)} title="Study this verse">
        {label}
      </button>
      {loading && !verses.length ? (
        <div className="skel" style={{ height: 12, width: "85%", marginTop: 6 }} />
      ) : (
        <p className="sb-verse-text">
          {shown.map((v) => (
            <span key={v.vkey}>
              {verses.length > 1 && <sup>{v.verse}</sup>}
              {v.texts[ed]!.text}{" "}
            </span>
          ))}
          {verses.length > shown.length && (
            <button className="link-btn sb-more" onClick={() => setAll(true)}>
              {verses.length - shown.length} more
            </button>
          )}
        </p>
      )}
    </>
  );
}

function WordBody({ card: c }: { card: Card }) {
  const verse = useContext(VerseActions);
  const w = useWord(c.title && c.text ? null : (c.ref ?? null)); // a word added by its number alone: its lemma and meaning are looked up
  const lemma = c.title ?? w.data?.lemma?.lemma ?? c.ref;
  const gloss = c.text ?? w.data?.brief?.short ?? w.data?.lemma?.gloss;
  const hebrew = c.ref?.startsWith("H");
  return (
    <button className="sb-word" onClick={() => c.ref && verse.onWord(c.ref, c.osis)} title="Open the word study">
      <span className={`sb-lemma ${hebrew ? "hbo" : "grc"}`} dir={hebrew ? "rtl" : undefined}>
        {lemma}
      </span>
      {gloss && <span className="sb-gloss">{gloss}</span>}
      <span className="sb-strong">{c.ref}</span>
    </button>
  );
}

function QuoteBody({ card: c }: { card: Card }) {
  const [peek, setPeek] = useState<PeekTarget | null>(null);
  const [full, setFull] = useState(false);
  const text = (c.text ?? "").trim();
  const long = text.length > 260;
  return (
    <>
      <blockquote className="sb-quote">
        “{long && !full ? `${text.slice(0, 260).replace(/\s+\S*$/, "")}…` : text}”
        {long && (
          <button className="link-btn sb-more" onClick={() => setFull(!full)}>
            {full ? "less" : "more"}
          </button>
        )}
      </blockquote>
      {c.ref && peekable(c.ref) ? (
        <a
          className="sb-cite"
          href={c.ref}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            setPeek({ href: c.ref!, rect: e.currentTarget.getBoundingClientRect(), quote: c.text, osis: c.osis, label: c.title });
          }}
        >
          {c.title ?? "Read it in the library"}
        </a>
      ) : (
        c.title && <span className="sb-cite">{c.title}</span>
      )}
      {peek && <Peek target={peek} onClose={() => setPeek(null)} />}
    </>
  );
}

function TextBody({ study, point, card: c, still }: { study: Study; point: Point; card: Card; still?: boolean }) {
  const [editing, setEditing] = useState(false);
  const books = useMeta().data?.books ?? [];
  const peek = usePeek();
  if (editing)
    return (
      <NoteBox
        value={c.text ?? ""}
        autoFocus
        placeholder={c.kind === "question" ? "A question…" : "A note…"}
        label={c.kind === "question" ? "Edit the question" : "Edit the note"}
        onSave={(v) => studies.updateCard(study.id, point.id, c.id, { text: v })}
        onBlur={() => setEditing(false)}
      />
    );
  if (c.by === "assistant")
    return (
      <div className="sb-ai-note" onClick={peek.onClick}>
        <span className="sb-kind">From the assistant</span>
        <Answer text={c.text ?? ""} books={books} />
        {peek.node}
      </div>
    );
  return (
    <p className={`sb-text${c.kind === "question" ? " q" : ""}`} onClick={still ? undefined : () => setEditing(true)} title={still ? undefined : "Tap to edit"}>
      {c.text}
    </p>
  );
}

/** Verse links in what the assistant wrote open in a small box instead of leaving the study. */
export function usePeek() {
  const navigate = useNavigate();
  const [target, setTarget] = useState<PeekTarget | null>(null);
  return {
    onClick(e: MouseEvent) {
      const a = (e.target as HTMLElement).closest("a");
      const href = a?.getAttribute("href");
      if (!a || !href?.startsWith("/")) return;
      e.preventDefault();
      if (peekable(href)) setTarget({ href, rect: a.getBoundingClientRect(), label: a.textContent ?? undefined });
      else navigate(href);
    },
    node: target ? <Peek target={target} onClose={() => setTarget(null)} /> : null,
  };
}

/** Saves as you type (a moment after you stop), and grows with what you write. */
export function NoteBox({
  id,
  value,
  placeholder,
  onSave,
  onBlur,
  label,
  compact,
  autoFocus,
}: {
  id?: string;
  value: string;
  placeholder: string;
  onSave: (v: string) => void;
  onBlur?: () => void;
  label?: string;
  compact?: boolean;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState(value);
  const timer = useRef<number | undefined>(undefined);
  const box = useRef<HTMLTextAreaElement>(null);
  const [saved, setSaved] = useState(false);
  const min = compact ? 40 : 96;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(min, el.scrollHeight + 2)}px`;
  }, [text, min]);
  // another device changed it while this one is idle
  useEffect(() => {
    if (document.activeElement !== box.current) setText(value);
  }, [value]);
  const save = (v: string) => {
    window.clearTimeout(timer.current);
    if (v !== value) {
      onSave(v);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1400);
    }
  };
  return (
    <div className={`st-answer${compact ? " compact" : ""}`}>
      <textarea
        id={id}
        ref={box}
        value={text}
        placeholder={placeholder}
        aria-label={label}
        autoFocus={autoFocus}
        onChange={(e) => {
          setText(e.target.value);
          window.clearTimeout(timer.current);
          const v = e.target.value;
          timer.current = window.setTimeout(() => save(v), 800);
        }}
        onBlur={() => {
          save(text);
          onBlur?.();
        }}
      />
      <span className={`st-saved${saved ? " on" : ""}`} aria-live="polite">
        {saved ? "Saved" : ""}
      </span>
    </div>
  );
}

// ----------------------------------------------------------------------------- finding something to add

interface Option {
  key: string;
  kind: string; // what it will be, shown beside it
  label: string;
  sub?: string;
  card: NewCard;
}

const plain = (html: string) => (typeof DOMParser === "undefined" ? html.replace(/<[^>]+>/g, "") : (new DOMParser().parseFromString(html, "text/html").body.textContent ?? "")).replace(/\s+/g, " ").trim();

/** What typed text could become: the reference it names, words, topics, early writers, verses, or itself as a note. */
export function options(text: string, res: SearchResults | undefined, topics: { id: string; name: string; verses: number }[], refLabel: (r: string) => string): Option[] {
  const t = text.trim();
  if (!t) return [];
  const own: Option = /\?\s*$/.test(t)
    ? { key: "own", kind: "Question", label: t, card: { kind: "question", text: t } }
    : { key: "own", kind: "Note", label: t, card: { kind: "note", text: t } };
  const found: Option[] = [];
  const r = res?.reference;
  if (r) {
    const ref = r.verse ? (r.to && r.to > r.verse ? `${r.osis}-${r.book}.${r.chapter}.${r.to}` : r.osis) : `${r.book}.${r.chapter}.1-${r.book}.${r.chapter}.${r.to ?? 999}`;
    // a reference is what was meant: the search's other finds only match its numbers
    return [{ key: `ref-${ref}`, kind: "Verse", label: r.verse ? refLabel(ref) : r.label, card: { kind: "verse", ref } }, own];
  }
  const strong = /^[GH]\d{1,5}[a-z]?$/i.exec(t)?.[0].toUpperCase();
  if (strong && !res?.lexicon?.some((l) => l.id === strong)) found.push({ key: `w-${strong}`, kind: "Word", label: strong, card: { kind: "word", ref: strong } });
  for (const l of res?.lexicon?.slice(0, 3) ?? []) found.push({ key: `w-${l.id}`, kind: "Word", label: l.lemma, sub: [l.translit, l.gloss].filter(Boolean).join(" · "), card: { kind: "word", ref: l.id, title: l.lemma, text: l.gloss ?? undefined } });
  const q = t.toLowerCase();
  for (const tp of topics.filter((x) => x.verses > 0 && x.name.toLowerCase().includes(q)).sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)) || b.verses - a.verses).slice(0, 2))
    found.push({ key: `t-${tp.id}`, kind: "Topic", label: tp.name, sub: `${tp.verses} verses`, card: { kind: "topic", ref: tp.id, title: tp.name } });
  for (const w of res?.works?.slice(0, 3) ?? []) {
    const title = `${w.author ? `${w.author}, ` : ""}${w.work_title}${w.cite ? ` ${w.cite}` : ""}`;
    const words = plain(w.snippet);
    found.push({ key: `q-${w.edition_id}-${w.ord}`, kind: "Early church", label: title, sub: words, card: { kind: "quote", ref: `/library/${w.edition_id}/${w.ord}`, title, text: words } });
  }
  for (const b of res?.bible?.slice(0, 3) ?? [])
    if (!found.some((o) => o.card.kind === "verse" && o.card.ref === b.osis)) found.push({ key: `v-${b.osis}`, kind: "Verse", label: refLabel(b.osis), sub: plain(b.snippet), card: { kind: "verse", ref: b.osis } });
  // a sentence is most likely a thought to keep; a word or a name, something to look up
  const sentence = t.split(/\s+/).length >= 4 || own.card.kind === "question";
  return sentence ? [own, ...found] : [...found, own];
}

function CardFinder({ onAdd, onClose }: { onAdd: (c: NewCard) => void; onClose: () => void }) {
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const refLabel = useRefLabel();
  const topics = useTopics();
  const { settings } = useSettings();
  const edition = preferredTranslation(settings.editions);
  useEffect(() => {
    const t = window.setTimeout(() => setQ(text.trim()), 300);
    return () => window.clearTimeout(t);
  }, [text]);
  const res = useQuery({
    queryKey: ["study-find", q, edition],
    queryFn: () => getJson<SearchResults>("/api/search", { q, limit: 5, edition }),
    enabled: q.length >= 2,
    staleTime: 5 * 60_000,
  });
  const list = useMemo(() => options(text, q === text.trim() ? res.data : undefined, topics.data?.topics ?? [], refLabel), [text, q, res.data, topics.data, refLabel]);
  useEffect(() => {
    setAt(0);
  }, [list.length, text]);
  const pick = (o: Option | undefined) => {
    if (!o) return;
    onAdd(o.card);
    setText("");
  };
  return (
    <div className="sb-finder">
      <input
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="A verse, a word, a writer, or a thought"
        aria-label="Add to this point"
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), setAt(Math.min(at + 1, list.length - 1)));
          else if (e.key === "ArrowUp") (e.preventDefault(), setAt(Math.max(at - 1, 0)));
          else if (e.key === "Enter") (e.preventDefault(), pick(list[at]));
          else if (e.key === "Escape") onClose();
        }}
        onBlur={(e) => {
          if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node) && !text.trim()) onClose();
        }}
      />
      {list.length > 0 && (
        <ul className="sb-options" role="listbox">
          {list.map((o, i) => (
            <li key={o.key} role="option" aria-selected={i === at}>
              <button onMouseDown={(e) => e.preventDefault()} onClick={() => pick(o)} onMouseEnter={() => setAt(i)}>
                <span className="sb-o-kind">{o.kind}</span>
                <span className="sb-o-label">{o.label}</span>
                {o.sub && <span className="sb-o-sub">{o.sub}</span>}
              </button>
            </li>
          ))}
          {res.isFetching && <li className="sb-o-wait muted">Looking…</li>}
        </ul>
      )}
      <button className="link-btn sb-finder-done" onMouseDown={(e) => e.preventDefault()} onClick={onClose}>
        Done
      </button>
    </div>
  );
}
