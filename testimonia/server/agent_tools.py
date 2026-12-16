"""Study tools for the AI assistant: the same data the app shows, as compact, citable text.

Each tool is a JSON schema (provider-neutral) plus a Python function over the read-only store. They are
exposed three ways: to the server-side assistant loop, and over HTTP (``GET /api/agent/tools``,
``POST /api/agent/tool``) so a loop running in the browser — e.g. against a local Ollama model — can use them.
Results are plain text with app links, so any model can quote and cite them.
"""

from __future__ import annotations

import html
import json
import re
import unicodedata
from collections import Counter
from collections.abc import Callable
from contextvars import ContextVar
from types import SimpleNamespace
from typing import Any

import httpx
from fastapi import HTTPException

from ..morphology import FEATURES
from ..refs import parse_refs
from . import api, online, reading, study, words
from . import geography as geo_api
from . import manuscripts as ms_api
from . import rulers as rulers_api
from .store import Store
from .transcription import read_markup

MAX_RESULT = 9000  # characters per tool result
WIKIPEDIA = "https://en.wikipedia.org"
#: a generic client name (Wikipedia asks API clients to identify themselves; no personal details)
WIKI_HEADERS = {"User-Agent": "Testimonia/0.1 (https://github.com/sammyboi1801/testimonia)"}

TOOLS: list[dict[str, Any]] = [
    {
        "name": "search_texts",
        "description": (
            "Full-text search across Bible translations, early Christian / Jewish / Roman writings, and Greek & "
            "Hebrew lexicons. Greek and Hebrew queries match without accents. Use it to find where a word, phrase, "
            "name or idea occurs. Returns references with snippets and the ids needed by read_work."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Words or phrase, e.g. 'only begotten', 'λόγος', 'Melchizedek'",
                },
                "scope": {
                    "type": "string",
                    "enum": ["all", "bible", "writings", "lexicon"],
                    "description": "Where to search",
                },
            },
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "read_passage",
        "description": (
            "Read a Bible passage (up to 40 verses) in one or more translations, with the translators' footnotes. "
            "Translations: bsb (default), kjva, web, asv, ylt, darby, webster, lsv, geneva, tyndale, dra, brenton "
            "(Septuagint in English), lxx-swete (the Septuagint in Greek, Swete's edition; Old Testament and "
            "Apocrypha, Theodotion's Daniel), vulgate (Latin). Septuagint verses are given in the standard "
            "(English) numbering, so Psalm 23 is the Septuagint's Psalm 22."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "reference": {"type": "string", "description": "e.g. 'John 1:1-18', 'Isa 53', 'Ps 22:1'"},
                "translations": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Edition ids; default ['bsb']",
                },
            },
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "study_verse",
        "description": (
            "Everything behind one verse: where the Greek/Hebrew editions and manuscripts differ, translators' notes, "
            "the church fathers who quote it (with dates; pre-Nicene first), Old/New Testament quotations, cross "
            "references, and Jewish & Roman parallels (Josephus, Tacitus…)."
        ),
        "parameters": {
            "type": "object",
            "properties": {"reference": {"type": "string", "description": "One verse, e.g. 'John 1:18'"}},
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "word_study",
        "description": (
            "A Greek or Hebrew word: dictionary form, meaning, how often and how it is translated, and lexicon "
            "entries. Give an extended Strong's number (G3056, H0430) or the word itself (λόγος, אלהים)."
        ),
        "parameters": {
            "type": "object",
            "properties": {"word": {"type": "string"}},
            "required": ["word"],
            "additionalProperties": False,
        },
    },
    {
        "name": "read_work",
        "description": (
            "Read an early Christian, Jewish or Roman work (church fathers, Josephus, Tacitus…): one section, or many "
            "consecutive sections in one call with `through` (e.g. section 1 through 65 reads a whole epistle; long "
            "runs stop with a note saying where to continue). Use the edition id and section number from "
            "search_texts or study_verse results. To read a whole work, read it in large runs, not section by section."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "edition": {"type": "string", "description": "Edition id, e.g. 'irenaeus.against-heresies@anf01'"},
                "section": {"type": "integer", "description": "First section number (ord)"},
                "through": {"type": "integer", "description": "Optional last section number, to read a run at once"},
            },
            "required": ["edition", "section"],
            "additionalProperties": False,
        },
    },
    {
        "name": "lookup_history",
        "description": (
            "Who/when: a writer (life dates, era, works in the library) or a historical event (date, description), "
            "e.g. 'Irenaeus', 'Josephus', 'Council of Nicaea', 'destruction of the Temple'."
        ),
        "parameters": {
            "type": "object",
            "properties": {"name": {"type": "string"}},
            "required": ["name"],
            "additionalProperties": False,
        },
    },
    {
        "name": "book_overview",
        "description": (
            "A book of the Bible as a whole: size, setting, outline by section, its most-quoted verses and who quoted it "
            "most, notable textual variants, and its Old/New Testament links. Input: the book's name, e.g. 'Romans'."
        ),
        "parameters": {
            "type": "object",
            "properties": {"book": {"type": "string"}},
            "required": ["book"],
            "additionalProperties": False,
        },
    },
    {
        "name": "timeline",
        "description": (
            "What happened and who was writing in a span of years: events and the early Christian, Jewish and Roman "
            "writers active then, with their works. Years as numbers; negative for BC, e.g. 90 to 150."
        ),
        "parameters": {
            "type": "object",
            "properties": {"from_year": {"type": "integer"}, "to_year": {"type": "integer"}},
            "required": ["from_year", "to_year"],
            "additionalProperties": False,
        },
    },
    {
        "name": "compare_translations",
        "description": (
            "One to three verses in all fourteen editions side by side (English translations, Brenton's "
            "and the Greek Septuagint, the Vulgate), to compare wording."
        ),
        "parameters": {
            "type": "object",
            "properties": {"reference": {"type": "string"}},
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "fathers_on",
        "description": (
            "Every early Christian, Jewish or Roman writer in the library who quotes a verse, oldest first, with the "
            "words they wrote and a link to read more (read_work). Optionally only writers before a year, e.g. 325 "
            "for before Nicaea."
        ),
        "parameters": {
            "type": "object",
            "properties": {"reference": {"type": "string"}, "before_year": {"type": "integer"}},
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "passage_guide",
        "description": (
            "A whole passage (e.g. 'John 1:1-18', 'Isaiah 53', or one verse for its section): its text, where the "
            "editions differ verse by verse, which early writers quote it (grouped, pre-Nicene first), the strongest "
            "cross references, Old/New Testament quotations, translators' notes, topics and setting."
        ),
        "parameters": {
            "type": "object",
            "properties": {"reference": {"type": "string"}},
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "grammar_search",
        "description": (
            "Find Greek NT or Hebrew OT words by dictionary form and grammar, e.g. every aorist passive of λύω, or "
            "θεός without the article in John. Give the word (Greek/Hebrew, transliteration, or Strong's like G2316) "
            "and any filters. Greek: part, tense, voice, mood, case, person, number, gender. Hebrew: part, stem, form, "
            "person, gender, number, state. Returns verses with the parsed word, counts by book, paged by 25."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "word": {"type": "string"},
                "book": {"type": "string", "description": "optional book, e.g. 'John' or 'Gen'"},
                "without_article": {"type": "integer", "description": "1 = only where no article precedes"},
                "page": {"type": "integer"},
                "part": {"type": "string"},
                "tense": {"type": "string"},
                "voice": {"type": "string"},
                "mood": {"type": "string"},
                "case": {"type": "string"},
                "person": {"type": "string"},
                "number": {"type": "string"},
                "gender": {"type": "string"},
                "stem": {"type": "string"},
                "form": {"type": "string"},
                "state": {"type": "string"},
            },
            "required": ["word"],
            "additionalProperties": False,
        },
    },
    {
        "name": "topic",
        "description": (
            "The topical concordance (5,300 topics): the verses on a subject, grouped by book, related topics, the "
            "early writers who quote those verses most, and the strongest links between them. Input: a subject, e.g. "
            "'faith', 'resurrection', 'baptism'. Optionally limit to one book."
        ),
        "parameters": {
            "type": "object",
            "properties": {"subject": {"type": "string"}, "book": {"type": "string"}},
            "required": ["subject"],
            "additionalProperties": False,
        },
    },
    {
        "name": "gospel_parallels",
        "description": (
            "The Gospel synopsis: for a Gospel verse or a section title, the parallel accounts in Matthew, Mark, Luke "
            "and John side by side, to compare what each Gospel includes. Input: e.g. 'Mark 1:9' or 'baptism of Jesus'."
        ),
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string"}},
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "word_meanings",
        "description": (
            "How a Greek or Hebrew word's meanings divide (senses by semantic domain, Louw-Nida numbers for Greek, with "
            "counts), the other words in the same field of meaning, and its Septuagint equivalents (the Greek words "
            "the LXX uses for a Hebrew word, or the Hebrew words behind a Greek one). Input: Strong's number or the word."
        ),
        "parameters": {
            "type": "object",
            "properties": {"word": {"type": "string"}},
            "required": ["word"],
            "additionalProperties": False,
        },
    },
    {
        "name": "manuscripts",
        "description": (
            "Manuscript evidence. Give a verse (e.g. 'John 18:31', 'Isaiah 53:5') for the earliest New Testament and "
            "Septuagint manuscripts containing it and the Dead Sea Scrolls that attest it; or give a manuscript's "
            "siglum or name (e.g. 'P66', 'Codex Sinaiticus', '1QIsa') for its date, contents, holding library and "
            "image links (NTVMR, Leon Levy). To quote what a manuscript actually reads, use manuscript_text."
        ),
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string"}},
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "manuscript_text",
        "description": (
            "What the early Greek New Testament manuscripts actually read at a verse, quoted from their transcriptions "
            "(CNTR, about 125 papyri and majuscules up to c. AD 400: P45, P46, P66, P75, 01 Sinaiticus, 02, 03 "
            "Vaticanus, 04, 05 Bezae, 032 W …), earliest first, with lacunae, nomina sacra, corrections and the words "
            "that differ from the printed NA28 text. Give a verse ('John 1:18'); optionally a manuscript siglum "
            "('P66', '01') to read just that manuscript over up to 10 verses ('John 1:1-10')."
        ),
        "parameters": {
            "type": "object",
            "properties": {"reference": {"type": "string"}, "manuscript": {"type": "string"}},
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "bible_people_places",
        "description": (
            "A person, place or event in the Bible (from Theographic and OpenBible.info): who or what it is, family "
            "(people), location and nearby places (places), date and participants (events), and every verse that "
            "names it. Input: a name, e.g. 'Sosthenes', 'Corinth', 'Shechem'."
        ),
        "parameters": {
            "type": "object",
            "properties": {"name": {"type": "string"}},
            "required": ["name"],
            "additionalProperties": False,
        },
    },
    {
        "name": "rulers",
        "description": (
            "Kings and rulers with their reign dates: the kings of Israel and Judah (under the Thiele, Galil and "
            "Albright chronologies, with coregencies), Assyria, Babylon, Persia, the Ptolemies and Seleucids, the "
            "Hasmoneans and Herods, Roman emperors to Theodosius, the governors of Judaea and the high priests. Give "
            "`name` for one ruler's dates under every chronology, or `year` (negative for BC: -701 = 701 BC) for who "
            "ruled then, optionally only in one `realm` (e.g. 'Judah', 'Assyria', 'Rome', 'high priests')."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "A ruler, e.g. 'Hezekiah', 'Ahasuerus', 'Pilate'"},
                "year": {"type": "integer", "description": "A year; negative for BC (-701 = 701 BC)"},
                "realm": {"type": "string", "description": "Optional realm filter, e.g. 'Judah', 'Persia'"},
            },
            "required": [],
            "additionalProperties": False,
        },
    },
    {
        "name": "notes",
        "description": (
            "The reader's own notes and highlights (kept in their browser). action 'list' shows them (optionally for "
            "a book, a verse, or matching a word in `query`); 'add' appends text to a verse's note (creating it); "
            "'replace' overwrites a verse's note; 'remove' deletes a verse's note and highlight; 'highlight' colours "
            "a verse, or every verse of a passage of up to 80 verses ('John 3:16-21') (gold, green, blue, rose, "
            "violet; empty to clear). Only change notes when the reader asks."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "add", "replace", "remove", "highlight"]},
                "verse": {
                    "type": "string",
                    "description": "A verse, e.g. 'John 1:9' (or a book/chapter to filter a list)",
                },
                "text": {"type": "string", "description": "Note text (markdown) for add/replace"},
                "color": {"type": "string", "description": "For highlight: gold, green, blue, rose, violet, or ''"},
                "query": {"type": "string", "description": "For list: only notes containing this word"},
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "map",
        "description": (
            "Show places on the map beside the reader's text: the places of a passage ('2 Kings 1', 'Acts 13-14', "
            "'Ruth'), of a person's story (person: 'Elijah'), of an event ('Exodus'), or a list of place names. "
            "They appear numbered in the order the text names them. Use it whenever geography helps."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "passage": {"type": "string", "description": "A passage or book, e.g. 'Acts 13-14'"},
                "person": {"type": "string", "description": "A biblical person, e.g. 'Elijah'"},
                "event": {"type": "string", "description": "An event, e.g. 'Exodus'"},
                "places": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Place names, e.g. ['Jerusalem', 'Ekron']",
                },
                "title": {"type": "string", "description": "A short title for the map"},
            },
            "required": [],
            "additionalProperties": False,
        },
    },
    {
        "name": "pins",
        "description": (
            "The reader's pinned places in the atlas (kept in their browser). 'list' shows them; 'add' / 'remove' pin "
            "or unpin places by name; 'save_set' saves the given places (or the current pins) as a named set; "
            "'show' opens the map with the pins. Change pins only when the reader asks."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "add", "remove", "save_set", "show"]},
                "places": {"type": "array", "items": {"type": "string"}, "description": "Place names"},
                "name": {"type": "string", "description": "For save_set: the set's name"},
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "show_in_app",
        "description": (
            "Open a page of Testimonia in the reader's browser (the chat stays open beside it), to show rather than "
            "only tell: a passage or verse (/read/John/1?v=John.1.9), a work's section (/library/<edition>/<section>), "
            "the atlas at a place (/atlas?place=corinth), a place/person/event page (/place/corinth), a manuscript "
            "(/manuscript/GA:P66), the timeline (/library?view=timeline), a passage guide (/passage/John.1.1-John.1.18), "
            "a topic, Gospel parallels, kings and rulers (/rulers), a book page (/book/John). Use the links other "
            "tools return. Open at most one page per answer, the most useful one."
        ),
        "parameters": {
            "type": "object",
            "properties": {"link": {"type": "string", "description": "An app path beginning with '/'"}},
            "required": ["link"],
            "additionalProperties": False,
        },
    },
    {
        "name": "wikipedia",
        "description": (
            "Background from English Wikipedia, a secondary source outside the library: people, places, manuscripts, "
            "councils and modern scholarship the library does not cover. Check the library first; cite the article "
            "link the tool returns and say it is Wikipedia. Input: a short search phrase, e.g. 'Sosthenes'. The first call returns the whole introduction and the list of sections; call again with `section` to read any of them in full."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
                "section": {
                    "type": "string",
                    "description": "optional: a section title from the first call, to read that section in full",
                },
            },
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "commentary",
        "description": (
            "What commentators wrote on a verse, in full: the church fathers' verse-by-verse comments (the Catena "
            "Aurea and the patristic commentaries, earliest first) and the classic commentaries (Matthew Henry, Gill, "
            "Calvin and others, with the Tyndale study notes). `who` narrows it: 'early' for the fathers, 'classic' "
            "for the later commentaries. Name the commentator and his date when you use one; these are "
            "interpretations, kept apart from what the text says."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "reference": {"type": "string", "description": "One verse, e.g. 'John 3:5'"},
                "who": {"type": "string", "enum": ["all", "early", "classic"]},
            },
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "cross_references",
        "description": (
            "Other passages on the same subject or wording, ranked by how many readers linked them (OpenBible.info), "
            "with each one's text. Give a verse, or a passage of up to a chapter for the strongest links of the whole."
        ),
        "parameters": {
            "type": "object",
            "properties": {"reference": {"type": "string", "description": "e.g. 'Romans 8:28' or 'John 3:1-21'"}},
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "study",
        "description": (
            "The reader's own Bible studies (kept in their browser): a board of points (a passage's steps, a topic's "
            "or a question's themes), each with what they wrote and the cards gathered under it (verses, words, "
            "early-church quotations, notes, questions). 'list' shows the studies; 'read' gives one in full with its "
            "point and card ids (by `study`: its id, passage or title, else the one worked on last). 'add_questions' "
            "adds `questions` under a `step` (a point id; else the current point); 'keep' saves `text` as a note "
            "from you under a `step`. 'arrange' rearranges the board with `changes`, applied in order: move_card "
            "(card, to, before?), add_card (to, kind verse|note|question, text: the reference or the words, "
            "before?), remove_card (card), add_point (title, before?), rename_point (point, title), move_point "
            "(point, before?), remove_point (point; only once empty). Points are named by id or title (a point added "
            "earlier in the same changes by its title); `before` is a card id, or for points a point, else the end. "
            "Read the study first. Change a study only when the reader asks."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "read", "add_questions", "keep", "arrange"]},
                "study": {"type": "string", "description": "A study's id, passage or title, e.g. 'John 3'"},
                "questions": {"type": "array", "items": {"type": "string"}},
                "step": {"type": "string", "description": "For keep and add_questions: the point id, e.g. 'observe'"},
                "text": {"type": "string", "description": "For keep: the note to save (markdown)"},
                "changes": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "op": {"type": "string"},
                            "card": {"type": "string"},
                            "point": {"type": "string"},
                            "to": {"type": "string"},
                            "before": {"type": "string"},
                            "title": {"type": "string"},
                            "kind": {"type": "string"},
                            "text": {"type": "string"},
                        },
                        "required": ["op"],
                    },
                },
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
    {
        "name": "scholarship",
        "description": (
            "Modern scholarship from OpenAlex (a secondary source outside the library, looked up live): published "
            "articles and books on a passage or question, most relevant first, with authors, year, journal, how "
            "often each is cited, its abstract and a free link where there is one. Search with the reference and its "
            "subject, e.g. 'John 2:13-22 temple' or 'Isaiah 53 suffering servant'. Cite the work (author, year, "
            "title, link) and say what it argues only from its abstract; never invent its contents."
        ),
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string"}},
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "jewish_sources",
        "description": (
            "Jewish readers of a Hebrew Bible verse, from Sefaria (looked up live): the Targum, Mishnah, Talmud, "
            "Midrash and the commentators (Rashi, Ibn Ezra, Radak…), oldest first, with the English where its "
            "licence allows and a link to each. One Old Testament verse, e.g. 'Isaiah 53:5'. Present them as Jewish "
            "interpretation, fairly and in their own terms, kept apart from the Christian writers."
        ),
        "parameters": {
            "type": "object",
            "properties": {"reference": {"type": "string"}},
            "required": ["reference"],
            "additionalProperties": False,
        },
    },
    {
        "name": "art",
        "description": (
            "Paintings, icons, mosaics and manuscript images from Wikimedia Commons (looked up live), each with its "
            "artist, date, licence and link; only freely licensed images. Search for a scene or person, e.g. "
            "'Jesus and Nicodemus' or 'Codex Sinaiticus John'. To show one in the answer, write it as a markdown "
            "image with its thumb link, then credit the artist and licence beneath it."
        ),
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string"}},
            "required": ["query"],
            "additionalProperties": False,
        },
    },
    {
        "name": "tour",
        "description": (
            "Build a guided tour the reader steps through in the app, one stop at a time with Next and Back: each "
            "stop opens a passage in the reader (a verse range is shaded), can show places on the map, and carries "
            "one or two sentences of yours. Use it when the reader asks to be walked through something (Paul's "
            "second journey, how John 1 echoes Genesis 1, the structure of a letter, a theme across books) or when "
            "seeing the passages in order helps. 3 to 8 stops; check the passages with your other tools first. After "
            "building it, answer briefly and say the tour is ready."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "A short title, e.g. 'Paul's second journey'"},
                "steps": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": {"type": "string", "description": "The stop's heading, a few words"},
                            "text": {"type": "string", "description": "One or two sentences (markdown links allowed)"},
                            "passage": {
                                "type": "string",
                                "description": "Optional: the passage to open, e.g. 'Acts 16:6-10'",
                            },
                            "map": {
                                "type": "string",
                                "description": "Optional: places to show, as a passage ('Acts 16') or a person's name",
                            },
                            "link": {"type": "string", "description": "Optional, instead of a passage: an app page"},
                        },
                        "required": ["title", "text"],
                    },
                },
            },
            "required": ["title", "steps"],
            "additionalProperties": False,
        },
    },
    {
        "name": "reading_plan",
        "description": (
            "The reader's reading plans and progress (kept in their browser). 'today' gives what each plan they "
            "follow sets for today, what is left from earlier days, and links; 'list' shows every plan the library "
            "offers and which they follow; 'day' gives one day of a plan (`plan` id, `day` number)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["today", "list", "day"]},
                "plan": {"type": "string", "description": "A plan id from 'list'"},
                "day": {"type": "integer"},
            },
            "required": ["action"],
            "additionalProperties": False,
        },
    },
]

