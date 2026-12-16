import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getJson } from "../api";
import { useBackClose } from "../backClose";
import { preferredTranslation, useTopics, type TopicDetail, type TopicSummary } from "../readingApi";
import { useSettings } from "../settings";
import { cardCount, sortedStudies, studies, useStudies, type Study, type Template } from "../studies";
import { usePassage } from "../studyApi";
import { TEMPLATES, newPoints } from "../studyMethods";
import { earlyOnVerses, plant, seedTopic } from "../studySeed";
import type { VerseGuide } from "../types";

type From = "passage" | "topic" | "question";

/**
 * Start a Bible study from a passage ("John 3", "Ps 23", "Rom 8:28-39"; a single verse opens its section), a topic
 * from the topical index ("Adoption"), or a question of the reader's own; then how to study it.
 */
export function StudyStart({ passage: given, onClose }: { passage?: string; onClose: () => void }) {
  useBackClose(true, onClose);
  const navigate = useNavigate();
  const { settings } = useSettings();
  const [from, setFrom] = useState<From>("passage");
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState(given ?? "");
  const [template, setTemplate] = useState<Template>("deep");
  const [topic, setTopic] = useState<TopicSummary | null>(null);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // what is typed is looked up a moment after typing stops
  useEffect(() => {
    if (given || from !== "passage") return;
    const t = window.setTimeout(() => setQuery(typed.trim()), 450);
    return () => window.clearTimeout(t);
  }, [typed, given, from]);
  const guide = usePassage(from === "passage" ? query : "", settings.editions[0] ?? "bsb");
  const g = from === "passage" && query ? guide.data : undefined;
  const title = g?.headings[0]?.title;
  const all = useStudies();
  const open = sortedStudies(all).find((s) => (g && s.ref === g.range.ref) || (topic && s.topic === topic.id));

  const go = (s: Study) => {
    onClose();
    navigate(`/study/${s.id}`);
  };
  const start = async () => {
    if (from === "passage" && g) {
      go(studies.create({ template, label: g.range.label, title, ref: g.range.ref, points: newPoints(template), view: template === "devotional" ? "walk" : "board" }));
    } else if (from === "topic" && topic) {
      setBusy(true);
      setFailed(false);
      let points = newPoints("topical");
      try {
        const t = await getJson<TopicDetail>(`/api/topic/${encodeURIComponent(topic.id)}`, { edition: preferredTranslation(settings.editions) });
        // the early church on the key verses themselves (each writer's first word on any of the topic's verses is the fallback)
        const key = (seedTopic(t)["Key passages"] ?? []).slice(0, 3).map((c) => c.ref!);
        const guides = await Promise.all(key.map((o) => getJson<VerseGuide>(`/api/verse/${o}`).catch(() => null)));
        const early = earlyOnVerses(guides.flatMap((g, i) => (g?.fathers ?? []).map((f) => ({ ...f, osis: key[i]! }))));
        points = plant(points, seedTopic(t, early));
      } catch {
        setFailed(true); // the study starts empty; the topic's page is still a card in it
        points = plant(points, { "What it means": [{ kind: "topic", ref: topic.id, title: topic.name }] });
      }
      setBusy(false);
      go(studies.create({ template: "topical", label: topic.name, topic: topic.id, points, view: "board" }));
    } else if (from === "question" && question.trim()) {
      go(studies.create({ template: "question", label: question.trim(), points: newPoints("question"), view: "board" }));
    }
  };
  const ready = (from === "passage" && !!g) || (from === "topic" && !!topic) || (from === "question" && !!question.trim());

  return (
    <div className="ss-layer" onClick={onClose}>
      <div className="ss-sheet" role="dialog" aria-label="Start a Bible study" onClick={(e) => e.stopPropagation()}>
        <div className="ss-head">
          <h2>Start a Bible study</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        {!given && (
          <div className="ss-from" role="tablist" aria-label="Start from">
            {(
              [
                ["passage", "A passage"],
                ["topic", "A topic"],
                ["question", "A question"],
              ] as [From, string][]
            ).map(([id, label]) => (
              <button key={id} role="tab" aria-selected={from === id} className={from === id ? "on" : ""} onClick={() => setFrom(id)}>
                {label}
              </button>
            ))}
          </div>
        )}

        {from === "passage" && (
          <>
            {!given && (
              <label className="ss-field">
                <span>Passage</span>
                <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="John 3, Psalm 23, Romans 8:28-39" />
              </label>
            )}
            <div className="ss-passage" aria-live="polite">
              {g ? (
                <>
                  <strong>{g.range.label}</strong>
                  {title && <span>{title}</span>}
                  <span className="muted">{g.verses.length} verses</span>
                </>
              ) : query && guide.isLoading ? (
                <span className="muted">Finding it…</span>
              ) : query && guide.error ? (
                <span className="muted">Not a passage we know. Try “John 3” or “Psalm 23”.</span>
              ) : (
                <span className="muted">Type a chapter or a few verses.</span>
              )}
            </div>
            <div className="ss-methods" role="radiogroup" aria-label="How to study it">
              {(["devotional", "deep", "board"] as Template[]).map((id) => {
                const m = TEMPLATES[id];
                return (
                  <button key={id} role="radio" aria-checked={template === id} className={`ss-method${template === id ? " on" : ""}`} onClick={() => setTemplate(id)}>
                    <span className="ss-m-top">
                      <strong>{m.name}</strong>
                      {m.time && <span className="ss-time">{m.time}</span>}
                    </span>
                    <span className="ss-blurb">{m.blurb}</span>
                    <span className="ss-flow">{m.points.map((s) => s.title).join(" → ")}</span>
                  </button>
                );
              })}
            </div>
          </>
        )}

        {from === "topic" && <TopicPick picked={topic} onPick={setTopic} />}
        {from === "topic" && <p className="ss-note">{TEMPLATES.topical.blurb}</p>}

        {from === "question" && (
          <>
            <label className="ss-field">
              <span>Your question</span>
              <textarea autoFocus rows={2} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="What does it mean to be adopted by God?" />
            </label>
            <p className="ss-note">
              {TEMPLATES.question.blurb} You start with {TEMPLATES.question.points.map((p) => p.title.toLowerCase()).join(", ")}.
            </p>
          </>
        )}

        {failed && <p className="ss-note">The topic's verses could not be gathered just now. The study starts empty.</p>}
        <div className="ss-actions">
          {open && (
            <Link className="link-btn" to={`/study/${open.id}`} onClick={onClose}>
              Continue the one you started
            </Link>
          )}
          <button className="btn primary" onClick={() => void start()} disabled={!ready || busy}>
            {busy ? "Gathering…" : "Start"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Topics from the topical index, as the reader types: names that start with it first. */
function TopicPick({ picked, onPick }: { picked: TopicSummary | null; onPick: (t: TopicSummary | null) => void }) {
  const [typed, setTyped] = useState("");
  const topics = useTopics();
  const matches = useMemo(() => {
    const q = typed.trim().toLowerCase();
    if (q.length < 2) return [];
    const list = (topics.data?.topics ?? []).filter((t) => t.verses > 0 && t.name.toLowerCase().includes(q));
    return list.sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)) || b.verses - a.verses).slice(0, 7);
  }, [typed, topics.data]);
  return (
    <>
      <label className="ss-field">
        <span>Topic</span>
        <input
          autoFocus
          value={picked ? picked.name : typed}
          onChange={(e) => {
            onPick(null);
            setTyped(e.target.value);
          }}
          placeholder="Adoption, grace, the Holy Spirit, prayer…"
        />
      </label>
      {!picked && (
        <div className="ss-topics" aria-live="polite">
          {topics.isLoading && typed.trim().length >= 2 && <span className="muted">Looking…</span>}
          {matches.map((t) => (
            <button key={t.id} className="ss-topic" onClick={() => onPick(t)}>
              <strong>{t.name}</strong>
              <span className="muted">{t.verses} verses</span>
            </button>
          ))}
          {!topics.isLoading && typed.trim().length >= 2 && !matches.length && <span className="muted">No topic by that name. Try a broader word, or start from a question.</span>}
        </div>
      )}
    </>
  );
}

/** "Point 2 of 4 · Observe" while walking a guided study through, else what the board holds. */
export function studyProgress(s: Study): { text: string; value: number } {
  const filled = s.points.filter((p) => p.note?.trim() || p.cards.length).length;
  const value = s.points.length ? filled / s.points.length : 0;
  if (s.finished) return { text: "Complete", value: 1 };
  if (s.view === "walk" && s.points.length) {
    const at = Math.min(s.step, s.points.length - 1);
    return { text: `Step ${at + 1} of ${s.points.length} · ${s.points[at]!.title}`, value };
  }
  const n = cardCount(s);
  return { text: `${n} item${n === 1 ? "" : "s"} in ${s.points.length} point${s.points.length === 1 ? "" : "s"}`, value };
}

/** The studies on the Notes page: each one to continue, and a button for a new one. */
export function StudyList() {
  const list = sortedStudies(useStudies());
  const [starting, setStarting] = useState(false);
  return (
    <section className="ss-list" id="studies">
      <div className="ss-list-head">
        <h2>Bible studies</h2>
        <button className="btn primary" onClick={() => setStarting(true)}>
          + New study
        </button>
      </div>
      {list.length === 0 ? (
        <button className="ss-empty" onClick={() => setStarting(true)}>
          <strong>Study a passage, a topic or a question</strong>
          <span>Gather verses, Greek and Hebrew words and the early church under your own points, with the assistant beside you. Or follow a 10-minute devotional.</span>
        </button>
      ) : (
        <div className="ss-cards">
          {list.map((s) => {
            const p = studyProgress(s);
            return (
              <Link key={s.id} className={`ss-card${s.finished ? " done" : ""}`} to={`/study/${s.id}`}>
                <span className="ss-kind">{TEMPLATES[s.template].name}</span>
                <strong>{s.label}</strong>
                {s.title && <span className="ss-title">{s.title}</span>}
                <span className="ss-prog">
                  <span className="ss-bar">
                    <i style={{ width: `${Math.round(p.value * 100)}%` }} />
                  </span>
                  {p.text}
                </span>
              </Link>
            );
          })}
        </div>
      )}
      {starting && <StudyStart onClose={() => setStarting(false)} />}
    </section>
  );
}
