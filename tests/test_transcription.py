import json
from pathlib import Path
import sys
import time

import pytest
from fastapi.testclient import TestClient

from backend import standalone
from backend.transcription import TranscriptionJobs, nemotron_lines


def wait_for(jobs, identifier):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        state = jobs.status(identifier)
        if state['state'] != 'running': return state
        time.sleep(.01)
    raise AssertionError('Job did not complete')


def tool(tmp_path, name, source):
    path = tmp_path / name
    path.write_text('#!' + sys.executable + '\n' + source)
    path.chmod(0o755)
    return str(path)


def test_transcription_reports_real_progress_and_cleans_success_scratch(tmp_path):
    ffmpeg = tool(tmp_path, 'fake-ffmpeg', "import pathlib,sys\npathlib.Path(sys.argv[-1]).write_bytes(b'audio')\nprint('out_time_us=1000000',flush=True)\n")
    nemo = tool(tmp_path, 'fake-nemotron', """
import json, pathlib, sys, time
assert '--diar-model' in sys.argv
assert sys.argv[sys.argv.index('--format') + 1] == 'json'
time.sleep(.12)
pathlib.Path(sys.argv[sys.argv.index('--output') + 1]).write_text(json.dumps({
    'text': 'Word.', 'words': [{'word': 'Word.', 'start': 0, 'end': 1, 'speaker': 1}]
}))
""")
    jobs = TranscriptionJobs()
    scratch = tmp_path / 'My Story.work'
    identifier = jobs.start(path=tmp_path/'source.mp4', track=0, start=20, seconds=2,
        scratch=scratch, ffmpeg=ffmpeg, nemo=nemo, asr_model='asr', diar_model='diar')
    observed = []
    while jobs.status(identifier)['state'] == 'running':
        observed.append(jobs.status(identifier)['percent'])
        time.sleep(.01)
    result = wait_for(jobs, identifier)
    assert None in observed  # NeMo does not report in-clip progress.
    assert result['state'] == 'complete' and result['percent'] == 100
    assert result['lines'][0]['words'] == [{'text':'Word.', 'start':20.0, 'end':21.0}]
    assert result['lines'][0]['speaker_group'] == f'{identifier}:1'
    assert not scratch.exists()
    assert not jobs.guard.locked()


def test_failure_and_cancel_clean_only_the_job_scratch(tmp_path):
    ffmpeg = tool(tmp_path, 'failure', "import sys\nsys.exit(2)\n")
    jobs = TranscriptionJobs()
    scratch = tmp_path / 'Project.work'
    scratch.mkdir()
    unrelated = scratch / 'keep.txt'
    unrelated.write_text('keep')
    args = dict(path=tmp_path/'source',track=0,start=0,seconds=2,scratch=scratch,
                ffmpeg=ffmpeg,nemo=ffmpeg,asr_model='asr',diar_model='diar')
    result = wait_for(jobs, jobs.start(**args))
    assert result['state'] == 'failed'
    assert list(scratch.iterdir()) == [unrelated]
    slow = tool(tmp_path, 'slow', "import time\nprint('out_time_us=0',flush=True)\ntime.sleep(20)\n")
    args['ffmpeg'] = slow
    identifier = jobs.start(**args)
    deadline = time.monotonic() + 2
    while jobs.jobs[identifier]['process'] is None and time.monotonic() < deadline: time.sleep(.005)
    assert jobs.cancel(identifier)
    assert wait_for(jobs, identifier)['state'] == 'canceled'
    assert list(scratch.iterdir()) == [unrelated]


def test_project_required_before_transcription_and_location_stays_explicit(tmp_path, monkeypatch):
    monkeypatch.setattr(standalone, 'project_file', None)
    monkeypatch.setattr(standalone, 'local_port', 8766)
    monkeypatch.setattr(standalone, 'transcription_jobs', TranscriptionJobs())
    with TestClient(standalone.app, base_url='http://127.0.0.1:8766', headers={'x-local-token':standalone.token}) as client:
        assert client.post('/transcription-jobs/no-source').status_code == 409
        project = tmp_path/'My Story.project.json'
        project.write_text('{}')
        response = client.post('/project-location',json={'path':str(project)})
        assert response.json()['work_folder'] == str(tmp_path/'My Story.work')
        assert not (tmp_path/'My Story.work').exists()
        assert client.post('/project-location',json={'path':'relative.json'}).status_code == 422


def test_nemotron_passages_split_on_speaker_changes_preserve_offsets_and_keep_unlabeled_speech():
    result = nemotron_lines({'text': 'Hello there. Yes unknown', 'words': [
        {'word':'Hello', 'start':0, 'end':.4, 'speaker':1},
        {'word':'there', 'start':.5, 'end':.9, 'speaker':1, 'confidence':.3},
        {'word':'.', 'start':.9, 'end':.9, 'speaker':2},
        {'word':'Yes', 'start':1.1, 'end':1.4, 'speaker':2},
        {'word':'unknown', 'start':1.5, 'end':2.01},
    ]}, 30, 2, 'test')
    assert [line['text'] for line in result] == ['Hello there.', 'Yes', 'unknown']
    assert result[0]['words'] == [{'text':'Hello','start':30,'end':30.4},
                                  {'text':'there.','start':30.5,'end':30.9}]
    assert result[0]['low_confidence'] == [{'start': 6, 'end': 12}]
    assert [line.get('speaker_group') for line in result] == ['test:1', 'test:2', None]
    assert result[-1]['end'] == 32


def test_nemotron_rejects_partial_alignment_to_preserve_the_previous_transcript():
    with pytest.raises(ValueError, match='match all transcribed speech'):
        nemotron_lines({'text': 'Keep every word.', 'words': [
            {'word': 'Keep', 'start': 0, 'end': .4},
        ]}, 0, 2, 'test')