_TAGS = re.compile(r"<[^>]+>")


def _plain(s: str | None) -> str:
    return " ".join(html.unescape(_TAGS.sub(" ", s or "")).split())


def _req(store: Store) -> Any:
    """A stand-in for the FastAPI request: the API functions only read ``request.app.state.store``."""
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))


def _verse_link(osis: str) -> str:
    book, ch, _v = osis.split(".")
    return f"/read/{book}/{ch}?v={osis}"


def _label(osis: str) -> str:
    book, ch, v = osis.split(".")
    return f"{book} {ch}:{v}"


def search_texts(store: Store, query: str, scope: str = "all") -> str:
    scope_api = {"writings": "works"}.get(scope, scope)
    r = api.search(_req(store), q=query[:200], scope=scope_api, edition=None, limit=12)
    out: list[str] = []
    if r.get("reference"):
        out.append(f"(The query is also a Bible reference: {r['reference']['label']})")
    for b in r.get("bible", []):
        out.append(f"- [{_label(b['osis'])}]({_verse_link(b['osis'])}) ({b.get('abbrev')}): {_plain(b['snippet'])}")
    for w in r.get("works", []):
        out.append(
            f"- {w.get('author') or 'Anonymous'}, {w['work_title']} {w.get('cite') or ''} "
            f"[edition={w['edition_id']} section={w['ord']}](/library/{w['edition_id']}/{w['ord']}): {_plain(w['snippet'])}"
        )
    for lx in r.get("lexicon", []):
        out.append(f"- word {lx['id']} {lx['lemma']} ({lx.get('translit') or ''}): {lx.get('gloss') or ''}")
    return "\n".join(out) or "No results."


def read_passage(store: Store, reference: str, translations: list[str] | None = None, *, at_most: int = 4) -> str:
    refs = parse_refs(reference)
    if not refs:
        return f"Could not read {reference!r} as a Bible reference."
    eds = [t for t in (translations or ["bsb"]) if re.fullmatch(r"[a-z0-9-]{2,12}", t)][:at_most] or ["bsb"]
    r = refs[0]
    marks = ",".join("?" * len(eds))
    rows = store.all(
        f"SELECT v.osis, ev.edition_id, ev.text, ev.vkey FROM edition_verse ev JOIN verse v ON v.vkey = ev.vkey "
        f"WHERE ev.vkey BETWEEN ? AND ? AND ev.edition_id IN ({marks}) ORDER BY ev.vkey, ev.edition_id LIMIT ?",
        (r.start, r.end, *eds, 40 * len(eds)),
    )
    if not rows:
        return f"No text found for {reference} in {', '.join(eds)}."
    notes = store.all(
        f"SELECT edition_id, vkey, kind, body FROM edition_note WHERE vkey BETWEEN ? AND ? AND edition_id IN ({marks}) "
        f"ORDER BY vkey, n",
        (r.start, rows[-1]["vkey"], *eds),
    )
    by_verse: dict[int, list[str]] = {}
    for n in notes:
        by_verse.setdefault(n["vkey"], []).append(f"[{n['edition_id']} note, {n['kind']}: {_plain(n['body'])}]")
    out = []
    for row in rows:
        out.append(f"{_label(row['osis'])} ({row['edition_id']}) {row['text']}")
        if row["edition_id"] == eds[-1]:
            out.extend(by_verse.get(row["vkey"], []))
    return "\n".join(out)


