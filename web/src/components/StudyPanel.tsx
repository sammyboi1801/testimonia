import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useAbsences, useVerse } from "../api";
import { AbsenceNotice } from "./Absence";
import { Peek, peekable, type PeekTarget } from "./VersePeek";
import { formatYear, osisLabel, PRE_NICENE, verseUrl } from "../lib";
import { useSettings, type FathersScope, type MarkKind, type PanelTab } from "../settings";
import type { ClassicNote, Book, VerseGuide } from "../types";
import { openAsk } from "./AskDrawer";
import { CompareTranslations } from "./CompareTranslations";
import { GospelParallels } from "./ReadingLinks";
import { NOTE_KIND } from "./Footnotes";
import { Html } from "./Html";
import { VerseManuscripts } from "./Manuscripts";
import { VerseTranscriptions } from "./Transcription";
import { VerseEntities } from "./VerseEntities";
import { VerseNote } from "./VerseNote";
import { Mark } from "./Marks";
import { PassageLink } from "./PassageLink";
import { Speak } from "./Speak";
import { UnderRulers } from "./UnderRulers";
import { WordStudy } from "./WordStudy";
import { JewishReaders } from "./Online";
import { covers, sortedStudies, useStudies } from "../studies";
import { AddToStudy } from "./AddToStudy";

export type Tab = PanelTab;
// five tabs, the most used first; the church fathers live in Commentary ("Early church"), so there is one home for
// everything written about a verse ("fathers" in old links still opens it)
const TABS: { id: Tab; label: string }[] = [
  { id: "about", label: "Overview" },
  { id: "words", label: "Words" },
  { id: "commentary", label: "Commentary" },
  { id: "text", label: "Text" },
  { id: "links", label: "Links" },
];
const SCOPES: { id: FathersScope; label: string }[] = [
  { id: "pre-nicene", label: "Pre-Nicene" },
  { id: "to-451", label: "to 451" },
  { id: "all", label: "All" },
];

function inScope(year: number | null, era: string | null, scope: FathersScope): boolean {
  if (scope === "all") return true;
  if (scope === "pre-nicene") return era ? PRE_NICENE.has(era) : year !== null && year <= 325;
  return year !== null ? year <= 451 : era ? PRE_NICENE.has(era) || era === "nicene" : false;
}

interface Props {
  osis: string;
  books: Book[];
  tab: Tab;
  word: string | null;
  onTab: (t: Tab) => void;
  onWord: (strong: string) => void;
  onCloseWord: () => void;
  onClose?: () => void;
}

export function StudyPanel(props: Props) {
  const { data, isLoading, error } = useVerse(props.osis);
  if (isLoading)
    return (
      <div className="skel-panel" aria-busy="true" aria-label={`Loading ${osisLabel(props.osis, props.books)}`}>
        <div className="skel skel-title" />
        <div className="skel skel-sub" />
        <div className="skel-tabs">{[0, 1, 2, 3, 4].map((i) => <div key={i} className="skel skel-tab" />)}</div>
        {[92, 78, 85, 60, 88, 70].map((w, i) => <div key={i} className="skel skel-line" style={{ width: `${w}%` }} />)}
      </div>
    );
  if (error || !data) return <div className="error">Could not load {props.osis}: {String(error)}</div>;
  return <Panel g={data} {...props} />;
}

