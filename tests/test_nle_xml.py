from pathlib import Path
from xml.etree import ElementTree

from backend.nle_xml import TimelineStep, rough_cut_xml


def test_continuous_bites_share_one_razor_cut_but_repeated_bites_keep_their_in_point():
    sources = {"A": (Path("interview.mov"), {
        "frame_rate": "24000/1001", "duration": 800, "width": 1920, "height": 1080,
        "tracks": [{"channels": 1}],
    })}
    steps = [
        TimelineStep(clip_id="A", start=637.16, end=651.64),
        TimelineStep(clip_id="A", start=651.64, end=657.48),
        TimelineStep(clip_id="A", start=651.64, end=657.48),
        TimelineStep(seconds=2, cue="B-roll"),
        TimelineStep(clip_id="A", start=657.48, end=666.84),
    ]
    sequence = ElementTree.fromstring(rough_cut_xml(sources, steps)).find("sequence")

    def boundaries(track):
        return [
            tuple(int(item.findtext(tag)) for tag in ("in", "out", "start", "end"))
            for item in track.findall("clipitem")
        ]

    video = boundaries(sequence.find("./media/video/track"))
    audio = boundaries(sequence.find("./media/audio/track"))
    assert len(video) == 4
    assert video == audio
    assert video[0][1] == video[1][0]
    assert video[0][3] == video[1][2]
    assert video[2][0] <= video[1][0] < video[2][1]
    assert video[3][2] - video[2][3] == 48
    assert video[3][0] < video[2][1]


def test_selects_export_has_its_own_name_and_preserves_reel_order():
    sources = {'A': (Path('interview.mov'), {
        'frame_rate':'25/1', 'duration':100, 'width':1920, 'height':1080,
        'tracks':[{'channels':1}],
    })}
    sequence = ElementTree.fromstring(rough_cut_xml(sources, [
        TimelineStep(clip_id='A',start=50,end=53),
        TimelineStep(clip_id='A',start=10,end=12),
    ], title='Storyloom Selects')).find('sequence')
    assert sequence.findtext('name') == 'Storyloom Selects'
    clips = sequence.findall('./media/video/track/clipitem')
    assert [(int(clip.findtext('in')),int(clip.findtext('out'))) for clip in clips] == [(1250,1325),(250,300)]
    assert sequence.findtext('duration') == '125'


def test_word_cut_does_not_export_frames_that_overlap_removed_speech():
    sources = {"A": (Path("interview.mov"), {
        "frame_rate": "25/1", "duration": 5, "width": 1920, "height": 1080,
        "tracks": [{"channels": 1}],
    })}
    steps = [
        TimelineStep(clip_id="A", start=0, end=1.01, cut_out=True),
        TimelineStep(clip_id="A", start=1.19, end=2, cut_in=True),
    ]
    sequence = ElementTree.fromstring(rough_cut_xml(sources, steps)).find("sequence")
    for track in ("video", "audio"):
        items = sequence.findall(f"./media/{track}/track/clipitem")
        assert [(item.findtext("in"), item.findtext("out")) for item in items] == [
            ("0", "25"), ("30", "50")
        ]


def test_paper_edit_marks_the_card_without_changing_media_or_ripple_timing():
    sources = {"A": (Path("interview.mov"), {
        "frame_rate": "25/1", "duration": 20, "width": 1920, "height": 1080,
        "tracks": [{"channels": 1}],
    })}
    first = TimelineStep(clip_id="A", start=0, end=2)
    second = TimelineStep(clip_id="A", start=5, end=8)
    unmarked = ElementTree.fromstring(rough_cut_xml(sources, [first, second])).find("sequence")
    second.paper_edit = "Proposed cut: “you know”"
    marked = ElementTree.fromstring(rough_cut_xml(sources, [first, second])).find("sequence")
    marker = marked.find("marker")
    assert marker.findtext("in") == "50"
    assert marker.findtext("comment") == second.paper_edit
    assert marked.findtext("duration") == unmarked.findtext("duration")
    assert ElementTree.tostring(marked.find("media")).strip() == ElementTree.tostring(unmarked.find("media")).strip()
