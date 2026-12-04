import base64
import copy
import hashlib
import json
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from backend.chatgpt_plan import ChatGPTPlan, PlanError, SCOPES, RESOURCE, ISSUER


class MemoryStore:
    def __init__(self): self.value = None
    def get(self): return copy.deepcopy(self.value)
    def set(self, value): self.value = copy.deepcopy(value)


@pytest.fixture
def setup():
    store = MemoryStore()
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    calls = []
    config = {"issuer": ISSUER, "authorization_endpoint": ISSUER + "/api/accounts/authorize",
        "token_endpoint": ISSUER + "/api/accounts/oauth/token", "revocation_endpoint": ISSUER + "/api/accounts/oauth/revoke",
        "jwks_uri": ISSUER + "/.well-known/jwks.json"}
    env = {"scope": SCOPES, "claims": {}, "refresh_error": None, "events": [
        {"type": "response.output_text.delta", "delta": '{"pitches":[]}'},
        {"type": "response.completed"}], "api_error": None}
    service = None

    def transport(request):
        calls.append(request)
        if request.url.path.endswith("openid-configuration"):
            return httpx.Response(200, json=config)
        if request.url.path.endswith("/token"):
            form = parse_qs(request.content.decode())
            if form["grant_type"] == ["refresh_token"] and env["refresh_error"]:
                return httpx.Response(400, json={"error": env["refresh_error"]}, headers={"x-request-id": "refresh-test"})
            client = form["client_id"][0]
            claims = {"iss": ISSUER, "aud": client, "sub": "verified-user", "email": "test@example.invalid",
                "iat": int(time.time()), "exp": int(time.time()) + 3600}
            if service.pending:
                claims["nonce"] = service.pending["nonce"]
            else:
                claims["nonce"] = env.get("nonce", "")
            claims.update(env["claims"])
            return httpx.Response(200, json={"access_token": "access-test", "refresh_token": "replacement-test",
                "id_token": jwt.encode(claims, key, algorithm="RS256"), "token_type": "Bearer",
                "expires_in": 3600, "scope": env["scope"]})
        if request.url.path == "/v1/models":
            return httpx.Response(200, json={"models": [{"slug": "hidden", "display_name": "Hidden", "visibility": "hide"},
                {"slug": "available-model", "display_name": "Available model", "visibility": "list"}]})
        if request.url.path == "/v1/responses":
            if env["api_error"]:
                return httpx.Response(403, json=env["api_error"], headers={"x-request-id": "admission-test"})
            stream = ''.join('data: ' + json.dumps(event) + '\n\n' for event in env["events"])
            return httpx.Response(200, text=stream, headers={"content-type": "text/event-stream", "x-request-id": "stream-test"})
        if request.url.path.endswith("/revoke"):
            return httpx.Response(200)
        raise AssertionError(str(request.url))

    service = ChatGPTPlan(store=store, client=httpx.Client(transport=httpx.MockTransport(transport)))
    service.jwks = SimpleNamespace(get_signing_key_from_jwt=lambda token: SimpleNamespace(key=key.public_key()))

    def sign_in(client="oaiapp_test", account=""):
        url = service.start("http://127.0.0.1:12345", account)
        env["nonce"] = service.pending["nonce"]
        state = service.pending["state"]
        service.callback({"state": state, "code": "test-code", "client_id": client})
        return url
    return service, store, calls, env, sign_in