def study_verse(store: Store, reference: str) -> str:
    refs = parse_refs(reference)
    if not refs:
        return f"Could not read {reference!r} as a Bible reference."
    osis = api._osis(refs[0].start)
    try:
        g = api.verse(_req(store), osis=osis, preview="bsb", limit=40)
    except HTTPException:
        return f"No verse {reference}."
    out = [f"# {_label(osis)} — link: {_verse_link(osis)}"]
    for t in g["texts"][:4]:
        out.append(f"{t.get('abbrev') or t['edition_id']}: {t['text']}")
    if g["variants"]:
        out.append("\n## Where the editions differ")
        for v in g["variants"]:
            readings = "; ".join(
                f"{r['text'] or '— omitted —'} ({r.get('gloss') or ''}) in "
                + ", ".join(w if isinstance(w, str) else str(w.get("witness_id", "")) for w in r.get("witnesses") or [])
                for r in v["readings"]
            )
            out.append(f"- [{v['significance']}] {readings}" + (f" — {v['note']}" if v.get("note") else ""))
    if g.get("footnotes"):
        out.append("\n## Translators' notes")
        out.extend(f"- {f.get('abbrev') or f['edition_id']} ({f['kind']}): {_plain(f['body'])}" for f in g["footnotes"])
    if g["fathers"]:
        out.append("\n## Quoted by the church fathers (earliest first)")
        for f in g["fathers"][:20]:
            out.append(
                f"- {f.get('author') or 'Anonymous'} (c. {f.get('year') or '?'}), {f['work_title']} {f.get('cite') or ''} "
                f"[edition={f['edition_id']} section={f['section_ord']}]: {(f.get('snippet') or '')[:220]}"
            )
    if g.get("witnesses"):
        out.append("\n## Jewish & Roman writers")
        out.extend(
            f"- {w['author']}, {w['work_title']} {w.get('cite') or ''}: {w.get('snippet') or ''}"
            for w in g["witnesses"]
        )
    if g["quotations"]:
        out.append("\n## Old ↔ New Testament")
        out.extend(
            f"- {q['direction']} [{_label(q['osis'])}]({_verse_link(q['osis'])}): {q.get('text') or ''}"
            for q in g["quotations"][:10]
        )
    if g["crossrefs"]:
        out.append("\n## Cross references")
        out.append(", ".join(f"[{_label(x['osis'])}]({_verse_link(x['osis'])})" for x in g["crossrefs"][:12]))
    return "\n".join(out)


def word_study(store: Store, word: str) -> str:
    w = word.strip()
    strong = w.upper() if re.fullmatch(r"[GHgh]\d{1,4}[A-Za-z]?", w) else None
    if strong and len(strong) < 5:
        strong = strong[0] + strong[1:].zfill(4)
    if strong is None:
        hit = api.original_language_search(store, w, 1).get("lexicon") or []
        if not hit:
            return f"No Greek or Hebrew word found for {word!r}."
        strong = hit[0]["id"]
    try:
        d = api.word(_req(store), strong=strong, limit=60)
    except HTTPException as e:
        return str(e.detail)
    lem = d.get("lemma") or {}
    out = [f"# {lem.get('lemma', strong)} ({lem.get('translit') or ''}) {strong}: {lem.get('gloss') or ''}"]
    out.append(
        f"Used {d['total']} times. Translated as: " + ", ".join(f"{g['gloss']} ({g['n']})" for g in d["glosses"][:12])
    )
    out.append("Most in: " + ", ".join(f"{b['name']} {b['n']}" for b in d["by_book"][:8]))
    for lx in d["lexicons"][:2]:
        out.append(f"\n## {lx.get('title') or lx['lexicon_id']}\n{_plain(lx['body'])[:1800]}")
    out.append(
        "\nSome occurrences: "
        + ", ".join(f"[{_label(o['osis'])}]({_verse_link(o['osis'])})" for o in d["occurrences"][:12])
    )
    return "\n".join(out)


READ_WORK_BUDGET = 60_000  # characters per call: a whole short work (e.g. 1 Clement) fits in a few calls


def read_work(store: Store, edition: str, section: int, through: int | None = None) -> str:
    """One section, or a run of sections (section … through) in a single call, so a whole work can be read
    without one round trip per chapter."""
    try:
        toc = api.toc(_req(store), edition_id=edition)
    except HTTPException:
        return f"No edition {edition!r}."
    e = toc["edition"]
    last = max(int(section), min(int(through or section), int(section) + 80))
    parts: list[str] = [f"# {e.get('author') or 'Anonymous'}, {e['title']}"]
    used = 0
    for ord_ in range(int(section), last + 1):
        try:
            sec = api.section(_req(store), edition_id=edition, ord_=ord_)
        except HTTPException:
            if ord_ == int(section):
                return f"No section {section} in edition {edition!r}."
            parts.append(f"\n(The work ends at section {ord_ - 1}.)")
            break
        s = sec["section"]
        body = s.get("text") or _plain(s.get("html"))
        if used and used + len(body) > READ_WORK_BUDGET:
            parts.append(
                f"\n(Stopped before section {ord_} to keep this reply readable: call again with section={ord_}.)"
            )
            break
        used += len(body)
        cites = ", ".join(f"[{_label(c['osis'])}]({_verse_link(c['osis'])})" for c in sec["citations"][:20])
        parts.append(
            f"\n## Section {ord_}: {s.get('title') or s.get('cite')} (link: /library/{edition}/{ord_})\n{body[:READ_WORK_BUDGET]}"
            + (f"\nScripture cited here: {cites}" if cites else "")
        )
    return "\n".join(parts)


def lookup_history(store: Store, name: str) -> str:
    q = name.lower().strip()
    t = api.timeline(_req(store))
    out = []
    for a in t["authors"]:
        if q in a["name"].lower() or a["name"].lower() in q:
            works = "; ".join(f"{w['title']} [edition={w['edition_id']} section=1]" for w in a["works"][:12])
            out.append(
                f"# {a['name']}: born {a['born']}, died {a['died']}, active {a['floruit_from']}–{a['floruit_to']} "
                f"(approximate: {', '.join(a['circa']) or 'no'}); era {a['era']}; {a.get('summary') or ''}\nWorks: {works}"
            )
    for e in t["events"]:
        if q in e["title"].lower():
            out.append(f"# {e['title']}: {e['start']}–{e['end']} ({e['kind']}). {e.get('description') or ''}")
    return "\n".join(out[:6]) or f"Nothing in the timeline matches {name!r}. Try search_texts."


def _wiki_client() -> httpx.Client:
    return httpx.Client(timeout=httpx.Timeout(10.0), headers=WIKI_HEADERS, follow_redirects=True)


_HEADING = re.compile(r"^(={2,6})\s*(.+?)\s*\1\s*$", re.M)


def _wiki_sections(text: str) -> list[tuple[str, str]]:
    """[(name, body)]: the lead first (name ''), then each section with its subsections."""
    marks = list(_HEADING.finditer(text))
    parts = [("", (text[: marks[0].start()] if marks else text).strip())]
    for i, m in enumerate(marks):
        level = len(m.group(1))
        stop = next((n.start() for n in marks[i + 1 :] if len(n.group(1)) <= level), len(text))
        body = _HEADING.sub(lambda h: f"\n### {h.group(2)}", text[m.end() : stop]).strip()
        if body:  # reference lists and link sections come back empty in plain-text extracts
            parts.append((m.group(2), body))
    return parts


def passage_guide(store: Store, reference: str) -> str:
    """Everything about a passage, condensed for the assistant."""
    refs = parse_refs(reference)
    if refs:
        a, b = api._osis(refs[0].start), api._osis(refs[0].end)
        ref = a if a == b else f"{a}-{b}"
    else:
        ref = reference
    try:
        g = study.passage(_req(store), ref, edition="bsb", limit=200)
    except HTTPException as e:
        return f"Could not open {reference!r}: {e.detail}"
    r = g["range"]
    out = [f"# {r['label']} — guide: /passage/{r['ref']}"]
    out += [f"{v['osis'].split('.', 1)[1].replace('.', ':')} {v['text']}" for v in g["verses"][:60]]
    if g["variants"]:
        out.append("\n## Where the editions differ")
        for v in g["variants"][:30]:
            readings = "; ".join(f"{x.get('text') or '— omitted —'}" for x in v.get("readings", []))
            out.append(f"- {_label(v['osis']) if v.get('osis') else ''} [{v.get('significance')}] {readings}")
    for key, title in (("fathers", "Early Christian writers quoting it"), ("witnesses", "Jewish and Roman writers")):
        if g[key]:
            out.append(f"\n## {title}")
            for w in g[key][:25]:
                verses = ", ".join(_label(x) for x in (w.get("verses") or [])[:6])
                out.append(f"- {w['name']} (c. {w.get('year') or '?'}), ×{w['n']}: {verses}")
    if g["crossrefs"]:
        out.append("\n## Strongest cross references")
        out += [f"- {_label(c['osis'])} ({c.get('votes')} votes): {c.get('text') or ''}" for c in g["crossrefs"][:15]]
    if g["quotations"]:
        out.append("\n## Old/New Testament links")
        out += [f"- {json.dumps(q, ensure_ascii=False)}" for q in g["quotations"][:10]]
    if g["topics"]:
        out.append("\nTopics: " + ", ".join(f"{t['name']} ({t['n']})" for t in g["topics"][:15]))
    if g["footnotes"]:
        out.append("\n## Translators' notes")
        out += [f"- {n['osis']} {n.get('abbrev')}: {_plain(n['body'])}" for n in g["footnotes"][:20]]
    when = g.get("chronology") or {}
    if when.get("labels"):
        out.append(
            "\nSetting: " + ", ".join(when["labels"]) + "; " + ", ".join(p["name"] for p in g.get("periods") or [])
        )
    return "\n".join(out)


def grammar_search(
    store: Store, word: str, book: str | None = None, without_article: int = 0, page: int = 1, **features: str
) -> str:
    """Greek/Hebrew forms by grammar, via the same search the app's Grammar tab uses."""
    for name, value in features.items():
        allowed = sorted({v for lang in FEATURES.values() for v in lang.get(name, [])})
        if value not in allowed:
            return f"Unknown {name} {value!r}; use one of: {', '.join(allowed)}."
    strong = word.upper() if re.fullmatch(r"[GHgh]\d{1,5}[A-Za-z]?", word.strip()) else None
    book_osis = _book_osis(book) if book else None
    if book and not book_osis:
        return f"Unknown book {book!r}."
    args: dict[str, Any] = {
        name: features.get(name)
        for name in ("part", "tense", "voice", "mood", "case", "person", "number", "gender", "stem", "form", "state")
    }
    try:
        g = study.grammar(
            _req(store),
            lemma=None if strong else word,
            strong=strong,
            lang=None,
            book=book_osis,
            article="without" if without_article else None,
            no_article=False,
            edition="bsb",
            page=max(1, page),
            size=25,
            **args,
        )
    except HTTPException as e:
        return f"Grammar search failed: {e.detail}"
    lemmas = ", ".join(f"{x['lemma']} ({x['id']}, {x.get('gloss') or ''})" for x in g["lemmas"])
    out = [f"# {g['total']} matches in {g['verses']} verses for {lemmas or word} — page {g['page']}"]
    out.append("By book: " + ", ".join(f"{b['name']} {b['n']}" for b in g["by_book"]))
    for r in g["results"]:
        hits = "; ".join(f"{w['surface']} = {w.get('parse')}" for w in r["words"] if w.get("hit"))
        out.append(f"- {_label(r['osis'])} ({_verse_link(r['osis'])}): {hits} — {r.get('text') or ''}")
    if g["page"] * g["size"] < g["verses"]:
        out.append(f"More: call again with page={g['page'] + 1}.")
    return "\n".join(out)


