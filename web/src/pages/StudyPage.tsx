import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueries } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { chapterQuery, getJson, useMeta } from "../api";
import { askOnce, useAssistantState } from "../agent/ask";
import { PRESETS, loadConfig } from "../agent/providers";
import { Answer } from "../components/Chat";
import { openAsk } from "../components/AskDrawer";
import { PassageReader } from "../components/Reader";
import { BoardDnd, Board, Grip, MiniMenu, NoteBox, PointCards, StillCard, VerseActions, usePeek, useRefLabel, type NewCard } from "../components/StudyBoard";
import { toast } from "../components/Toast";
import { useVerseSheet } from "../components/VerseSheet";
import { VerseCard, type CardVerse } from "../components/VerseCard";
import type { VerseEntities } from "../geoApi";
import { formatYear, osisLabel, verseUrl } from "../lib";
import { useNotes, type Note } from "../notes";
import { preferredTranslation, topicUrl, useTopic } from "../readingApi";
import { useSettings } from "../settings";
import { setActiveStudy, studies, useStudy, type Point, type Study } from "../studies";
import { usePassage, type PassageGuide } from "../studyApi";
import { copyText, passageUrl } from "../studyLib";
import { TEMPLATES, allQuestions, keyWords, listItems, repeatedWords, reviewQuestion, stepOf, studyText, type AiAction, type StepDef } from "../studyMethods";

const SIGNIFICANT = new Set(["meaning", "omission", "ketiv-qere"]);

/** Walking through: what the library beside a step adds goes under that step's point. */
const AddHere = createContext<(c: NewCard) => void>(() => {});

