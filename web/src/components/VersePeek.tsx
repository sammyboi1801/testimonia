import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useChapter, useMeta, useSection } from "../api";
import { Html } from "./Html";
import { useSettings } from "../settings";

/** A verse (or a few) in a small box beside the chat, so a reference can be read without leaving the conversation. */

export interface PeekTarget {
  href: string; // /read/John/3?v=John.3.16&to=18, or /library/{edition}/{section}
  rect: DOMRect; // the link that was tapped
  quote?: string; // for a work: the words around the citation (stored with it)
  osis?: string; // for a work: the verse being studied, to find its reference in the section
  label?: string; // for a work: its title as the link showed it
}

/** Does a reference like "John.1.9-John.1.11" (or "John.1", or several) include this verse? */
export function refCovers(ref: string, osis: string): boolean {
  const [book, c, v] = osis.split(".");
  const at = Number(c) * 1000 + Number(v);
  return ref.split(/[\s;,]+/).some((part) => {
    const [a = "", z = a] = part.split("-");
    const pa = a.split(".");
    const pz = z.split(".");
    if (pa[0] !== book) return false;
    const lo = Number(pa[1]) * 1000 + (pa[2] ? Number(pa[2]) : 0);
    const hi = pz[0] !== book ? Infinity : Number(pz[1]) * 1000 + (pz[2] ? Number(pz[2]) : 999);
    return at >= lo && at <= hi;
  });
}

const SKIP = ".note, a.ref"; // footnotes and reference labels: never part of the quotation

/** Mark the words a writer quotes from this verse: the quotation just before its reference in the text (from its
 * opening quotation mark, or else its sentence). Without such a reference, the stored words around the citation are
 * found instead. Returns the first mark, to scroll to. */
export function markQuote(root: HTMLElement, osis?: string, quote?: string): HTMLElement | null {
  const nodes: { n: Text; at: number }[] = [];
  let flat = "";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (n.parentElement?.closest(SKIP)) continue;
    nodes.push({ n, at: flat.length });
    flat += n.data;
  }
  // where an element sits in the flat text: at the first kept text after it
  const posOf = (el: Element) => nodes.find(({ n }) => el.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING && !el.contains(n))?.at ?? flat.length;
  const span = (osis && beforeRef(root, osis, flat, posOf)) || (quote && aroundCitation(flat, quote));
  return span ? wrap(nodes, span[0], span[1]) : null;
}