def topic(store: Store, subject: str, book: str | None = None) -> str:
    """A subject in the topical concordance."""
    found = reading.topics(_req(store), q=subject)["topics"]
    if not found:
        return f"No topic matches {subject!r}. Try a broader word, or search_texts."
    exact = next((t for t in found if t["name"].lower() == subject.strip().lower()), None)
    pick = exact or max(found, key=lambda t: t["verses"])
    book_osis = _book_osis(book) if book else None
    try:
        g = reading.topic(_req(store), pick["id"], edition="bsb", book=book_osis)
    except HTTPException as e:
        return f"Could not open topic {pick['name']!r}: {e.detail}"
    out = [f"# Topic: {g['topic']['name']} — {g['total']} verses — link: /topic/{pick['id']}"]
    out.append("By book: " + ", ".join(f"{b['name']} {b['verses']}" for b in g["books"]))
    out += [f"- {_label(v['osis'])}: {v['text']}" for v in g["verses"][:120]]
    if g.get("truncated"):
        out.append("(more verses: call again with book=… for one book)")
    if g["related"]:
        out.append("\nRelated topics: " + ", ".join(r["name"] for r in g["related"][:20]))
    if g["fathers"]:
        out.append(
            "\nEarly writers quoting these verses most: "
            + ", ".join(f"{f['name']} (c. {f['year']}, ×{f['n']})" for f in g["fathers"][:12])
        )
    others = [t["name"] for t in found if t["id"] != pick["id"]][:10]
    if others:
        out.append("Other matching topics: " + ", ".join(others))
    return "\n".join(out)


def gospel_parallels(store: Store, query: str) -> str:
    """Parallel Gospel accounts for a verse or a section title."""
    refs = parse_refs(query)
    if refs:
        sections = reading.parallels(_req(store), verse=api._osis(refs[0].start))["sections"]
    else:
        q = query.strip().lower()
        sections = [x for x in reading.parallels(_req(store), verse=None)["sections"] if q in x["title"].lower()]
    if not sections:
        return f"No Gospel parallels found for {query!r}."
    out = []
    for sec in sections[:3]:
        g = reading.parallel(_req(store), sec["id"], edition="bsb")
        out.append(f"# {g['title']} — synopsis: /parallels/{sec['id']}")
        for col in g["columns"]:
            for p in col["passages"]:
                text = " ".join(f"{v['verse']} {v['text']}" for v in p.get("verses", []))
                out.append(f"## {p['label']}\n{text}")
    if len(sections) > 3:
        out.append("Other sections: " + "; ".join(x["title"] for x in sections[3:12]))
    return "\n".join(out)


def word_meanings(store: Store, word: str) -> str:
    """Senses, fields of meaning with related words, and Septuagint equivalents of one word."""
    strong = word.strip().upper() if re.fullmatch(r"[GHgh]\d{1,5}[A-Za-z]?", word.strip()) else None
    if strong is None:  # a Greek/Hebrew word or transliteration: find its lemma the way grammar search does
        g = study.grammar(
            _req(store),
            lemma=word,
            strong=None,
            lang=None,
            book=None,
            part=None,
            tense=None,
            voice=None,
            mood=None,
            case=None,
            person=None,
            number=None,
            gender=None,
            stem=None,
            form=None,
            state=None,
            article=None,
            no_article=False,
            edition="bsb",
            page=1,
            size=1,
        )
        if not g["lemmas"]:
            return f"No Greek or Hebrew word matches {word!r}; try its Strong's number."
        strong = str(g["lemmas"][0]["id"])
    m = re.fullmatch(r"([GH])(\d{1,5})([A-Z]?)", strong)
    if m:  # G26 → G0026
        strong = f"{m.group(1)}{int(m.group(2)):04d}{m.group(3)}"
    try:
        g = words.word_domains(_req(store), strong, related=12, fields=4)
    except HTTPException as e:
        return f"No meaning data for {word!r}: {e.detail}"
    out = [f"# Meanings of {strong} — word study: /read/John/1?w={strong} ({g['credit']})"]
    if g["senses"]:
        out.append("## Senses")
        out += [
            f"- {x['label']}"
            + (f" (LN {x['code']})" if x.get("code") and strong.startswith("G") else "")
            + f": {x['n']}×"
            for x in g["senses"][:15]
        ]
    for f in g["fields"]:
        rel = ", ".join(f"{r['lemma']} {r['id']} ({r.get('gloss') or ''})" for r in (f.get("words") or [])[:12])
        out.append(f"## Field: {f['description']} ({f['n']} uses)" + (f"\nRelated words: {rel}" if rel else ""))
    lxx = g.get("lxx") or {}
    if lxx.get("words"):
        side = (
            "Greek words the Septuagint uses for it"
            if lxx.get("direction") == "greek"
            else "Hebrew words it renders in the Septuagint"
        )
        out.append(f"## {side} ({lxx.get('total')} places)")
        out += [f"- {w['lemma']} {w['id']} ({w.get('gloss') or ''}): {w['n']}" for w in lxx["words"][:15]]
    return "\n".join(out) if len(out) > 1 else f"No meaning data for {strong}."


def _ms_line(m: dict[str, Any]) -> str:
    where = ", ".join(x for x in (m.get("institution"), m.get("city")) if x)
    return f"{m.get('sigla')} {m.get('name') or ''} ({m.get('collection')}; {m.get('date_label') or '?'})" + (
        f", {where}" if where else ""
    )


def manuscripts(store: Store, query: str) -> str:
    """Manuscripts containing a verse, or one manuscript's record."""
    refs = parse_refs(query)
    if refs:
        osis = api._osis(refs[0].start)
        v = ms_api.verse_manuscripts(_req(store), osis, limit=12)
        out = [f"# Manuscripts containing {_label(osis)} — {v['total']} listed (earliest first)"]
        out += [f"- {_ms_line(m)} — /manuscript/{m['id']}" for m in v["manuscripts"]]
        if v.get("dss"):
            out.append("\n## Dead Sea Scrolls attesting it (Hebrew verse numbering)")
            out += [f"- {_ms_line(m)} — /manuscript/{m['id']}" for m in v["dss"]]
        if v.get("ntvmr_verse"):
            out.append(f"\nEvery manuscript of this verse on NTVMR (images © holding institutions): {v['ntvmr_verse']}")
        transcribed = ms_api.verse_transcriptions(_req(store), osis, limit=50)["manuscripts"]
        if transcribed:
            out.append(
                "\nTranscribed (quote their wording with manuscript_text): "
                + ", ".join(m["sigla"] or m["id"] for m in transcribed)
            )
        return "\n".join(out) if len(out) > 1 else f"No manuscript in the catalogue lists {_label(osis)}."

    def norm(text: str | None) -> str:
        # NFKC folds sigla like 1QIsaᵃ to 1QIsaa, so a plainly typed siglum matches
        return re.sub(r"[\s.]+", "", unicodedata.normalize("NFKC", text or "")).lower()

    q = norm(query)
    catalogue = ms_api.manuscripts(_req(store), collection=None)["manuscripts"]
    hit = next((m for m in catalogue if norm(m.get("sigla")) == q), None) or next(
        (m for m in catalogue if q in norm(m.get("name")) or q in norm(m.get("sigla"))), None
    )
    if hit is None:
        return f"No manuscript matches {query!r}. Try its siglum (P52, 01, 1QIsaa) or a verse."
    d = ms_api.manuscript(_req(store), hit["id"])
    m = d["manuscript"]
    out = [f"# {_ms_line(m)} — /manuscript/{m['id']}"]
    out.append(
        f"Format: {m.get('format') or '?'}, material: {m.get('material') or '?'}, language: {m.get('language') or '?'}"
    )
    if d.get("passages"):
        out.append(
            "Contents: "
            + "; ".join(
                f"{p['label']}" + (f" ({p['completeness']})" if p.get("completeness") else "")
                for p in d["passages"][:60]
            )
        )
    elif m.get("contents"):
        out.append(f"Contents: {m['contents']}")
    links = d.get("ntvmr") or {}
    if links.get("images"):
        out.append(f"Images (NTVMR, © holding institutions): {links['images']}")
    if m.get("image_url"):
        out.append(f"Images: {m['image_url']}")
    if d.get("wikipedia"):
        out.append(f"Wikipedia article: {d['wikipedia']} (use the wikipedia tool for more)")
    t = d.get("transcription")
    if t:
        books = ", ".join(b["name"] for b in t["books"][:12])
        out.append(
            f"Transcription: {t['verses']} verses ({books}); quote it with manuscript_text "
            f"({t['source_name']}, {t['license']})"
        )
    return "\n".join(out)


_LEIDEN_KEY = (
    "Key: [ ] letters or words lost in a lacuna and supplied by the editor; […] text lost; a dot below = damaged "
    "letter; overline = nomen sacrum or numeral as the scribe abbreviated it (θ̅σ̅ = θεός, ι̅υ̅ = Ἰησοῦ); (ν) = nu "
    "written as a stroke; {corr. …} = what other hands wrote. Spelling is the scribe's (itacisms such as ει for ι "
    "are normal)."
)


def manuscript_text(store: Store, reference: str, manuscript: str | None = None) -> str:
    """What the transcribed manuscripts read at a verse (or one manuscript over a few verses)."""
    refs = parse_refs(reference)
    if not refs:
        return f"Could not read {reference!r} as a Bible reference."
    r = refs[0]
    credit = store.one("SELECT attribution FROM source WHERE id = 'cntr'")
    foot = f"\nTranscriptions: {credit['attribution']}" if credit else ""
    if manuscript:
        q = re.sub(r"[\s.𝔓]+", "", unicodedata.normalize("NFKC", manuscript)).upper()
        q = re.sub(r"^(PAPYRUS|P)(\d+)$", r"P\2", q)
        ed = store.one(
            "SELECT e.id, e.manuscript_id, m.sigla, m.name, m.date_label FROM edition e "
            "JOIN manuscript m ON m.id = e.manuscript_id WHERE e.kind = 'manuscript' AND (e.abbrev = ? OR m.id = ? "
            "OR upper(m.name) = ?) ORDER BY e.sort LIMIT 1",
            (q, f"GA:{q}", manuscript.strip().upper()),
        )
        if ed is None:
            return f"No transcription of {manuscript!r} in the library (try a siglum such as P66, 01, 03)."
        rows = store.all(
            "SELECT vkey, markup FROM edition_verse WHERE edition_id = ? AND vkey BETWEEN ? AND ? ORDER BY vkey "
            "LIMIT 10",
            (ed["id"], r.start, r.end),
        )
        head = f"# {ed['sigla']} {ed['name'] or ''} ({ed['date_label'] or '?'}) — /manuscript/{ed['manuscript_id']}"
        if not rows:
            return f"{head}\nNo transcribed text for {reference} (lost or not part of this manuscript)."
        out = [head]
        for row in rows:
            osis = api._osis(row["vkey"])
            out.append(f"- {_label(osis)}: {read_markup(row['markup']).leiden}")
        return "\n".join([*out, "", _LEIDEN_KEY]) + foot
    osis = api._osis(r.start)
    readings, printed = ms_api.verse_readings(store, r.start)
    if not readings:
        return f"No transcribed manuscript has text for {_label(osis)}."
    out = [f"# {_label(osis)} as the manuscripts read it — {len(readings)} transcribed manuscripts, earliest first"]
    if printed:
        out.append(f"Printed text (NA28): {' '.join(printed)}")
    else:
        out.append("The printed NA28 text does not have this verse.")
    for m in readings[:10]:
        line = f"- {m['sigla']} {m['name'] or ''} ({m['date_label'] or '?'}, /manuscript/{m['id']}): {m['leiden']}"
        if printed and not m["absent"]:
            line += f" — {m['differs']} difference(s) from NA28" if m["differs"] else " — agrees with NA28"
        if m["extant"] and m["extant"] < 1 and not m["absent"]:
            line += f"; {round(m['extant'] * 100)}% of its letters survive"
        out.append(line)
    if len(readings) > 10:
        out.append(f"…and {len(readings) - 10} later manuscripts.")
    return "\n".join([*out, "", _LEIDEN_KEY]) + foot


