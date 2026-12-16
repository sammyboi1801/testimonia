import { useSyncExternalStore } from "react";
import { onRemoteChange } from "./sync";

/**
 * Bible studies: a board of points, each holding the reader's thoughts and cards (verses, words, quotations from the
 * early church, people, places, topics, notes and questions). A study starts from a passage, a topic or a question;
 * a guided one (devotional, in depth) can also be walked through a point at a time. Kept in this browser like the
 * notes, and synced with the account when signed in.
 */
export type Template = "devotional" | "deep" | "topical" | "question" | "board";
export type Method = "devotional" | "deep"; // the guided templates (studies made before boards were these)

export type CardKind = "verse" | "word" | "quote" | "note" | "question" | "person" | "place" | "topic";

export interface Card {
  id: string;
  kind: CardKind;
  /** verse: 'Rom.8.15' or 'Rom.8.15-Rom.8.17'; word: 'G5206'; quote: '/library/{edition}/{section}'; person, place, topic: its id */
  ref?: string;
  title?: string; // quote: who and where ('Irenaeus, Against Heresies 3.19'); word: the lemma; person, place, topic: the name
  text?: string; // note, question: what was written; quote: the words; word: its meaning
  osis?: string; // quote, word: the verse it was found at
  by?: "assistant"; // kept from the assistant
  added: string;
}

export interface Point {
  id: string;
  title: string;
  step?: string; // a guided template's step ('read', 'observe'…): its prompt, its helps and the library beside it
  note?: string; // the reader's own thoughts on the point
  cards: Card[];
}

export interface Study {
  id: string;
  template: Template;
  label: string; // 'John 3:1–21', 'Adoption', or the question
  title?: string; // the section's heading, 'Jesus and Nicodemus'
  ref?: string; // a passage study: 'John.3.1-John.3.21'
  topic?: string; // a topic study: 'btb:ADOPTION'
  points: Point[];
  view?: "board" | "walk";
  step: number; // walking through: the point the reader is at (points.length: the review)
  carry?: string; // a devotional: the verse to carry today (osis)
  finished?: string; // ISO, when the walk through was finished
  created: string;
  updated: string;
}

/** A study as saved before boards: answers and kept help by step. */
interface OldStudy {
  id: string;
  ref: string;
  label: string;
  title?: string;
  method: Method;
  step: number;
  answers?: Record<string, string>;
  help?: Record<string, string>;
  questions?: string[];
  carry?: string;
  finished?: string;
  created: string;
  updated: string;
}

const OLD_STEPS: Record<Method, [string, string][]> = {
  devotional: [
    ["read", "Read"],
    ["reflect", "Reflect"],
    ["pray", "Pray"],
    ["carry", "Take it with you"],
  ],
  deep: [
    ["read", "Read"],
    ["observe", "Observe"],
    ["understand", "Understand"],
    ["apply", "Apply"],
  ],
};

/** A change to a board, as the assistant makes them (checked by the server first). Points are named by id, or by
 *  title (one added in the same changes has no id yet); `before` is a card id, or for points a point. */
export type Arrangement =
  | { op: "move_card"; card: string; to: string; before?: string }
  | { op: "add_card"; to: string; kind: "verse" | "note" | "question"; ref?: string; text?: string; before?: string }
  | { op: "remove_card"; card: string }
  | { op: "add_point"; title: string; before?: string }
  | { op: "rename_point"; point: string; title: string }
  | { op: "move_point"; point: string; before?: string }
  | { op: "remove_point"; point: string };

const ARRANGED: Record<Arrangement["op"], [string, string]> = {
  move_card: ["moved a card", "moved {n} cards"],
  add_card: ["added a card", "added {n} cards"],
  remove_card: ["removed a card", "removed {n} cards"],
  add_point: ["added a point", "added {n} points"],
  rename_point: ["renamed a point", "renamed {n} points"],
  move_point: ["moved a point", "moved {n} points"],
  remove_point: ["removed a point", "removed {n} points"],
};

/** The board after these changes, applied in order (one that no longer fits, as another device changed the study
 *  meanwhile, is skipped), and what was done in words. */
