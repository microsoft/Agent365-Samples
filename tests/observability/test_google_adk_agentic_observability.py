# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Runtime-identity S2S regressions, without tenant, model or email calls."""

import asyncio
import base64
import importlib
import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from microsoft_agents.hosting.core import ClaimsIdentity

SAMPLE = Path(__file__).resolve().parents[2] / "python/google-adk/sample-agent"
AGENT = "22222222-2222-2222-2222-222222222222"
TENANT = "11111111-1111-1111-1111-111111111111"
OTHER = "44444444-4444-4444-4444-444444444444"
NOW = 1_800_000_000


@pytest.fixture
def service(monkeypatch):
    monkeypatch.syspath_prepend(str(SAMPLE))
    names = ("agentic_observability", "observability_token_service", "agent", "hosting",
             "agent_interface", "mcp_tool_registration_service", "main")
    previous = {name: sys.modules[name] for name in names if name in sys.modules}
    for name in names:
        sys.modules.pop(name, None)
    for key in ("AGENT365_OBS_AGENT_ID", "AGENT365_OBS_TENANT_ID",
                "AGENT365_OBS_BLUEPRINT_CLIENT_ID", "AGENT365_OBS_BLUEPRINT_CLIENT_SECRET"):
        monkeypatch.delenv(key, raising=False)
    module = importlib.import_module("agentic_observability")
    clock = SimpleNamespace(time=lambda: NOW, monotonic=lambda: NOW)
    monkeypatch.setattr(module, "time", clock)
    monkeypatch.setattr(module.ObservabilityTokenResolver.validate_app_token.__globals__["time"],
                        "time", lambda: NOW)
    try:
        yield module
    finally:
        for name in names:
            sys.modules.pop(name, None)
        sys.modules.update(previous)


def token_response(**changes):
    claims = {"tid": TENANT, "azp": AGENT, "aud": "9b975845-388f-4429-889e-eab1ef63949c",
              "idtyp": "app", "exp": NOW + 3600}
    claims.update(changes)
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return {"access_token": f"header.{payload}.signature", "token_type": "Bearer", "expires_in": 3600}


def configure(service, monkeypatch, response=None):
    connection = SimpleNamespace(get_agentic_application_token=AsyncMock(return_value="sdk-assertion"))
    acquire = Mock(return_value=token_response() if response is None else response)
    msal = Mock(return_value=SimpleNamespace(acquire_token_for_client=acquire))
    monkeypatch.setattr(service, "ConfidentialClientApplication", msal)
    resolver = service.AgenticObservabilityTokenResolver()
    resolver.configure(lambda: connection)
    return resolver, connection, msal, acquire


def test_export_enabled_startup_needs_no_static_instance_or_dedicated_secret(service, monkeypatch):
    import dotenv

    monkeypatch.setattr(dotenv, "load_dotenv", lambda: False)
    monkeypatch.setenv("ENABLE_OBSERVABILITY", "true")
    monkeypatch.setenv("ENABLE_A365_OBSERVABILITY_EXPORTER", "true")
    main = importlib.import_module("main")
    app = SimpleNamespace(connection_manager=SimpleNamespace(get_default_connection=Mock()))
    monkeypatch.setattr(main, "MyAgent", Mock(return_value=app))
    agent = Mock()
    monkeypatch.setattr(main, "GoogleADKAgent", agent)
    configure_distro = Mock()
    monkeypatch.setattr(main, "use_microsoft_opentelemetry", configure_distro)
    monkeypatch.setattr(main, "prepare_trace_export", Mock())
    start = Mock()
    monkeypatch.setattr(main, "start_server", start)
    main.main()
    resolver = configure_distro.call_args.kwargs["a365_token_resolver"]
    assert isinstance(resolver, service.AgenticObservabilityTokenResolver)
    assert configure_distro.call_args.kwargs["a365_use_s2s_endpoint"] is True
    assert configure_distro.call_args.kwargs["a365_exporter_disable_offline_storage"] is True
    assert agent.call_args.kwargs["observability_token_resolver"] is resolver
    app.connection_manager.get_default_connection.assert_not_called()
    start.assert_called_once_with(app)