/** A Bible study: its board of points, or walked through a point at a time, with the passage or topic beside it. */
export function StudyPage() {
  const { id = "" } = useParams();
  const study = useStudy(id);
  const meta = useMeta();
  const { settings } = useSettings();
  const navigate = useNavigate();
  const refLabel = useRefLabel();
  const english = (meta.data?.editions ?? []).filter((e) => e.language === "eng").map((e) => e.id);
  const edition = settings.editions.find((e) => english.includes(e)) ?? "bsb";
  const guide = usePassage(study?.ref ?? "", edition);
  const [spot, setSpot] = useState<string | null>(null); // a word lit up in the passage
  const [asideOpen, setAsideOpen] = useState(false); // phones: the passage or topic folds away
  const verse = useVerseSheet(); // tap a verse or a word: the reader's verse panel opens over the study
  const allEditions = meta.data?.editions ?? [];
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!study) return;
    document.title = `${study.label} · Bible study | Testimonia`;
    setActiveStudy(study.id); // "Add to study" elsewhere offers this one first
  }, [study?.id, study?.label]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setSpot(null);
  }, [study?.step]);

  if (!study)
    return (
      <div className="page st-page">
        <div className="empty-state">
          This study is not here. It may have been deleted on another device. <Link to="/notes">Your studies</Link>
        </div>
      </div>
    );
  const t = TEMPLATES[study.template];
  const view = study.view ?? "board";
  const points = study.points;
  const at = Math.min(study.step, points.length); // points.length: the review
  const go = (i: number) => {
    studies.update(study.id, { step: i });
    // the page scrolls inside .page, not the window
    document.querySelector(".st-page")?.scrollTo({ top: 0, behavior: "smooth" });
  };
  const g = guide.data;
  const walking = view === "walk";
  const carrying = walking && study.template === "devotional" && points[at]?.step === "carry"; // choosing the verse to take along
  // phones: the passage shows on the first step and when choosing a verse from it; elsewhere it folds
  const asideShown = asideOpen || (walking && (at === 0 || carrying));
  const print = () => {
    document.body.classList.add("printing-study");
    window.addEventListener("afterprint", () => document.body.classList.remove("printing-study"), { once: true });
    window.print();
  };

  return (
    <div className="page st-page">
      <header className="st-head">
        <div className="st-eyebrow">
          <Link to="/notes#studies">Studies</Link>
          <span aria-hidden>·</span>
          <span>{t.name}</span>
        </div>
        <h1>{study.label}</h1>
        {study.title && <p className="st-sub">{study.title}</p>}
        <div className="st-bar">
          <div className="st-views" role="tablist" aria-label="View">
            <button role="tab" aria-selected={!walking} className={!walking ? "on" : ""} onClick={() => studies.update(study.id, { view: "board" })}>
              Board
            </button>
            <button role="tab" aria-selected={walking} className={walking ? "on" : ""} onClick={() => studies.update(study.id, { view: "walk" })}>
              Walk through
            </button>
          </div>
          <MiniMenu label="More for this study" className="st-more">
            {(close) => (
              <>
                <button
                  role="menuitem"
                  onClick={() =>
                    void copyText(studyText(study, refLabel)).then((ok) => {
                      close();
                      setCopied(ok);
                      if (ok) toast("Copied the study as text");
                      window.setTimeout(() => setCopied(false), 1600);
                    })
                  }
                >
                  {copied ? "✓ Copied" : "Copy as text"}
                </button>
                <button role="menuitem" onClick={() => (close(), download(`${study.label}.md`, studyText(study, refLabel, "markdown")))}>
                  Download (Markdown)
                </button>
                <button role="menuitem" onClick={() => (close(), print())}>
                  Print or save as PDF
                </button>
                <button
                  role="menuitem"
                  className="danger"
                  onClick={() => {
                    close();
                    if (!window.confirm(`Delete your study of ${study.label}?`)) return;
                    studies.remove(study.id);
                    navigate("/notes#studies");
                  }}
                >
                  Delete study
                </button>
              </>
            )}
          </MiniMenu>
        </div>
        {walking && (
          <ol className="st-steps" aria-label="Steps">
            {points.map((p, i) => {
              const filled = !!(p.note?.trim() || p.cards.length);
              return (
                <li key={p.id} className={`${i === at ? "on" : ""}${filled ? " done" : ""}`}>
                  <button onClick={() => go(i)} aria-current={i === at ? "step" : undefined}>
                    <span className="st-dot">{filled ? "✓" : i + 1}</span>
                    <span className="st-step-name">{p.title || "Untitled"}</span>
                  </button>
                </li>
              );
            })}
            <li className={at === points.length ? "on" : ""}>
              <button onClick={() => go(points.length)} aria-current={at === points.length ? "step" : undefined}>
                <span className="st-dot">★</span>
                <span className="st-step-name">Review</span>
              </button>
            </li>
          </ol>
        )}
      </header>

      <BoardDnd study={study.id}>
        <VerseActions.Provider value={verse}>
          <div className={`st-layout${study.ref || study.topic ? "" : " solo"}${walking ? "" : " boarding"}`}>
            {study.ref && (
              <aside className={`st-text${asideShown ? " open" : ""}`}>
                <button className="st-text-toggle" onClick={() => setAsideOpen(!asideShown)} aria-expanded={asideShown}>
                  {g?.edition.abbrev ?? "Passage"} · {study.label}
                  <span aria-hidden>{asideShown ? "▴" : "▾"}</span>
                </button>
                {carrying || !g || !allEditions.length ? (
                  <PassageText g={g} loading={guide.isLoading} error={guide.error ? String(guide.error) : null} spot={spot} carry={carrying ? study : null} />
                ) : (
                  <>
                    <p className="st-tap">Tap a verse to study it or add it to your board, or a Greek or Hebrew word for its meaning.</p>
                    <PassageReader osis={g.range.start} endOsis={g.range.end} editions={allEditions} selected={verse.selected} onSelect={verse.onSelect} onWord={verse.onWord} spot={spot} />
                  </>
                )}
              </aside>
            )}
            {study.topic && !study.ref && (
              <aside className={`st-text st-sources${asideShown ? " open" : ""}`}>
                <TopicSources study={study} open={asideShown} onToggle={() => setAsideOpen(!asideShown)} />
              </aside>
            )}

            <main className="st-main">
              {!walking ? (
                <Board study={study} />
              ) : at < points.length ? (
                <WalkStep key={points[at]!.id} study={study} point={points[at]!} index={at} total={points.length} g={g} spot={spot} onSpot={setSpot} go={go} />
              ) : (
                <Finished study={study} g={g} print={print} />
              )}
            </main>
          </div>
        </VerseActions.Provider>
      </BoardDnd>
      {verse.sheet}
      <Handout study={study} g={g} />
    </div>
  );
}