def test_host_persists_pkce_and_dynamic_registration_uses_issued_client(setup):
    service, store, calls, env, sign_in = setup
    url = service.start("http://127.0.0.1:12345")
    params = parse_qs(urlsplit(url).query)
    assert params["client_id"] == ["dynamic_agent_client"]
    assert params["agent_name_hint"] == ["Storyloom"]
    assert params["resource"] == [RESOURCE]
    assert params["scope"] == [SCOPES]
    assert store.value["host_id"] == params["ext_agent_host_id"][0]
    expected = base64.urlsafe_b64encode(hashlib.sha256(service.pending["verifier"].encode()).digest()).rstrip(b"=").decode()
    assert params["code_challenge"] == [expected]
    env["nonce"] = service.pending["nonce"]
    service.callback({"state": service.pending["state"], "code": "code", "client_id": "oaiapp_issued"})
    exchange = next(call for call in calls if call.url.path.endswith('/token'))
    assert parse_qs(exchange.content.decode())["client_id"] == ["oaiapp_issued"]
    active = service.public_status()["active"]
    returning = parse_qs(urlsplit(service.start("http://127.0.0.1:23456", active)).query)
    assert returning["client_id"] == ["oaiapp_issued"]
    assert "agent_name_hint" not in returning and "prompt" not in returning
    assert returning["ext_agent_host_id"] == params["ext_agent_host_id"]
    assert returning["redirect_uri"] == ["http://127.0.0.1:23456/auth/callback"]
    assert ChatGPTPlan(store=store).public_status()["active"] == active


@pytest.mark.parametrize('claims', [{"nonce": "wrong"}, {"aud": "wrong-client"}, {"iss": "https://wrong.invalid"}, {"exp": 1}])
def test_invalid_identity_keeps_previous_account(setup, claims):
    service, store, calls, env, sign_in = setup
    sign_in()
    previous = copy.deepcopy(store.value)
    service.start("http://127.0.0.1:12345")
    env["nonce"] = service.pending["nonce"]
    env["claims"] = claims
    with pytest.raises(PlanError):
        service.callback({"state": service.pending["state"], "code": "code", "client_id": "oaiapp_new"})
    assert store.value == previous


def test_callback_state_is_bound_and_consumed_once(setup):
    service, store, calls, env, sign_in = setup
    service.start("http://127.0.0.1:12345")
    state = service.pending["state"]
    with pytest.raises(PlanError): service.callback({"state": "wrong", "code": "x"})
    assert service.pending is not None
    env["nonce"] = service.pending["nonce"]
    service.callback({"state": state, "code": "code", "client_id": "oaiapp_test"})
    with pytest.raises(PlanError): service.callback({"state": state, "code": "code", "client_id": "oaiapp_test"})


def test_plan_scope_declined_retains_identity_but_blocks_inference(setup):
    service, store, calls, env, sign_in = setup
    env["scope"] = "openid profile email"
    sign_in()
    status = service.public_status()
    assert status["accounts"][0]["connected"]
    assert not status["plan_enabled"]
    with pytest.raises(PlanError, match="disabled"): service.infer("must not send")
    assert not any(call.url.path == '/v1/responses' for call in calls)


def test_returning_account_cannot_replace_registration_or_subject(setup):
    service, store, calls, env, sign_in = setup
    sign_in()
    active = service.public_status()["active"]
    service.start("http://127.0.0.1:12345", active)
    with pytest.raises(PlanError, match="registration"):
        service.callback({"state": service.pending["state"], "code": "code", "client_id": "oaiapp_other"})
    service.start("http://127.0.0.1:12345", active)
    env["nonce"] = service.pending["nonce"]
    env["claims"] = {"sub": "other-user"}
    with pytest.raises(PlanError, match="different account"):
        service.callback({"state": service.pending["state"], "code": "code"})
    assert service.public_status()["active"] == active


def test_accounts_with_same_email_stay_separate_and_tokens_never_in_public_status(setup):
    service, store, calls, env, sign_in = setup
    sign_in('oaiapp_one')
    first = service.public_status()["active"]
    service.start("http://127.0.0.1:12345")
    assert service.public_status()["active"] == first
    env["nonce"] = service.pending["nonce"]
    service.callback({"state": service.pending["state"], "code": "code", "client_id": "oaiapp_two"})
    status = service.public_status()
    assert len(status["accounts"]) == 2
    assert len({account["label"] for account in status["accounts"]}) == 2
    assert 'access-test' not in json.dumps(status) and 'replacement-test' not in json.dumps(status)
    service.select(first)
    assert service.public_status()["active"] == first