def _verse_refs(v: dict[str, Any]) -> str:
    return "; ".join(f"{b['name']} {', '.join(b['refs'][:25])}" for b in (v or {}).get("books", []))


def bible_people_places(store: Store, name: str) -> str:
    """Biblical people, places and events by name."""
    like = name.strip()
    people = store.all(
        "SELECT id, name FROM person WHERE kind = 'biblical' AND name LIKE ? ORDER BY length(name) LIMIT 4",
        (like + "%",),
    )
    places = store.all("SELECT id, name FROM place WHERE name LIKE ? ORDER BY length(name) LIMIT 3", (like + "%",))
    events = store.all("SELECT id, title FROM event WHERE title LIKE ? LIMIT 3", ("%" + like + "%",))
    if not (people or places or events):
        return f"No biblical person, place or event named {name!r}. Try search_texts or the wikipedia tool."
    out: list[str] = []
    for p in people[:2]:
        d = geo_api.person(_req(store), p["id"], preview="bsb")
        x = d["person"]
        out.append(f"# Person: {x['name']} — /person/{x['id']}")
        if x.get("summary"):
            out.append(str(x["summary"]))
        family = "; ".join(
            f"{rel}: {', '.join(m['name'] for m in members)}"
            for rel, members in (d.get("family") or {}).items()
            if members
        )
        if family:
            out.append(f"Family — {family}")
        if d.get("events"):
            out.append(
                "Events: "
                + "; ".join(f"{e['title']} ({e.get('year') or '?'}, {e.get('place') or ''})" for e in d["events"][:10])
            )
        if d.get("places"):
            out.append("Places: " + ", ".join(pl["name"] for pl in d["places"][:15]))
        out.append(f"Verses ({d['verses'].get('count')}): {_verse_refs(d['verses'])}")
    for p in places[:2]:
        d = geo_api.place(_req(store), p["id"], preview="bsb")
        x = d["place"]
        out.append(f"\n# Place: {x['name']} ({x.get('kind')}) — /place/{x['id']} — atlas: /atlas?place={x['id']}")
        if x.get("summary"):
            out.append(str(x["summary"]))
        if x.get("lat") is not None:
            out.append(
                f"Location: {x['lat']:.3f}, {x['lon']:.3f} ({x.get('precision') or 'approximate'})"
                + (f"; today {x['modern_name']}" if x.get("modern_name") else "")
            )
        if d.get("people"):
            out.append("People there: " + ", ".join(pp["name"] for pp in d["people"][:15]))
        if d.get("nearby"):
            out.append("Nearby: " + ", ".join(f"{n['name']} ({n['km']} km)" for n in d["nearby"][:8]))
        out.append(f"Verses ({d['verses'].get('count')}): {_verse_refs(d['verses'])}")
    for e in events[:2]:
        d = geo_api.event(_req(store), e["id"], preview="bsb")
        out.append(
            f"\n# Event: {json.dumps({k: v for k, v in d.items() if k not in ('verses',)}, ensure_ascii=False, default=str)[:1500]}"
        )
    return "\n".join(out)


def _year(y: int | None) -> str:
    """Astronomical year → '701 BC' / 'AD 14'."""
    if y is None:
        return "?"
    return f"{1 - y} BC" if y <= 0 else f"AD {y}"


def _reign_text(d: dict[str, Any]) -> str:
    """One system's dates for a reign, as the source gives them where it can."""
    a, b = d["start"], d["end"]
    if d.get("label"):
        text = str(d["label"])
    elif a == b:
        text = _year(a)
    elif b <= 0:
        text = f"{1 - a}–{1 - b} BC"
    else:
        text = f"{_year(a)}–{b}" if a > 0 else f"{_year(a)}–{_year(b)}"
    if d.get("circa") and not d.get("label"):
        text = f"c. {text}"
    if d.get("shared_from") is not None and not d.get("label"):
        what = "coregent" if d.get("shared_kind") == "coregency" else "rival reign"
        text += f" ({what} from {_year(d['shared_from'])})"
    return text


def rulers(store: Store, name: str | None = None, year: int | None = None, realm: str | None = None) -> str:
    """A ruler's reign under every chronology system, or who ruled in a given year."""
    realms, reigns, names = rulers_api.load(store)
    only = rulers_api.realm_for(realms, realm) if realm else None
    if realm and only is None:
        return f"No realm {realm!r}. Realms: " + "; ".join(r.name for r in realms.values())
    pool = [g for g in reigns if only is None or g.realm == only.id]
    if name:
        q = name.strip().lower()

        def whole_word(g: rulers_api.Reign) -> bool:
            return q == g.name.lower() or q in {w.strip("()") for w in g.name.lower().split()}

        hits = [g for g in pool if q in g.name.lower() or q == g.person_id]
        hits.sort(key=lambda g: (not whole_word(g), len(g.name)))
        if not hits:
            return f"No ruler named {name!r} in the library. Try another spelling, or bible_people_places."
        out = []
        for g in hits[:8]:
            r = realms[g.realm]
            out.append(f"# {g.name} — {g.office}, {r.name} — /person/{g.person_id}")
            order = [*r.systems, *sorted(s for s in g.dates if s not in r.systems)]
            for sid in order:
                if sid in g.dates:
                    d = g.dates[sid]
                    out.append(
                        f"- {names.get(sid, sid)}: {_reign_text(d)}" + (f" [{d['basis']}]" if d.get("basis") else "")
                    )
            if g.note:
                out.append(g.note)
            if g.verses:
                out.append(
                    f"Named in {g.verses} verse(s), first [{_label(g.first_osis)}]({_verse_link(g.first_osis)})"
                    if g.first_osis
                    else ""
                )
        out.append("\nAll realms and chronologies side by side: /rulers")
        return "\n".join(x for x in out if x)
    if year is None:
        return "Give a ruler's `name` (e.g. 'Hezekiah') or a `year` (e.g. -701 for 701 BC)."
    when = year + 1 if year < 0 else year  # BC → astronomical (701 BC = -700)
    out = [f"# Rulers in {_year(when)} (dates per chronology system; c. = approximate)"]

    def line(realm: rulers_api.Realm, found: list[rulers_api.Reign], sid: str) -> str:
        parts = []
        for g in found:
            chosen = g.pick(rulers_api.prefer(realm, sid))
            parts.append(f"{g.name} ({_reign_text(chosen[1]) if chosen else '?'}) /person/{g.person_id}")
        return "; ".join(parts) or "—"

    for r in realms.values():
        if only is not None and r.id != only.id:
            continue
        mine = [g for g in pool if g.realm == r.id]
        per_system = {sid: rulers_api.ruling(mine, realms, when, sid) for sid in r.systems}
        sets = {tuple(g.id for g in found) for found in per_system.values()}
        if sets == {()}:
            continue
        if len(sets) == 1:
            sid = r.systems[0]
            out.append(
                f"- {r.name}: {line(r, per_system[sid], sid)}"
                + (f" [{names.get(sid, sid)}]" if len(r.systems) > 1 else "")
            )
        else:
            out.append(f"- {r.name} — the chronologies differ:")
            out += [f"  - {names.get(sid, sid)}: {line(r, found, sid)}" for sid, found in per_system.items()]
    if len(out) == 1:
        return f"No ruler in the library reigned in {_year(when)}" + (f" in {only.name}." if only else ".")
    out.append("\nAll realms side by side: /rulers")
    return "\n".join(out)


HIGHLIGHTS = ("gold", "green", "blue", "rose", "violet")


def note_osis(verse: str) -> str:
    """'John 1:9' → 'John.1.9' (the key notes are stored under); '' when it is not a verse."""
    refs = parse_refs(verse)
    return api._osis(refs[0].start) if refs else ""


def notes_tool(notes: list[Any], args: dict[str, Any]) -> tuple[str, bool]:
    """Read the notes sent with the request, or validate a change the browser will apply."""
    action = args["action"]
    if action == "list":
        rows = list(notes)
        if args.get("verse"):
            refs = parse_refs(str(args["verse"]))
            if refs:
                lo, hi = refs[0].start, refs[0].end
                rows = [n for n in rows if (k := api._verse_key(n.osis)) and lo <= k <= hi]
            else:  # a book name: 'John', 'Romans'
                osis = _book_osis(str(args["verse"]))
                rows = [n for n in rows if osis and n.osis.split(".")[0] == osis]
        if args.get("query"):
            q = str(args["query"]).lower()
            rows = [n for n in rows if q in n.text.lower()]
        if not rows:
            return ("The reader has no notes that match." if notes else "The reader has no notes yet."), False
        lines = [
            f"- {_label(n.osis)}" + (f" [{n.highlight}]" if n.highlight else "") + (f": {n.text}" if n.text else "")
            for n in rows[:300]
        ]
        more = f"\n…and {len(rows) - 300} more" if len(rows) > 300 else ""
        return f"# {len(rows)} of the reader's notes\n" + "\n".join(lines) + more, False
    osis = note_osis(str(args.get("verse", "")))
    if not osis:
        return "Error: give the verse, e.g. 'John 1:9'.", True
    if action in ("add", "replace") and not str(args.get("text", "")).strip():
        return "Error: give the note's text.", True
    if action == "highlight" and args.get("color") not in (*HIGHLIGHTS, "", None):
        return f"Error: color must be one of {', '.join(HIGHLIGHTS)} (or empty to clear).", True
    refs = parse_refs(str(args.get("verse", "")))
    if action == "highlight" and refs and refs[0].end != refs[0].start:
        return f"Highlighted {args['verse']} (every verse; it updates in their browser).", False
    done = {"add": "Added to", "replace": "Replaced", "remove": "Removed", "highlight": "Highlighted"}[action]
    return f"{done} the reader's note on {_label(osis)} (it updates in their browser).", False


#: what a map or pins call asks the reader's browser to do (read by the chat loop after the call)
ACTION: ContextVar[dict[str, Any] | None] = ContextVar("agent_action", default=None)
#: the reader's pinned place ids, sent with the question
PINS: ContextVar[list[str] | None] = ContextVar("agent_pins", default=None)


def _place_ids(store: Store, names: list[str]) -> tuple[list[dict[str, Any]], list[str]]:
    """Place names → mapped places (the most-named match for each); and the names not found."""
    found: list[dict[str, Any]] = []
    missing: list[str] = []
    for name in names[:60]:
        n = str(name).strip()
        row = store.one(
            "SELECT p.id, p.name FROM place p WHERE p.lat IS NOT NULL AND (lower(p.name) = lower(?) OR p.id = lower(?)) "
            "ORDER BY (SELECT count(*) FROM place_ref r WHERE r.place_id = p.id) DESC LIMIT 1",
            (n, n),
        ) or store.one(
            "SELECT p.id, p.name FROM place p WHERE p.lat IS NOT NULL AND p.name LIKE ? "
            "ORDER BY (SELECT count(*) FROM place_ref r WHERE r.place_id = p.id) DESC LIMIT 1",
            (n + "%",),
        )
        if row and row["id"] not in {f["id"] for f in found}:
            found.append(row)
        elif not row:
            missing.append(n)
    return found, missing