/** Save text as a file: the browser's own download. */
function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name.replace(/[\\/:*?"<>|]+/g, "-") });
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ----------------------------------------------------------------------------- beside a topic study

/** The topic's verses and early writers, to drag onto the board or add under a point. */
function TopicSources({ study, open, onToggle }: { study: Study; open: boolean; onToggle: () => void }) {
  const { settings } = useSettings();
  const ed = preferredTranslation(settings.editions);
  const topic = useTopic(study.topic ?? "", ed, null);
  const refLabel = useRefLabel();
  const verse = useContext(VerseActions);
  const [limit, setLimit] = useState(30);
  const d = topic.data;
  const early = (d?.fathers ?? []).filter((f) => f.sample?.snippet && f.sample.edition_id && f.sample.section_ord).slice(0, 8);
  return (
    <>
      <button className="st-text-toggle" onClick={onToggle} aria-expanded={open}>
        {d ? `${d.topic.name} · ${d.total} verses` : "The topic"}
        <span aria-hidden>{open ? "▴" : "▾"}</span>
      </button>
      <div className="ts-body">
        <p className="st-tap">
          Drag a verse onto a point, or use +. <Link to={topicUrl(study.topic ?? "")}>The topic page</Link>
        </p>
        {topic.isLoading && <div className="st-skel" aria-label="Loading the topic" />}
        {d?.verses.slice(0, limit).map((v) => {
          const card: NewCard = { kind: "verse", ref: v.osis };
          const label = refLabel(v.osis);
          return (
            <div key={v.osis} className="ts-row">
              <Grip src={{ card }} label={label} />
              <div className="ts-main">
                <button className="sb-ref" onClick={() => verse.onSelect(v.osis)}>
                  {label}
                </button>
                <span className="ts-text">{v.text}</span>
              </div>
              <AddUnder study={study} card={card} label={label} />
            </div>
          );
        })}
        {d && d.verses.length > limit && (
          <button className="link-btn" onClick={() => setLimit(limit + 60)}>
            Show more verses
          </button>
        )}
        {early.length > 0 && <h3 className="ts-head">Early Christian writers</h3>}
        {early.map((f) => {
          const sm = f.sample!;
          const title = `${f.name}, ${sm.work_title}${sm.cite ? ` ${sm.cite}` : ""}`;
          const card: NewCard = { kind: "quote", ref: `/library/${sm.edition_id}/${sm.section_ord}`, title, text: sm.snippet!, osis: sm.osis };
          return (
            <div key={f.id} className="ts-row">
              <Grip src={{ card }} label={f.name} />
              <div className="ts-main">
                <strong className="ts-who">
                  {f.name} <span className="muted">{formatYear(f.year)}</span>
                </strong>
                <span className="ts-text">“{sm.snippet!.length > 200 ? `${sm.snippet!.slice(0, 200)}…` : sm.snippet}”</span>
              </div>
              <AddUnder study={study} card={card} label={f.name} />
            </div>
          );
        })}
      </div>
    </>
  );
}

/** "+": choose the point to put this under. */
function AddUnder({ study, card, label }: { study: Study; card: NewCard; label: string }) {
  return (
    <MiniMenu label={`Add ${label} to a point`} icon="+" className="ts-add">
      {(close) => (
        <>
          <span className="mm-head">Add under</span>
          {study.points.map((p) => (
            <button
              key={p.id}
              role="menuitem"
              onClick={() => {
                close();
                toast(studies.addCard(study.id, p.id, card) ? `Added to ${p.title}` : `Already in ${p.title}`);
              }}
            >
              {p.title || "Untitled point"}
            </button>
          ))}
        </>
      )}
    </MiniMenu>
  );
}

// ----------------------------------------------------------------------------- the passage

function PassageText({ g, loading, error, spot, carry }: { g: PassageGuide | undefined; loading: boolean; error: string | null; spot: string | null; carry: Study | null }) {
  const { notes } = useNotes();
  if (loading) return <div className="st-skel" aria-label="Loading the passage" />;
  if (error || !g) return <p className="muted">Could not load the passage. {error}</p>;
  const starts = new Map(g.headings.map((h) => [h.osis, h.title]));
  let chapter = g.range.chapter;
  return (
    <div className="st-reading">
      {g.verses.map((v) => {
        const newCh = v.chapter !== chapter;
        chapter = v.chapter;
        const title = g.headings.length > 1 ? starts.get(v.osis) : undefined;
        const picked = carry?.carry === v.osis;
        return (
          <span key={v.vkey}>
            {title && <span className="st-pericope">{title}</span>}
            <span
              className={`st-verse${carry ? " pickable" : ""}${picked ? " picked" : ""}`}
              onClick={carry ? () => studies.update(carry.id, { carry: picked ? undefined : v.osis }) : undefined}
              role={carry ? "button" : undefined}
              aria-pressed={carry ? picked : undefined}
            >
              <sup className="st-vn">{newCh ? `${v.chapter}:${v.verse}` : v.verse}</sup>
              <Marked text={v.text ?? ""} note={notes[v.osis]} ed={g.edition.id} spot={spot} />{" "}
            </span>
          </span>
        );
      })}
    </div>
  );
}

/** A verse with the reader's highlights, and a word lit up wherever it occurs. */
function Marked({ text, note, ed, spot }: { text: string; note: Note | undefined; ed: string; spot: string | null }) {
  const cls = new Array<string>(text.length).fill("");
  if (note?.highlight) cls.fill(`hl-${note.highlight}`);
  for (const m of note?.marks ?? []) if (m.ed === ed) for (let i = m.start; i < Math.min(m.end, text.length); i++) cls[i] = `hl-${m.color}`;
  if (spot) {
    const re = new RegExp(`\\b${spot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:['’]s)?\\b`, "gi");
    for (const x of text.matchAll(re)) for (let i = x.index!; i < x.index! + x[0].length; i++) cls[i] = `${cls[i]} st-spot`.trim();
  }
  const parts: ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    let j = i + 1;
    while (j < text.length && cls[j] === cls[i]) j++;
    parts.push(cls[i] ? <mark key={i} className={`st-mark ${cls[i]}`}>{text.slice(i, j)}</mark> : text.slice(i, j));
    i = j;
  }
  return <>{parts}</>;
}

// ----------------------------------------------------------------------------- one step of the walk through

function WalkStep({ study, point, index, total, g, spot, onSpot, go }: { study: Study; point: Point; index: number; total: number; g: PassageGuide | undefined; spot: string | null; onSpot: (w: string | null) => void; go: (i: number) => void }) {
  const last = index === total - 1;
  const step = stepOf(study, point);
  const filled = !!(point.note?.trim() || point.cards.length);
  const next = () => {
    if (last && !study.finished) studies.update(study.id, { finished: new Date().toISOString() });
    go(index + 1);
  };
  const addHere = (c: NewCard) => toast(studies.addCard(study.id, point.id, c) ? `Added to ${point.title}` : `Already in ${point.title}`);
  return (
    <section className="st-card" aria-labelledby={`st-${point.id}`}>
      <div className="st-card-head">
        <span className="st-num">{index + 1}</span>
        <div>
          <h2 id={`st-${point.id}`}>{point.title || "Untitled point"}</h2>
          {step && <p className="st-lead">{step.lead}</p>}
        </div>
      </div>

      {g && step && (
        <AddHere.Provider value={addHere}>
          <Library step={step.id} g={g} study={study} spot={spot} onSpot={onSpot} />
        </AddHere.Provider>
      )}

      <label className="st-prompt" htmlFor={`st-a-${point.id}`}>
        {step?.prompt ?? "Your thoughts on this point"}
      </label>
      <NoteBox id={`st-a-${point.id}`} value={point.note ?? ""} placeholder={step?.placeholder ?? "What I think…"} onSave={(v) => studies.updatePoint(study.id, point.id, { note: v })} />

      <div className="st-gathered">
        <PointCards study={study} point={point} />
      </div>

      {step && step.ai.length > 0 && <Helpers study={study} step={step} point={point} />}

      <div className="st-nav">
        {index > 0 ? (
          <button className="btn" onClick={() => go(index - 1)}>
            ← Back
          </button>
        ) : (
          <span />
        )}
        <span className="st-nav-right">
          {!filled && (
            <button className="link-btn" onClick={() => go(index + 1)}>
              Skip
            </button>
          )}
          <button className="btn primary" onClick={next}>
            {last ? "Finish" : "Continue →"}
          </button>
        </span>
      </div>
    </section>
  );
}

// ----------------------------------------------------------------------------- the library at each step

function Library({ step, g, study, spot, onSpot }: { step: string; g: PassageGuide; study: Study; spot: string | null; onSpot: (w: string | null) => void }) {
  if (step === "read") return <Context g={g} />;
  if (step === "observe" || (step === "reflect" && g.verses.length > 3))
    return (
      <>
        <Repeated g={g} spot={spot} onSpot={onSpot} />
        {step === "observe" && <PeoplePlaces g={g} />}
      </>
    );
  if (step === "understand")
    return (
      <>
        <KeyWords g={g} />
        <OldTestament g={g} />
        <EarlyReaders g={g} />
        <Manuscripts g={g} />
      </>
    );
  if (step === "carry") return <Carry study={study} g={g} />;
  return null;
}

function Panel({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="st-lib">
      <div className="st-lib-head">
        <span>{title}</span>
        {note && <span className="st-lib-note">{note}</span>}
      </div>
      {children}
    </div>
  );
}

/** "+": put this under the step's point. */
function Plus({ card, label }: { card: NewCard; label: string }) {
  const add = useContext(AddHere);
  return (
    <button className="st-plus" onClick={() => add(card)} aria-label={`Add ${label} to this point`} title="Add to this point">
      +
    </button>
  );
}

function Context({ g }: { g: PassageGuide }) {
  const era = g.periods.find((p) => !p.parent_id)?.name;
  const period = g.periods.find((p) => p.parent_id)?.name.replace(/^The Life of Christ: /, "");
  const facts = [era && (period ? `${era}: ${period}` : era), g.chronology?.labels.length ? g.chronology.labels.join(" → ") : null].filter(Boolean);
  if (!facts.length && !g.prev && !g.next) return null;
  return (
    <Panel title="Where it sits">
      {facts.length > 0 && <p className="st-facts">{facts.join(" · ")}</p>}
      <div className="st-around">
        {g.prev && (
          <Link to={passageUrl(g.prev.ref)} title="The section before">
            <span className="muted">Before</span> {g.prev.title}
          </Link>
        )}
        {g.next && (
          <Link to={passageUrl(g.next.ref)} title="The section after">
            <span className="muted">After</span> {g.next.title}
          </Link>
        )}
      </div>
    </Panel>
  );
}

function Repeated({ g, spot, onSpot }: { g: PassageGuide; spot: string | null; onSpot: (w: string | null) => void }) {
  const words = useMemo(() => repeatedWords(g.verses), [g.verses]);
  if (!words.length) return null;
  return (
    <Panel title="Words that repeat" note="Tap one to see it in the passage">
      <div className="st-chips">
        {words.map((w) => (
          <button key={w.word} className={`st-chip${spot === w.word ? " on" : ""}`} onClick={() => onSpot(spot === w.word ? null : w.word)} aria-pressed={spot === w.word}>
            {w.label} <span className="st-count">×{w.n}</span>
          </button>
        ))}
      </div>
    </Panel>
  );
}

function PeoplePlaces({ g }: { g: PassageGuide }) {
  const verses = g.verses.slice(0, 60);
  const add = useContext(AddHere);
  const results = useQueries({
    queries: verses.map((v) => ({ queryKey: ["verse-entities", v.osis], queryFn: () => getJson<VerseEntities>(`/api/verse/${v.osis}/entities`), staleTime: Infinity })),
  });
  const people = new Map<string, { name: string; n: number }>();
  const places = new Map<string, { name: string; lat: number | null }>();
  for (const r of results) {
    for (const p of r.data?.people ?? []) people.set(p.id, { name: p.name, n: (people.get(p.id)?.n ?? 0) + 1 });
    for (const p of r.data?.places ?? []) places.set(p.id, { name: p.name, lat: p.lat });
  }
  if (!people.size && !places.size) return null;
  const located = [...places.entries()].filter(([, p]) => p.lat !== null).map(([id]) => id);
  return (
    <Panel title="Who and where" note={located.length ? <Link to={`/atlas?show=${located.map(encodeURIComponent).join(",")}`}>Show on the map</Link> : undefined}>
      <div className="st-chips">
        {[...people.entries()]
          .sort((a, b) => b[1].n - a[1].n)
          .map(([id, p]) => (
            <span key={id} className="st-chip-wrap">
              <Link className="st-chip person" to={`/person/${encodeURIComponent(id)}`}>
                {p.name}
              </Link>
              <button className="st-chip-add" onClick={() => add({ kind: "person", ref: id, title: p.name })} aria-label={`Add ${p.name} to this point`}>
                +
              </button>
            </span>
          ))}
        {[...places.entries()].map(([id, p]) => (
          <span key={id} className="st-chip-wrap">
            <Link className="st-chip place" to={`/place/${encodeURIComponent(id)}`}>
              {p.name}
            </Link>
            <button className="st-chip-add" onClick={() => add({ kind: "place", ref: id, title: p.name })} aria-label={`Add ${p.name} to this point`}>
              +
            </button>
          </span>
        ))}
      </div>
    </Panel>
  );
}

function KeyWords({ g }: { g: PassageGuide }) {
  const verse = useContext(VerseActions);
  const ed = g.range.testament === "NT" ? "tagnt" : "tahot";
  const chapters = [...new Set(g.verses.map((v) => v.chapter))].slice(0, 4);
  const results = useQueries({ queries: chapters.map((c) => chapterQuery(g.range.book, c, [ed])) });
  const inRange = new Set(g.verses.map((v) => v.osis));
  const words = useMemo(
    () =>
      keyWords(
        results.flatMap((r) => (r.data?.verses ?? []).filter((v) => inRange.has(v.osis)).map((v) => ({ osis: v.osis, words: v.words[ed] ?? [] }))),
      ),
    [results.map((r) => r.dataUpdatedAt).join()], // eslint-disable-line react-hooks/exhaustive-deps
  );
  if (!words.length) return null;
  return (
    <Panel title={`Key words in the ${ed === "tagnt" ? "Greek" : "Hebrew"}`} note="Tap for a word study">
      <div className="st-words">
        {words.map((w) => (
          <span key={w.id} className="st-word-wrap">
            <button className="st-word" onClick={() => verse.onWord(w.id, w.first)}>
              <span className={`st-orig ${ed === "tagnt" ? "grc" : "hbo"}`}>{w.lemma}</span>
              <span className="st-gloss">{w.gloss}</span>
              <span className="st-count">×{w.n}</span>
            </button>
            <Plus card={{ kind: "word", ref: w.id, title: w.lemma, text: w.gloss ?? undefined, osis: w.first }} label={w.lemma} />
          </span>
        ))}
      </div>
    </Panel>
  );
}

function OldTestament({ g }: { g: PassageGuide }) {
  const books = useMeta().data?.books ?? [];
  const quotes = g.quotations.filter((q) => q.direction === "quotes").slice(0, 3);
  if (!quotes.length) return null;
  return (
    <Panel title="The Old Testament here">
      {quotes.map((q, i) => (
        <p key={i} className="st-row st-row-add">
          <span>
            <span className="muted">v. {q.here.split(".")[2]} quotes </span>
            <Link to={verseUrl(q.other)}>{osisLabel(q.other, books)}</Link>
            {q.text && <span className="st-quote"> “{q.text.length > 140 ? `${q.text.slice(0, 140)}…` : q.text}”</span>}
          </span>
          <Plus card={{ kind: "verse", ref: q.other }} label={osisLabel(q.other, books)} />
        </p>
      ))}
    </Panel>
  );
}

function EarlyReaders({ g }: { g: PassageGuide }) {
  const early = g.fathers.filter((f) => f.pre_nicene).sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999)).slice(0, 3);
  if (!early.length) return null;
  return (
    <Panel title="Early Christian readers" note={<Link to={passageUrl(g.range.ref)}>All {g.fathers.length}</Link>}>
      {early.map((w) => {
        const x = w.works.find((k) => k.snippet) ?? w.works[0];
        const title = `${w.name}, ${x?.work_title ?? ""}${x?.cite ? ` ${x.cite}` : ""}`;
        return (
          <div key={w.id} className="st-father">
            <div className="st-father-head">
              <strong>{w.name}</strong>
              <span className="muted">{formatYear(w.year)}</span>
              {x?.snippet && (
                <Plus card={{ kind: "quote", ref: x.edition_id && x.section_ord ? `/library/${x.edition_id}/${x.section_ord}` : undefined, title, text: x.snippet, osis: g.range.start }} label={w.name} />
              )}
            </div>
            {x?.snippet && (
              <p className="st-quote">
                “{x.snippet.length > 220 ? `${x.snippet.slice(0, 220)}…` : x.snippet}”{" "}
                {x.edition_id && x.section_ord ? (
                  <Link to={`/library/${encodeURIComponent(x.edition_id)}/${x.section_ord}`} className="st-cite">
                    {x.work_title}
                    {x.cite ? ` ${x.cite}` : ""}
                  </Link>
                ) : (
                  <span className="st-cite">{x.work_title}</span>
                )}
              </p>
            )}
          </div>
        );
      })}
    </Panel>
  );
}

