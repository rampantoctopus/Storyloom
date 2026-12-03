import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend import server


@pytest.fixture
def catalog():
    return {
        "sequence_id": "seq1", "project_id": "project1", "sequence_name": "Interview",
        "frame_seconds": 0.04,
        "segments": [{"segment_id": "s1", "clip_id": "c1", "source_id": "media1",
                      "text": "The first step is listening.", "speaker": "Alex",
                      "source_in": 4.0, "source_out": 6.0, "in_frame": 100, "out_frame": 150,
                      "timeline_in": 0.0, "timeline_out": 2.0}],
    }


def reply():
    return {"message": "Open with this thought.", "cutlist": [{"segment_id": "s1", "clip_id": "c1",
             "source_in": 4.0, "source_out": 6.0, "reason": "Introduces the central idea"}]}


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(server, "TOKEN", "test-token")
    monkeypatch.setattr(server, "MODE", "manual")
    server.SESSIONS.clear()
    with TestClient(server.app, base_url="http://127.0.0.1:8765", headers={"Authorization": "Bearer test-token"}) as c:
        yield c


def test_manual_round_trip(client, catalog):
    sid = client.post('/sessions', json=catalog).json()['session_id']
    payload = {"message": "Make a thoughtful 60-second documentary", "target_seconds": 60, "platform": "Documentary", "draft": True}
    response = client.post(f'/sessions/{sid}/chat', json=payload)
    assert response.status_code == 200
    assert 'The first step is listening.' in response.json()['manual_prompt']
    assert client.post(f'/sessions/{sid}/chat', json=payload).status_code == 409
    result = client.post(f'/sessions/{sid}/reply', json={"text": json.dumps(reply())})
    assert result.status_code == 200
    assert result.json()['cutlist'][0]['source_in'] == 4
    assert len(server.SESSIONS[sid]['history']) == 2


@pytest.mark.parametrize('field,value', [('clip_id', 'foreign'), ('segment_id', 'invented'), ('source_in', 3.9), ('source_out', 6.1), ('source_in', float('nan'))])
def test_reject_hallucinated_ranges(catalog, field, value):
    data = reply()
    data['cutlist'][0][field] = value
    with pytest.raises(ValueError):
        server.parse_reply(json.dumps(data), server.Catalog.model_validate(catalog))


def test_fenced_json(catalog):
    assert len(server.parse_reply('```json\n' + json.dumps(reply()) + '\n```', server.Catalog.model_validate(catalog)).cutlist) == 1


def test_no_code_execution(catalog):
    data = reply()
    data['command'] = 'delete project'
    with pytest.raises(ValueError):
        server.parse_reply(json.dumps(data), server.Catalog.model_validate(catalog))


def test_auth_and_origin(client):
    assert client.get('/health', headers={'Authorization': ''}).status_code == 401
    assert client.get('/health', headers={'Origin': 'https://evil.example'}).status_code == 403
    assert client.get('/health', headers={'Host': 'evil.example'}).status_code == 403
    assert client.get('/health', headers={'Origin': 'null'}).status_code == 200


def test_actual_body_limit(client):
    assert client.post('/sessions', content=b'x' * (server.MAX_BODY + 1)).status_code == 413


def test_duplicate_and_non_frame_times(client, catalog):
    catalog['segments'].append(catalog['segments'][0].copy())
    assert client.post('/sessions', json=catalog).status_code == 422
    catalog['segments'].pop()
    catalog['segments'][0]['source_in'] = 4.001
    assert client.post('/sessions', json=catalog).status_code == 422


def test_expiry(client, catalog):
    sid = client.post('/sessions', json=catalog).json()['session_id']
    server.SESSIONS[sid]['expires'] = 0
    assert client.post(f'/sessions/{sid}/reply', json={'text': json.dumps(reply())}).status_code == 404


def test_provider_switch_enables_automation_without_restart(client):
    assert client.post('/provider', json={'mode': 'browser'}).json() == {'mode': 'browser'}
    assert client.get('/health').json()['mode'] == 'browser'
    assert client.post('/provider', json={'mode': 'api'}).status_code == 422
    assert client.post('/provider', json={'mode': 'manual'}).status_code == 200


def test_provider_switch_preserves_completed_history(client, catalog):
    sid = client.post('/sessions', json=catalog).json()['session_id']
    server.SESSIONS[sid]['history'] = [{'role': 'user', 'content': 'An interview'}]
    server.SESSIONS[sid]['pending'] = 'A manual prompt'
    client.post('/provider', json={'mode': 'browser'})
    assert server.SESSIONS[sid]['pending'] is None
    assert len(server.SESSIONS[sid]['history']) == 1