def map_places(
    store: Store,
    passage: str | None = None,
    person: str | None = None,
    event: str | None = None,
    places: list[str] | None = None,
    title: str | None = None,
) -> str:
    if places:
        found, missing = _place_ids(store, places)
        if not found:
            raise ValueError(f"no mapped place matches {', '.join(places)}")
        ACTION.set(
            {
                "type": "map",
                "places": [p["id"] for p in found],
                "title": title or ", ".join(p["name"] for p in found[:3]),
            }
        )
        note = f" (not found: {', '.join(missing)})" if missing else ""
        return f"Showing {len(found)} places on the map: {', '.join(p['name'] for p in found)}{note}."
    q: dict[str, Any] = {}
    if passage:
        q["ref"] = passage
    elif person:
        row = store.one(
            "SELECT p.id FROM person p WHERE lower(p.name) = lower(?) OR p.name LIKE ? "
            "ORDER BY (SELECT count(*) FROM person_ref r WHERE r.person_id = p.id) DESC LIMIT 1",
            (person.strip(), person.strip() + "%"),
        )
        if not row:
            raise ValueError(f"no biblical person named {person!r}")
        q["person"] = row["id"]
    elif event:
        row = store.one(
            "SELECT id FROM event WHERE title LIKE ? ORDER BY length(title) LIMIT 1", ("%" + event.strip() + "%",)
        )
        if not row:
            raise ValueError(f"no event matching {event!r}")
        q["event"] = row["id"]
    else:
        raise ValueError("give a passage, a person, an event or place names")
    try:
        data = geo_api.places_in(_req(store), ref=q.get("ref"), person=q.get("person"), event=q.get("event"))
    except HTTPException as e:
        raise ValueError(str(e.detail)) from e
    rows = data["places"]
    ACTION.set({"type": "map", **q, "title": title or data["title"]})
    if not rows:
        return f"No mapped places in {data['title']}."
    listed = "; ".join(f"{i + 1}. {p['name']} ({_label(p['first_osis'])})" for i, p in enumerate(rows[:40]))
    more = f" …and {len(rows) - 40} more" if len(rows) > 40 else ""
    return f"Showing the map of {data['title']} beside the reader's text: {len(rows)} places in the order named — {listed}{more}."


def pins_tool(store: Store, action: str, places: list[str] | None = None, name: str | None = None) -> str:
    current = PINS.get() or []
    if action == "list":
        if not current:
            return "The reader has no pinned places."
        marks = ",".join("?" * len(current))
        rows = store.all(f"SELECT id, name FROM place WHERE id IN ({marks})", current)
        return "Pinned places: " + ", ".join(r["name"] for r in rows)
    if action == "show":
        if not current:
            return "The reader has no pinned places to show."
        ACTION.set({"type": "map", "places": current, "title": "Pinned places"})
        return f"Showing the reader's {len(current)} pinned places on the map."
    ids: list[str] = []
    if places:
        found, _missing = _place_ids(store, places)
        ids = [p["id"] for p in found]
        if not ids:
            raise ValueError(f"no mapped place matches {', '.join(places)}")
    elif action == "save_set":
        ids = list(current)
    if not ids:
        raise ValueError("name the places")
    ACTION.set({"type": "pins", "action": action, "places": ids, "name": (name or "My places")[:80]})
    verb = {"add": "Pinned", "remove": "Unpinned", "save_set": f"Saved as the set {name or 'My places'!r}:"}[action]
    return f"{verb} {len(ids)} places (it updates in the reader's browser)."


APP_PAGES = re.compile(
    r"^/(read|library|atlas|place|person|event|manuscript|manuscripts|book|passage|topic|topics|parallels|plans|rulers|"
    r"domains|search|notes)(/|\?|$)"
)


def show_in_app(store: Store, link: str) -> str:
    """Validate an in-app link; the server stream then tells the browser to open it."""
    link = link.strip()
    if not APP_PAGES.match(link) or "//" in link or any(c in link for c in "<>\"'\\"):
        raise ValueError(f"not a Testimonia page: {link!r} (use a path such as /read/John/1?v=John.1.9)")
    return f"Opened {link} for the reader (the page is now on their screen beside this chat)."


def wikipedia(store: Store, query: str, section: str | None = None) -> str:
    """English Wikipedia, fetched live (nothing stored): the article's whole introduction and its list of sections,
    or one section in full when `section` is given, so any part of the article can be read."""
    common: dict[str, str | int] = {"format": "json", "formatversion": 2}
    try:
        with _wiki_client() as http:
            found = http.get(
                f"{WIKIPEDIA}/w/api.php",
                params={**common, "action": "query", "list": "search", "srsearch": query, "srlimit": 5},
            )
            found.raise_for_status()
            hits = found.json().get("query", {}).get("search", [])
            if not hits:
                return f"No Wikipedia article matches {query!r}."
            title = str(hits[0]["title"])
            page = http.get(
                f"{WIKIPEDIA}/w/api.php",
                params={
                    **common,
                    "action": "query",
                    "prop": "extracts",
                    "explaintext": 1,
                    "exsectionformat": "wiki",
                    "redirects": 1,
                    "titles": title,
                },
            )
            page.raise_for_status()
            pages = page.json().get("query", {}).get("pages", [])
    except httpx.HTTPError as e:
        return f"Wikipedia could not be reached ({type(e).__name__}); answer from the library alone."
    parts = _wiki_sections(str((pages[0].get("extract") if pages else "") or ""))
    head = (
        f"# Wikipedia: {title}\n"
        f"Link: {WIKIPEDIA}/wiki/{title.replace(' ', '_')} (Wikipedia, CC BY-SA 4.0; a secondary source, not part of the library)\n"
    )
    names = [name for name, _ in parts[1:]]
    if section:
        want = section.strip().lower()
        hit = next((p for p in parts[1:] if p[0].lower() == want), None) or next(
            (p for p in parts[1:] if want in p[0].lower()), None
        )
        if hit is None:
            return head + f"\nNo section {section!r} in this article. Sections: {'; '.join(names) or 'none'}"
        return head + f"\n## {hit[0]}\n{hit[1]}"
    out = head + "\n" + (parts[0][1] or "(no introduction)")
    if names:
        out += "\n\nSections (read any of them in full with the `section` argument): " + "; ".join(names)
    others = ", ".join(str(h["title"]) for h in hits[1:])
    return out + (f"\nOther matching articles: {others}" if others else "")


TRANSLATIONS = [
    "kjva",
    "bsb",
    "web",
    "asv",
    "ylt",
    "darby",
    "webster",
    "lsv",
    "geneva",
    "tyndale",
    "dra",
    "brenton",
    "lxx-swete",
    "vulgate",
]


def _book_osis(book: str) -> str | None:
    refs = parse_refs(f"{book} 1") or parse_refs(book)
    return api._osis(refs[0].start).split(".")[0] if refs else None


def book_overview(store: Store, book: str) -> str:
    """One book: size, setting, outline, its most-quoted verses and who quoted it most, notable variants."""
    osis = _book_osis(book)
    if not osis:
        return f"Could not read {book!r} as a book of the Bible."
    try:
        g = api.book_guide(_req(store), osis=osis, preview="bsb")
    except HTTPException:
        return f"No book {book!r} in the library."
    b, st = g["book"], g["stats"]
    names = " · ".join(x for x in (b.get("hebrew_name"), b.get("greek_name"), b.get("latin_name")) if x)
    out = [
        f"# {b['name']} ({names}) — link: /book/{osis}",
        f"{b.get('testament')} · {b.get('genre') or ''} · {st['chapters']} chapters, {st['verses']} verses · "
        f"{st['variants']} variant units · quoted {st['citations']} times by early writers",
    ]
    when = g.get("chronology") or {}
    if when.get("start") is not None:
        out.append(f"Narrative/composition setting (approximate): {when['start']}–{when.get('end')}")
    if g["outline"]:
        out.append("\n## Outline")
        out += [f"- {o['title']} ({_label(o['osis'])})" for o in g["outline"][:60]]
    if g["quoted"]:
        out.append("\n## Most quoted by early writers")
        out += [
            f"- {_label(q['osis'])} ×{q['n']} ({q['pre_nicene']} before Nicaea): {q.get('text') or ''}"
            for q in g["quoted"][:12]
        ]
    if g["readers"]:
        out.append("\n## Who quoted it most")
        out.append(", ".join(f"{r['name']} (d. {r.get('year')}, ×{r['n']})" for r in g["readers"][:12]))
    if g["notable_variants"]:
        out.append("\n## Notable variants")
        out += [f"- {_label(v['osis'])}: {v['label']}" for v in g["notable_variants"][:12]]
    if g["quotations"]:
        out.append("\n## Old/New Testament links")
        out += [f"- {_label(q['here'])} {q['direction']} {_label(q['other'])}" for q in g["quotations"][:20]]
    return "\n".join(out)


def timeline(store: Store, from_year: int, to_year: int) -> str:
    """Events and writers in a span of years (negative years are BC)."""
    lo, hi = sorted((from_year, to_year))
    t = api.timeline(_req(store))
    out = [f"# {lo}–{hi} (negative = BC; dates approximate)"]
    events = [
        e for e in t["events"] if e.get("start") is not None and e["start"] <= hi and (e.get("end") or e["start"]) >= lo
    ]
    if events:
        out.append("\n## Events")
        out += [
            f"- {e['start']}–{e.get('end') or e['start']}: {e['title']}. {e.get('description') or ''}"
            for e in sorted(events, key=lambda e: e["start"])
        ]

    def active(a: dict[str, Any]) -> bool:
        a_lo = a.get("floruit_from") or a.get("born") or a.get("died")
        a_hi = a.get("died") or a.get("floruit_to") or a_lo
        return a_lo is not None and a_lo <= hi and (a_hi or a_lo) >= lo

    writers = sorted((a for a in t["authors"] if active(a)), key=lambda a: a.get("floruit_from") or a.get("born") or 0)
    if writers:
        out.append("\n## Writers active then")
        out += [
            f"- {a['name']} ({a.get('born') or '?'}–{a.get('died') or '?'}; {a.get('era') or ''}): "
            + "; ".join(w["title"] for w in a["works"][:5])
            for a in writers
        ]
    return "\n".join(out) if len(out) > 1 else f"Nothing in the timeline between {lo} and {hi}."


def compare_translations(store: Store, reference: str) -> str:
    """One to three verses in every translation, for comparing wording."""
    refs = parse_refs(reference)
    if refs and refs[0].end - refs[0].start > 2:
        return "Give at most three verses, e.g. 'John 1:1' or 'John 1:1-3'."
    return read_passage(store, reference, translations=TRANSLATIONS, at_most=len(TRANSLATIONS))


def fathers_on(store: Store, reference: str, before_year: int | None = None) -> str:
    """Every early writer quoting a verse, oldest first, with the words they wrote."""
    refs = parse_refs(reference)
    if not refs:
        return f"Could not read {reference!r} as a Bible reference."
    osis = api._osis(refs[0].start)
    try:
        g = api.verse(_req(store), osis=osis, preview="bsb", limit=500)
    except HTTPException:
        return f"No verse {reference}."
    rows = [
        f
        for f in (g.get("fathers") or []) + (g.get("witnesses") or [])
        if before_year is None or (f.get("year") or 9999) < before_year
    ]
    rows.sort(key=lambda f: f.get("year") or 9999)
    if not rows:
        return f"No early writer in the library quotes {_label(osis)}" + (
            f" before {before_year}." if before_year else "."
        )
    out = [f"# Quotations of {_label(osis)} — {len(rows)} — link: {_verse_link(osis)}"]
    for f in rows[:80]:
        where = (
            f"[edition={f['edition_id']} section={f['section_ord']}]"
            if f.get("edition_id") and f.get("section_ord")
            else ""
        )
        out.append(
            f"- {f.get('author') or 'Anonymous'} (c. {f.get('year') or '?'}), {f.get('work_title')} {f.get('cite') or ''} {where}: "
            + _plain(f.get("snippet"))[:400]
        )
    return "\n".join(out)


def _span(start: int, end: int) -> str:
    """'John 3:5' or 'John 3:5–8' for an entry covering verses start..end."""
    a, b = api._osis(start), api._osis(end)
    if a == b:
        return _label(a)
    return f"{_label(a)}–{b.split('.')[2]}" if a.split(".")[:2] == b.split(".")[:2] else f"{_label(a)}–{_label(b)}"