function Panel({ g, books, tab, word, onTab, onWord, onCloseWord, onClose }: Props & { g: VerseGuide }) {
  const { settings } = useSettings();
  const scope = settings.fathers;
  const fathers = useMemo(() => g.fathers.filter((f) => inScope(f.year, f.era, scope)), [g.fathers, scope]);
  const commentary = useMemo(() => g.commentary.filter((c) => inScope(c.year, c.era, scope)), [g.commentary, scope]);
  const preNicene = g.fathers.filter((f) => inScope(f.year, f.era, "pre-nicene")).length;
  // meaning changes first, so the glance row names the variant that matters most (θεὸς / υἱός, not ὁ / —)
  const major = g.variants
    .filter((v) => v.significance in RANK)
    .sort((a, b) => (RANK[a.significance] ?? 9) - (RANK[b.significance] ?? 9));
  const era = g.periods.find((p) => !p.parent_id)?.name;
  const period = g.periods.find((p) => p.parent_id)?.name;
  const quotes = g.quotations;
  const active: Tab = word ? "words" : tab === "fathers" ? "commentary" : tab;
  const nt = books.find((b) => b.osis === g.verse.book)?.testament === "NT";
  const words = g.words.tagnt?.length ? g.words.tagnt : g.words.tahot?.length ? g.words.tahot : g.words.lxx;
  const original = g.words.tagnt?.length || (!g.words.tahot?.length && g.words.lxx?.length) ? "Greek" : "Hebrew";
  // the active tab is always in view (on a phone the tab strip scrolls)
  const tabs = useRef<HTMLElement>(null);
  // a verse or a passage of a work opens in a small box over the sheet, so it can be read without leaving
  const [peek, setPeek] = useState<PeekTarget | null>(null);
  const onLinkCapture = (e: React.MouseEvent) => {
    const a = (e.target as HTMLElement).closest("a");
    const href = a?.getAttribute("href");
    if (!a || !peekable(href) || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    e.stopPropagation();
    setPeek({ href, rect: a.getBoundingClientRect(), quote: a.dataset.quote, osis: g.verse.osis, label: a.dataset.label ?? a.textContent ?? undefined });
  };
  useEffect(() => {
    tabs.current?.querySelector<HTMLElement>("[aria-selected=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  return (
    <div className="guide-inner">
      <header className="panel-head">
        <div className="ph-row">
          <h2>{osisLabel(g.verse.osis, books)}</h2>
          {onClose && (
            <button className="icon-btn ph-close" onClick={onClose} aria-label="Close this verse" title="Close (or tap the verse again)">
              ✕
            </button>
          )}
        </div>
        {g.heading?.title && <div className="sub">{g.heading.title}</div>}
        <VerseText g={g} />
        <AddToStudy className="ph-add" card={() => ({ kind: "verse", ref: g.verse.osis })} />
      </header>
      <VerseNote osis={g.verse.osis} label={osisLabel(g.verse.osis, books)} />

      <nav className="tabs panel-tabs" role="tablist" ref={tabs}>
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={active === t.id} className={active === t.id ? "on" : ""} onClick={() => (t.id === "words" && word ? undefined : onTab(t.id))}>
            {t.label}
            <span className="count">{tabCount(t.id, g, fathers.length + commentary.length)}</span>
          </button>
        ))}
      </nav>

      <div className="tab-body" key={active} onClick={toggleSection} onClickCapture={onLinkCapture}>
      {active === "about" && (
        <div className="about-tab">
          <VerseAbsence osis={g.verse.osis} nt={nt} onMore={() => onTab("text")} />
          <div className="about-when">
            {g.chronology?.label && <span>{g.chronology.label}</span>}
            {era && <span>{era}</span>}
            {period && <span className="muted">{period}</span>}
          </div>
          <UnderRulers osis={g.verse.osis} />
          {(
          <div className="glance">
            {/* what this verse has, in plain words; nothing is listed for what it lacks */}
            {g.fathers.length > 0 && (
              <GlanceRow kind="fat" on={preNicene > 0} onClick={() => onTab("fathers")}>
                {preNicene > 0
                  ? `Quoted by ${preNicene} early Christian${preNicene === 1 ? "" : "s"} before AD 325${g.fathers.length > preNicene ? ` · ${g.fathers.length} in all` : ""}`
                  : `Quoted by ${g.fathers.length} church father${g.fathers.length === 1 ? "" : "s"}`}
              </GlanceRow>
            )}
            {(g.commentaries?.length ?? 0) > 0 && (
              <GlanceRow kind="fat" on onClick={() => onTab("commentary")}>
                {g.commentaries!.length} classic commentar{g.commentaries!.length > 1 ? "ies" : "y"}: {g.commentaries!.map((c) => SHORT_NAMES[c.commentary_id] ?? c.author).join(", ")}
              </GlanceRow>
            )}
            {g.variants.length > 0 && (
              <GlanceRow kind="var" on={major.length > 0} onClick={() => onTab("text")}>
                {major.length ? (
                  <>
                    The manuscripts differ here: <span className="greek">{major[0]!.label}</span>
                  </>
                ) : (
                  `${g.variants.length} small spelling difference${g.variants.length > 1 ? "s" : ""} between editions`
                )}
              </GlanceRow>
            )}
            {(words?.length ?? 0) > 0 && (
              <GlanceRow kind="var" on onClick={() => onTab("words")}>
                {words!.length} {original} words, each with its meaning
              </GlanceRow>
            )}
            {quotes.length > 0 && (
              <GlanceRow kind="quo" on onClick={() => onTab("links")}>
                {quotes.length} Old ↔ New Testament quotation{quotes.length > 1 ? "s" : ""}
              </GlanceRow>
            )}
            {g.crossrefs.length > 0 && (
              <GlanceRow kind="quo" on={false} onClick={() => onTab("links")}>
                {g.crossrefs.length} related verse{g.crossrefs.length > 1 ? "s" : ""}
              </GlanceRow>
            )}
          </div>
          )}
          <PassageLink osis={g.verse.osis} title={g.heading?.title} />
          <StudyHere osis={g.verse.osis} />
        </div>
      )}
      {active === "text" && <TextTab g={g} nt={nt} />}
      {active === "commentary" && (
        <WrittenAbout
          initial={tab === "fathers" ? "early" : undefined}
          early={fathers.length + commentary.length}
          classic={g.commentaries?.length ?? 0}
          earlyView={<FathersTab fathers={fathers} broad={(g.fathers_broad ?? []).filter((f) => inScope(f.year, f.era, scope))} commentary={commentary} onWord={onWord} />}
          classicView={<CommentaryTab notes={g.commentaries ?? []} verse={g.verse.verse} onWord={onWord} />}
          jewishView={settings.sources.jewish && !nt ? <JewishReaders osis={g.verse.osis} /> : undefined}
        />
      )}
      {active === "links" && <LinksTab g={g} books={books} onWord={onWord} />}
      {active === "words" &&
        (word ? <WordStudy strong={word} books={books} onBack={onCloseWord} onWord={onWord} /> : <WordsTab g={g} onWord={onWord} />)}
      </div>
      {peek && <Peek target={peek} onClose={() => setPeek(null)} />}
    </div>
  );
}

