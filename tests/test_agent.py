"""The study assistant: tools over the database, input validation, URL safety, and the provider loop."""

from __future__ import annotations

import json

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from test_api import FIXTURE

from testimonia import db
from testimonia.ingest import finalize
from testimonia.ingest.base import Context
from testimonia.server import agent, agent_tools
from testimonia.server.app import create_app
from testimonia.server.store import Store
from testimonia.sources import load


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    path = tmp_path_factory.mktemp("agent") / "core.db"
    con = db.create_core(path)
    con.executescript(FIXTURE)
    finalize.run(Context(con=con, manifest=load()))
    con.close()
    return path


@pytest.fixture(scope="module")
def store(built):
    return Store(built)


@pytest.fixture
def client(built):
    with TestClient(create_app(built, dist=built.parent / "no-dist")) as c:
        yield c


def test_tools_answer_from_the_library(store):
    text, err = agent_tools.run(store, "read_passage", {"reference": "John 1:18", "translations": ["kjva"]})
    assert not err
    assert "John 1:18 (kjva) No man hath seen God" in text
    text, _ = agent_tools.run(store, "study_verse", {"reference": "John 1:18"})
    assert "θεὸς" in text
    assert "Irenaeus" in text
    assert "Flavius Josephus" in text  # listed with the Jewish & Roman writers
    text, _ = agent_tools.run(store, "search_texts", {"query": "begotten", "scope": "bible"})
    assert "[John 1:18](/read/John/1?v=John.1.18)" in text
    text, _ = agent_tools.run(store, "word_study", {"word": "G3439"})
    assert "μονογενής" in text
    text, _ = agent_tools.run(store, "lookup_history", {"name": "josephus"})
    assert "Flavius Josephus: born 37, died 100" in text
    text, _ = agent_tools.run(store, "read_work", {"edition": "irenaeus.haer@anf01", "section": 1})
    assert "the only-begotten God" in text


@pytest.mark.parametrize(
    ("name", "args", "error"),
    [
        ("nope", {}, "unknown tool"),
        ("read_passage", {}, "missing argument 'reference'"),
        ("read_passage", {"reference": 3}, "must be a string"),
        ("search_texts", {"query": "x", "scope": "everywhere"}, "must be one of"),
        ("read_work", {"edition": "x", "section": "1"}, "must be a integer"),
        ("study_verse", {"reference": "John 1:1", "extra": 1}, "unexpected argument"),
        ("study_verse", ["John 1:1"], "must be a JSON object"),
    ],
)
def test_tool_inputs_are_validated(store, name, args, error):
    text, is_error = agent_tools.run(store, name, args)
    assert is_error
    assert error in text


def test_tools_over_http(client):
    spec = client.get("/api/agent/tools").json()
    assert {t["name"] for t in spec["tools"]} == set(agent_tools.FUNCTIONS)
    assert "Testimonia" in spec["system"]
    r = client.post("/api/agent/tool", json={"name": "lookup_history", "input": {"name": "Destruction"}}).json()
    assert r["is_error"] is False
    assert "Destruction of the Second Temple" in r["content"]


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:11434/v1",
        "https://localhost/v1",
        "https://10.0.0.5/v1",
        "https://169.254.169.254/latest",
        "https://100.101.102.103/v1",  # Tailscale / carrier-grade NAT
        "https://[::ffff:10.0.0.1]/v1",  # IPv4-mapped private
        "https://[fd7a:115c:a1e0::1]/v1",  # Tailscale IPv6
        "https://user:pw@example.com/v1",
        "ftp://x",
    ],
)
def test_public_server_refuses_private_urls(url):
    with pytest.raises(HTTPException):
        agent.check_base_url(url, allow_private=False)


def test_public_url_is_pinned_to_the_checked_address(monkeypatch):
    monkeypatch.setattr(agent.socket, "getaddrinfo", lambda *a, **k: [(2, 1, 6, "", ("93.184.215.14", 443))])
    url, pin = agent.resolve_base_url("https://models.example.com/v1/", allow_private=False)
    assert (url, pin) == ("https://models.example.com/v1", "93.184.215.14")
    target, headers, ext = agent.pinned_request(url + "/chat/completions", pin, {"A": "1"})
    assert target == "https://93.184.215.14/v1/chat/completions"
    assert headers == {"A": "1", "Host": "models.example.com"}
    assert ext == {"sni_hostname": "models.example.com"}


