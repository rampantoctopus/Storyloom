"""Frame-aligned Final Cut Pro 7 XML for interview assemblies."""
from fractions import Fraction
from math import ceil, floor, isfinite
from pathlib import Path
import re
from typing import Optional
from xml.etree import ElementTree as ET

from pydantic import BaseModel


class TimelineStep(BaseModel):
    clip_id: Optional[str] = None
    start: Optional[float] = None
    end: Optional[float] = None
    seconds: float = 0
    cue: str = ""
    cut_in: bool = False
    cut_out: bool = False
    paper_edit: str = ""


def node(parent, tag, value=None, **attributes):
    element = ET.SubElement(parent, tag, attributes)
    if value is not None:
        element.text = str(value)
    return element


def rough_cut_xml(sources: dict[str, tuple[Path, dict]], steps: list[TimelineStep], title: str = "Storyloom Rough Cut") -> str:
    if not sources:
        raise ValueError("Add a recorded bite before exporting a timeline.")
    _, sequence_info = next(iter(sources.values()))
    try:
        fps = Fraction(sequence_info["frame_rate"])
    except (ValueError, ZeroDivisionError) as exc:
        raise ValueError("The source frame rate is unavailable.") from exc
    nominal = round(fps)
    ntsc = fps == Fraction(nominal * 1000, 1001)
    if nominal <= 0 or (not ntsc and fps != nominal):
        raise ValueError("This source frame rate cannot be expressed in Final Cut Pro 7 XML.")
    for _, info in sources.values():
        if Fraction(info["frame_rate"]) != fps:
            raise ValueError("XML export currently requires all used source clips to share a frame rate.")
    audio_channels = {
        key: sum(track["channels"] for track in info["tracks"])
        for key, (_, info) in sources.items()
    }

    def rate(parent):
        element = node(parent, "rate")
        node(element, "timebase", nominal)
        node(element, "ntsc", "TRUE" if ntsc else "FALSE")

    def video_format(parent, info):
        sample = node(parent, "samplecharacteristics")
        rate(sample)
        node(sample, "width", info["width"])
        node(sample, "height", info["height"])
        node(sample, "pixelaspectratio", "square")
        node(sample, "anamorphic", "FALSE")

    def timecode(parent, label):
        match = re.fullmatch(r"(\d\d):(\d\d):(\d\d)([:;])(\d\d)", label or "")
        frames = 0
        drop = False
        if match:
            hours, minutes, seconds, separator, frame = match.groups()
            elapsed_minutes = int(hours) * 60 + int(minutes)
            drop = separator == ";" and ntsc and nominal in (30, 60)
            frames = (elapsed_minutes * 60 + int(seconds)) * nominal + int(frame)
            if drop:
                frames -= (nominal // 15) * (elapsed_minutes - elapsed_minutes // 10)
        element = node(parent, "timecode")
        rate(element)
        node(element, "frame", frames)
        node(element, "displayformat", "DF" if drop else "NDF")

    edits = []
    markers = []
    position = 0
    previous_step = None
    for step in steps:
        if step.start is None and step.end is None:
            if not isfinite(step.seconds) or step.seconds < 0:
                raise ValueError("A cue has an invalid duration.")
            length = max(1, round(step.seconds * fps)) if step.seconds else 0
            if step.cue or not step.paper_edit:
                markers.append((position, length, "Insert scene", step.cue))
            if step.paper_edit:
                markers.append((position, 0, "Paper edit", step.paper_edit))
            position += length
            previous_step = None
            continue
        if step.clip_id not in sources:
            raise ValueError("A bite has no linked source.")
        _, info = sources[step.clip_id]
        source_duration = round(info["duration"] * fps)
        if (step.start is None or step.end is None or not isfinite(step.start)
                or not isfinite(step.end) or not 0 <= step.start < step.end <= info["duration"] + 0.05):
            raise ValueError("A bite falls outside the source clip.")
        first = floor(step.start * fps + 1e-6)
        last = min(source_duration, ceil(step.end * fps - 1e-6))
        # A frame that overlaps a removed word must stay out of the exported edit.
        if step.cut_in:
            first = ceil(step.start * fps - 1e-6)
        if step.cut_out:
            last = min(source_duration, floor(step.end * fps + 1e-6))
        if last <= first:
            if step.cut_in or step.cut_out:
                if step.paper_edit:
                    markers.append((position, 0, "Paper edit", step.paper_edit))
                continue
            raise ValueError("A bite has no source frames.")
        if previous_step is not None and edits:
            previous = previous_step
            if (not previous.cut_out and not step.cut_in and previous.clip_id == step.clip_id and previous.end is not None
                    and abs(previous.end - step.start) <= 1e-6):
                key, previous_position, previous_first, previous_last = edits[-1]
                # A shared source boundary needs one frame index for both edits.
                lower = max(first, previous_first + 1)
                upper = min(previous_last, last - 1)
                if lower > upper:
                    raise ValueError("Two adjacent bites are too short for a separate frame-aligned cut.")
                boundary = max(lower, min(upper, round(step.start * fps)))
                edits[-1] = (key, previous_position, previous_first, boundary)
                position = previous_position + boundary - previous_first
                first = boundary
        if step.paper_edit:
            markers.append((position, 0, "Paper edit", step.paper_edit))
        edits.append((step.clip_id, position, first, last))
        position += last - first
        previous_step = step
    if not edits:
        raise ValueError("Add a recorded bite before exporting a timeline.")

    root = ET.Element("xmeml", version="4")
    sequence = node(root, "sequence", id="storyloom-sequence")
    node(sequence, "name", title)
    node(sequence, "duration", position)
    rate(sequence)
    timecode(sequence, None)
    media = node(sequence, "media")
    video = node(media, "video")
    video_format(node(video, "format"), sequence_info)
    audio = node(media, "audio")
    track_nodes = [node(video, "track")]
    track_nodes.extend(node(audio, "track") for _ in range(max(audio_channels.values())))

    file_ids = {key: f"interview-source-{index}" for index, key in enumerate(sources, 1)}
    written_files = set()
    track_counts = [0] * len(track_nodes)
    for edit_index, (key, start, first, last) in enumerate(edits, 1):
        path, info = sources[key]
        source_duration = round(info["duration"] * fps)
        channels = audio_channels[key]
        for channel in range(channels + 1):
            track_counts[channel] += 1
        for channel, track in enumerate(track_nodes[:channels + 1]):
            item = node(track, "clipitem", id=f"cut-{edit_index}-{channel}")
            node(item, "name", path.name)
            node(item, "enabled", "TRUE")
            node(item, "duration", source_duration)
            rate(item)
            node(item, "start", start)
            node(item, "end", start + last - first)
            node(item, "in", first)
            node(item, "out", last)
            file = node(item, "file", id=file_ids[key])
            if key not in written_files:
                written_files.add(key)
                node(file, "name", path.name)
                node(file, "pathurl", path.resolve().as_uri())
                rate(file)
                node(file, "duration", source_duration)
                timecode(file, info.get("timecode"))
                source_media = node(file, "media")
                video_format(node(source_media, "video"), info)
                node(node(source_media, "audio"), "channelcount", channels)
            if channel:
                source_track = node(item, "sourcetrack")
                node(source_track, "mediatype", "audio")
                node(source_track, "trackindex", channel)
            for linked_channel in range(channels + 1):
                link = node(item, "link")
                node(link, "linkclipref", f"cut-{edit_index}-{linked_channel}")
                node(link, "mediatype", "audio" if linked_channel else "video")
                node(link, "trackindex", linked_channel or 1)
                node(link, "clipindex", track_counts[linked_channel])

    for start, length, name, cue in markers:
        marker = node(sequence, "marker")
        node(marker, "name", name)
        # XML 1.0 prohibits most control characters, including those pasted into edited cues.
        node(marker, "comment", re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", cue))
        node(marker, "in", start)
        node(marker, "out", start + length if length else -1)
    ET.indent(root, space="  ")
    return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n' + ET.tostring(root, encoding="unicode") + "\n"
