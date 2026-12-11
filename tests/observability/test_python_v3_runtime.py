# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Smoke tests of public v3/distro APIs. No model, MCP server or tenant is required."""

import asyncio
import importlib.util
import json
import logging
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest
import requests
from microsoft_agents.activity import Activity, ChannelAccount, ConversationAccount
from microsoft_agents_a365.notifications import EmailResponse
from opentelemetry import trace

SAMPLES = Path(__file__).resolve().parents[2] / "python"


def load_sample(monkeypatch, path):
    path = SAMPLES / path
    monkeypatch.syspath_prepend(str(path.parent))
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, path.stem, module)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("agentic,token,handler,expected", [
    (False, None, None, "bare"),
    (False, "dev-token", None, "dev-token"),
    (True, "dev-token", "agentic", None),
    (False, None, "obo", None),
])
def test_openai_turn_runs_the_returned_agent_and_closes_its_servers(
    monkeypatch, agentic, token, handler, expected,
):
    from agents import Agent

    sample = load_sample(monkeypatch, "openai/sample-agent/agent.py")
    instance = object.__new__(sample.OpenAIAgentWithMCP)
    instance.agent = Agent(name="base")
    instance.auth_options = SimpleNamespace(bearer_token=token)
    monkeypatch.setenv("USE_AGENTIC_AUTH", str(agentic))
    registered_agent = Agent(name="registered")
    service = AsyncMock()
    service.add_tool_servers_to_agent.return_value = registered_agent
    factory = Mock(return_value=service)
    monkeypatch.setattr(sample, "McpToolRegistrationService", factory)
    run = AsyncMock(return_value=SimpleNamespace(final_output="answer"))
    monkeypatch.setattr(sample.Runner, "run", run)
    context = SimpleNamespace(activity=SimpleNamespace(from_property=SimpleNamespace(name="Alice")))
    assert asyncio.run(instance.process_user_message("hello", None, handler, context)) == "answer"
    used = run.await_args.kwargs["starting_agent"]
    if expected == "bare":
        factory.assert_not_called()
        assert used is not instance.agent and used.mcp_servers == []
        assert "Alice" in used.instructions
    else:
        assert used is registered_agent
        assert service.add_tool_servers_to_agent.await_args.kwargs["auth_token"] == expected
        service.cleanup_all_servers.assert_awaited_once()
    assert instance.agent.mcp_servers == []


def test_google_email_reply_contains_an_entity_not_a_nested_activity(monkeypatch):
    monkeypatch.setenv("CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTID", "00000000-0000-0000-0000-000000000001")
    sample = load_sample(monkeypatch, "google-adk/sample-agent/hosting.py")
    instance = sample.MyAgent(SimpleNamespace(invoke_agent_with_scope=AsyncMock(return_value="Reply")))
    context = SimpleNamespace(send_activity=AsyncMock())
    email = SimpleNamespace(email=SimpleNamespace(html_body="Hello"))
    asyncio.run(instance.email_notification_handler(context, email))
    reply = context.send_activity.await_args.args[0]
    assert reply.text == "Reply"
    assert len(reply.entities) == 1 and isinstance(reply.entities[0], EmailResponse)
    assert reply.entities[0].html_body == "Reply"


def test_google_lifecycle_notification_does_not_invoke_agent_or_reply(monkeypatch):
    sample = load_sample(monkeypatch, "google-adk/sample-agent/hosting.py")
    handlers = {}

    def register(*args, **kwargs):
        def decorate(handler):
            handlers[handler.__name__] = handler
            return handler
        return decorate

    instance = SimpleNamespace(
        auth_handler_name=None,
        conversation_update=register,
        activity=register,
        agent_notification=SimpleNamespace(on_agent_notification=register),
        agent=SimpleNamespace(invoke_agent_with_scope=AsyncMock()),
    )
    sample.MyAgent._setup_handlers(instance)
    context = SimpleNamespace(send_activity=AsyncMock())
    notification = SimpleNamespace(
        notification_type=sample.NotificationTypes.AGENT_LIFECYCLE,
        activity=None,
    )
    asyncio.run(handlers["agent_notification_handler"](context, None, notification))
    instance.agent.invoke_agent_with_scope.assert_not_awaited()
    context.send_activity.assert_not_awaited()


