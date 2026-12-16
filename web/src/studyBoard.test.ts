import { describe, expect, it } from "vitest";
import { options } from "./components/StudyBoard";
import type { TopicDetail } from "./readingApi";
import { arrange, studies, upgrade } from "./studies";
import { allQuestions, newPoints, studyText } from "./studyMethods";
import { earlyOnVerses, plant, seedTopic } from "./studySeed";

const label = (ref: string) => ref.replace(/\./g, " ");

describe("studies before boards", () => {
  const old = {
    id: "s1",
    ref: "John.3.1-John.3.21",
    label: "John 3:1–21",
    method: "deep" as const,
    step: 2,
    answers: { read: "Nicodemus comes at night.", observe: "born again, three times" },
    help: { understand: "Born from above (ἄνωθεν)." },
    questions: ["Why at night?"],
    done: ["read"],
    created: "2026-01-01",
    updated: "2026-01-02",
  };
  it("become a board: each step a point keeping its answer, the help kept, and the questions", () => {
    const s = upgrade(old as never);
    expect(s.template).toBe("deep");
    expect(s.points.map((p) => p.step)).toEqual(["read", "observe", "understand", "apply"]);
    expect(s.points[0]!.note).toBe("Nicodemus comes at night.");
    expect(s.points[2]!.cards).toEqual([expect.objectContaining({ kind: "note", by: "assistant", text: "Born from above (ἄνωθεν)." })]);
    expect(allQuestions(s)).toEqual(["Why at night?"]);
    expect(s.view).toBe("walk");
    expect(s.step).toBe(2);
    expect(upgrade(s)).toBe(s); // already a board: left alone
  });
  it("read as text with their points", () => {
    const text = studyText(upgrade(old as never), label);
    expect(text).toContain("## Observe\nborn again, three times");
    expect(text).toContain("- Question: Why at night?");
  });
  it("download as Markdown, with links back to the site", () => {
    const s = upgrade(old as never);
    s.points[1]!.cards.push(
      { id: "v", kind: "verse", ref: "Rom.8.15-Rom.8.17", added: "" },
      { id: "q", kind: "quote", ref: "/library/ah@anf01/42", title: "Irenaeus, Against Heresies 3.19", text: "made the sons of God", added: "" },
    );
    const md = studyText(s, label, "markdown");
    expect(md.startsWith("# John 3:1–21\n")).toBe(true);
    expect(md).toContain("- [Rom 8 15-Rom 8 17](https://testimonia.web.app/read/Rom/8?v=Rom.8.15&to=17)");
    expect(md).toContain("> made the sons of God\n>\n> [Irenaeus, Against Heresies 3.19](https://testimonia.web.app/library/ah@anf01/42)");
    expect(md).not.toMatch(/\n{3,}/);
  });
});

describe("a board", () => {
  it("adds, moves and removes cards, and keeps a verse once per point", () => {
    const s = studies.create({ template: "board", label: "Romans 8", points: newPoints("board") });
    const [a, b] = s.points;
    expect(studies.addCard(s.id, a!.id, { kind: "verse", ref: "Rom.8.15" })).not.toBeNull();
    expect(studies.addCard(s.id, a!.id, { kind: "verse", ref: "Rom.8.15" })).toBeNull();
    studies.addCard(s.id, a!.id, { kind: "note", text: "Abba" });
    studies.addCard(s.id, a!.id, { kind: "verse", ref: "Gal.4.6" }, 0);
    const refs = () => studies.get(s.id)!.points.map((p) => p.cards.map((c) => c.ref ?? c.text));
    expect(refs()[0]).toEqual(["Gal.4.6", "Rom.8.15", "Abba"]);
    const gal = studies.get(s.id)!.points[0]!.cards[0]!;
    studies.moveCard(s.id, a!.id, gal.id, a!.id, 3); // to the end of its own point
    expect(refs()[0]).toEqual(["Rom.8.15", "Abba", "Gal.4.6"]);
    studies.moveCard(s.id, a!.id, gal.id, b!.id, 0);
    expect(refs()[0]).toEqual(["Rom.8.15", "Abba"]);
    expect(refs()[1]).toEqual(["Gal.4.6"]);
    studies.removeCard(s.id, b!.id, gal.id);
    expect(refs()[1]).toEqual([]);
    studies.remove(s.id);
  });
});

describe("the assistant rearranging a board", () => {
  it("applies the changes in order: a new point found by its title, cards moved and added, points moved", () => {
    const s = upgrade({ id: "a", ref: "Rom.8", label: "Romans 8", method: "deep", step: 0, answers: {}, help: {}, questions: ["Why Abba?"], created: "", updated: "" } as never);
    const q = s.points[3]!.cards[0]!.id;
    const { study, done } = arrange(s, [
      { op: "add_point", title: "Sonship", before: "observe" },
      { op: "move_card", card: q, to: "sonship" },
      { op: "add_card", to: "Sonship", kind: "verse", ref: "Gal.4.6", before: q },
      { op: "rename_point", point: "apply", title: "Living as sons" },
      { op: "move_point", point: "read" },
      { op: "remove_point", point: "understand" },
      { op: "remove_point", point: "Sonship" }, // not empty: left alone
      { op: "move_card", card: "gone", to: "read" }, // no such card: skipped
    ]);
    expect(study.points.map((p) => p.title)).toEqual(["Sonship", "Observe", "Living as sons", "Read"]);
    expect(study.points[0]!.cards.map((c) => c.ref ?? c.text)).toEqual(["Gal.4.6", "Why Abba?"]);
    expect(done).toBe("added a point, moved a card, added a card, renamed a point, moved a point, removed a point");
    expect(s.points.map((p) => p.title)).toEqual(["Read", "Observe", "Understand", "Apply"]); // the study itself is untouched
  });
});

