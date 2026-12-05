"""Export a native Storyloom preview using the prototype's XML writer."""
import json
from pathlib import Path
import sys

from fastapi import HTTPException

from .nle_xml import TimelineStep, rough_cut_xml
from .paper_timeline import TimelineDraft, timeline_from_draft
from .script_docx import ScriptDocument, script_docx
from .standalone import SavedSource, restore_clip


def main():
    try:
        request = json.load(sys.stdin)
        if sys.argv[1:] == ["docx"]:
            sys.stdout.buffer.write(script_docx(ScriptDocument(**request)))
            return
        by_key = {source["key"]: source for source in request["sources"]}
        if "draft" in request:
            steps, _, _ = timeline_from_draft(TimelineDraft(**request["draft"]))
        else:
            steps = [TimelineStep(**step) for step in request["steps"]]
        sources = {}
        for key in dict.fromkeys(step.clip_id for step in steps if step.clip_id):
            source = by_key[key]
            expected = SavedSource(**source)
            path = Path(expected.path or "")
            sources[key] = (path, restore_clip(path, expected, allow_renamed=True))
        sys.stdout.write(rough_cut_xml(sources, steps))
    except (HTTPException, ValueError, KeyError, OSError) as error:
        sys.exit(str(error.detail if isinstance(error, HTTPException) else error))


if __name__ == "__main__":
    main()