@pytest.mark.parametrize("recipient_id,obs_id,source", [
    ("recipient-private-1234", "obs-private-5678", "activity.recipient.agentic_app_id"),
    (None, "obs-private-5678", "env:AGENT365_OBS_AGENT_ID"),
    (None, None, "env:AGENTIC_APP_ID"),
])
@pytest.mark.parametrize("level", [logging.DEBUG, logging.INFO])
def test_google_observability_diagnostics_mask_identity(
    monkeypatch, caplog, recipient_id, obs_id, source, level,
):
    sample = load_sample(monkeypatch, "google-adk/sample-agent/agent.py")
    tenant_id = "tenant-private-9012"
    fallback_id = "fallback-private-3456"
    monkeypatch.setenv("AGENT365_OBS_TENANT_ID", tenant_id)
    monkeypatch.setenv("AGENTIC_APP_ID", fallback_id)
    if obs_id:
        monkeypatch.setenv("AGENT365_OBS_AGENT_ID", obs_id)
    else:
        monkeypatch.delenv("AGENT365_OBS_AGENT_ID", raising=False)
    instance = object.__new__(sample.GoogleADKAgent)
    instance.invoke_agent = AsyncMock(return_value="Reply")
    context = SimpleNamespace(activity=SimpleNamespace(
        recipient=SimpleNamespace(agentic_app_id=recipient_id),
    ))
    with caplog.at_level(level, logger=sample.__name__):
        assert asyncio.run(
            instance.invoke_agent_with_scope("Hello", None, None, context)
        ) == "Reply"
    messages = [record.getMessage() for record in caplog.records if record.name == sample.__name__]
    if level == logging.DEBUG:
        assert len(messages) == 1
        expected_id = recipient_id or obs_id or fallback_id
        assert f"***{expected_id[-4:]}" in messages[0]
        assert "***9012" in messages[0]
        assert source in messages[0]
        assert all(value not in messages[0] for value in (expected_id, tenant_id))
    else:
        assert messages == []


def test_google_local_template_defaults_to_public_gemini():
    from dotenv import dotenv_values

    settings = dotenv_values(SAMPLES / "google-adk/sample-agent/.env.template")
    assert settings["GOOGLE_GENAI_USE_VERTEXAI"] == "FALSE"
    assert "GOOGLE_APPLICATION_CREDENTIALS" not in settings


def test_distro_pipeline_preserves_turn_identity_and_parenting():
    # Configuring a provider is process-wide and can only be done once.
    subprocess.run([sys.executable, __file__], check=True, timeout=90)


@pytest.mark.parametrize("endpoint", ["ENDPOINT", "TRACES_ENDPOINT", "METRICS_ENDPOINT", "LOGS_ENDPOINT"])
def test_single_destination_starter_rejects_an_ambient_collector(monkeypatch, endpoint):
    with patch.dict(os.environ, {"OTEL_EXPORTER_OTLP_" + endpoint: "https://collector.invalid"}):
        sample = load_sample(monkeypatch, "openai/sample-agent/agent.py")
        configure = Mock()
        monkeypatch.setattr(sample, "use_microsoft_opentelemetry", configure)
        with pytest.raises(ValueError, match="does not export to an OTLP collector"):
            sample.OpenAIAgentWithMCP._setup_observability(SimpleNamespace())
        configure.assert_not_called()


def test_agent_framework_export_off_does_not_print_trace_content():
    result = subprocess.run([sys.executable, __file__, "framework"], capture_output=True,
                            text=True, check=True, timeout=90)
    assert "private-span-marker" not in result.stdout


def check_agent_framework_export_off():
    with pytest.MonkeyPatch.context() as monkeypatch:
        monkeypatch.setattr("dotenv.load_dotenv", lambda *args, **kwargs: False)
        for key in list(os.environ):
            if key.startswith("OTEL_EXPORTER_OTLP"):
                monkeypatch.delenv(key)
        monkeypatch.setenv("ENABLE_A365_OBSERVABILITY_EXPORTER", "false")
        monkeypatch.setenv("MICROSOFT_OTEL_SDKSTATS_DISABLED", "true")
        monkeypatch.setenv("APPLICATIONINSIGHTS_CONTROLPLANE_DISABLED", "true")
        sample = load_sample(monkeypatch, "agent-framework/sample-agent/host_agent_server.py")
        monkeypatch.setattr(sample, "check_agent_inheritance", lambda cls: True)
        monkeypatch.setattr(sample, "GenericAgentHost", Mock())
        sample.create_and_run_host(object)
        with trace.get_tracer(__name__).start_as_current_span("private-span-marker"):
            pass
        assert trace.get_tracer_provider().force_flush()
        trace.get_tracer_provider().shutdown()