function Manuscripts({ g }: { g: PassageGuide }) {
  const verses = [...new Set(g.variants.filter((v) => SIGNIFICANT.has(v.significance)).map((v) => Number(v.osis.split(".")[2])))].sort((a, b) => a - b);
  if (!verses.length) return null;
  return (
    <Panel title="Where the manuscripts differ" note={<Link to={passageUrl(g.range.ref)}>See them</Link>}>
      <p className="st-row">
        The old copies differ in wording that affects the meaning in {verses.length === 1 ? `v. ${verses[0]}` : `${verses.length} verses (vv. ${verses.join(", ")})`}.
      </p>
    </Panel>
  );
}

function Carry({ study, g }: { study: Study; g: PassageGuide }) {
  const books = useMeta().data?.books ?? [];
  const { set, get } = useNotes();
  const [card, setCard] = useState<CardVerse | null>(null);
  const v = g.verses.find((x) => x.osis === study.carry);
  if (!v)
    return (
      <div className="st-lib st-carry-empty">
        <span aria-hidden>☝</span> Tap a verse in the passage to choose it.
      </div>
    );
  const label = osisLabel(v.osis, books);
  const lit = !!get(v.osis)?.highlight;
  return (
    <div className="st-carry">
      <blockquote>“{v.text}”</blockquote>
      <div className="st-carry-ref">{label}</div>
      <div className="st-carry-actions">
        <button className="btn" onClick={() => set(v.osis, { highlight: lit ? null : "gold" })}>
          {lit ? "✓ Highlighted" : "Highlight it"}
        </button>
        <button className="btn" onClick={() => setCard({ text: v.text ?? "", label, edition: g.edition.abbrev ?? g.edition.id, url: `https://testimonia.web.app/v/${encodeURIComponent(v.osis)}` })}>
          Make an image
        </button>
      </div>
      {card && <VerseCard verse={card} onClose={() => setCard(null)} />}
    </div>
  );
}

