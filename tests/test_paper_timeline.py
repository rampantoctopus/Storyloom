from pathlib import Path
from xml.etree import ElementTree as ET

from backend.nle_xml import rough_cut_xml
from backend.paper_timeline import TimelineDraft, timeline_from_draft


def passage():
    return dict(sourceKey="test", text="We really agree", start=0, end=2, words=[
        dict(text="We", start=0.1, end=0.43),
        dict(text="really", start=0.51, end=0.83),
        dict(text="agree", start=0.94, end=1.24),
    ])


def test_timed_strike_in_xml_uses_utf16_and_removes_every_overlap_frame():
    card = dict(video="", audio="🎬 We really agree", sources=[passage()],
                paperStrikes=[{"start": 6, "end": 12}])
    steps, applied, flagged = timeline_from_draft(TimelineDraft(cards=[card]))
    assert (applied, flagged) == (1, 0)
    assert [(step.start, step.end) for step in steps] == [(0, .51), (.83, 2)]
    source = {"test": (Path("/tmp/test.mov"), dict(frame_rate="25/1", duration=2.0,
                width=1920, height=1080, tracks=[dict(channels=1)]))}
    xml = ET.fromstring(rough_cut_xml(source, steps))
    video = xml.findall("./sequence/media/video/track/clipitem")
    assert [(cut.findtext("in"), cut.findtext("out")) for cut in video] == [("0", "12"), ("21", "50")]
    assert not xml.findall("./sequence/marker")


def test_repeated_span_only_cuts_the_occurrence_struck_in_the_script():
    card = dict(video="", audio="We really agree We really agree", sources=[passage(), passage()],
                paperStrikes=[{"start": 19, "end": 25}])
    steps, applied, flagged = timeline_from_draft(TimelineDraft(cards=[card]))
    assert (applied, flagged) == (1, 0)
    assert [(step.start, step.end) for step in steps] == [(0, 2), (0, .51), (.83, 2)]


def test_legacy_draft_resolves_saved_transcript_and_flags_only_untimed_partial_word():
    saved = passage()
    older = {**saved, "words": None}
    card = dict(video="", audio=saved["text"], sources=[older],
                paperStrikes=[{"start": 0, "end": 2}, {"start": 4, "end": 7}])
    steps, applied, flagged = timeline_from_draft(TimelineDraft(cards=[card], lines=[saved]))
    assert (applied, flagged) == (1, 1)
    assert steps[0].end == .1 and steps[1].start == .43
    assert "“eal”" in steps[0].paper_edit


def test_transcript_only_and_required_text_are_cues_alongside_linked_video():
    recorded = dict(video="", audio=passage()["text"], sources=[passage()])
    external = dict(video="Interview", audio="Outside caption.", sources=[
        dict(sourceKey="outside", text="Outside caption.", start=3, end=4),
    ])
    plain = dict(video="Interview", audio="Plain text.", sources=[
        dict(sourceKey="test", text="Plain text.", start=0, end=0, untimed=True),
    ])
    exact = "Keep the first paragraph.\n\nAnd the second."
    scripted = dict(video="Proposed VO", audio=exact, sources=[], requiredText=True)
    steps, _, _ = timeline_from_draft(TimelineDraft(
        cards=[external, recorded, plain, scripted], transcript_only_keys={"outside"}))
    assert [step.clip_id for step in steps] == [None, "test", None, None]
    assert steps[0].cue == "Transcript only\nOutside caption."
    assert steps[2].cue == "Transcript only\nPlain text."
    assert steps[3].cue == "Proposed VO\n" + exact