def check_distro_pipeline():
    from agents import set_trace_processors, trace as framework_trace
    from microsoft.opentelemetry.a365.core import (
        InferenceCallDetails, InferenceOperationType, InferenceScope, InvokeAgentScope,
        InvokeAgentScopeDetails,
    )

    sent = []

    def send(session, method, url, **kwargs):
        assert method.lower() == "post"
        sent.append((url, kwargs["headers"], json.loads(kwargs["data"])))
        response = requests.Response()
        response.status_code = 202
        return response

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr("dotenv.load_dotenv", lambda *args, **kwargs: False)
        patch.setattr(requests.Session, "request", send)
        for key in ("A365_OBSERVABILITY_DOMAIN_OVERRIDE", "OTEL_EXPORTER_OTLP_ENDPOINT",
                    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
                    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "MICROSOFT_OTEL_SDKSTATS_DISABLED",
                    "APPLICATIONINSIGHTS_CONTROLPLANE_DISABLED"):
            patch.delenv(key, raising=False)
        for key in ("ENABLE_OBSERVABILITY", "ENABLE_A365_OBSERVABILITY", "ENABLE_A365_OBSERVABILITY_EXPORTER"):
            patch.setenv(key, "true")
        patch.setenv("A365_USE_S2S_ENDPOINT", "false")
        app = load_sample(patch, "openai/sample-agent/agent.py")
        resolver = Mock(return_value="app-only-test-token")
        patch.setattr(app, "create_observability_token_resolver", lambda: resolver)
        inherited_processor = Mock()
        set_trace_processors([inherited_processor])
        app.OpenAIAgentWithMCP._setup_observability(SimpleNamespace())
        assert os.environ["MICROSOFT_OTEL_SDKSTATS_DISABLED"] == "true"
        assert os.environ["APPLICATIONINSIGHTS_CONTROLPLANE_DISABLED"] == "true"
        with framework_trace("local-only"):
            pass
        inherited_processor.on_trace_start.assert_not_called()

        for sample in ("claude/sample-agent", "crewai/sample_agent"):
            helpers = load_sample(patch, sample + "/turn_context_utils.py")
            agent_id = sample.split("/")[0]
            activity = Activity(
                type="message", conversation=ConversationAccount(id="thread", tenant_id="tenant"),
                recipient=ChannelAccount(id="channel-account", role="agenticUser",
                                         agentic_app_id=agent_id, tenant_id="tenant"),
                from_property=ChannelAccount(id="caller", name="Human caller", aad_object_id="human-id"),
            )
            context = SimpleNamespace(activity=activity)
            details = helpers.extract_turn_context_details(context)
            agent = helpers.create_agent_details(details)
            request = helpers.create_request(details, "hello")
            with helpers.build_baggage_builder(context).build(), InvokeAgentScope.start(
                request=request, scope_details=InvokeAgentScopeDetails(), agent_details=agent,
                caller_details=helpers.create_caller_details(details),
            ):
                with InferenceScope.start(request, InferenceCallDetails(
                    InferenceOperationType.CHAT, "model", "offline"
                ), agent):
                    pass
        assert trace.get_tracer_provider().force_flush()
        trace.get_tracer_provider().shutdown()

    assert {call.args for call in resolver.call_args_list} == {("claude", "tenant"), ("crewai", "tenant")}
    assert len(sent) == 2
    for url, headers, payload in sent:
        spans = payload["resourceSpans"][0]["scopeSpans"][0]["spans"]
        invoke, inference = sorted(spans, key=lambda span: span["name"].startswith("invoke_agent"), reverse=True)
        attrs = invoke["attributes"]
        assert url.endswith(f"/observabilityService/tenants/tenant/otlp/agents/{attrs['gen_ai.agent.id']}/traces?api-version=1")
        assert headers["authorization"] == "Bearer app-only-test-token"
        assert attrs["user.id"] == "human-id" and attrs["user.name"] == "Human caller"
        assert inference["parentSpanId"] == invoke["spanId"]


if __name__ == "__main__":
    if sys.argv[1:] == ["framework"]:
        check_agent_framework_export_off()
    else:
        check_distro_pipeline()