@pytest.mark.parametrize("production,header,path,validates", [
    (False, "Bearer platform-jwt", "/api/messages", True),
    (False, "Basic invalid", "/api/messages", True),
    (False, "", "/api/messages", True),
    (False, None, "/api/messages", False),
    (True, None, "/api/messages", True),
    (True, "Bearer platform-jwt", "/", False),
])
def test_local_platform_requests_are_validated_without_rejecting_anonymous_playground(
    service, monkeypatch, production, header, path, validates,
):
    import dotenv

    monkeypatch.setattr(dotenv, "load_dotenv", lambda: False)
    for key in ("ENVIRONMENT", "WEBSITE_SITE_NAME", "K_SERVICE"):
        monkeypatch.delenv(key, raising=False)
    if production:
        monkeypatch.setenv("ENVIRONMENT", "production")
    for name, value in {
        "CLIENTID": OTHER, "TENANTID": TENANT, "CLIENTSECRET": "offline-test-credential",
    }.items():
        monkeypatch.setenv("CONNECTIONS__SERVICE_CONNECTION__SETTINGS__" + name, value)
    main = importlib.import_module("main")
    monkeypatch.setattr(main, "AgentAuthConfiguration", Mock())
    jwt = (
        AsyncMock(wraps=main.jwt_authorization_middleware)
        if header in ("Basic invalid", "") else AsyncMock(return_value="validated")
    )
    monkeypatch.setattr(main, "jwt_authorization_middleware", jwt)
    run = Mock()
    monkeypatch.setattr(main, "run_app", run)
    main.start_server(SimpleNamespace(adapter=object()))
    app = run.call_args.args[0]
    middleware = next(item for item in app.middlewares if item.__name__ == "selective_jwt_auth")
    request = SimpleNamespace(
        method="POST", path=path, headers={"Authorization": header} if header is not None else {},
    )
    handler = AsyncMock(return_value="anonymous")
    result = asyncio.run(middleware(request, handler))
    if validates:
        jwt.assert_awaited_once_with(request, handler)
        handler.assert_not_awaited()
        if header in ("Basic invalid", ""):
            assert result.status == 401
        else:
            assert result == "validated"
    else:
        jwt.assert_not_awaited()
        handler.assert_awaited_once_with(request)
        assert result == "anonymous"


def test_concurrent_turns_share_sdk_acquisition_and_refresh_before_expiry(service, monkeypatch):
    resolver, connection, msal, acquire = configure(service, monkeypatch)

    async def turns():
        assert all(await asyncio.gather(*(resolver.prepare(AGENT, TENANT) for _ in range(8))))

    asyncio.run(turns())
    connection.get_agentic_application_token.assert_awaited_once_with(TENANT, AGENT)
    assert msal.call_args.kwargs["client_id"] == AGENT
    assert msal.call_args.kwargs["client_credential"] == {"client_assertion": "sdk-assertion"}
    acquire.assert_called_once_with(scopes=[service.OBSERVABILITY_SCOPE])
    assert resolver(AGENT, TENANT) == token_response()["access_token"]
    monkeypatch.setattr(service.time, "time", lambda: NOW + 3550)
    assert resolver(AGENT, TENANT) == token_response()["access_token"]
    # A refreshed response must itself report a fresh expiry.
    acquire.return_value = token_response(exp=NOW + 7200)
    asyncio.run(turns())
    assert connection.get_agentic_application_token.await_count == 2
    assert resolver(AGENT, TENANT) == acquire.return_value["access_token"]


def test_export_keeps_valid_token_when_turn_crosses_refresh_boundary(service, monkeypatch):
    resolver, connection, _, acquire = configure(service, monkeypatch)
    assert asyncio.run(resolver.prepare(AGENT, TENANT))
    monkeypatch.setattr(service.time, "time", lambda: NOW + 3539)
    assert asyncio.run(resolver.prepare(AGENT, TENANT))
    connection.get_agentic_application_token.assert_awaited_once()
    monkeypatch.setattr(service.time, "time", lambda: NOW + 3541)
    assert resolver(AGENT, TENANT) == acquire.return_value["access_token"]
    monkeypatch.setattr(service.time, "time", lambda: NOW + 3600)
    assert resolver(AGENT, TENANT) is None