/** Sections in a tab fold to their headings: the first starts open, the rest open on a tap (buttons inside a
 *  heading, like the ΑΒΓ switch, keep working). One handler for every section, so all tabs behave the same. */
function toggleSection(e: React.MouseEvent) {
  const t = e.target as HTMLElement;
  if (t.closest("button, a, input, select")) return;
  const h = t.closest(".tab-body .block > h3");
  const block = h?.parentElement;
  if (!block) return;
  const first = block === block.parentElement?.querySelector(":scope > section.block");
  block.classList.toggle(first ? "closed" : "open");
}

/** The verse itself, in the reader's translation, under its reference: what everything below is about. */
function VerseText({ g }: { g: VerseGuide }) {
  const { settings } = useSettings();
  const [full, setFull] = useState(false);
  const t = g.texts.find((x) => x.edition_id === settings.editions[0]) ?? g.texts.find((x) => x.language === "eng") ?? g.texts[0];
  if (!t?.text) return null;
  return (
    <p className={`ph-verse${full ? " full" : ""}`} onClick={() => setFull(!full)} dir={t.script_dir === "rtl" ? "rtl" : undefined}>
      {t.text} <span className="ph-ed">{t.abbrev ?? t.edition_id}</span>
    </p>
  );
}

/** Commentary: the early church's words and the classic commentaries, one switch between them. */
function WrittenAbout({ initial, early, classic, earlyView, classicView, jewishView }: { initial?: "early" | "classic"; early: number; classic: number; earlyView: ReactNode; classicView: ReactNode; jewishView?: ReactNode }) {
  const [view, setView] = useState<"early" | "classic" | "jewish">(initial ?? (early > 0 || classic === 0 ? "early" : "classic"));
  const shown = view === "jewish" && !jewishView ? "early" : view; // turned off in Settings while open
  return (
    <>
      <div className="seg seg-wide" role="tablist">
        <button role="tab" aria-selected={shown === "early"} className={shown === "early" ? "on" : ""} onClick={() => setView("early")}>
          Early church <span className="count">{early}</span>
        </button>
        <button role="tab" aria-selected={shown === "classic"} className={shown === "classic" ? "on" : ""} onClick={() => setView("classic")}>
          Classic <span className="count">{classic}</span>
        </button>
        {jewishView && (
          <button role="tab" aria-selected={shown === "jewish"} className={shown === "jewish" ? "on" : ""} onClick={() => setView("jewish")}>
            Jewish readers
          </button>
        )}
      </div>
      {shown === "early" ? earlyView : shown === "classic" ? classicView : jewishView}
    </>
  );
}

function tabCount(t: Tab, g: VerseGuide, early: number): string {
  if (t === "about") return "";
  if (t === "text") return String(g.variants.length);
  if (t === "commentary") return String(early + (g.commentaries?.length ?? 0));
  if (t === "links") return String(g.quotations.length + g.crossrefs.length + (g.witnesses?.length ?? 0));
  const w = g.words.tagnt?.length ? g.words.tagnt : g.words.tahot?.length ? g.words.tahot : g.words.lxx;
  return String(w?.length ?? 0);
}