def test_hostname_resolving_to_a_private_address_is_refused(monkeypatch):
    monkeypatch.setattr(agent.socket, "getaddrinfo", lambda *a, **k: [(2, 1, 6, "", ("100.64.0.7", 443))])
    with pytest.raises(HTTPException):
        agent.resolve_base_url("https://innocent.example.com/v1", allow_private=False)


def test_local_server_may_call_local_models():
    assert agent.check_base_url("http://localhost:11434/v1/", allow_private=True) == "http://localhost:11434/v1"


def test_chat_rejects_bad_requests(client):
    q = {"messages": [{"role": "user", "content": "hi"}]}
    assert client.post("/api/agent/chat", json=q).status_code == 401  # Claude needs a key
    assert client.post("/api/agent/chat", json={**q, "provider": "openai"}).status_code == 400  # needs base_url
    private = {**q, "provider": "openai", "base_url": "http://127.0.0.1:11434/v1", "model": "llama3"}
    assert client.post("/api/agent/chat", json=private).status_code == 400  # public server: no private hosts
    last_not_user = {"messages": [{"role": "assistant", "content": "hi"}]}
    assert client.post("/api/agent/chat", json=last_not_user, headers={"X-Api-Key": "k"}).status_code == 400


def _sse(chunks: list[dict]) -> bytes:
    return "".join(f"data: {json.dumps(c)}\n\n" for c in chunks).encode() + b"data: [DONE]\n\n"