def test_failed_refresh_keeps_unexpired_token_for_queued_spans(service, monkeypatch):
    resolver, connection, _, acquire = configure(service, monkeypatch)
    assert asyncio.run(resolver.prepare(AGENT, TENANT))
    monkeypatch.setattr(service.time, "time", lambda: NOW + 3550)
    connection.get_agentic_application_token.side_effect = RuntimeError("offline-token-failure")
    assert not asyncio.run(resolver.prepare(AGENT, TENANT))
    assert resolver(AGENT, TENANT) == acquire.return_value["access_token"]
    monkeypatch.setattr(service.time, "time", lambda: NOW + 3600)
    assert resolver(AGENT, TENANT) is None


def test_runtime_cache_is_partitioned_by_agent_and_tenant(service, monkeypatch):
    resolver, connection, _, acquire = configure(service, monkeypatch)
    assert asyncio.run(resolver.prepare(AGENT, TENANT))
    assert resolver(OTHER, TENANT) is None
    assert resolver(AGENT, OTHER) is None
    acquire.return_value = token_response(azp=OTHER)
    assert asyncio.run(resolver.prepare(OTHER, TENANT))
    assert resolver(AGENT, TENANT) != resolver(OTHER, TENANT)
    assert connection.get_agentic_application_token.await_count == 2


@pytest.mark.parametrize("changes", [{"scp": "delegated"}, {"aud": "wrong"}, {"tid": OTHER}])
def test_wrong_or_delegated_tokens_fail_closed_and_back_off(service, monkeypatch, caplog, changes):
    resolver, connection, _, _ = configure(service, monkeypatch, token_response(**changes))
    assert not asyncio.run(resolver.prepare(AGENT, TENANT))
    assert resolver(AGENT, TENANT) is None
    assert not asyncio.run(resolver.prepare(AGENT, TENANT))
    connection.get_agentic_application_token.assert_awaited_once()
    assert "retry after backoff" in caplog.text
    assert "sdk-assertion" not in caplog.text
    assert token_response(**changes)["access_token"] not in caplog.text


def test_sdk_failure_never_logs_credentials_or_stale_token(service, monkeypatch, caplog):
    resolver, connection, msal, _ = configure(service, monkeypatch)
    connection.get_agentic_application_token.side_effect = RuntimeError("private-secret sdk-assertion")
    assert not asyncio.run(resolver.prepare(AGENT, TENANT))
    msal.assert_not_called()
    assert resolver(AGENT, TENANT) is None
    assert "private-secret" not in caplog.text
    assert "sdk-assertion" not in caplog.text


@pytest.mark.parametrize("recipient", [
    SimpleNamespace(),
    SimpleNamespace(agentic_app_id="not-a-guid", tenant_id=TENANT),
    SimpleNamespace(agentic_app_id=AGENT, tenant_id=TENANT, agentic_app_blueprint_id=AGENT),
])
def test_missing_or_blueprint_identity_does_not_use_static_env_fallbacks(
    service, monkeypatch, caplog, recipient,
):
    module = importlib.import_module("agent")
    monkeypatch.setenv("ENABLE_OBSERVABILITY", "true")
    monkeypatch.setenv("AGENT365_OBS_AGENT_ID", AGENT)
    monkeypatch.setenv("AGENT365_OBS_TENANT_ID", TENANT)
    instance = object.__new__(module.GoogleADKAgent)
    instance.invoke_agent = AsyncMock(return_value="reply")
    context = SimpleNamespace(identity=ClaimsIdentity(
        {"aud": OTHER}, security_token="validated-turn-token",
    ), activity=SimpleNamespace(
        recipient=recipient, conversation=SimpleNamespace(id="conversation"), id="activity",
    ))
    assert asyncio.run(instance.invoke_agent_with_scope("hello", None, None, context)) == "reply"
    instance.invoke_agent.assert_awaited_once()
    assert "Skipping Agent 365 spans" in caplog.text