const RANK: Record<string, number> = { meaning: 0, "ketiv-qere": 1, omission: 2 };

/** A Bible study of the reader's that includes this verse: back to it in one tap. */
function StudyHere({ osis }: { osis: string }) {
  const s = sortedStudies(useStudies()).find((x) => covers(x.ref, osis));
  if (!s) return null;
  return (
    <Link className="passage-link study-here" to={`/study/${s.id}`} onClick={(e) => e.stopPropagation()}>
      Your study of {s.label} →
    </Link>
  );
}

function GlanceRow({ kind, on, onClick, children }: { kind: MarkKind; on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button className={`glance-row${on ? " on" : ""}`} onClick={onClick}>
      <Mark kind={kind} minor={!on} />
      <span>{children}</span>
    </button>
  );
}

function Block({ title, children, note }: { title: string; children: ReactNode; note?: ReactNode }) {
  return (
    <section className="block">
      <h3>
        {title} {note && <span className="count">{note}</span>}
      </h3>
      {children}
    </section>
  );
}

// ----------------------------------------------------------------------------- tabs

/** The manuscript facts for one verse, when some early manuscripts lack it. */
function VerseAbsence({ osis, nt, onMore }: { osis: string; nt: boolean; onMore?: () => void }) {
  const [book, ch, v] = osis.split(".");
  const { data } = useAbsences(book!, Number(ch), nt);
  const info = data?.[Number(v)];
  return info ? <AbsenceNotice info={info} what="this verse" onMore={onMore} /> : null;
}

function TextTab({ g, nt }: { g: VerseGuide; nt: boolean }) {
  const hebrew = !g.words.tagnt?.length;
  const groups = groupOmissions(g.variants);
  return (
    <>
      <VerseAbsence osis={g.verse.osis} nt={nt} />
      {/* what the translations' own footnotes say comes first: they explain in plain words */}
      {(g.footnotes?.length ?? 0) > 0 && <TranslatorsNotes notes={g.footnotes!} texts={g.texts} osis={g.verse.osis} />}
      <Block title="Differences between the editions" note={g.variants.length}>
        {g.variants.length === 0 && <p className="muted">No differences recorded between the editions for this verse.</p>}
        {groups.map((x) =>
          "words" in x ? (
            <div key={`omit-${x.words[0]!.id}`} className="item variant">
              <div className="v-head">
                <span className="v-kind strong">Left out</span>
                <span className="muted"> · {x.words.length} words, by the same editions</span>
              </div>
              <div className="v-run greek">{x.words.map((w) => w.readings.find((r) => r.text.trim() && r.text.trim() !== "—")?.text ?? "").join(" ")}</div>
              <div className="v-who">
                <span className="muted">Left out by</span> <Sigla witnesses={x.omittedBy} />
              </div>
              {x.keptBy && (
                <div className="v-who">
                  <span className="muted">Printed by</span> <Sigla witnesses={x.keptBy} />
                </div>
              )}
            </div>
          ) : (
            <Variant key={x.id} v={x} hebrew={hebrew} />
          ),
        )}
      </Block>
      <VerseTranscriptions key={g.verse.osis} osis={g.verse.osis} />
      <VerseManuscripts osis={g.verse.osis} />
      <CompareTranslations texts={g.texts} osis={g.verse.osis} />
    </>
  );
}