def commentary(store: Store, reference: str, who: str = "all") -> str:
    """The fathers' verse-by-verse comments and the classic commentaries on one verse, in full."""
    refs = parse_refs(reference)
    if not refs:
        return f"Could not read {reference!r} as a Bible reference."
    osis = api._osis(refs[0].start)
    try:
        g = api.verse(_req(store), osis=osis, preview="bsb", limit=60)
    except HTTPException:
        return f"No verse {reference}."
    out = [f"# Commentary on {_label(osis)} — link: {_verse_link(osis)}"]
    early = sorted(g.get("commentary") or [], key=lambda c: c.get("year") or 9999) if who != "classic" else []
    classic = (g.get("commentaries") or []) if who != "early" else []
    if early:
        out.append("\n## The church fathers, verse by verse (earliest first)")
        for c in early[:14]:
            work = f", {c['work_title']}" if c.get("work_title") else ""
            out.append(
                f"- {c.get('author') or 'Anonymous'} (c. {c.get('year') or '?'}){work}, on "
                f"{_span(c['start_vkey'], c['end_vkey'])}: {_plain(c.get('html'))[:1200]}"
            )
    if classic:
        out.append("\n## Classic commentaries")
        for c in classic:
            out.append(
                f"### {c.get('author')} ({c.get('year') or 'n.d.'}), on {_span(c['start_vkey'], c['end_vkey'])}\n"
                + _plain(c.get("html"))[:2200]
            )
    if not early and not classic:
        return f"No commentary in the library on {_label(osis)}" + (f" ({who})." if who != "all" else ".")
    return "\n".join(out)


def cross_references(store: Store, reference: str) -> str:
    """The best-linked other passages for a verse, or for a passage taken as a whole."""
    refs = parse_refs(reference)
    if not refs:
        return f"Could not read {reference!r} as a Bible reference."
    r = refs[0]
    lo, hi = r.start, min(r.end, r.start + 1000)  # at most about a chapter
    rows = store.all(
        "SELECT src_start, dst_start, dst_end, votes FROM crossref WHERE src_start BETWEEN ? AND ? "
        "ORDER BY votes IS NULL, votes DESC LIMIT 1500",
        (lo, hi),
    )
    if not rows:
        return f"No cross references in the library for {reference}."
    merged: dict[tuple[int, int], dict[str, Any]] = {}
    for x in rows:
        if lo <= x["dst_start"] <= hi:
            continue  # a verse of the passage itself
        m = merged.setdefault((x["dst_start"], x["dst_end"]), {"votes": 0, "from": set()})
        m["votes"] += x["votes"] or 0
        m["from"].add(x["src_start"])
    top = sorted(merged.items(), key=lambda kv: -kv[1]["votes"])[:40]
    many = lo != hi
    out = [f"# Cross references for {reference} — the {len(top)} strongest of {len(merged)}"]
    for (start, end), m in top:
        osis = api._osis(start)
        text = store.one(
            "SELECT text FROM edition_verse WHERE vkey = ? AND edition_id IN ('bsb', 'web') ORDER BY edition_id = 'bsb' DESC",
            (start,),
        )
        src = ", ".join(f"v. {api._osis(k).split('.')[2]}" for k in sorted(m["from"])[:4]) if many else ""
        out.append(
            f"- [{_span(start, end)}]({_verse_link(osis)}) ({m['votes']} votes{'; from ' + src if src else ''}): "
            + ((text or {}).get("text") or "")[:220]
        )
    return "\n".join(out)


#: what the reader keeps in their browser, sent with each question: Bible studies, reading plan progress, the date
READER: ContextVar[dict[str, Any] | None] = ContextVar("agent_reader", default=None)


def _studies() -> list[dict[str, Any]]:
    return [s for s in (READER.get() or {}).get("studies") or [] if isinstance(s, dict) and s.get("id")]


def _find_study(which: str | None) -> dict[str, Any] | None:
    rows = sorted(_studies(), key=lambda s: str(s.get("updated") or ""), reverse=True)
    if not rows:
        return None
    if not which:
        return rows[0]
    by_id = next((s for s in rows if s["id"] == which), None)
    if by_id:
        return by_id
    refs = parse_refs(which)
    if refs:
        k = refs[0].start
        for s in rows:
            sr = parse_refs(str(s.get("label") or ""))
            if sr and sr[0].start <= k <= sr[0].end:
                return s
    w = which.lower()
    return next((s for s in rows if w in f"{s.get('label', '')} {s.get('title', '')}".lower()), None)


def study_tool(
    store: Store,
    action: str,
    study: str | None = None,
    questions: list[str] | None = None,
    step: str | None = None,
    text: str | None = None,
    changes: list[dict[str, str]] | None = None,
) -> str:
    rows = _studies()
    if action == "list":
        if not rows:
            return "The reader has no Bible studies yet. They start one from a passage guide or from Notes."
        out = [f"# The reader's Bible studies ({len(rows)})"]
        for row in sorted(rows, key=lambda r: str(r.get("updated") or ""), reverse=True):
            state = "finished" if row.get("finished") else f"at step {row.get('at') or '?'}"
            out.append(
                f"- {row.get('label')}{' · ' + row['title'] if row.get('title') else ''} ({row.get('method')}, {state}) id={row['id']} link: /study/{row['id']}"
            )
        return "\n".join(out)
    s = _find_study(study)
    if s is None:
        return "No study matches that." if rows else "The reader has no Bible studies yet."
    if action == "read":
        out = [
            f"# Study of {s.get('label')}{' · ' + s['title'] if s.get('title') else ''} ({s.get('method')}) "
            f"id={s['id']} link: /study/{s['id']}",
            f"Now at: {'finished' if s.get('finished') else s.get('at') or '?'}",
        ]
        for st in s.get("steps") or []:
            out.append(f"\n## {st.get('title')} (point id: {st.get('id')})")
            if st.get("prompt"):
                out.append(f"Prompt: {st['prompt']}")
            out.append(f"Their thoughts: {st.get('answer') or '(not written yet)'}")
            cards = [c for c in st.get("cards") or [] if isinstance(c, dict)]
            for c in cards:
                out.append(f"- [card {c.get('id')}] {c.get('kind')}: {str(c.get('text') or '')[:400]}")
            if st.get("help") and not cards:  # an older browser sends the kept help on its own
                out.append(f"Help they kept: {str(st['help'])[:1500]}")
        if s.get("questions"):
            out.append("\n## Their questions for a group\n" + "\n".join(f"- {q}" for q in s["questions"]))
        return "\n".join(out)
    ids = [str(st.get("id")) for st in s.get("steps") or []]
    if action == "arrange":
        ops = _arrange(store, s, changes or [])
        if isinstance(ops, str):
            return f"Error: {ops}"
        ACTION.set({"type": "study", "id": s["id"], "changes": ops})
        done = Counter(o["op"] for o in ops)
        said = ", ".join(f"{n} × {op.replace('_', ' ')}" for op, n in done.items())
        return f"Rearranged the study of {s.get('label')}: {said} (it updates in their browser)."
    if step is not None and step not in ids:
        return f"Error: step must be one of {', '.join(ids)}."
    if action == "add_questions":
        qs = [q.strip()[:400] for q in questions or [] if q.strip()][:12]
        if not qs:
            return "Error: give the questions to add."
        ACTION.set({"type": "study", "id": s["id"], "questions": qs, **({"step": step} if step else {})})
        return f"Added {len(qs)} questions to the study of {s.get('label')} (it updates in their browser)."
    # keep
    if step is None:
        return f"Error: step must be one of {', '.join(ids)}."
    kept = (text or "").strip()
    if not kept:
        return "Error: give the text to keep."
    ACTION.set({"type": "study", "id": s["id"], "step": step, "help": kept[:6000]})
    return f"Kept that in the {step} step of the study of {s.get('label')} (it updates in their browser)."


ARRANGE_OPS = {"move_card", "add_card", "remove_card", "add_point", "rename_point", "move_point", "remove_point"}
MAX_CHANGES = 40


def _arrange(store: Store, s: dict[str, Any], changes: list[dict[str, str]]) -> list[dict[str, str]] | str:
    """Check the changes against the study as they would apply, one after another, and put them in the form the
    browser applies (points by id where they have one, a new point by its title; verses as OSIS). An error names
    what is wrong, so the model can correct it."""
    if not changes:
        return "give the changes to make"
    if len(changes) > MAX_CHANGES:
        return f"at most {MAX_CHANGES} changes at once"
    points: list[dict[str, Any]] = [
        {
            "id": str(st.get("id")),
            "title": str(st.get("title") or ""),
            "cards": [str(c.get("id")) for c in st.get("cards") or [] if isinstance(c, dict)],
        }
        for st in s.get("steps") or []
    ]

    def point(name: str | None) -> dict[str, Any] | None:
        if not name:
            return None
        key = name.strip().lower()
        return next((p for p in points if p["id"] == name), None) or next(
            (p for p in points if p["title"].lower() == key), None
        )

    def ref(p: dict[str, Any]) -> str:
        return str(p["id"] or p["title"])  # a point added in these changes has no id yet: the browser finds it by title

    def holder(card: str) -> dict[str, Any] | None:
        return next((p for p in points if card in p["cards"]), None)

    def names() -> str:
        return ", ".join(f"{p['title']!r}" for p in points)

    out: list[dict[str, str]] = []
    for i, c in enumerate(changes, 1):
        op = c.get("op", "")
        at = f"change {i} ({op or 'no op'})"
        if op not in ARRANGE_OPS:
            return f"{at}: op must be one of {', '.join(sorted(ARRANGE_OPS))}"
        if op in ("move_card", "remove_card"):
            src = holder(c.get("card", ""))
            if src is None:
                return f"{at}: no card {c.get('card')!r}; use the card ids from 'read'"
            if op == "remove_card":
                src["cards"].remove(c["card"])
                out.append({"op": op, "card": c["card"]})
                continue
            dst = point(c.get("to"))
            if dst is None:
                return f"{at}: no point {c.get('to')!r}; the points are {names()}"
            before = c.get("before")
            if before and before not in dst["cards"]:
                return f"{at}: card {before!r} is not under {dst['title']!r}"
            src["cards"].remove(c["card"])
            dst["cards"].insert(dst["cards"].index(before) if before else len(dst["cards"]), c["card"])
            out.append({"op": op, "card": c["card"], "to": ref(dst), **({"before": before} if before else {})})
        elif op == "add_card":
            dst = point(c.get("to"))
            if dst is None:
                return f"{at}: no point {c.get('to')!r}; the points are {names()}"
            kind = c.get("kind", "")
            words = (c.get("text") or "").strip()
            if kind not in ("verse", "note", "question") or not words:
                return f"{at}: give kind (verse, note or question) and text"
            card: dict[str, str] = {"op": op, "to": ref(dst), "kind": kind}
            if kind == "verse":
                refs = parse_refs(words)
                if not refs:
                    return f"{at}: {words!r} is not a Bible reference"
                lo, hi = refs[0].start, refs[0].end
                hi = (
                    store.scalar("SELECT max(vkey) FROM verse WHERE vkey BETWEEN ? AND ?", (lo, hi)) or hi
                )  # 'Ps 23': to its last verse
                a, b = api._osis(lo), api._osis(hi)
                card["ref"] = a if a == b else f"{a}-{b}"
            else:
                card["text"] = words[:2000]
            if c.get("before"):
                if c["before"] not in dst["cards"]:
                    return f"{at}: card {c['before']!r} is not under {dst['title']!r}"
                card["before"] = c["before"]
            dst["cards"].append(f"new{i}")
            out.append(card)
        elif op == "add_point":
            title = (c.get("title") or c.get("point") or "").strip()[:120]
            if not title:
                return f"{at}: give the new point's title"
            if point(title):
                return f"{at}: there is already a point {title!r}"
            anchor = point(c.get("before")) if c.get("before") else None
            if c.get("before") and anchor is None:
                return f"{at}: no point {c.get('before')!r}; the points are {names()}"
            points.insert(points.index(anchor) if anchor else len(points), {"id": "", "title": title, "cards": []})
            out.append({"op": op, "title": title, **({"before": ref(anchor)} if anchor else {})})
        else:  # rename_point, move_point, remove_point
            p = point(c.get("point"))
            if p is None:
                return f"{at}: no point {c.get('point')!r}; the points are {names()}"
            if op == "rename_point":
                title = (c.get("title") or "").strip()[:120]
                if not title:
                    return f"{at}: give the new title"
                out.append({"op": op, "point": ref(p), "title": title})
                p["title"] = title
            elif op == "move_point":
                anchor = point(c.get("before")) if c.get("before") else None
                if c.get("before") and anchor is None:
                    return f"{at}: no point {c.get('before')!r}; the points are {names()}"
                if anchor is p:
                    return f"{at}: a point cannot go before itself"
                points.remove(p)
                points.insert(points.index(anchor) if anchor else len(points), p)
                out.append({"op": op, "point": ref(p), **({"before": ref(anchor)} if anchor else {})})
            else:
                if p["cards"]:
                    return f"{at}: {p['title']!r} still holds {len(p['cards'])} cards; move or remove them first"
                points.remove(p)
                out.append({"op": op, "point": ref(p)})
    return out