export function arrange(s: Study, ops: Arrangement[], now = new Date().toISOString()): { study: Study; done: string } {
  const points = s.points.map((p) => ({ ...p, cards: [...p.cards] }));
  const point = (name?: string) => {
    const key = name?.trim().toLowerCase();
    return points.find((p) => p.id === name) ?? points.find((p) => p.title.toLowerCase() === key);
  };
  const at = (list: { id: string }[], before?: string) => {
    const i = before ? list.findIndex((x) => x.id === before) : -1;
    return i < 0 ? list.length : i;
  };
  const count = new Map<Arrangement["op"], number>();
  for (const o of ops) {
    let ok = false;
    if (o.op === "move_card" || o.op === "remove_card") {
      const src = points.find((p) => p.cards.some((c) => c.id === o.card));
      const dst = o.op === "move_card" ? point(o.to) : undefined;
      const before = o.op === "move_card" ? o.before : undefined;
      if (src && (o.op === "remove_card" || dst)) {
        const card = src.cards.find((c) => c.id === o.card)!;
        src.cards = src.cards.filter((c) => c.id !== o.card);
        if (dst) dst.cards.splice(at(dst.cards, before), 0, card);
        ok = true;
      }
    } else if (o.op === "add_card") {
      const dst = point(o.to);
      if (dst && (o.ref || o.text?.trim())) {
        dst.cards.splice(at(dst.cards, o.before), 0, { id: newId(), kind: o.kind, ...(o.kind === "verse" ? { ref: o.ref } : { text: o.text }), added: now });
        ok = true;
      }
    } else if (o.op === "add_point") {
      if (o.title.trim() && !point(o.title)) {
        const before = o.before ? point(o.before) : undefined;
        points.splice(before ? points.indexOf(before) : points.length, 0, { id: newId(), title: o.title.trim(), note: "", cards: [] });
        ok = true;
      }
    } else {
      const p = point(o.point);
      if (p && o.op === "rename_point" && o.title.trim()) {
        p.title = o.title.trim();
        ok = true;
      } else if (p && o.op === "move_point") {
        const before = o.before ? point(o.before) : undefined;
        if (before !== p) {
          points.splice(points.indexOf(p), 1);
          points.splice(before ? points.indexOf(before) : points.length, 0, p);
          ok = true;
        }
      } else if (p && o.op === "remove_point" && !p.cards.length) {
        points.splice(points.indexOf(p), 1);
        ok = true;
      }
    }
    if (ok) count.set(o.op, (count.get(o.op) ?? 0) + 1);
  }
  const done = [...count.entries()].map(([op, n]) => (n === 1 ? ARRANGED[op][0] : ARRANGED[op][1].replace("{n}", String(n)))).join(", ");
  return { study: { ...s, points, step: Math.min(s.step, points.length) }, done };
}

export const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** An old study as a board: each step a point holding what was written, the help kept, and (last) the questions. */
export function upgrade(s: Study | OldStudy): Study {
  if ("points" in s && Array.isArray(s.points)) return s;
  const o = s as OldStudy;
  const method: Method = o.method === "devotional" ? "devotional" : "deep";
  const steps = OLD_STEPS[method];
  const points: Point[] = steps.map(([step, title], i) => {
    const cards: Card[] = [];
    const help = o.help?.[step]?.trim();
    if (help) cards.push({ id: `${o.id}-${step}-h`, kind: "note", text: help, by: "assistant", added: o.updated });
    if (i === steps.length - 1)
      for (const [j, q] of (o.questions ?? []).entries()) cards.push({ id: `${o.id}-q${j}`, kind: "question", text: q, added: o.updated });
    return { id: step, title, step, note: o.answers?.[step] ?? "", cards };
  });
  const review = o.help?.review?.trim();
  if (review) points[points.length - 1]!.cards.push({ id: `${o.id}-review`, kind: "note", text: review, by: "assistant", added: o.updated });
  return {
    id: o.id,
    template: method,
    label: o.label,
    title: o.title,
    ref: o.ref,
    points,
    view: "walk",
    step: o.step,
    carry: o.carry,
    finished: o.finished,
    created: o.created,
    updated: o.updated,
  };
}

const KEY = "testimonia.studies.v1";
let state: Record<string, Study> = load();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
onRemoteChange(KEY, () => {
  state = load();
  emit();
});
if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key === KEY) {
      state = load();
      emit();
    }
  });

function load(): Record<string, Study> {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") as Record<string, Study | OldStudy> | null;
    if (!s || typeof s !== "object") return {};
    return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, upgrade(v)]));
  } catch {
    return {};
  }
}
function commit(next: Record<string, Study>) {
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage full or unavailable: kept for this visit */
  }
  emit();
}

function change(id: string, fn: (s: Study) => Partial<Study> | null) {
  const cur = state[id];
  if (!cur) return;
  const patch = fn(cur);
  if (patch) commit({ ...state, [id]: { ...cur, ...patch, updated: new Date().toISOString() } });
}
const withPoint = (s: Study, point: string, fn: (p: Point) => Point) => ({ points: s.points.map((p) => (p.id === point ? fn(p) : p)) });