function FathersTab({
  fathers,
  broad,
  commentary,
  onWord,
}: {
  fathers: VerseGuide["fathers"];
  broad: NonNullable<VerseGuide["fathers_broad"]>;
  commentary: VerseGuide["commentary"];
  onWord: (s: string) => void;
}) {
  const { settings, update } = useSettings();
  const [more, setMore] = useState(40);
  return (
    <>
      <div className="seg seg-small" aria-label="Which period">
        {SCOPES.map((s) => (
          <button key={s.id} className={settings.fathers === s.id ? "on" : ""} onClick={() => update({ fathers: s.id })}>
            {s.label}
          </button>
        ))}
      </div>
      <Block title="Cited by" note={fathers.length}>
        {fathers.length === 0 && <p className="muted">No citations of this verse in this period — try “All”.</p>}
        {fathers.slice(0, more).map((f, i) => (
          <div key={`${f.work_id}-${f.cite}-${i}`} className="item">
            <div className="item-head">
              <span className="who">
                {f.author ?? "Anonymous"},{" "}
                {f.edition_id && f.section_ord ? (
                  <Link to={`/library/${encodeURIComponent(f.edition_id)}/${f.section_ord}`} data-quote={f.snippet ?? undefined} data-label={`${f.author ?? ""}, ${f.work_title} ${f.cite ?? ""}`.replace(/^, /, "")}>
                    <i>{f.work_title}</i> {f.cite}
                  </Link>
                ) : (
                  <i>{f.work_title}</i>
                )}
              </span>
              <span className="when">
                {f.times > 1 && <span className="tag">{f.times}×</span>} {formatYear(f.year)}
              </span>
            </div>
            {f.snippet && <div className="text">{f.snippet}</div>}
          </div>
        ))}
        {fathers.length > more && (
          <button className="more" onClick={() => setMore(more + 60)}>
            Show more ({fathers.length - more})
          </button>
        )}
        {broad.length > 0 && (
          <details className="fathers-broad">
            <summary>
              {broad.length} more refer to {broad[0]!.scope} as a whole
            </summary>
            <p className="muted small">These writers point to the whole chapter or a long passage, not to this verse.</p>
            {broad.map((f, i) => (
              <div key={`b-${f.work_id}-${f.cite}-${i}`} className="item-head">
                <span className="who">
                  {f.author ?? "Anonymous"},{" "}
                  {f.edition_id && f.section_ord ? (
                    <Link to={`/library/${encodeURIComponent(f.edition_id)}/${f.section_ord}`}>
                      <i>{f.work_title}</i> {f.cite}
                    </Link>
                  ) : (
                    <i>{f.work_title}</i>
                  )}
                </span>
                <span className="when">{formatYear(f.year)}</span>
              </div>
            ))}
          </details>
        )}
      </Block>
      {commentary.length > 0 && (
      <Block title="Early commentary" note={commentary.length}>
        {commentary.slice(0, 30).map((c) => (
          <div key={c.id} className="item">
            <div className="item-head">
              <span className="who">{c.author}</span>
              <span className="when">{formatYear(c.year)}</span>
            </div>
            {c.work_title && <div className="muted small">{c.work_title}</div>}
            <Html html={c.html} className="quote" onWord={onWord} />
          </div>
        ))}
      </Block>
      )}
    </>
  );
}

const SHORT_NAMES: Record<string, string> = {
  "john-calvin": "Calvin",
  "matthew-henry": "Henry",
  "john-gill": "Gill",
  "adam-clarke": "Clarke",
  "keil-delitzsch": "Keil & Delitzsch",
  "jamieson-fausset-brown": "JFB",
  tyndale: "Tyndale",
};

/** The classic commentaries, oldest first. Long notes start folded. */
function CommentaryTab({ notes, verse, onWord }: { notes: ClassicNote[]; verse: number; onWord: (s: string) => void }) {
  if (!notes.length) return <p className="muted">None of the classic commentaries has a note on this verse.</p>;
  return (
    <>
      {notes.map((c) => (
        <CommentaryNote key={c.id} c={c} verse={verse} onWord={onWord} />
      ))}
      <p className="muted small credit">
        Matthew Henry, Jamieson-Fausset-Brown, John Gill, Adam Clarke, John Calvin and Keil &amp; Delitzsch are in the public domain. Tyndale Open Study
        Notes © Tyndale House Publishers, <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA 4.0</a>. Via the{" "}
        <a href="https://bible.helloao.org">HelloAO Free Use Bible API</a>.
      </p>
    </>
  );
}

function CommentaryNote({ c, verse, onWord }: { c: ClassicNote; verse: number; onWord: (s: string) => void }) {
  const long = c.html.length > 1400;
  const [open, setOpen] = useState(!long);
  const from = c.start_vkey % 1000;
  const to = c.end_vkey % 1000;
  const range = from === to ? `v. ${from}` : to >= 999 ? `from v. ${from}` : `vv. ${from}–${to}`;
  // a line to read while folded: the note's first words, past any heading like "Ephesians 2:4-7"
  const preview = c.html
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/^\s*(?:[1-3]?\s?[A-Za-z]+\.?\s+\d+:\d+(?:[-–]\d+)?\s*)/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  return (
    <section className="block comm-note">
      <h3>
        {c.author} <span className="muted small">{formatYear(c.year)} · {c.kind === "study-notes" ? "study notes" : "commentary"}{from !== verse || to !== verse ? ` · on ${range}` : ""}</span>
        <span className="comm-preview">{preview}…</span>
      </h3>
      <div className={open ? "" : "comm-clamp"}>
        <Html html={c.html} className="comm-text" onWord={onWord} />
      </div>
      {long && (
        <button className="btn ghost small" onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Read the whole note"}
        </button>
      )}
    </section>
  );
}

