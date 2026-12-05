"""Resolve paper strikes from saved word timings when exporting a timeline."""
from collections import defaultdict
from math import isfinite
import re
import unicodedata
from typing import Optional

from pydantic import BaseModel, Field

from .nle_xml import TimelineStep


class Word(BaseModel):
    text: str
    start: float
    end: float


class Passage(BaseModel):
    sourceKey: Optional[str] = None
    text: str
    start: float
    end: float
    words: Optional[list[Word]] = None
    untimed: bool = False


class Strike(BaseModel):
    start: int
    end: int


class Cut(BaseModel):
    sourceKey: str
    start: float
    end: float


class Card(BaseModel):
    video: str
    audio: str
    sources: list[Passage]
    seconds: Optional[float] = None
    unresolved: Optional[bool] = None
    cuts: Optional[list[Cut]] = None
    paperStrikes: Optional[list[Strike]] = None
    requiredText: bool = False


class TimelineDraft(BaseModel):
    cards: list[Card]
    lines: list[Passage] = Field(default_factory=list)
    clip_ids: Optional[dict[str, str]] = None
    transcript_only_keys: set[str] = Field(default_factory=set)


def word_key(text):
    return "".join(c for c in unicodedata.normalize("NFKC", text).casefold() if c.isalnum())


def word_offsets(text):
    """Browser selection offsets count UTF-16 units, including astral characters."""
    offset = 0
    previous = 0
    for match in re.finditer(r"\S+", text):
        offset += len(text[previous:match.start()].encode("utf-16-le")) // 2
        end = offset + len(match[0].encode("utf-16-le")) // 2
        yield word_key(match[0]), offset, end
        offset, previous = end, match.end()


def passage_words(passage, transcript):
    """Require a one-to-one match with the recorded passage before using its timings."""
    candidates = passage.words or [
        word for line in transcript.get(passage.sourceKey, [])
        if line.start < passage.end and line.end > passage.start
        for word in line.words or [] if passage.start - .001 <= word.start < word.end <= passage.end + .001
    ]
    expected = [key for key, *_ in word_offsets(passage.text) if key]
    spoken = [word for word in candidates if word_key(word.text)]
    valid = [word_key(word.text) for word in spoken] == expected and all(
        passage.start - .001 <= word.start < word.end <= passage.end + .001
        for word in spoken)
    return expected, spoken if valid else [None] * len(expected)


def paper_cuts(card, transcript):
    audio = card.audio.encode("utf-16-le")
    strikes = sorted((strike.start, strike.end) for strike in card.paperStrikes or []
                     if 0 <= strike.start < strike.end <= len(audio) // 2)
    if not strikes:
        return {}, [], 0
    spans = [passage_words(passage, transcript) for passage in card.sources]
    words = [(index, key, word) for index, (keys, timings) in enumerate(spans)
             for key, word in zip(keys, timings)]
    tokens = [(key, start, end) for key, start, end in word_offsets(card.audio) if key]
    aligned = [key for _, key, _ in words] == [key for key, *_ in tokens]
    cuts = defaultdict(list)
    review = []
    applied = 0
    for start, end in strikes:
        affected = [i for i, (_, left, right) in enumerate(tokens) if start < right and left < end]
        # A punctuation-only selection or a selection inside a word remains a note.
        if (aligned and affected and tokens[affected[0]][1] >= start and tokens[affected[-1]][2] <= end
                and all(words[i][2] is not None for i in affected)):
            for i in affected:
                index, _, word = words[i]
                cuts[index].append((word.start, word.end))
            applied += 1
        else:
            text = audio[2 * start:2 * end].decode("utf-16-le", errors="replace").strip()
            if text:
                review.append(text)
    return cuts, review, applied


def retained_ranges(start, end, cuts):
    # Merge touching/overlapping cuts so their boundaries can never restore a removed frame.
    lower = start
    cut_in = False
    for first, last in sorted(cuts):
        if last <= lower or first >= end:
            continue
        if first > lower:
            yield lower, first, cut_in, True
        lower = max(lower, last)
        cut_in = True
    if lower < end:
        yield lower, end, cut_in, False


def timeline_from_draft(draft):
    transcript = defaultdict(list)
    for passage in draft.lines:
        transcript[passage.sourceKey].append(passage)
    for passages in transcript.values():
        passages.sort(key=lambda passage: passage.start)
    all_steps = []
    applied = flagged = 0
    for index, card in enumerate(draft.cards, 1):
        if card.unresolved:
            raise ValueError(f"Resolve the missing source lines for card {index} before exporting.")
        timed, review, count = paper_cuts(card, transcript)
        note = "Remove or review the struck wording: " + ", ".join(f"“{text}”" for text in review) if review else ""
        flagged += len(review)
        applied += count
        steps = []
        text_only = card.sources and all(
            passage.untimed or passage.sourceKey in draft.transcript_only_keys for passage in card.sources)
        if not card.sources or text_only:
            label = "Transcript only" if text_only else card.video or ("Proposed VO" if card.requiredText else card.audio or "Insert scene")
            cue = f"{label}\n{card.audio}" if (text_only or card.requiredText) and card.audio else label
            steps.append(TimelineStep(cue=cue, seconds=card.seconds or 0))
        for span_index, passage in enumerate(card.sources):
            if passage.untimed or passage.sourceKey in draft.transcript_only_keys:
                continue
            if not passage.sourceKey or not (isfinite(passage.start) and isfinite(passage.end)
                    and 0 <= passage.start <= passage.end):
                raise ValueError(f"Card {index} has an invalid source range.")
            legacy = [(cut.start, cut.end) for cut in card.cuts or [] if cut.sourceKey == passage.sourceKey]
            if any(not (isfinite(first) and isfinite(last) and 0 <= first < last) for first, last in legacy):
                raise ValueError(f"Card {index} has an invalid saved word cut.")
            clip_id = draft.clip_ids.get(passage.sourceKey) if draft.clip_ids is not None else passage.sourceKey
            previous = card.sources[span_index - 1] if span_index else None
            following = card.sources[span_index + 1] if span_index + 1 < len(card.sources) else None
            for start, end, cut_in, cut_out in retained_ranges(
                    passage.start, passage.end, legacy + timed.get(span_index, [])):
                if (previous and previous.sourceKey == passage.sourceKey and abs(previous.end - start) < .000001
                        and any(first < start <= last for first, last in timed.get(span_index - 1, []))):
                    cut_in = True
                if (following and following.sourceKey == passage.sourceKey and abs(following.start - end) < .000001
                        and any(first <= end < last for first, last in timed.get(span_index + 1, []))):
                    cut_out = True
                if not clip_id:
                    raise ValueError(f"Relink the source clip for card {index} before exporting.")
                if (steps and steps[-1].clip_id == clip_id and not steps[-1].cut_out
                        and not cut_in and abs(steps[-1].end - start) < .000001):
                    steps[-1].end = end
                    steps[-1].cut_out = cut_out
                else:
                    steps.append(TimelineStep(clip_id=clip_id, start=start, end=end, cut_in=cut_in, cut_out=cut_out))
        if note:
            if not steps:
                steps.append(TimelineStep())
            steps[0].paper_edit = note
        all_steps.extend(steps)
    return all_steps, applied, flagged
