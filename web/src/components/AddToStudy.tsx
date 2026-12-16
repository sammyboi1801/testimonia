// "Add to study" wherever something can be studied (a verse, a word, a passage of an early writer): the study last
// opened is offered first, its points listed; one tap puts the card under that point.
import { useEffect, useRef, useState, type RefObject } from "react";
import { Link } from "react-router-dom";
import { activeStudy, sortedStudies, studies, useStudies } from "../studies";
import type { NewCard } from "./StudyBoard";
import { toast } from "./Toast";

/** Words selected in a text (a work in the library): "Add to study" floats under them, to keep them as a quotation. */
export function SelectionToStudy({ root, card }: { root: RefObject<HTMLElement | null>; card: (text: string) => NewCard }) {
  const [picked, setPicked] = useState<{ text: string; x: number; y: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const inBox = useRef(false);
  useEffect(() => {
    let timer: number | undefined;
    const read = () => {
      if (inBox.current) return;
      const sel = window.getSelection();
      const text = sel && !sel.isCollapsed ? sel.toString().replace(/\s+/g, " ").trim() : "";
      const range = text && sel!.rangeCount ? sel!.getRangeAt(0) : null;
      if (!range || text.length < 3 || !root.current?.contains(range.commonAncestorContainer)) return setPicked(null);
      const r = range.getBoundingClientRect();
      setPicked({ text: text.slice(0, 1500), x: Math.min(Math.max(r.left + r.width / 2, 110), window.innerWidth - 110), y: Math.min(r.bottom + 12, window.innerHeight - 60) });
    };
    const later = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 350);
    };
    const down = (e: PointerEvent) => {
      inBox.current = !!box.current?.contains(e.target as Node);
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("selectionchange", later);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("selectionchange", later);
    };
  }, [root]);
  if (!picked) return null;
  return (
    <div ref={box} className="sel-study" style={{ left: picked.x, top: picked.y }} onMouseDown={(e) => e.preventDefault()}>
      <AddToStudy
        label="Add quote to study"
        card={() => card(picked.text)}
        onDone={() => {
          inBox.current = false;
          window.getSelection()?.removeAllRanges();
          setPicked(null);
        }}
      />
    </div>
  );
}

export function AddToStudy({ card, className, label = "Add to study", onDone }: { card: () => NewCard | null; className?: string; label?: string; onDone?: () => void }) {
  const all = useStudies();
  const list = sortedStudies(all).slice(0, 8);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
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
  const id = chosen ?? activeStudy() ?? list[0]?.id ?? null;
  const s = id ? all[id] : undefined;
  const add = (point: string) => {
    const c = card();
    if (!s || !c) return;
    const p = s.points.find((x) => x.id === point);
    const done = studies.addCard(s.id, point, c);
    setOpen(false);
    onDone?.();
    toast(done ? `Added to ${p?.title || "your study"}` : `Already in ${p?.title || "that point"}`, { to: `/study/${s.id}`, label: `Open ${s.label.length > 28 ? "the study" : s.label}` });
  };
  return (
    <span className={`add-study${className ? ` ${className}` : ""}`} ref={box} onClick={(e) => e.stopPropagation()}>
      <button className="as-btn" onClick={() => setOpen(!open)} aria-expanded={open} title="Add this to one of your Bible studies">
        + {label}
      </button>
      {open && (
        <span className="as-pop" role="dialog" aria-label="Add to a study">
          {!s ? (
            <span className="as-empty">
              No studies yet. <Link to="/notes#studies">Start one</Link> and what you add from here goes into it.
            </span>
          ) : (
            <>
              <label className="as-study">
                <span className="muted">Study</span>
                <select value={s.id} onChange={(e) => setChosen(e.target.value)}>
                  {list.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.label}
                    </option>
                  ))}
                </select>
              </label>
              <span className="as-head muted">Add under</span>
              {s.points.map((p) => (
                <button key={p.id} className="as-point" onClick={() => add(p.id)}>
                  {p.title || "Untitled point"}
                  <span className="muted">{p.cards.length || ""}</span>
                </button>
              ))}
            </>
          )}
        </span>
      )}
    </span>
  );
}
