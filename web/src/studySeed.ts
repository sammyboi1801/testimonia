// A topic study, started from the topical index: its points already hold the verses most bound up with the topic,
// some from each Testament, and what the earliest Christian writers said. No assistant is needed for this.
import type { TopicDetail } from "./readingApi";
import type { FatherCitation } from "./types";
import type { Card, Point } from "./studies";

type NewCard = Omit<Card, "id" | "added">;

const PRE_NICENE = 325;

/** What the writers before Nicaea said on the key verses themselves: one passage a writer, the earliest first. */
export function earlyOnVerses(cites: (FatherCitation & { osis: string })[], n = 3): NewCard[] {
  const seen = new Set<string>();
  return cites
    .filter((c) => c.year !== null && c.year <= PRE_NICENE && c.snippet && c.edition_id && c.section_ord && c.author)
    .sort((a, b) => a.year! - b.year!)
    .filter((c) => !seen.has(c.author!) && !!seen.add(c.author!))
    .slice(0, n)
    .map((c) => ({ kind: "quote", ref: `/library/${c.edition_id}/${c.section_ord}`, title: `${c.author}, ${c.work_title}${c.cite ? ` ${c.cite}` : ""}`, text: c.snippet!, osis: c.osis }));
}

/** Which verses and writers go under which point of the topical template (by the point's title). `early`: the
 *  writers on the key verses (earlyOnVerses), when they could be read; else each writer's first word on the topic. */
export function seedTopic(t: TopicDetail, early?: NewCard[]): Record<string, NewCard[]> {
  const testament = new Map(t.books.map((b) => [b.book, b.testament]));
  const book = (osis: string) => osis.split(".")[0]!;
  const used = new Set<string>();
  const verse = (osis: string): NewCard => {
    used.add(osis);
    return { kind: "verse", ref: osis };
  };

  // the verses the cross references bind most closely to the rest of the topic
  const links = new Map<string, number>();
  for (const c of t.connections) for (const o of [c.a, c.b]) links.set(o, (links.get(o) ?? 0) + 1 + (c.votes ?? 0) / 100);
  const inTopic = new Set(t.verses.map((v) => v.osis));
  const key = [...links.entries()]
    .filter(([o]) => inTopic.has(o))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([o]) => verse(o));

  // then a spread through each Testament: one verse a book, in the order of the Bible, before a second from any
  const spread = (side: string, n: number) => {
    const pool = t.verses.filter((v) => testament.get(book(v.osis)) === side && !used.has(v.osis));
    const out: NewCard[] = [];
    const books = new Set<string>();
    for (const v of pool) {
      if (out.length >= n) break;
      if (books.has(book(v.osis))) continue;
      books.add(book(v.osis));
      out.push(verse(v.osis));
    }
    for (const v of pool) {
      if (out.length >= n) break;
      if (!used.has(v.osis)) out.push(verse(v.osis));
    }
    return out;
  };
  const ot = spread("OT", 4);
  const nt = spread("NT", 4);

  const firstWords: NewCard[] = t.fathers
    .filter((f) => f.pre_nicene && f.sample?.snippet && f.sample.edition_id && f.sample.section_ord)
    .slice(0, 3)
    .map((f) => ({
      kind: "quote",
      ref: `/library/${f.sample!.edition_id}/${f.sample!.section_ord}`,
      title: `${f.name}, ${f.sample!.work_title}${f.sample!.cite ? ` ${f.sample!.cite}` : ""}`,
      text: f.sample!.snippet!,
      osis: f.sample!.osis,
    }));

  return {
    "What it means": [{ kind: "topic", ref: t.topic.id, title: t.topic.name }],
    "Key passages": key,
    "In the Old Testament": ot,
    "In the New Testament": nt,
    "The early church": early?.length ? early : firstWords,
  };
}

/** The seed's cards put under the points with those titles. */
export function plant(points: Point[], seed: Record<string, NewCard[]>, now = new Date().toISOString()): Point[] {
  let n = 0;
  return points.map((p) => ({ ...p, cards: [...p.cards, ...(seed[p.title] ?? []).map((c) => ({ ...c, id: `${Date.now().toString(36)}s${n++}`, added: now }))] }));
}