function beforeRef(root: HTMLElement, osis: string, flat: string, posOf: (el: Element) => number): [number, number] | null {
  const ref = [...root.querySelectorAll<HTMLElement>("a.ref[data-ref]")].find((a) => refCovers(a.dataset.ref ?? "", osis));
  if (!ref) return null;
  const anchor = ref.closest(".note") ?? ref;
  let end = posOf(anchor);
  // the quotation starts no earlier than the previous reference
  const floor = Math.max(0, ...[...root.querySelectorAll(".note, a.ref")].filter((el) => el !== anchor && !anchor.contains(el) && !el.contains(anchor)).map(posOf).filter((p) => p < end));
  while (end > floor && /\s/.test(flat[end - 1]!)) end--;
  const text = flat.slice(floor, end);
  let start = -1;
  const close = text.search(/[”"][^\w“”"]{0,3}$/); // a quotation closing right before the reference
  if (close >= 0) start = text[close] === "”" ? text.lastIndexOf("“", close) : text.lastIndexOf('"', close - 1);
  if (start < 0) {
    const stops = [...text.slice(0, -2).matchAll(/[.!?;]["”’)]?\s+/g)]; // else its last sentence
    const last = stops[stops.length - 1];
    start = last ? last.index + last[0].length : text.search(/\S/);
  }
  if (start < 0 || end - (floor + start) < 8) return null;
  if (end - (floor + start) > 700) start = text.indexOf(" ", text.length - 700) + 1; // a very long one: its end
  return [floor + start, end];
}

function aroundCitation(flat: string, quote: string): [number, number] | null {
  // the stored words run ~170 characters before the reference and ~130 after: mark the part before it
  const words = quote.replace(/\.{3}|…/g, " ").split(/\s+/).filter(Boolean);
  const edges = words.slice(1, -1); // the first and last may be cut mid-word
  const lead: string[] = [];
  for (const w of edges) {
    if (lead.join(" ").length > 160) break;
    lead.push(w);
  }
  for (let n = lead.length; n >= 4; n--) {
    const re = new RegExp(lead.slice(0, n).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"));
    const m = re.exec(flat);
    if (m) return [m.index, m.index + m[0].length];
  }
  return null;
}

function wrap(nodes: { n: Text; at: number }[], start: number, end: number): HTMLElement | null {
  let first: HTMLElement | null = null;
  for (const { n, at } of nodes) {
    const s = Math.max(0, start - at);
    const e = Math.min(n.data.length, end - at);
    if (s >= e || !n.data.slice(s, e).trim()) continue;
    if (e < n.data.length) n.splitText(e);
    const part = s > 0 ? n.splitText(s) : n;
    const mark = document.createElement("mark");
    part.replaceWith(mark);
    mark.appendChild(part);
    first ??= mark;
  }
  return first;
}

/** Links that open in a box rather than a page: a verse, or a section of a work. */
export const peekable = (href: string | null | undefined): href is string => !!href && (/^\/read\//.test(href) || /^\/library\/[^/?#]+\/\d+/.test(href));

export function Peek({ target, onClose }: { target: PeekTarget; onClose: () => void }) {
  return target.href.startsWith("/library/") ? <WorkPeek target={target} onClose={onClose} /> : <VersePeek target={target} onClose={onClose} />;
}

/** Where the box sits: beside the link, below it if there is room, else above; always inside the window. */
function usePlace(box: React.RefObject<HTMLDivElement | null>, rect: DOMRect, deps: unknown[]) {
  const [pos, setPos] = useState<{ left: number; top: number; above: boolean }>({ left: 12, top: 0, above: false });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.max(12, Math.min(window.innerWidth - w - 12, rect.left + rect.width / 2 - w / 2));
    const below = rect.bottom + 10 + h < window.innerHeight - 12;
    setPos({ left, top: below ? rect.bottom + 10 : Math.max(12, rect.top - h - 10), above: !below });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rect, ...deps]);
  return pos;
}

/** Closes on a tap outside, Esc, or when the page under it scrolls. */
function useDismiss(box: React.RefObject<HTMLDivElement | null>, onClose: () => void) {
  useEffect(() => {
    const away = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) onClose();
    };
    const scroll = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", away);
    document.addEventListener("scroll", scroll, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", away);
      document.removeEventListener("scroll", scroll, true);
    };
  }, [box, onClose]);
}

/** A section of an early Christian work in a box, scrolled to the words quoted and marked. */
function WorkPeek({ target, onClose }: { target: PeekTarget; onClose: () => void }) {
  const navigate = useNavigate();
  const m = target.href.match(/^\/library\/([^/?#]+)\/(\d+)/)!;
  const edition = decodeURIComponent(m[1]!);
  const data = useSection(edition, Number(m[2]));
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const pos = usePlace(box, target.rect, [data.data]);
  useDismiss(box, onClose);
  // find the quoted words in the section and mark them
  useEffect(() => {
    const root = body.current;
    if (!root || !data.data || (!target.quote && !target.osis)) return;
    const mark = markQuote(root, target.osis, target.quote);
    if (mark) mark.scrollIntoView({ block: "center" });
  }, [data.data, target.quote, target.osis]);
  const s = data.data?.section;
  const label = [target.label, s?.cite && !target.label?.includes(s.cite) ? s.cite : ""].filter(Boolean).join(" ") || s?.title || "From the library";
  return (
    <div ref={box} className={`verse-peek work-peek${pos.above ? " above" : ""}`} style={{ left: pos.left, top: pos.top }} role="dialog" aria-label={label}>
      <div className="vp-head">
        <strong>{label}</strong>
        <button className="vp-close" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <div className="vp-text wp-text" ref={body}>
        {data.isLoading && (
          <>
            <div className="skel" style={{ height: 14, width: "95%", marginBottom: 10 }} />
            <div className="skel" style={{ height: 14, width: "80%", marginBottom: 10 }} />
            <div className="skel" style={{ height: 14, width: "60%" }} />
          </>
        )}
        {s && <Html html={s.html} />}
        {data.error && <span className="muted">This section could not be loaded.</span>}
      </div>
      <button
        className="vp-open"
        onClick={() => {
          onClose();
          navigate(target.href);
        }}
      >
        Read the whole work →
      </button>
    </div>
  );
}

const FALLBACK = ["web", "kjva", "bsb"];

/** Verse links as answers sometimes write them ("?v=Rom.8.15-17", "?v=Rom.8.15-Rom.8.17", "/read/Rom/8/15-17") put in
 *  the form the reader takes: "/read/Rom/8?v=Rom.8.15&to=17". Any other link comes back as it was. */
export function tidyVerseHref(href: string): string {
  const m = href.match(/^\/read\/([^/?#]+)\/(\d+)(?:\/(\d+)(?:\s*[-–]\s*(\d+))?)?\/?(?:\?([^#]*))?(#.*)?$/);
  if (!m) return href;
  const [, book, ch, pathV, pathTo, query = "", hash = ""] = m;
  const p = new URLSearchParams(query);
  let v = p.get("v") ?? (pathV ? `${book}.${ch}.${pathV}` : null);
  let to = p.get("to") ?? pathTo ?? null;
  const r = v?.match(/^([1-4]?[A-Za-z]+)\.(\d+)\.(\d+)(?:\s*[-–]\s*(?:[1-4]?[A-Za-z]+\.)?(?:(\d+)\.)?(\d+))?$/);
  if (!v || !r) return href;
  v = `${r[1]}.${r[2]}.${r[3]}`;
  if (r[5] && (!r[4] || r[4] === r[2])) to ??= r[5]; // a range into the next chapter shows its first verse
  to = to?.match(/(\d+)$/)?.[1] ?? null; // "to=Rom.8.17" → "17"
  p.set("v", v);
  if (to && Number(to) > Number(r[3])) p.set("to", to);
  else p.delete("to");
  return `/read/${book}/${ch}?${p.toString()}${hash}`;
}

function parse(href: string): { book: string; chapter: number; from: number | null; to: number | null } | null {
  const u = new URL(tidyVerseHref(href), window.location.origin);
  const m = u.pathname.match(/^\/read\/([^/]+)\/(\d+)/);
  if (!m) return null;
  const v = u.searchParams.get("v")?.split(".")[2];
  const from = v ? Number(v) : null;
  const to = Number(u.searchParams.get("to")) || null;
  return { book: decodeURIComponent(m[1]!), chapter: Number(m[2]), from, to };
}

export function VersePeek({ target, onClose }: { target: PeekTarget; onClose: () => void }) {
  const navigate = useNavigate();
  const { settings } = useSettings();
  const meta = useMeta();
  const ref = parse(target.href);
  const editions = [...new Set([settings.editions[0] ?? "bsb", ...FALLBACK])];
  const data = useChapter(ref?.book ?? "John", ref?.chapter ?? 1, editions);
  const box = useRef<HTMLDivElement>(null);
  const pos = usePlace(box, target.rect, [data.data]);
  useDismiss(box, onClose);

  if (!ref) return null;
  const bookName = meta.data?.books.find((b) => b.osis === ref.book)?.name ?? ref.book;
  const verses = data.data?.verses ?? [];
  const first = ref.from ?? verses.find((v) => v.verse > 0)?.verse ?? 1;
  const last = ref.to ?? (ref.from ? ref.from : first + 2); // a chapter link shows its opening verses
  const shown = verses.filter((v) => v.verse >= first && v.verse <= last);
  const ed = editions.find((e) => shown.some((v) => v.texts[e]?.text)) ?? editions[0]!;
  const abbrev = meta.data?.editions.find((e) => e.id === ed)?.abbrev ?? ed.toUpperCase();
  const label = `${bookName} ${ref.chapter}${ref.from ? `:${first}${last > first ? `–${last}` : ""}` : ""}`;

  return (
    <div ref={box} className={`verse-peek${pos.above ? " above" : ""}`} style={{ left: pos.left, top: pos.top }} role="dialog" aria-label={label}>
      <div className="vp-head">
        <strong>{label}</strong>
        <span className="vp-ed">{abbrev}</span>
        <button className="vp-close" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <div className="vp-text">
        {data.isLoading && (
          <>
            <div className="skel" style={{ height: 14, width: "95%", marginBottom: 10 }} />
            <div className="skel" style={{ height: 14, width: "70%" }} />
          </>
        )}
        {shown.map((v) => (
          <span key={v.verse}>
            {shown.length > 1 && <sup>{v.verse}</sup>}
            {v.texts[ed]?.text}{" "}
          </span>
        ))}
        {!data.isLoading && !shown.length && <span className="muted">This passage could not be found.</span>}
      </div>
      <button
        className="vp-open"
        onClick={() => {
          onClose();
          navigate(target.href);
        }}
      >
        Open in the reader →
      </button>
    </div>
  );
}

/** Plain references in an answer ("John 3:16", "Rom 8:28–30") become links the peek can open; existing links and code
 *  are left alone. `books` are the Bible's books with their names. */
export function linkRefs(text: string, books: { osis: string; name: string }[]): string {
  if (!books.length) return text;
  const names = new Map<string, string>();
  for (const b of books) {
    names.set(b.name.toLowerCase(), b.osis);
    names.set(b.osis.toLowerCase(), b.osis);
    if (b.osis === "Ps") names.set("psalm", "Ps");
  }
  const alt = [...names.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s"));
  const re = new RegExp(`(?<![\\w/\\[])(${alt.join("|")})\\.?\\s+(\\d{1,3}):(\\d{1,3})(?:\\s*[–-]\\s*(\\d{1,3}))?(?![\\w:])`, "gi");
  // leave markdown links, images and code exactly as they are
  return text
    .split(/(!?\[[^\]]*\]\([^)]*\)|`[^`]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(re, (all, name: string, ch: string, v: string, to?: string) => {
            const osis = names.get(name.toLowerCase().replace(/\s+/g, " "));
            if (!osis) return all;
            return `[${all}](/read/${osis}/${ch}?v=${osis}.${ch}.${v}${to ? `&to=${to}` : ""})`;
          }),
    )
    .join("");
}