def _plan_day(start: str, today: str, days: int) -> int:
    from datetime import date

    try:
        n = (date.fromisoformat(today) - date.fromisoformat(start)).days + 1
    except ValueError:
        return 1
    return min(days, max(1, n))


def _readings_line(readings: list[dict[str, Any]]) -> str:
    return "; ".join(
        f"[{r['label']}]({_verse_link(r['osis'])})" + (f" ({r['title']})" if r.get("title") else "") for r in readings
    )


def reading_plan(store: Store, action: str, plan: str | None = None, day: int | None = None) -> str:
    reader = READER.get() or {}
    progress: dict[str, Any] = reader.get("plans") or {}
    today = str(reader.get("today") or "")
    if action == "list":
        out = ["# Reading plans in the library"]
        for p in reading.plans():
            mine = progress.get(p["id"]) or {}
            following = (
                f" (they follow it: {len(mine.get('done') or [])} of {p['days']} days read)"
                if mine.get("start")
                else ""
            )
            out.append(f"- {p['title']} (id {p['id']}, {p['days']} days){following}: {p['description']}")
        return "\n".join(out) + "\nLink: /plans"
    if action == "day":
        if not plan or day is None:
            return "Error: give the plan id and the day."
        try:
            full = reading.plan(_req(store), plan)
        except HTTPException:
            return f"Error: no plan {plan!r}; 'list' names them."
        d = next((x for x in full["days"] if x["day"] == day), None)
        return (
            f"# {full['title']}, day {day}\n{_readings_line(d['readings'])}"
            if d
            else f"Day {day} is not in {full['title']}."
        )
    # today
    started = {k: v for k, v in progress.items() if isinstance(v, dict) and v.get("start")}
    if not started:
        return "The reader follows no reading plan yet. 'list' shows the plans; they start one at /plans."
    out = [f"# Today ({today or 'date unknown'})"]
    for pid, p in started.items():
        try:
            full = reading.plan(_req(store), pid)
        except HTTPException:
            continue
        if not full["days"]:
            continue  # a plan this library cannot build (the early church plan needs the fathers' citations)
        n = _plan_day(str(p["start"]), today, len(full["days"]))
        done = {d for d in p.get("done") or [] if isinstance(d, int)}
        behind = [d for d in range(1, n) if d not in done]
        d = full["days"][n - 1]
        out.append(f"\n## {full['title']}: day {n} of {len(full['days'])}" + (" (read)" if n in done else ""))
        out.append(_readings_line(d["readings"]))
        if behind:
            out.append(
                f"Not yet read from earlier days: {len(behind)} (days {', '.join(map(str, behind[:10]))}{'…' if len(behind) > 10 else ''})"
            )
    out.append("\nLink: /plans")
    return "\n".join(out)


def scholarship(store: Store, query: str) -> str:
    works = online.scholarship(query)
    if works is None:
        return "OpenAlex could not be reached; answer from the library alone."
    if not works:
        return f"OpenAlex has no scholarly work matching {query!r}. Try the reference with a different subject word."
    out = [f"# Modern scholarship on {query!r} (OpenAlex; secondary sources)"]
    for w in works:
        who = ", ".join(w["authors"]) + (" et al." if w["more_authors"] else "")
        out.append(
            f'- {who or "Unknown author"} ({w["year"] or "n.d."}), "{w["title"]}"'
            + (f", {w['venue']}" if w["venue"] else "")
            + f". Cited {w['cited_by']} times. Link: {w['url']}"
            + (f" (free to read: {w['free_url']})" if w["free_url"] and w["free_url"] != w["url"] else "")
            + (f"\n  Abstract: {w['abstract']}" if w["abstract"] else "")
        )
    return "\n".join(out)


def jewish_sources(store: Store, reference: str) -> str:
    refs = parse_refs(reference)
    if not refs:
        return f"Could not read {reference!r} as a Bible reference."
    osis = api._osis(refs[0].start)
    if osis.split(".")[0] not in online.SEFARIA_BOOKS:
        return "Sefaria links Jewish writings to the Hebrew Bible only; give an Old Testament verse."
    data = online.jewish(store, osis)
    if data is None:
        return "Sefaria could not be reached; answer from the library alone."
    if not data["sources"]:
        return f"Sefaria links no Targum, Mishnah, Talmud, Midrash or commentary to {_label(osis)}."
    out = [f"# Jewish readers of {_label(osis)} (Sefaria: {data['ref']}) link: {data['url']}"]
    for e in data["sources"]:
        when = f"c. {e['year']}" if e.get("year") is not None else "date unknown"
        line = f"- [{e['kind']}] {e['title']} ({when}), {e['ref']}: {e['url']}"
        if e.get("text"):
            line += f'\n  "{e["text"]}" (tr. {e.get("translation")}, {e.get("licence")})'
        out.append(line)
    return "\n".join(out)


def art(store: Store, query: str) -> str:
    images = online.art(query)
    if images is None:
        return "Wikimedia Commons could not be reached."
    if not images:
        return f"No freely licensed image on Wikimedia Commons matches {query!r}."
    out = [f"# Images for {query!r} (Wikimedia Commons)"]
    for i in images:
        out.append(
            f"- {i['title']}. Artist: {i['artist'] or 'unknown'}"
            + (f", {i['date']}" if i["date"] else "")
            + f". Licence: {i['licence']}. Page: {i['page']} Thumb: {i['thumb']}"
        )
    return "\n".join(out)


def tour(store: Store, title: str, steps: list[dict[str, str]]) -> str:
    """Check a tour the assistant wrote and hand it to the reader's browser, which plays it stop by stop."""
    if not 2 <= len(steps) <= 10:
        return "Error: a tour has 2 to 10 stops."
    out: list[dict[str, Any]] = []
    problems: list[str] = []
    for i, s in enumerate(steps, 1):
        stop: dict[str, Any] = {"title": s["title"].strip()[:80], "text": s["text"].strip()[:700]}
        if s.get("passage"):
            refs = parse_refs(s["passage"])
            if not refs:
                problems.append(f"stop {i}: {s['passage']!r} is not a passage")
                continue
            r = refs[0]
            first = api._osis(r.start)
            last = store.one(
                "SELECT osis FROM verse WHERE vkey <= ? AND verse > 0 ORDER BY vkey DESC LIMIT 1", (r.end,)
            )
            stop["osis"] = first
            stop["end"] = (last or {}).get("osis") or first
            stop["label"] = _span(r.start, api._verse_key(stop["end"]))
        elif s.get("link"):
            if not str(s["link"]).startswith("/"):
                problems.append(f"stop {i}: a link must be an app path beginning with '/'")
                continue
            stop["link"] = s["link"]
        if s.get("map"):
            stop["map"] = {"ref": s["map"]} if parse_refs(s["map"]) else {"person": s["map"]}
        out.append(stop)
    if problems:
        return "Error: " + "; ".join(problems) + ". Fix those stops and build the tour again."
    ACTION.set({"type": "tour", "title": title.strip()[:80], "steps": out})
    return f"The tour “{title}” is ready in the reader's app: {len(out)} stops. Tell them in a sentence; do not repeat the stops."


#: tools the reader turns on in Settings (offered to the assistant only then)
OPT_IN = {"jewish_sources": "jewish"}


def offered() -> list[dict[str, Any]]:
    """The tools for this question: all of them, less the ones the reader has not turned on."""
    reader = READER.get() or {}
    return [t for t in TOOLS if t["name"] not in OPT_IN or reader.get(OPT_IN[t["name"]])]


def passage_osis(store: Store, verse: str) -> list[str]:
    """Every verse of a reference, at most 80 ('John 3:16-18' → three ids); [] when it is not one."""
    refs = parse_refs(verse)
    if not refs:
        return []
    rows = store.all(
        "SELECT osis FROM verse WHERE vkey BETWEEN ? AND ? AND verse > 0 ORDER BY vkey LIMIT 81",
        (refs[0].start, refs[0].end),
    )
    return [r["osis"] for r in rows][:80]


FUNCTIONS: dict[str, Callable[..., str]] = {
    "tour": tour,
    "scholarship": scholarship,
    "jewish_sources": jewish_sources,
    "art": art,
    "commentary": commentary,
    "cross_references": cross_references,
    "study": study_tool,
    "reading_plan": reading_plan,
    "search_texts": search_texts,
    "read_passage": read_passage,
    "study_verse": study_verse,
    "word_study": word_study,
    "read_work": read_work,
    "lookup_history": lookup_history,
    "book_overview": book_overview,
    "timeline": timeline,
    "compare_translations": compare_translations,
    "fathers_on": fathers_on,
    "passage_guide": passage_guide,
    "grammar_search": grammar_search,
    "topic": topic,
    "gospel_parallels": gospel_parallels,
    "word_meanings": word_meanings,
    "manuscripts": manuscripts,
    "show_in_app": show_in_app,
    "map": map_places,
    "pins": pins_tool,
    "notes": lambda store, **args: notes_tool([], args)[0],  # run by the chat with the reader's notes (agent.py)
    "manuscript_text": manuscript_text,
    "bible_people_places": bible_people_places,
    "rulers": rulers,
    "wikipedia": wikipedia,
}

#: characters per result; Wikipedia sections are passed on whole so nothing in an article is out of reach
LIMITS = {
    "read_work": READ_WORK_BUDGET + 20_000,
    "topic": 30_000,
    "gospel_parallels": 30_000,
    "passage_guide": 30_000,
    "grammar_search": 20_000,
    "wikipedia": 60_000,
    "fathers_on": 30_000,
    "compare_translations": 20_000,
    "book_overview": 20_000,
    "commentary": 24_000,
    "jewish_sources": 20_000,
    "scholarship": 14_000,
    "study": 20_000,
}


def _item_ok(v: Any, items: dict[str, Any]) -> bool:
    """One item of an array argument: a string, or an object whose fields are strings (as its schema lists)."""
    if items.get("type") != "object":
        return isinstance(v, str)
    props = items.get("properties", {})
    return (
        isinstance(v, dict)
        and all(k in props and isinstance(x, str) for k, x in v.items())
        and all(k in v for k in items.get("required", []))
    )


def validate(name: str, args: Any) -> str | None:
    """Return an error message if the arguments don't fit the tool's schema (model output is untrusted)."""
    spec = next((t for t in TOOLS if t["name"] == name), None)
    if spec is None:
        return f"unknown tool {name!r}"
    if not isinstance(args, dict):
        return "arguments must be a JSON object"
    props = spec["parameters"]["properties"]
    for key in spec["parameters"]["required"]:
        if key not in args:
            return f"missing argument {key!r}"
    for key, value in args.items():
        if key not in props:
            return f"unexpected argument {key!r}"
        kind = props[key]["type"]
        items = props[key].get("items", {})
        ok = {
            "string": isinstance(value, str),
            "integer": isinstance(value, int) and not isinstance(value, bool),
            "array": isinstance(value, list) and all(_item_ok(v, items) for v in value),
        }[kind]
        if not ok:
            what = (
                "list of objects with " + ", ".join(items.get("properties", {}))
                if items.get("type") == "object"
                else kind
            )
            return f"argument {key!r} must be a {what}"
        if "enum" in props[key] and value not in props[key]["enum"]:
            return f"argument {key!r} must be one of {props[key]['enum']}"
    return None


def run(store: Store, name: str, args: Any) -> tuple[str, bool]:
    """Execute a tool → (text, is_error)."""
    ACTION.set(None)
    error = validate(name, args)
    if error:
        return f"Error: {error}", True
    try:
        text = FUNCTIONS[name](store, **args)
    except Exception as e:  # a tool failure must not end the conversation
        return f"Error: {type(e).__name__}: {e}", True
    limit = LIMITS.get(name, MAX_RESULT)
    return (text if len(text) <= limit else text[:limit] + "\n…(truncated)"), False
