"""Check the evidence a reviewer read and derive its ordinal comparison.

Matching a passage to a supplied primary record checks transcription only.
Whether a result supports the stated interpretation requires source review.
"""
from __future__ import annotations

import json
import re
import unicodedata

from commit_criteria import PERFORMANCE

SIDES = {"a", "b"}
READING = {"ref", "locator", "quote", "question", "finding", "challenge"}


def unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate JSON field")
    return obj


def has_content(value):
    return isinstance(value, str) and any(c.isalnum() for c in value)


def complete(row, fields):
    return (isinstance(row, dict) and set(row) == fields
            and all(has_content(value) for value in row.values()))


def read_sources(text):
    """Index exact excerpts separately for each candidate and source location."""
    sources = json.loads(text, object_pairs_hook=unique_fields)
    if not isinstance(sources, dict) or set(sources) != SIDES:
        raise ValueError("provide primary material for both a and b")
    index = {}
    for side, rows in sources.items():
        if not isinstance(rows, list) or not rows:
            raise ValueError("missing source excerpts for " + side)
        for row in rows:
            if not complete(row, {"ref", "locator", "text"}):
                raise ValueError("each primary source needs a ref, locator and text")
            if row["ref"].strip() == "https://example.org/reference":
                raise ValueError("a seed placeholder is not a source")
            key = (side, row["ref"].strip(), row["locator"].strip())
            if key in index:
                raise ValueError("ambiguous source location for " + side)
            index[key] = row["text"]
    return index


def passage_text(text):
    return " ".join(unicodedata.normalize("NFC", text).split())


def matches_passage(quote, original, *, ignore_spacing=False):
    """Treat optional copied text as a check on the selected source."""
    excerpt = passage_text(quote)
    if not excerpt:
        return True  # An empty optional field selects the whole passage.
    passage = passage_text(original)
    if excerpt == passage:
        return True
    if not has_content(excerpt):
        return False

    def sentence(text):
        pattern = re.escape(text)
        if ignore_spacing:
            compact = text.replace(" ", "")
            if compact not in passage.replace(" ", ""):
                return False
            pattern = r" ?".join(map(re.escape, compact))
        return re.search(r"(?:^|(?<=[.!?:] )|(?<=[。！？：]))" + pattern
                         + r'(?:$|(?<=[.!?])(?= )|(?<=[.!?]["”])(?= )|(?<=[。！？])|(?<=[。！？][」”])|(?=\.(?: |$)|。))',
                         passage) is not None

    # Quotes may belong to the original sentence or to its transcription.
    if sentence(excerpt):
        return True
    if (excerpt[0], excerpt[-1]) in {('"', '"'), ("“", "”"), ("「", "」")}:
        if excerpt[-2] in ".!?。！？" and excerpt in passage:
            return True  # The source introduces a complete sentence in direct speech.
        return sentence(excerpt[1:-1].strip())
    return False


def bind_passages(research, sources, spacing_review):
    """Resolve each raw reading once. Never fill in the reviewer's findings."""
    if not isinstance(research, dict) or set(research) != SIDES:
        return "research for both ideas is required before scoring"
    for side, row in research.items():
        if not isinstance(row, dict) or not all(has_content(row.get(k)) for k in ("ref", "locator")):
            return "identify the source for %s by ref and locator" % side
        for key in ("ref", "locator"):
            row[key] = row[key].strip()
        original = sources.get((side, row["ref"], row["locator"]))
        if original is None:
            return "unknown ref or locator for %s in sources.json" % side
        quote = row.get("quote")
        if quote is not None:
            if not isinstance(quote, str):
                return "quotation for %s must be text" % side
            if not matches_passage(quote, original):
                if not matches_passage(quote, original, ignore_spacing=True):
                    return ("quotation for %s does not match a complete sentence in sources.json. "
                            "Select the passage by ref and locator, or quote the full sentence." % side)
                spacing_review.append(side)
        row["quote"] = original


def derive_vote(scores, criteria):
    """Pareto comparison, with neither imputation nor compensating weights."""
    if not isinstance(scores, dict) or set(scores) != set(criteria) or not scores:
        raise ValueError("scores must cover exactly the committed criteria")
    directions = set()
    for name, pair in scores.items():
        if not isinstance(pair, dict) or set(pair) != SIDES:
            raise ValueError("score both sides of " + name)
        for side, row in pair.items():
            if not isinstance(row, dict):
                raise ValueError("expected score and reason for %s, %s" % (name, side))
            fields = {"score", "reason"}
            if name == PERFORMANCE and row.get("score") is not None:
                fields.update(("estimate", "uncertainty"))
                if not has_content(row.get("estimate")) or not has_content(row.get("uncertainty")):
                    raise ValueError("a performance grade needs an algorithmic estimate and uncertainty")
            if set(row) != fields:
                raise ValueError("unexpected grade fields for %s, %s" % (name, side))
            value = row["score"]
            if value is not None and (type(value) is not int or value not in (0, 1, 2)):
                raise ValueError("score must be 0, 1, 2 or null")
            if not has_content(row["reason"]):
                raise ValueError("explain each score or evidence gap")
        a, b = pair["a"]["score"], pair["b"]["score"]
        if a is None or b is None:
            directions.add("tie")
        elif a != b:
            directions.add("a" if a > b else "b")
    return next(iter(directions)) if len(directions) == 1 else "tie"


def check_assessment(entry, criteria, sources=None, supported=None):
    """Check a seat. Collection and assembly also check against frozen sources."""
    research = entry.get("research")
    if not isinstance(research, dict) or set(research) != SIDES:
        return ["research for both ideas is required before scoring"]
    for side, row in research.items():
        if not complete(row, READING):
            if isinstance(row, dict):
                missing = sorted(k for k in READING if not has_content(row.get(k)))
                if missing:
                    return ["incomplete research for %s: supply %s" % (side, ", ".join(missing))]
            return ["unexpected research fields for %s" % side]
        if sources is not None:
            original = sources.get((side, row["ref"], row["locator"]))
            if row["quote"] != original:
                return ["research for %s does not match the cited passage in sources.json" % side]
    try:
        derived = derive_vote(entry.get("scores"), criteria)
    except ValueError as exc:
        return [str(exc)]
    if supported is not None:
        # A numeric grade draws on both a primary reading for that side
        # and its own retained, anchored section for the relevant criterion.
        for name, pair in entry["scores"].items():
            for side, grade in pair.items():
                if grade["score"] is not None and name not in supported[side]:
                    return ["no anchored argument for %s on %s: use an unknown score" % (side, name)]
    if entry.get("vote") != derived:
        return ["vote inconsistent with the committed scores: expected %s" % derived]
    return []