// ----------------------------------------------------------------------------- the assistant

function Helpers({ study, step, point }: { study: Study; step: StepDef; point: Point }) {
  const [active, setActive] = useState<AiAction | null>(null);
  const [typed, setTyped] = useState("");
  const [asking, setAsking] = useState<{ action: AiAction; question: string } | null>(null);
  return (
    <div className="st-ai">
      <div className="st-ai-row">
        <span className="st-ai-label">
          <Spark /> Ask the assistant
        </span>
        {step.ai.map((a) => (
          <button
            key={a.id}
            className={`st-ai-btn${active?.id === a.id ? " on" : ""}`}
            onClick={() => {
              if (a.input) {
                setActive(active?.id === a.id ? null : a);
                return;
              }
              setActive(a);
              setAsking({ action: a, question: a.ask(study) });
            }}
          >
            {a.label}
          </button>
        ))}
      </div>
      {active?.input && !asking && (
        <form
          className="st-ai-input"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed.trim()) setAsking({ action: active, question: active.ask(study, typed.trim()) });
          }}
        >
          <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={active.input} />
          <button className="btn primary" disabled={!typed.trim()}>
            Ask
          </button>
        </form>
      )}
      {asking && (
        <AiAnswer
          key={asking.question}
          study={study}
          point={point}
          question={asking.question}
          questions={!!asking.action.questions}
          onKeep={(text) => studies.addCard(study.id, point.id, { kind: "note", text, by: "assistant" })}
          onClose={() => {
            setAsking(null);
            setActive(null);
            setTyped("");
          }}
        />
      )}
    </div>
  );
}