async def test_openai_compatible_loop_runs_tools(store, monkeypatch):
    """First reply calls a tool (streamed in pieces); the second answers in text using the tool result."""
    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        seen.append(body)
        assert request.headers["Authorization"] == "Bearer secret"
        if len(seen) == 1:
            args = json.dumps({"reference": "John 1:18", "translations": ["kjva"]})
            chunks = [
                {
                    "choices": [
                        {
                            "delta": {
                                "tool_calls": [
                                    {
                                        "index": 0,
                                        "id": "c1",
                                        "function": {"name": "read_passage", "arguments": args[:10]},
                                    }
                                ]
                            }
                        }
                    ]
                },
                {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": args[10:]}}]}}]},
            ]
        else:
            tool_msg = body["messages"][-1]
            assert tool_msg["role"] == "tool"
            assert "No man hath seen God" in tool_msg["content"]
            chunks = [
                {"choices": [{"delta": {"content": "See "}}]},
                {"choices": [{"delta": {"content": "[John 1:18]."}}]},
            ]
        return httpx.Response(200, content=_sse(chunks), headers={"content-type": "text/event-stream"})

    real = httpx.AsyncClient
    monkeypatch.setattr(agent.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    events = [
        e
        async for e in agent._openai(
            store, "secret", "https://example.org/v1", "m", "sys", [{"role": "user", "content": "q"}]
        )
    ]
    kinds = [e["type"] for e in events]
    assert kinds == ["tool", "text", "text", "done"]
    assert events[0]["summary"] == "read passage: John 1:18"
    assert "".join(e["text"] for e in events if e["type"] == "text") == "See [John 1:18]."
    assert seen[0]["tools"][0]["type"] == "function"
    assert seen[0]["messages"][0] == {"role": "system", "content": "sys"}


async def test_openai_compatible_without_tool_support(store, monkeypatch):
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if "tools" in json.loads(request.content):
            return httpx.Response(400, json={"error": {"message": "tools not supported"}})
        return httpx.Response(200, content=_sse([{"choices": [{"delta": {"content": "Plain answer"}}]}]))

    real = httpx.AsyncClient
    monkeypatch.setattr(agent.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    events = [
        e
        async for e in agent._openai(
            store, None, "http://localhost:11434/v1", "m", "s", [{"role": "user", "content": "q"}]
        )
    ]
    assert [e["type"] for e in events] == ["notice", "text", "done"]
    assert calls["n"] == 2


def test_cors_only_for_listed_front_ends(built, monkeypatch):
    monkeypatch.setenv("TESTIMONIA_CORS_ORIGINS", "https://testimonia.web.app")
    with TestClient(create_app(built, dist=built.parent / "no-dist")) as c:
        pre = {"Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,x-api-key"}
        ok = c.options("/api/agent/chat", headers={"Origin": "https://testimonia.web.app", **pre})
        assert ok.headers["access-control-allow-origin"] == "https://testimonia.web.app"
        bad = c.options("/api/agent/chat", headers={"Origin": "https://evil.example", **pre})
        assert "access-control-allow-origin" not in bad.headers


def test_chat_stream_is_not_gzipped(client):
    """gzip buffered the event stream until the end; the chat must stream uncompressed (other API calls stay gzipped)."""
    r = client.post(
        "/api/agent/chat",
        json={
            "provider": "openai",
            "model": "m",
            "base_url": "http://localhost:1/v1",
            "messages": [{"role": "user", "content": "hi"}],
        },
        headers={"Accept-Encoding": "gzip"},
    )
    assert "gzip" not in r.headers.get("content-encoding", "")
    big = client.get("/api/agent/tools", headers={"Accept-Encoding": "gzip"})  # well over the 1 KB threshold
    assert big.headers.get("content-encoding") == "gzip"


def _wiki(monkeypatch, extract: str) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.params.get("list") == "search":
            return httpx.Response(
                200, json={"query": {"search": [{"title": "Sosthenes"}, {"title": "Sosthenes (disambiguation)"}]}}
            )
        assert request.url.params.get("titles") == "Sosthenes"
        return httpx.Response(200, json={"query": {"pages": [{"title": "Sosthenes", "extract": extract}]}})

    monkeypatch.setattr(agent_tools, "_wiki_client", lambda: httpx.Client(transport=httpx.MockTransport(handler)))


ARTICLE = (
    "Sosthenes was the chief ruler of the synagogue at Corinth.\n\n"
    "== Biblical accounts ==\nHe is beaten before Gallio (Acts 18:17).\n\n"
    "=== In 1 Corinthians ===\nPaul names him as co-sender.\n\n"
    "== Tradition ==\nEusebius lists a Sosthenes among the Seventy.\n\n"
    "== References ==\n"
)


def test_wikipedia_gives_the_introduction_and_the_sections(monkeypatch):
    _wiki(monkeypatch, ARTICLE)
    text, is_error = agent_tools.run(None, "wikipedia", {"query": "Sosthenes"})  # type: ignore[arg-type]
    assert not is_error
    assert "https://en.wikipedia.org/wiki/Sosthenes" in text
    assert "secondary source" in text
    assert "chief ruler of the synagogue" in text
    assert "Sections (read any of them" in text
    assert "Biblical accounts; In 1 Corinthians; Tradition" in text  # empty "References" is left out
    assert "beaten before Gallio" not in text  # sections are read on request
    assert "Sosthenes (disambiguation)" in text


def test_wikipedia_reads_a_section_in_full(monkeypatch):
    _wiki(monkeypatch, ARTICLE)
    text, _ = agent_tools.run(None, "wikipedia", {"query": "Sosthenes", "section": "biblical"})  # type: ignore[arg-type]
    assert "## Biblical accounts" in text
    assert "beaten before Gallio" in text
    assert "### In 1 Corinthians" in text  # subsections come with their section
    assert "Eusebius" not in text
    text, _ = agent_tools.run(None, "wikipedia", {"query": "Sosthenes", "section": "nope"})  # type: ignore[arg-type]
    assert "No section 'nope'" in text


def test_wikipedia_offline(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no network", request=request)

    monkeypatch.setattr(agent_tools, "_wiki_client", lambda: httpx.Client(transport=httpx.MockTransport(handler)))
    text, is_error = agent_tools.run(None, "wikipedia", {"query": "x"})  # type: ignore[arg-type]
    assert "could not be reached" in text
    assert not is_error


def test_new_study_tools(store):
    text, is_error = agent_tools.run(store, "compare_translations", {"reference": "John 1:1-9"})
    assert "at most three verses" in text
    for name, args in (
        ("book_overview", {"book": "John"}),
        ("timeline", {"from_year": 30, "to_year": 400}),
        ("compare_translations", {"reference": "John 1:1"}),
        ("fathers_on", {"reference": "John 1:1", "before_year": 325}),
        ("passage_guide", {"reference": "John 1:1-18"}),
        ("grammar_search", {"word": "G2316", "book": "John"}),
        ("topic", {"subject": "a"}),
        ("gospel_parallels", {"query": "John 1:1"}),
        ("word_meanings", {"word": "G3056"}),
        ("manuscripts", {"query": "John 1:1"}),
        ("manuscripts", {"query": "P52"}),
        ("bible_people_places", {"name": "John"}),
    ):
        text, is_error = agent_tools.run(store, name, args)
        assert not is_error, (name, text)
        assert text.strip(), name
    assert agent_tools.validate("timeline", {"from_year": "30", "to_year": 50}) is not None


def test_grammar_search_rejects_unknown_features(store):
    text, _ = agent_tools.run(store, "grammar_search", {"word": "λύω", "tense": "banana"})
    assert "Unknown tense 'banana'" in text
    assert "aorist" in text


def test_show_in_app_accepts_only_app_pages(store):
    assert "Opened" in agent_tools.show_in_app(store, "/atlas?place=jerusalem")
    for bad in ("https://evil.example", "//evil.example", "/admin", '/read/John/1"><script>'):
        with pytest.raises(ValueError, match="not a Testimonia page"):
            agent_tools.show_in_app(store, bad)


def test_notes_tool_lists_and_validates_changes():
    notes = [
        agent.NoteIn(osis="John.1.9", text="the true light", highlight="gold"),
        agent.NoteIn(osis="Rom.8.28", text="all things", highlight=None),
    ]
    text, err = agent_tools.notes_tool(notes, {"action": "list"})
    assert not err
    assert "John 1:9" in text
    assert "Rom" in text
    text, _ = agent_tools.notes_tool(notes, {"action": "list", "query": "light"})
    assert "John 1:9" in text
    assert "all things" not in text
    text, _ = agent_tools.notes_tool(notes, {"action": "list", "verse": "Romans"})
    assert "all things" in text
    assert "light" not in text
    assert agent_tools.notes_tool([], {"action": "list"})[0].startswith("The reader has no notes")
    assert agent_tools.notes_tool(notes, {"action": "add", "verse": "John 3:16", "text": "x"}) == (
        "Added to the reader's note on John 3:16 (it updates in their browser).",
        False,
    )
    assert agent_tools.notes_tool(notes, {"action": "add", "verse": "nonsense", "text": "x"})[1]
    assert agent_tools.notes_tool(notes, {"action": "add", "verse": "John 3:16", "text": " "})[1]
    assert agent_tools.notes_tool(notes, {"action": "highlight", "verse": "John 3:16", "color": "plaid"})[1]
    assert agent_tools.note_osis("Jn 3:16") == "John.3.16"


def test_cross_references_and_commentary(store):
    text, err = agent_tools.run(store, "cross_references", {"reference": "John 1:1"})
    assert not err
    assert "[Genesis 1:1](/read/Gen/1?v=Gen.1.1)" in text or "Gen 1:1" in text
    assert "300 votes" in text
    text, _ = agent_tools.run(store, "cross_references", {"reference": "John 1:1-5"})
    assert "from v. 1" in text  # a passage says which verse each link comes from
    text, err = agent_tools.run(store, "commentary", {"reference": "John 1:1", "who": "classic"})
    assert not err
    assert "No commentary" in text  # the fixture has none: said plainly, not invented


READER = {
    "studies": [
        {
            "id": "s1",
            "label": "John 1:1–18",
            "title": "The Word",
            "method": "In depth",
            "at": "Observe",
            "finished": False,
            "updated": "2026-11-17T10:00:00Z",
            "steps": [
                {
                    "id": "read",
                    "title": "Read",
                    "prompt": "What is happening?",
                    "answer": "The Word was God",
                    "help": "",
                },
                {"id": "observe", "title": "Observe", "prompt": "What do you notice?", "answer": "", "help": ""},
            ],
            "questions": ["Who is the Word?"],
        }
    ],
    "plans": {"nt90": {"start": "2026-11-16", "done": []}},  # the fixture's plan is two days long
    "today": "2026-11-17",
}


def test_study_tool_reads_and_changes_the_readers_study(store):
    agent_tools.READER.set(READER)
    text, err = agent_tools.run(store, "study", {"action": "list"})
    assert not err
    assert "John 1:1–18" in text
    assert "/study/s1" in text
    text, _ = agent_tools.run(store, "study", {"action": "read", "study": "John 1:14"})
    assert "Their thoughts: The Word was God" in text
    assert "Who is the Word?" in text
    text, _ = agent_tools.run(store, "study", {"action": "add_questions", "questions": ["Why light?"]})
    assert "Added 1 questions" in text
    assert agent_tools.ACTION.get() == {"type": "study", "id": "s1", "questions": ["Why light?"]}
    text, _ = agent_tools.run(store, "study", {"action": "keep", "step": "nowhere", "text": "x"})
    assert text.startswith("Error")
    agent_tools.READER.set({})
    assert "no Bible studies" in agent_tools.run(store, "study", {"action": "list"})[0]


def test_study_tool_rearranges_a_board(store):
    board = {
        "id": "b1",
        "label": "Adoption",
        "method": "Topic",
        "at": "the board",
        "finished": False,
        "updated": "2026-12-15T10:00:00Z",
        "steps": [
            {
                "id": "p1",
                "title": "Key passages",
                "prompt": "",
                "answer": "",
                "help": "",
                "cards": [{"id": "c1", "kind": "verse", "text": "Rom.8.15"}],
            },
            {"id": "p2", "title": "Living it out", "prompt": "", "answer": "", "help": "", "cards": []},
        ],
        "questions": [],
    }
    agent_tools.READER.set({"studies": [board]})
    text, _ = agent_tools.run(store, "study", {"action": "read", "study": "Adoption"})
    assert "(point id: p1)" in text
    assert "[card c1] verse: Rom.8.15" in text
    changes = [
        {"op": "add_point", "title": "Abba, Father", "before": "Living it out"},
        {"op": "move_card", "card": "c1", "to": "Abba, Father"},
        {"op": "add_card", "to": "abba, father", "kind": "verse", "text": "Galatians 4:6", "before": "c1"},
        {"op": "add_card", "to": "p2", "kind": "verse", "text": "John 1"},
        {"op": "rename_point", "point": "p2", "title": "Living as sons"},
    ]
    text, err = agent_tools.run(store, "study", {"action": "arrange", "study": "b1", "changes": changes})
    assert not err
    assert text.startswith("Rearranged the study of Adoption"), text
    assert agent_tools.ACTION.get() == {
        "type": "study",
        "id": "b1",
        "changes": [
            {"op": "add_point", "title": "Abba, Father", "before": "p2"},
            {"op": "move_card", "card": "c1", "to": "Abba, Father"},  # a new point: found by its title in the browser
            {"op": "add_card", "to": "Abba, Father", "kind": "verse", "ref": "Gal.4.6", "before": "c1"},
            {
                "op": "add_card",
                "to": "p2",
                "kind": "verse",
                "ref": "John.1.1-John.1.18",
            },  # a chapter: to its last verse
            {"op": "rename_point", "point": "p2", "title": "Living as sons"},
        ],
    }
    # mistakes are named, so the model can put them right; nothing is sent
    agent_tools.ACTION.set(None)
    for bad, says in [
        ({"op": "move_card", "card": "nope", "to": "p2"}, "no card 'nope'"),
        ({"op": "move_card", "card": "c1", "to": "Elsewhere"}, "the points are 'Key passages', 'Living it out'"),
        ({"op": "remove_point", "point": "p1"}, "still holds 1 cards"),
        ({"op": "add_card", "to": "p1", "kind": "verse", "text": "not a verse"}, "not a Bible reference"),
        ({"op": "shuffle"}, "op must be one of"),
    ]:
        text, _ = agent_tools.run(store, "study", {"action": "arrange", "study": "b1", "changes": [bad]})
        assert text.startswith("Error"), text
        assert says in text, text
    assert agent_tools.ACTION.get() is None
    assert agent_tools.validate(
        "study", {"action": "arrange", "changes": [{"op": "move_point", "point": 3}]}
    )  # fields are text
    agent_tools.READER.set({})


def test_reading_plan_tool(store):
    agent_tools.READER.set(READER)
    text, err = agent_tools.run(store, "reading_plan", {"action": "today"})
    assert not err
    assert "day 2 of 2" in text
    assert "Not yet read from earlier days: 1 (days 1)" in text
    text, _ = agent_tools.run(store, "reading_plan", {"action": "list"})
    assert "they follow it" in text
    agent_tools.READER.set({})
    assert "follows no reading plan" in agent_tools.run(store, "reading_plan", {"action": "today"})[0]


def test_the_assistant_builds_a_tour(store, client):
    steps = [
        {"title": "The Word", "text": "John opens like Genesis.", "passage": "John 1:1-18", "map": "John 1"},
        {"title": "In the beginning", "text": "The first words of the Bible.", "passage": "Genesis 1:1"},
        {"title": "The atlas", "text": "Where it happened.", "link": "/atlas?place=jerusalem", "map": "Peter"},
    ]
    text, err = agent_tools.run(store, "tour", {"title": "John and Genesis", "steps": steps})
    assert not err
    assert "3 stops" in text
    action = agent_tools.ACTION.get()
    assert action["type"] == "tour"
    first, second, third = action["steps"]
    assert first["osis"] == "John.1.1"
    assert first["end"] == "John.1.18"  # the last verse the library has in the range
    assert first["map"] == {"ref": "John 1"}
    assert second["osis"] == second["end"] == "Gen.1.1"
    assert third["link"] == "/atlas?place=jerusalem"
    assert third["map"] == {"person": "Peter"}
    # a stop that cannot be found is sent back to be fixed, and nothing reaches the browser
    agent_tools.ACTION.set(None)
    bad = [*steps[:2], {"title": "?", "text": "?", "passage": "Hezekiah 4:4"}]
    text, _ = agent_tools.run(store, "tour", {"title": "x", "steps": bad})
    assert text.startswith("Error: stop 3")
    assert agent_tools.ACTION.get() is None
    # malformed input is refused before it runs
    assert agent_tools.validate("tour", {"title": "x", "steps": ["just a string"]})
    assert agent_tools.validate("tour", {"title": "x", "steps": [{"title": "no text"}]})
    assert agent_tools.validate("tour", {"title": "x", "steps": [{"title": "a", "text": "b", "colour": "red"}]})
    assert agent._navigation("tour", {"title": "x", "steps": steps}, False, {"type": "tour"}) == {"type": "tour"}


def test_highlighting_a_whole_passage(store, client):
    assert agent_tools.passage_osis(store, "John 1:1-18") == ["John.1.1", "John.1.18"]
    nav = agent._navigation(
        "notes", {"action": "highlight", "verse": "John 1:1-18", "color": "gold"}, False, None, store
    )
    assert nav == {"type": "highlights", "osis": ["John.1.1", "John.1.18"], "highlight": "gold"}
    one = agent._navigation("notes", {"action": "highlight", "verse": "John 1:1", "color": "gold"}, False, None, store)
    assert one["type"] == "note"
    r = client.post(
        "/api/agent/tool",
        json={"name": "notes", "input": {"action": "highlight", "verse": "John 1:1-18", "color": "blue"}, "notes": []},
    ).json()
    assert r["action"]["osis"] == ["John.1.1", "John.1.18"]


def test_notes_over_http_returns_the_verse(client):
    r = client.post(
        "/api/agent/tool",
        json={"name": "notes", "input": {"action": "remove", "verse": "John 1:1"}, "notes": []},
    ).json()
    assert r["osis"] == "John.1.1"
    assert not r["is_error"]


def test_map_tool_needs_something_to_map(store):
    text, err = agent_tools.run(store, "map", {})
    assert err
    assert "passage" in text


def test_map_tool_reports_unknown_places(store):
    _text, err = agent_tools.run(store, "map", {"places": ["Nowhere-at-all"]})
    assert err
    assert agent_tools.ACTION.get() is None


def test_pins_list_and_show_without_pins(store):
    agent_tools.PINS.set([])
    assert "no pinned places" in agent_tools.run(store, "pins", {"action": "list"})[0]
    assert "no pinned places" in agent_tools.run(store, "pins", {"action": "show"})[0]


def test_places_in_needs_a_passage(client):
    assert client.get("/api/places/in").status_code == 404