@pytest.mark.parametrize("identity", [
    None,
    ClaimsIdentity(),
    ClaimsIdentity({"aud": "anonymous", "appid": "anonymous-app"}, False, "Anonymous"),
])
def test_anonymous_turn_cannot_acquire_obs_tokens_using_supplied_runtime_ids(
    service, monkeypatch, caplog, identity,
):
    module = importlib.import_module("agent")
    monkeypatch.setenv("ENABLE_OBSERVABILITY", "true")
    instance = object.__new__(module.GoogleADKAgent)
    resolver = SimpleNamespace(prepare=AsyncMock())
    instance.observability_token_resolver = resolver
    instance.invoke_agent = AsyncMock(return_value="reply")
    invocation, inference = Mock(), Mock()
    monkeypatch.setattr(module.InvokeAgentScope, "start", invocation)
    monkeypatch.setattr(module.InferenceScope, "start", inference)
    context = SimpleNamespace(identity=identity, activity=SimpleNamespace(
        recipient=SimpleNamespace(agentic_app_id=AGENT, tenant_id=TENANT),
        conversation=SimpleNamespace(id="conversation"), id="activity",
    ))
    assert asyncio.run(instance.invoke_agent_with_scope("hello", None, None, context)) == "reply"
    resolver.prepare.assert_not_awaited()
    invocation.assert_not_called()
    inference.assert_not_called()
    assert "authenticated Microsoft 365 turn is required" in caplog.text


@pytest.mark.parametrize("fails", [False, True])
def test_runtime_token_is_ready_before_nested_semantic_spans(service, monkeypatch, fails):
    # A tracer provider is process-wide; isolate the actual SDK span pipeline.
    subprocess.run([sys.executable, __file__] + (["fail"] if fails else []), check=True, timeout=60)


def check_semantic_spans():
    os.environ["ENABLE_OBSERVABILITY"] = "true"
    os.environ["ENABLE_A365_OBSERVABILITY"] = "true"
    sys.path.insert(0, str(SAMPLE))
    from opentelemetry import trace
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
    from agent import GoogleADKAgent

    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    trace.set_tracer_provider(provider)
    prepared = []

    async def prepare(agent_id, tenant_id):
        assert exporter.get_finished_spans() == ()
        prepared.append((agent_id, tenant_id))
        return True

    instance = object.__new__(GoogleADKAgent)
    instance.agent_name = "test-agent"
    instance.model = "offline-model"
    instance.observability_token_resolver = SimpleNamespace(prepare=prepare)
    instance.invoke_agent = AsyncMock(return_value="reply")
    activity = SimpleNamespace(
        recipient=SimpleNamespace(agentic_app_id=AGENT),
        conversation=SimpleNamespace(id="conversation", tenant_id=TENANT),
        from_property=SimpleNamespace(aad_object_id="caller-id", name="Caller"),
        id="activity",
    )
    context = SimpleNamespace(
        identity=ClaimsIdentity({"aud": OTHER}, security_token="validated-turn-token"),
        activity=activity,
    )
    if sys.argv[1:] == ["fail"]:
        instance.invoke_agent.side_effect = RuntimeError("offline-model-failure")
        with pytest.raises(RuntimeError, match="offline-model-failure"):
            asyncio.run(instance.invoke_agent_with_scope("hello", None, None, context))
    else:
        assert asyncio.run(instance.invoke_agent_with_scope("hello", None, None, context)) == "reply"
    assert prepared == [(AGENT, TENANT), (AGENT, TENANT)]
    spans = exporter.get_finished_spans()
    assert len(spans) == 2
    inference, invocation = spans
    assert inference.parent.span_id == invocation.context.span_id
    for span in spans:
        assert span.attributes["gen_ai.agent.id"] == AGENT
        assert span.attributes["microsoft.tenant.id"] == TENANT
    provider.shutdown()


if __name__ == "__main__":
    check_semantic_spans()