def test_stream_request_contract_and_catalog_filtering(setup):
    service, store, calls, env, sign_in = setup
    sign_in()
    assert service.models() == [{"slug": "available-model", "display_name": "Available model"}]
    assert service.infer('Full transcript and brief') == {"reply": '{"pitches":[]}'}
    request = next(call for call in calls if call.url.path == '/v1/responses')
    body = json.loads(request.content)
    assert set(body) == {'model', 'store', 'stream', 'instructions', 'input'}
    assert body['model'] == 'available-model' and body['store'] is False and body['stream'] is True
    assert body['input'] == [{"role": "user", "content": 'Full transcript and brief'}]
    assert request.headers['authorization'] == 'Bearer access-test'


@pytest.mark.parametrize('event', [{"type": "response.failed", "response": {"error": {"code": "subscription_sharing_usage_limit_exceeded", "message": "Limit"}}},
    {"type": "response.incomplete"}, {"type": "error", "error": {"code": "test", "message": "No"}}])
def test_failed_stream_never_returns_partial_success(setup, event):
    service, store, calls, env, sign_in = setup
    sign_in()
    env['events'] = [{"type": "response.output_text.delta", "delta": "partial"}, event]
    with pytest.raises(PlanError) as error: service.infer('test')
    assert error.value.detail['request_id'] == 'stream-test'
    assert error.value.detail['body'] == event


def test_stream_must_complete_and_admission_body_is_preserved(setup):
    service, store, calls, env, sign_in = setup
    sign_in()
    env['events'] = [{"type": "response.output_text.delta", "delta": "partial"}]
    with pytest.raises(PlanError, match="before completion"): service.infer('test')
    env['api_error'] = {"detail": "Direct-route admission unavailable"}
    with pytest.raises(PlanError) as error: service.infer('test')
    assert error.value.status == 403
    assert error.value.detail['body'] == env['api_error']
    assert error.value.detail['request_id'] == 'admission-test'


def test_refresh_rotates_tokens_without_scope_or_new_registration(setup):
    service, store, calls, env, sign_in = setup
    sign_in()
    active = service.public_status()['active']
    service.state['accounts'][active]['expires_at'] = 1
    service.models()
    refresh = [parse_qs(call.content.decode()) for call in calls if call.url.path.endswith('/token')][-1]
    assert refresh == {"grant_type": ["refresh_token"], "client_id": ["oaiapp_test"],
        "refresh_token": ["replacement-test"], "resource": [RESOURCE]}
    assert store.value['accounts'][active]['expires_at'] > time.time()


def test_terminal_refresh_error_retains_client_and_host_for_reauthorization(setup):
    service, store, calls, env, sign_in = setup
    sign_in()
    active = service.public_status()['active']
    host = store.value['host_id']
    service.state['accounts'][active]['expires_at'] = 1
    env['refresh_error'] = 'invalid_grant'
    with pytest.raises(PlanError): service.models()
    account = store.value['accounts'][active]
    assert 'access_token' not in account and account['client_id'] == 'oaiapp_test'
    assert store.value['host_id'] == host


def test_sign_out_revokes_refresh_and_retains_registration(setup):
    service, store, calls, env, sign_in = setup
    sign_in()
    active = service.public_status()['active']
    assert service.sign_out(active)['revocation_confirmed']
    request = next(call for call in calls if call.url.path.endswith('/revoke'))
    assert parse_qs(request.content.decode()) == {'token': ['replacement-test'], 'token_type_hint': ['refresh_token'], 'client_id': ['oaiapp_test']}
    assert 'access_token' not in store.value['accounts'][active]
    assert store.value['accounts'][active]['client_id'] == 'oaiapp_test'