describe("a topic study", () => {
  const topic: TopicDetail = {
    topic: { id: "btb:ADOPTION", name: "Adoption", body: null, source_id: "btb" },
    books: [
      { book: "Exod", name: "Exodus", testament: "OT", verses: 1 },
      { book: "Hos", name: "Hosea", testament: "OT", verses: 2 },
      { book: "Rom", name: "Romans", testament: "NT", verses: 3 },
      { book: "Gal", name: "Galatians", testament: "NT", verses: 1 },
    ],
    total: 7,
    book: null,
    verses: ["Exod.4.22", "Hos.1.10", "Hos.11.1", "Rom.8.14", "Rom.8.15", "Rom.8.23", "Gal.4.5"].map((osis, i) => ({ vkey: i, osis, text: "…" })),
    truncated: false,
    related: [],
    fathers: [
      { id: "irenaeus", name: "Irenaeus", year: 180, n: 4, verses: 2, pre_nicene: true, sample: { work_title: "Against Heresies", cite: "3.19", edition_id: "ah@anf01", section_ord: 42, osis: "Rom.8.15", snippet: "made the sons of God" } },
      { id: "augustine", name: "Augustine", year: 400, n: 9, verses: 5, pre_nicene: false, sample: { work_title: "City of God", cite: null, edition_id: "cg@npnf1", section_ord: 3, osis: "Rom.8.23", snippet: "later" } },
    ],
    connections: [
      { a: "Rom.8.15", b: "Gal.4.5", votes: 40 },
      { a: "Rom.8.15", b: "Rom.8.23", votes: 10 },
    ],
  };
  it("starts with the most connected verses, a spread from each Testament, and the early writers", () => {
    const seed = seedTopic(topic);
    expect(seed["Key passages"]!.map((c) => c.ref)).toEqual(["Rom.8.15", "Gal.4.5", "Rom.8.23"]);
    expect(seed["In the Old Testament"]!.map((c) => c.ref)).toEqual(["Exod.4.22", "Hos.1.10", "Hos.11.1"]); // one a book first
    expect(seed["In the New Testament"]!.map((c) => c.ref)).toEqual(["Rom.8.14"]); // nothing twice
    expect(seed["The early church"]).toEqual([expect.objectContaining({ kind: "quote", title: "Irenaeus, Against Heresies 3.19", ref: "/library/ah@anf01/42" })]);
    const points = plant(newPoints("topical"), seed);
    expect(points.find((p) => p.title === "What it means")!.cards[0]).toEqual(expect.objectContaining({ kind: "topic", ref: "btb:ADOPTION" }));
    expect(new Set(points.flatMap((p) => p.cards.map((c) => c.id))).size).toBe(points.flatMap((p) => p.cards).length);
  });
});

describe("the early church on a topic's key verses", () => {
  const cite = (author: string, year: number | null, snippet: string | null, osis = "Rom.8.15") => ({
    work_id: "w", work_title: "Work", category: "father", author_id: author, author, year, era: null, kind: null, cite: "1.2", snippet, edition_id: "ed", section_ord: 3, source_id: "s", times: 1, osis,
  });
  it("is one passage a writer before Nicaea, the earliest first", () => {
    const cards = earlyOnVerses([cite("Origen", 240, "on adoption"), cite("Irenaeus", 180, "sons of God"), cite("Irenaeus", 180, "again", "Gal.4.5"), cite("Augustine", 400, "later"), cite("Justin", null, "undated")]);
    expect(cards.map((c) => c.title)).toEqual(["Irenaeus, Work 1.2", "Origen, Work 1.2"]);
    expect(cards[0]).toEqual(expect.objectContaining({ kind: "quote", ref: "/library/ed/3", text: "sons of God", osis: "Rom.8.15" }));
  });
});

describe("adding to a point", () => {
  const topics = [{ id: "btb:ADOPTION", name: "Adoption", verses: 7 }];
  it("offers the reference first, then keeps what was typed", () => {
    const o = options("rom 8:15-17", { query: "", reference: { book: "Rom", chapter: 8, verse: 15, label: "Romans 8:15–17", osis: "Rom.8.15", to: 17 } }, topics, label);
    expect(o[0]!.card).toEqual({ kind: "verse", ref: "Rom.8.15-Rom.8.17" });
    expect(o[1]!.card.kind).toBe("note");
  });
  it("puts a sentence or a question first as itself, a word last", () => {
    expect(options("Why does Paul say Abba?", undefined, topics, label)[0]!.card).toEqual({ kind: "question", text: "Why does Paul say Abba?" });
    const word = options("adoption", { query: "", lexicon: [{ id: "G5206", lemma: "υἱοθεσία", translit: "huiothesia", gloss: "adoption" }] }, topics, label);
    expect(word.map((x) => x.card.kind)).toEqual(["word", "topic", "note"]);
    expect(options("G5206", undefined, [], label)[0]!.card).toEqual({ kind: "word", ref: "G5206" });
  });
});