export const studies = {
  get: (id: string): Study | undefined => state[id],
  all: () => state,
  create(init: Pick<Study, "template" | "label" | "points"> & Partial<Pick<Study, "title" | "ref" | "topic" | "view">>): Study {
    const now = new Date().toISOString();
    const s: Study = { id: newId(), step: 0, created: now, updated: now, ...init };
    commit({ ...state, [s.id]: s });
    return s;
  },
  update(id: string, patch: Partial<Omit<Study, "id" | "created">>) {
    change(id, () => patch);
  },
  remove(id: string) {
    const next = { ...state };
    delete next[id];
    commit(next);
  },

  /** The assistant's changes to a board; what was done, in words ("" if nothing could be). */
  arrange(id: string, ops: Arrangement[]): string {
    let said = "";
    change(id, (s) => {
      const { study, done } = arrange(s, ops);
      said = done;
      return done ? { points: study.points, step: study.step } : null;
    });
    return said;
  },

  // ---- points
  addPoint(id: string, title: string): string {
    const pid = newId();
    change(id, (s) => ({ points: [...s.points, { id: pid, title, note: "", cards: [] }] }));
    return pid;
  },
  updatePoint(id: string, point: string, patch: Partial<Omit<Point, "id" | "cards">>) {
    change(id, (s) => withPoint(s, point, (p) => ({ ...p, ...patch })));
  },
  removePoint(id: string, point: string) {
    change(id, (s) => ({ points: s.points.filter((p) => p.id !== point), step: Math.min(s.step, Math.max(0, s.points.length - 1)) }));
  },
  movePoint(id: string, point: string, by: -1 | 1) {
    change(id, (s) => {
      const i = s.points.findIndex((p) => p.id === point);
      const j = i + by;
      if (i < 0 || j < 0 || j >= s.points.length) return null;
      const points = [...s.points];
      [points[i], points[j]] = [points[j]!, points[i]!];
      return { points };
    });
  },

  // ---- cards
  addCard(id: string, point: string, card: Omit<Card, "id" | "added">, at?: number): Card | null {
    const c: Card = { ...card, id: newId(), added: new Date().toISOString() };
    let added = false;
    change(id, (s) => {
      const p = s.points.find((x) => x.id === point);
      // the same verse, word, quotation or topic once per point
      if (!p || (c.ref && c.kind !== "note" && p.cards.some((x) => x.kind === c.kind && x.ref === c.ref && (c.kind !== "quote" || x.text === c.text)))) return null;
      added = true;
      return withPoint(s, point, (q) => {
        const cards = [...q.cards];
        cards.splice(at ?? cards.length, 0, c);
        return { ...q, cards };
      });
    });
    return added ? c : null;
  },
  updateCard(id: string, point: string, card: string, patch: Partial<Omit<Card, "id" | "kind" | "added">>) {
    change(id, (s) => withPoint(s, point, (p) => ({ ...p, cards: p.cards.map((c) => (c.id === card ? { ...c, ...patch } : c)) })));
  },
  removeCard(id: string, point: string, card: string) {
    change(id, (s) => withPoint(s, point, (p) => ({ ...p, cards: p.cards.filter((c) => c.id !== card) })));
  },
  /** Move a card to another point (or within its own), before the card now at `at`. */
  moveCard(id: string, from: string, card: string, to: string, at: number) {
    change(id, (s) => {
      const src = s.points.find((p) => p.id === from);
      const c = src?.cards.find((x) => x.id === card);
      if (!src || !c || !s.points.some((p) => p.id === to)) return null;
      const old = src.cards.indexOf(c);
      const index = from === to && old < at ? at - 1 : at;
      if (from === to && index === old) return null;
      return {
        points: s.points.map((p) => {
          let cards = p.id === from ? p.cards.filter((x) => x.id !== card) : p.cards;
          if (p.id === to) {
            cards = [...cards];
            cards.splice(Math.min(index, cards.length), 0, c);
          }
          return cards === p.cards ? p : { ...p, cards };
        }),
      };
    });
  },
};

export function useStudies(): Record<string, Study> {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

export function useStudy(id: string): Study | undefined {
  return useStudies()[id];
}

/** Newest first. */
export function sortedStudies(all: Record<string, Study>): Study[] {
  return Object.values(all).sort((a, b) => b.updated.localeCompare(a.updated));
}

/** The study in progress most recently touched (for "Continue your study"). */
export function currentStudy(all: Record<string, Study>): Study | undefined {
  return sortedStudies(all).find((s) => !s.finished);
}

/** Does a study's passage include this verse? Within one book, by chapter and verse. */
export function covers(ref: string | undefined, osis: string): boolean {
  if (!ref) return false;
  const [from, to = from] = ref.split("-");
  const [b, c, v] = osis.split(".");
  const [fb, fc, fv] = from!.split(".");
  const [tb, tc, tv] = to!.split(".");
  if (b !== fb || b !== tb) return false;
  const k = (ch?: string, vs?: string) => Number(ch) * 1000 + Number(vs);
  return k(c, v) >= k(fc, fv) && k(c, v) <= k(tc, tv);
}

// ----------------------------------------------------------------------------- the study things are added to

const ACTIVE = "testimonia.study.active";

/** The study last opened: "Add to study" elsewhere adds to it in one tap. */
export function activeStudy(): string | null {
  try {
    const id = localStorage.getItem(ACTIVE);
    return id && state[id] ? id : null;
  } catch {
    return null;
  }
}
export function setActiveStudy(id: string) {
  try {
    localStorage.setItem(ACTIVE, id);
  } catch {
    /* fine: it is only a convenience */
  }
}

/** Everything on a study's board, counted. */
export function cardCount(s: Study): number {
  return s.points.reduce((n, p) => n + p.cards.length, 0);
}