const keyRejected = (error: string) => /\b(401|403)\b|invalid.{0,20}key|api key.{0,20}invalid|authenticat|unauthori[sz]ed|incorrect api key/i.test(error);
function providerLabel() {
  const c = loadConfig();
  return PRESETS.find((p) => p.id === c.preset)?.label.replace(/\s*\(.*\)$/, "") ?? "Your AI provider";
}

function AiAnswer({ study, point, question, questions, onKeep, onClose }: { study: Study; point: Point; question: string; questions: boolean; onKeep: (t: string) => void; onClose: () => void }) {
  const books = useMeta().data?.books ?? [];
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [kept, setKept] = useState(false);
  const state = useAssistantState();
  const ready = state === "ready";
  const peek = usePeek();
  useEffect(() => {
    if (!ready) return; // runs by itself once the assistant is set up, here or in another tab
    const ctrl = new AbortController();
    void askOnce(question, `a Bible study of ${study.label}${study.title ? ` (${study.title})` : ""}`, setText, ctrl.signal).then((err) => {
      if (!ctrl.signal.aborted) {
        setError(err);
        setBusy(false);
      }
    });
    return () => ctrl.abort();
  }, [question, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!ready)
    return (
      <div className="st-ai-card">
        {state === "no-key" ? (
          <p>
            Your assistant is set up, but this browser doesn't have your key right now. Keys are kept only until the browser closes, unless you tick “Remember the key on this
            device” in Ask.
          </p>
        ) : (
          <p>
            The assistant answers with your own AI account (Claude, ChatGPT, Gemini and others, or a model on your computer). Set it up once and it works everywhere in
            Testimonia.
          </p>
        )}
        <div className="st-ai-actions">
          <button className="btn primary" onClick={() => openAsk(study.label)}>
            {state === "no-key" ? "Add your key" : "Set up the assistant"}
          </button>
          <button className="link-btn" onClick={onClose}>
            Not now
          </button>
        </div>
      </div>
    );

  const items = questions && !busy ? listItems(text) : [];
  return (
    <div className="st-ai-card" aria-busy={busy}>
      {!text && busy && (
        <div className="st-ai-wait">
          <span className="st-pulse" /> Reading the passage…
        </div>
      )}
      {text && <div onClick={peek.onClick}>{items.length ? <QuestionPicker study={study} point={point} items={items} /> : <Answer text={text} books={books} />}</div>}
      {peek.node}
      {error &&
        (keyRejected(error) ? (
          <div className="st-ai-error">
            <p>{providerLabel()} didn't accept your key. It may have been mistyped, revoked, or made for a different provider.</p>
            <button className="btn" onClick={() => openAsk(study.label)}>
              Check your key
            </button>
          </div>
        ) : (
          <p className="st-ai-error">{error}</p>
        ))}
      {!busy && (
        <div className="st-ai-actions">
          {!items.length && text && (
            <button
              className="btn"
              onClick={() => {
                onKeep(text);
                setKept(true);
              }}
              disabled={kept}
            >
              {kept ? "✓ Kept in your study" : "Keep in my study"}
            </button>
          )}
          <button className="link-btn" onClick={() => openAsk(study.label)}>
            Ask a follow-up
          </button>
          <button className="link-btn" onClick={onClose}>
            Close
          </button>
        </div>
      )}
    </div>
  );
}

/** The assistant's questions, each added to the point (as a question card) or taken off again. */
function QuestionPicker({ study, point, items }: { study: Study; point: Point; items: string[] }) {
  return (
    <ul className="st-qpick">
      {items.map((q) => {
        const card = point.cards.find((c) => c.kind === "question" && c.text === q);
        return (
          <li key={q}>
            <span>{q}</span>
            <button
              className={`st-add${card ? " on" : ""}`}
              onClick={() => (card ? studies.removeCard(study.id, point.id, card.id) : studies.addCard(study.id, point.id, { kind: "question", text: q }))}
              aria-label={card ? "Remove from your questions" : "Add to your questions"}
            >
              {card ? "✓" : "+"}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Spark() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden fill="currentColor">
      <path d="M12 2l1.9 6.1L20 10l-6.1 1.9L12 18l-1.9-6.1L4 10l6.1-1.9z" />
    </svg>
  );
}

// ----------------------------------------------------------------------------- the end: review, handout

function Finished({ study, g, print }: { study: Study; g: PassageGuide | undefined; print: () => void }) {
  const books = useMeta().data?.books ?? [];
  const refLabel = useRefLabel();
  const [review, setReview] = useState(false);
  const written = study.points.filter((p) => p.note?.trim() || p.cards.length);
  const questions = allQuestions(study);
  const last = study.points[study.points.length - 1];

  return (
    <section className="st-card st-done">
      <div className="st-done-head">
        <span className="st-badge" aria-hidden>
          ✓
        </span>
        <div>
          <h2>{study.finished ? "Study complete" : "Your study so far"}</h2>
          <p className="st-lead">
            {written.length ? `${written.length} of ${study.points.length} points with something in them` : "Nothing written yet"}
            {questions.length ? ` · ${questions.length} question${questions.length === 1 ? "" : "s"} for a group` : ""}
          </p>
        </div>
      </div>

      {written.length > 0 && last && (
        <div className="st-ai st-review">
          {!review ? (
            <button className="st-ai-btn big" onClick={() => setReview(true)}>
              <Spark /> Look over my study with the assistant
            </button>
          ) : (
            <AiAnswer
              study={study}
              point={last}
              question={reviewQuestion(study, refLabel)}
              questions={false}
              onKeep={(t) => studies.addCard(study.id, last.id, { kind: "note", text: t, by: "assistant" })}
              onClose={() => setReview(false)}
            />
          )}
        </div>
      )}

      <div className="st-summary">
        {study.points.map((p) => {
          const carry = p.step === "carry" && study.carry;
          if (!p.note?.trim() && !p.cards.length && !carry) return null;
          return (
            <div key={p.id} className="st-sum">
              <h3>{p.title}</h3>
              {carry && (
                <p className="st-sum-verse">
                  <Link to={verseUrl(study.carry!)}>{osisLabel(study.carry!, books)}</Link> {g?.verses.find((v) => v.osis === study.carry)?.text}
                </p>
              )}
              {p.note?.trim() && <p className="st-sum-a">{p.note}</p>}
              {p.cards.length > 0 && (
                <div className="st-sum-cards">
                  {p.cards.map((c) => (
                    <StillCard key={c.id} study={study} point={p} card={c} />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="st-nav">
        <span className="st-nav-left">
          <button className="btn" onClick={print}>
            Print
          </button>
        </span>
        <span className="st-nav-right">
          <button className="btn" onClick={() => studies.update(study.id, { view: "board" })}>
            Open the board
          </button>
          {study.ref && (
            <Link className="btn primary" to={verseUrl(g?.range.start ?? study.ref.split("-")[0]!)}>
              Back to reading
            </Link>
          )}
        </span>
      </div>
    </section>
  );
}

/** Printed: the passage, the questions with room to write, and (for the leader) the notes. Hidden on screen. */
function Handout({ study, g }: { study: Study; g: PassageGuide | undefined }) {
  const refLabel = useRefLabel();
  const questions = allQuestions(study);
  const noted = study.points.filter((p) => p.note?.trim() || p.cards.some((c) => c.kind !== "question"));
  return (
    <div className="st-print" aria-hidden>
      <h1>{study.label}</h1>
      {study.title && <p className="st-print-sub">{study.title}</p>}
      {g && (
        <>
          <p className="st-print-text">
            {g.verses.map((v) => (
              <span key={v.vkey}>
                <sup>{v.verse}</sup>
                {v.text}{" "}
              </span>
            ))}
          </p>
          <p className="st-print-ed">{g.edition.abbrev ?? g.edition.id}</p>
        </>
      )}
      {questions.length > 0 && (
        <>
          <h2>Questions</h2>
          <ol>
            {questions.map((q) => (
              <li key={q}>
                {q}
                <div className="st-print-lines" />
              </li>
            ))}
          </ol>
        </>
      )}
      {noted.length > 0 && (
        <>
          <h2>My notes</h2>
          {noted.map((p) => (
            <div key={p.id}>
              <h3>{p.title}</h3>
              {p.note?.trim() && <p>{p.note}</p>}
              <ul>
                {p.cards
                  .filter((c) => c.kind !== "question")
                  .map((c) => (
                    <li key={c.id}>{c.kind === "verse" && c.ref ? refLabel(c.ref) : c.kind === "quote" ? `“${c.text}” (${c.title ?? ""})` : c.kind === "note" ? c.text : c.title ?? c.ref}</li>
                  ))}
              </ul>
            </div>
          ))}
        </>
      )}
      <p className="st-print-foot">Testimonia · testimonia.web.app</p>
    </div>
  );
}
