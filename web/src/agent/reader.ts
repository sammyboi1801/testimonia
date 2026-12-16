// What the reader keeps in this browser that the assistant may read: their Bible studies (with what they wrote at
// each step) and their reading plan progress. It travels with each question, like the notes.

import { isoDate } from "../readingApi";
import { studies, type Study } from "../studies";
import { TEMPLATES, cardLine, stepOf } from "../studyMethods";

export interface ReaderState {
  studies: StudyBrief[];
  plans: Record<string, { start: string | null; done: number[] }>;
  today: string;
  jewish: boolean; // Jewish readers (Sefaria) turned on in Settings: the assistant may use them too
}

/** Whether the reader has turned on Jewish readers (read from the saved settings, outside React). */
export function jewishOn(): boolean {
  try {
    return !!(JSON.parse(localStorage.getItem("testimonia.settings.v1") ?? "{}") as { sources?: { jewish?: boolean } }).sources?.jewish;
  } catch {
    return false;
  }
}

interface StudyBrief {
  id: string;
  label: string;
  title?: string;
  method: string;
  at: string;
  finished: boolean;
  updated: string;
  steps: { id: string; title: string; prompt: string; answer: string; help: string }[];
  questions: string[];
}

/** A study for the assistant: its points ("steps", by id) with what the reader wrote and gathered under each. */
function brief(s: Study): StudyBrief {
  return {
    id: s.id,
    label: s.label,
    title: s.title,
    method: TEMPLATES[s.template].name,
    at: s.view === "walk" ? (s.points[s.step]?.title ?? "Review") : "the board",
    finished: !!s.finished,
    updated: s.updated,
    steps: s.points.map((p) => {
      const mine = p.cards.filter((c) => c.by !== "assistant" && c.kind !== "question");
      const gathered = mine.map((c) => `- ${c.kind}: ${cardLine(c, (ref) => ref) /* OSIS ids: what the assistant's tools take */.slice(0, 400)}`).join("\n");
      return {
        id: p.id,
        title: p.title,
        prompt: stepOf(s, p)?.prompt ?? "",
        answer: [p.note?.trim(), gathered && `Gathered here:\n${gathered}`].filter(Boolean).join("\n\n"),
        help: p.cards
          .filter((c) => c.by === "assistant")
          .map((c) => c.text ?? "")
          .join("\n\n")
          .slice(0, 3000),
      };
    }),
    questions: s.points.flatMap((p) => p.cards.filter((c) => c.kind === "question" && c.text).map((c) => c.text!)),
  };
}

export function readerState(): ReaderState {
  let plans: ReaderState["plans"] = {};
  try {
    plans = JSON.parse(localStorage.getItem("testimonia.plans") ?? "{}") as ReaderState["plans"];
  } catch {
    /* none */
  }
  // the 40 most recent studies are plenty, and keep the request small
  const all = Object.values(studies.all()).sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 40);
  return { studies: all.map(brief), plans, today: isoDate(new Date()), jewish: jewishOn() };
}

/** A change the assistant made to a study, applied here (studies live in this browser). */
export function applyStudyChange(e: { id: string; questions?: string[]; step?: string; help?: string }): string | null {
  const s = studies.get(e.id);
  if (!s?.points.length) return null;
  // the point named, else the one with that guided step, else the one being walked through, else the last
  const point = s.points.find((p) => p.id === e.step) ?? s.points.find((p) => p.step === e.step) ?? s.points[Math.min(s.step, s.points.length - 1)]!;
  if (e.questions?.length) {
    const have = new Set(point.cards.filter((c) => c.kind === "question").map((c) => c.text));
    const fresh = e.questions.filter((q) => !have.has(q));
    for (const q of fresh) studies.addCard(s.id, point.id, { kind: "question", text: q });
    return `added ${fresh.length} questions to ${s.label} (${point.title})`;
  }
  if (e.help) {
    studies.addCard(s.id, point.id, { kind: "note", text: e.help, by: "assistant" });
    return `kept it under ${point.title} in ${s.label}`;
  }
  return null;
}