function LinksTab({ g, books, onWord }: { g: VerseGuide; books: Book[]; onWord: (s: string) => void }) {
  const [limit, setLimit] = useState(12);
  const quotes = g.quotations.filter((q) => q.direction === "quotes");
  const quotedBy = g.quotations.filter((q) => q.direction === "quoted_by");
  return (
    <>
      <GospelParallels osis={g.verse.osis} />
      <VerseEntities osis={g.verse.osis} />
      {(quotes.length > 0 || quotedBy.length > 0) && (
        <Block title="Old ↔ New Testament" note={g.quotations.length}>
          {quotes.length > 0 && <p className="muted small">This verse quotes</p>}
          {quotes.map((q) => (
            <RefItem key={`q${q.other}`} osis={q.osis} books={books} text={q.text} tag={q.via ? `via ${q.via}` : undefined} />
          ))}
          {quotedBy.length > 0 && <p className="muted small">Quoted in</p>}
          {quotedBy.map((q) => (
            <RefItem key={`b${q.other}`} osis={q.osis} books={books} text={q.text} />
          ))}
        </Block>
      )}
      {(g.witnesses?.length ?? 0) > 0 && (
        <Block title="Jewish & Roman writers" note={g.witnesses!.length}>
          {g.witnesses!.map((w, i) => (
            <div key={`${w.work_id}-${w.cite}-${i}`} className="item">
              <div className="item-head">
                <strong>{w.author}</strong>
                {w.edition_id && w.section_ord ? (
                  <Link to={`/library/${encodeURIComponent(w.edition_id)}/${w.section_ord}`}>
                    <i>{w.work_title}</i> {w.cite}
                  </Link>
                ) : (
                  <span>
                    <i>{w.work_title}</i> {w.cite}
                  </span>
                )}
                {w.kind === "comment" && <span className="tag">translator's note</span>}
              </div>
              {w.snippet && <p className="note-text">{w.snippet}</p>}
            </div>
          ))}
        </Block>
      )}
      <Block title="Cross references" note={g.crossrefs.length}>
        {g.crossrefs.slice(0, limit).map((x) => (
          <RefItem key={`${x.dst_start}-${x.source_id}`} osis={x.osis} books={books} text={x.text} tag={x.votes ? `${x.votes} votes` : undefined} />
        ))}
        {g.crossrefs.length > limit && (
          <button className="more" onClick={() => setLimit(limit + 20)}>
            Show more ({g.crossrefs.length - limit})
          </button>
        )}
      </Block>
      {g.notes.length > 0 && (
        <Block title="Treasury of Scripture Knowledge" note={g.notes.length}>
          {g.notes.map((n) => (
            <Html key={n.n} html={n.body} className="item tsk" onWord={onWord} />
          ))}
        </Block>
      )}
      {g.topics.length > 0 && (
        <Block title="Topics" note={g.topics.length}>
          <div className="topic-list">
            {g.topics.map((t) => (
              <Link key={t.id} to={`/topic/${encodeURIComponent(t.id)}`}>
                {t.name}
              </Link>
            ))}
          </div>
        </Block>
      )}
    </>
  );
}

function WordsTab({ g, onWord }: { g: VerseGuide; onWord: (s: string) => void }) {
  // Greek NT, else the Hebrew, else the Septuagint's Greek (books that survive in Greek)
  const hebrew = !g.words.tagnt?.length && !!g.words.tahot?.length;
  const nt = !hebrew;
  const words = (g.words.tagnt?.length ? g.words.tagnt : hebrew ? g.words.tahot : g.words.lxx) ?? [];
  const lang = nt ? "grc" : "hbo";
  return (
    <>
      <div className="listen-verse">
        <Speak text={words.map((w) => w.surface).join(" ")} lang={lang} label={`Listen to the ${nt ? "Greek" : "Hebrew"} (modern voice)`} />
      </div>
      <table className="word-table">
        <tbody>
          {words.map((w) => {
            // the meaning at a glance, unless it only repeats the gloss
            const brief = w.lemma_id ? g.briefs?.[w.lemma_id] : undefined;
            const plain = (s?: string | null) => (s ?? "").toLowerCase().replace(/[^a-z]/g, "");
            const meaning = brief?.short && plain(brief.short) !== plain(w.gloss) ? brief.short : null;
            return (
            <tr key={w.pos} onClick={() => w.lemma_id && onWord(w.lemma_id)}>
              <td className={`wt-orig ${nt ? "greek" : "hebrew"}`}>
                <span className="wt-surface" dir={nt ? undefined : "rtl"}>{w.surface}</span>
                {w.translit && <span className="wt-translit">{w.translit}</span>}
              </td>
              <td className="wt-body">
                <div className="wt-gloss">{w.gloss?.replace(/[<>]/g, "")}</div>
                <div className="wt-meta">
                  {meaning && <span className="wt-meaning">{meaning}</span>}
                  {meaning && (w.parsing ?? w.morph) && " · "}
                  {w.parsing ?? w.morph}
                </div>
              </td>
              <td className="wt-speak">
                <Speak text={w.surface} lang={lang} />
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function RefItem({ osis, books, text, tag }: { osis: string; books: Book[]; text: string | null; tag?: string }) {
  return (
    <div className="item">
      <div className="item-head">
        <Link to={verseUrl(osis)} className="who">
          {osisLabel(osis, books)}
        </Link>
        {tag && <span className="when">{tag}</span>}
      </div>
      {text && <div className="text">{text}</div>}
    </div>
  );
}

// ----------------------------------------------------------------------------- variants & translators' notes

const VARIANT_KIND: Record<string, [string, string]> = {
  meaning: ["Different wording", "the editions print different words here"],
  omission: ["Omission", "some editions leave this out"],
  order: ["Word order", "the same word, in another position"],
  spelling: ["Spelling", "the same word spelled differently; meaning unchanged"],
  "ketiv-qere": ["Written / read", "the written text (ketiv) is read aloud differently (qere)"],
};

const EDITION_NAME: Record<string, string> = {
  NA28: "Nestle–Aland, 28th edition (2012)",
  NA27: "Nestle–Aland, 27th edition (1993)",
  SBL: "SBL Greek New Testament (2010)",
  WH: "Westcott & Hort (1881)",
  Treg: "Tregelles (1857–79)",
  Tyn: "Tyndale House Greek New Testament (2017)",
  TR: "Textus Receptus (Stephanus 1550 / Scrivener)",
  Byz: "Byzantine text (Robinson–Pierpont)",
  L: "Leningrad Codex",
};

const stripPunct = (t: string) => t.replace(/[.,·;:]+$/u, "");

/** Mark the letters where `text` differs from `other` (common prefix and suffix left plain). */
function DiffText({ text, other }: { text: string; other: string }) {
  const a = [...text];
  const b = [...other];
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const mid = a.slice(p, a.length - q).join("");
  if (!mid) return <>{text}</>;
  return (
    <>
      {a.slice(0, p).join("")}
      <mark className="vdiff">{mid}</mark>
      {a.slice(a.length - q).join("")}
    </>
  );
}

type Group = VerseGuide["variants"][number] | { words: VerseGuide["variants"]; omittedBy: string | null; keptBy: string | null };

/** Many one-word omissions by the same editions are one fact: those editions leave the words out together. */
function groupOmissions(variants: VerseGuide["variants"]): Group[] {
  const empty = (t: string) => !t.trim() || t.trim() === "—";
  const out: Group[] = [];
  const byWho = new Map<string, { words: VerseGuide["variants"]; omittedBy: string | null; keptBy: string | null }>();
  for (const v of variants) {
    const gone = v.significance === "omission" ? v.readings.find((r) => empty(r.text)) : undefined;
    const kept = v.readings.find((r) => !empty(r.text));
    if (!gone) {
      out.push(v);
      continue;
    }
    const key = gone.witnesses ?? "";
    let grp = byWho.get(key);
    if (!grp) {
      grp = { words: [], omittedBy: gone.witnesses, keptBy: kept?.witnesses ?? null };
      byWho.set(key, grp);
      out.push(grp);
    }
    grp.words.push(v);
  }
  // a lone omission stays a variant of its own
  return out.map((x) => ("words" in x && x.words.length < 3 ? x.words : [x])).flat() as Group[];
}

function Sigla({ witnesses }: { witnesses: string | null }) {
  const list = formatWitnesses(witnesses).split(" · ").filter(Boolean);
  const [open, setOpen] = useState<string | null>(null);
  const name = (w: string) => EDITION_NAME[w] ?? (/^\d/.test(w) ? `Manuscript ${w}` : w);
  return (
    <span className="r-wit">
      {list.map((w, i) => (
        <span key={w}>
          {i > 0 && " · "}
          <button type="button" className={`sig${open === w ? " on" : ""}`} title={name(w)} onClick={() => setOpen(open === w ? null : w)}>
            {w}
          </button>
        </span>
      ))}
      {open && <span className="sig-tip">{name(open)}</span>}
    </span>
  );
}

export function Variant({ v, hebrew }: { v: VerseGuide["variants"][number]; hebrew: boolean }) {
  const [label, explain] = VARIANT_KIND[v.significance] ?? [v.significance, ""];
  const strong = ["meaning", "omission", "ketiv-qere"].includes(v.significance);
  const showGloss = v.significance === "meaning" || v.significance === "ketiv-qere";
  const texts = v.readings.map((r) => stripPunct(r.text));
  return (
    <div className="item variant">
      <div className="v-head">
        <span className={`v-kind${strong ? " strong" : ""}`}>{label}</span>
        {explain && <span className="muted"> · {explain}</span>}
      </div>
      <div className="v-readings">
        {v.readings.map((r, i) => (
          <div key={r.n} className="v-reading">
            <span className={`r-text ${hebrew ? "hebrew" : "greek"}`}>
              {!texts[i] ? (
                <span className="muted">— omitted —</span>
              ) : v.significance === "spelling" ? (
                <DiffText text={texts[i]} other={texts[i === 0 ? 1 : 0] ?? ""} />
              ) : (
                texts[i]
              )}
              {showGloss && r.gloss && <span className="r-gloss"> “{r.gloss}”</span>}
            </span>
            <Sigla witnesses={r.witnesses} />
          </div>
        ))}
      </div>
      {v.note && <p className="note-text">{v.note}</p>}
    </div>
  );
}

const LANGUAGE: Record<string, string> = { lat: "Latin", grc: "Greek", hbo: "Hebrew", deu: "German", fra: "French" };

type VerseFootnote = NonNullable<VerseGuide["footnotes"]>[number];

function TranslatorsNotes({ notes, texts, osis }: { notes: VerseFootnote[]; texts: VerseGuide["texts"]; osis: string }) {
  const lang = Object.fromEntries(texts.map((t) => [t.edition_id, t.language]));
  const languageOf = (f: VerseFootnote) => lang[f.edition_id] ?? "eng";
  const main = notes.filter((f) => languageOf(f) === "eng");
  const other = notes.filter((f) => languageOf(f) !== "eng");
  const otherLangs = [...new Set(other.map((f) => LANGUAGE[languageOf(f)] ?? languageOf(f)))].join(", ");
  return (
    <Block title="Translators' notes" note={notes.length}>
      {main.map((f) => (
        <FootnoteItem key={`${f.edition_id}-${f.n}`} f={f} />
      ))}
      {other.length > 0 && (
        <details className="fn-other">
          <summary>
            {other.length} {otherLangs} note{other.length > 1 ? "s" : ""}
          </summary>
          {other.map((f) => (
            <FootnoteItem key={`${f.edition_id}-${f.n}`} f={f} translate={{ osis, language: LANGUAGE[languageOf(f)] ?? languageOf(f) }} />
          ))}
        </details>
      )}
    </Block>
  );
}

function FootnoteItem({ f, translate }: { f: VerseFootnote; translate?: { osis: string; language: string } }) {
  const [open, setOpen] = useState(false);
  const plain = f.body.replace(/<[^>]+>/g, "");
  const long = plain.length > 260;
  const kind = f.kind && f.kind !== "note" ? (NOTE_KIND[f.kind] ?? f.kind) : null;
  return (
    <div className="fn-item">
      <div className="fn-head">
        <span className="who">{f.abbrev ?? f.edition_id}</span>
        {f.anchor && <span className="fn-anchor">at “…{f.anchor.split(" ").slice(-3).join(" ")}”</span>}
      </div>
      <div className={`fn-body-wrap${long && !open ? " clamped" : ""}`}>
        {kind && <span className={`fn-kind fn-${f.kind}`}>{kind}</span>}
        <Html html={f.body} className="fn-text" />
      </div>
      <div className="fn-actions">
        {long && (
          <button className="link-btn" onClick={() => setOpen((o) => !o)}>
            {open ? "Show less" : "Show all"}
          </button>
        )}
        {translate && (
          <button
            className="link-btn"
            onClick={() =>
              openAsk(
                translate.osis,
                `Translate this ${translate.language} note from the ${f.abbrev ?? f.edition_id} on ${osisLabel(translate.osis)} into English, then explain briefly what it says about the verse:\n\n${plain}`,
              )
            }
          >
            ✦ Translate
          </button>
        )}
      </div>
    </div>
  );
}

function formatWitnesses(w: string | null): string {
  if (!w) return "";
  return w
    .split(" ")
    .map((x) => {
      const [, id, qual] = x.split(":");
      const name = (id ?? "").replace(/^GA:/, "").replace(/^HEB:/, "");
      return qual ? `${name} (${qual})` : name;
    })
    .join(" · ");
}
