import httpx
from fastapi.testclient import TestClient

from backend import standalone


def test_model_endpoint_sends_prompt_to_the_configured_completion_api(monkeypatch):
    sent = {}

    def complete(url, **kwargs):
        sent.update(url=url, **kwargs)
        return httpx.Response(200, request=httpx.Request("POST", url),
                              json={"choices": [{"message": {"content": "OK"}}]})

    monkeypatch.setattr(standalone.httpx, "post", complete)
    with TestClient(standalone.app, base_url="http://127.0.0.1:8766") as client:
        response = client.post("/local-model", headers={"x-local-token": standalone.token}, json={
            "endpoint": "http://192.0.2.10:1234/v1/", "model": "qwen-test",
            "api_key": "example-key", "prompt": "This is a connection test.",
        })
    assert response.json() == {"reply": "OK"}
    assert sent["url"] == "http://192.0.2.10:1234/v1/chat/completions"
    assert sent["headers"] == {"Authorization": "Bearer example-key"}
    assert sent["json"]["model"] == "qwen-test"
    assert sent["json"]["messages"] == [{"role": "user", "content": "This is a connection test."}]
    assert sent["follow_redirects"] is False


def test_desktop_serves_the_editor_only_on_its_session_url(monkeypatch):
    monkeypatch.setattr(standalone, "desktop", True)
    monkeypatch.setattr(standalone, "local_port", 48765)
    with TestClient(standalone.app, base_url="http://127.0.0.1:48765") as client:
        assert client.get("/").status_code == 404
        assert client.post("/reconnect", json=[]).status_code == 403
        editor = client.get("/", params={"session": standalone.token})
        assert editor.status_code == 200
        assert "AI workflow" in editor.text
        assert "Tape keeps adjoining rows together" in editor.text
        assert "Test model connection" in editor.text
