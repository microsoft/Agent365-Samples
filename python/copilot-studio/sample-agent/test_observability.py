# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

import base64
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from client import McsClient
from main import CopilotStudioAgentHost
from observability import AppTokenResolver, runtime_identity


@pytest.fixture
def context():
    return SimpleNamespace(
        activity=SimpleNamespace(
            recipient=SimpleNamespace(
                tenant_id="tenant",
                agentic_app_id="instance",
                agentic_user_id="agent-user",
            ),
            from_property=SimpleNamespace(aad_object_id="human"),
            conversation=SimpleNamespace(id="conversation"),
            channel_id="msteams",
            text="hello",
            id="activity",
        ),
        send_activity=AsyncMock(),
    )


def test_blueprint_fallback_is_rejected(monkeypatch, context):
    context.activity.recipient.agentic_app_id = None
    monkeypatch.setenv("AGENTIC_APP_ID", "BLUEPRINT")
    monkeypatch.setenv(
        "CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTID", "blueprint"
    )
    assert runtime_identity(context) == ("tenant", "")


@pytest.mark.asyncio
async def test_invoke_chat_output_share_context_and_parentage(monkeypatch, context):
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(trace, "_TRACER_PROVIDER", provider)
    monkeypatch.setenv("ENABLE_OBSERVABILITY", "true")
    host = object.__new__(CopilotStudioAgentHost)
    client = McsClient(None)
    client.invoke_agent = AsyncMock(return_value="reply")
    with host._invocation(context, "tenant", "instance") as invocation:
        reply = await client.invoke_inference_scope("hello", context)
        await host._send_output(context, reply, invocation)
    spans = exporter.get_finished_spans()
    by_op = {s.attributes.get("gen_ai.operation.name"): s for s in spans}
    assert {"invoke_agent", "chat", "output_messages"} <= by_op.keys()
    root = by_op["invoke_agent"]
    for op in ("chat", "output_messages"):
        child = by_op[op]
        assert child.context.trace_id == root.context.trace_id
        assert child.parent.span_id == root.context.span_id
    for span in by_op.values():
        assert span.attributes["gen_ai.conversation.id"] == "conversation"
        assert span.attributes["gen_ai.agent.id"] == "instance"
        assert span.attributes["microsoft.channel.name"] == "msteams"
        assert span.attributes["user.id"] == "human"
    context.send_activity.assert_awaited_once_with("reply")
    provider.shutdown()


@pytest.mark.asyncio
async def test_missing_identity_preserves_reply_without_scopes(monkeypatch, context):
    context.activity.recipient.agentic_app_id = None
    monkeypatch.delenv("AGENTIC_APP_ID", raising=False)
    host = object.__new__(CopilotStudioAgentHost)
    client = McsClient(None)
    client.invoke_agent = AsyncMock(return_value="local reply")
    with host._invocation(context, "tenant", "") as invocation:
        assert invocation is None
        reply = await client.invoke_inference_scope("hello", context)
        await host._send_output(context, reply, invocation)
    context.send_activity.assert_awaited_once_with("local reply")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "override",
    [{}, {"scp": "delegated"}, {"azp": "blueprint"}, {"aud": "wrong"}, {"exp": 0}],
)
async def test_app_only_token_validation_and_cache(monkeypatch, override):
    claims = {
        "azp": "instance",
        "tid": "tenant",
        "aud": "api://9b975845-388f-4429-889e-eab1ef63949c",
        "exp": time.time() + 3600,
    }
    claims.update(override)
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    token = "header." + payload + ".signature"
    connection = SimpleNamespace(
        get_agentic_application_token=AsyncMock(return_value="assertion")
    )
    manager = SimpleNamespace(get_default_connection=lambda: connection)
    monkeypatch.setattr("observability._acquire", lambda *args: {"access_token": token})
    resolver = AppTokenResolver()
    if override:
        with pytest.raises(RuntimeError):
            await resolver.prefetch(manager, "tenant", "instance")
        assert resolver.resolve("instance", "tenant") is None
    else:
        await resolver.prefetch(manager, "tenant", "instance")
        await resolver.prefetch(manager, "tenant", "instance")
        assert resolver.resolve("instance", "tenant") == token
        connection.get_agentic_application_token.assert_awaited_once_with(
            "tenant", "instance"
        )


@pytest.mark.parametrize("mode", ["agentic", "production"])
def test_authenticated_hosting_rejects_missing_jwt_config(monkeypatch, mode):
    for key in ("CLIENT_ID", "TENANT_ID", "CLIENT_SECRET"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("ENVIRONMENT", "production" if mode == "production" else "local")
    host = object.__new__(CopilotStudioAgentHost)
    host.auth_handler_name = "AGENTIC" if mode == "agentic" else None
    with pytest.raises(RuntimeError, match="Authenticated hosting requires"):
        host.create_auth_configuration()


def test_local_anonymous_hosting_remains_available(monkeypatch):
    for key in ("CLIENT_ID", "TENANT_ID", "CLIENT_SECRET", "ENVIRONMENT"):
        monkeypatch.delenv(key, raising=False)
    host = object.__new__(CopilotStudioAgentHost)
    host.auth_handler_name = None
    assert host.create_auth_configuration() is None


@pytest.mark.asyncio
async def test_disabled_email_notifications_do_not_call_agent_or_send(
    monkeypatch, context
):
    from main import NotificationTypes

    handlers = {}

    def register_notification(**kwargs):
        def register(handler):
            handlers["notification"] = handler
            return handler

        return register

    def register_activity(*args, **kwargs):
        return lambda handler: handler

    host = object.__new__(CopilotStudioAgentHost)
    host.auth_handler_name = "AGENTIC"
    host.agent_app = SimpleNamespace(activity=register_activity)
    host.agent_notification = SimpleNamespace(
        on_agent_notification=register_notification
    )
    host._validate_agent_and_setup_context = AsyncMock()
    host._setup_handlers()
    monkeypatch.setenv("ENABLE_EMAIL_RESPONSES", "false")
    await handlers["notification"](
        context,
        None,
        SimpleNamespace(notification_type=NotificationTypes.EMAIL_NOTIFICATION),
    )
    host._validate_agent_and_setup_context.assert_not_awaited()
    context.send_activity.assert_not_awaited()


def test_server_does_not_switch_shared_port(monkeypatch):
    import socket

    monkeypatch.delenv("PORT", raising=False)
    monkeypatch.setenv("ENVIRONMENT", "local")
    captured = {}
    monkeypatch.setattr("main.run_app", lambda app, **kwargs: captured.update(kwargs))
    host = object.__new__(CopilotStudioAgentHost)
    host.agent_app = SimpleNamespace(adapter=None)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        monkeypatch.setattr(socket.socket, "connect_ex", lambda *args: 0)
        host.start_server()
    assert captured["port"] == 3978
