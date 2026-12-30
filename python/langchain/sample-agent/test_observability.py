# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

import base64
import json
import os
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage
from langchain_core.tools import tool
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from agent import LangChainAgent
from hosting import MyAgent
from token_cache import AppTokenResolver, OBSERVABILITY_RESOURCE


TENANT = "11111111-1111-4111-8111-111111111111"
AGENT = "22222222-2222-4222-8222-222222222222"
CALLER = "33333333-3333-4333-8333-333333333333"


def _token(**overrides) -> str:
    claims = {
        "tid": TENANT,
        "azp": AGENT,
        "aud": OBSERVABILITY_RESOURCE,
        "exp": time.time() + 3600,
    }
    claims.update(overrides)
    payload = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return f"header.{payload}.signature"


class TokenResolverTests(unittest.IsolatedAsyncioTestCase):
    async def test_acquires_app_only_token_and_refreshes_before_expiry(self):
        resolver = AppTokenResolver()
        connection = SimpleNamespace(get_agentic_application_token=AsyncMock(return_value="assertion"))
        manager = Mock()
        manager.get_default_connection.return_value = connection
        now = time.time()
        token = _token(exp=now + 600)
        refreshed = _token(exp=now + 4000)
        with patch("token_cache._acquire", side_effect=[
            {"access_token": token}, {"access_token": refreshed},
        ]) as acquire:
            await resolver.prefetch(manager, TENANT, AGENT)
            await resolver.prefetch(manager, TENANT.upper(), AGENT.upper())
            self.assertEqual(acquire.call_count, 1)
            self.assertEqual(resolver.resolve(AGENT, TENANT), token)
            with patch("token_cache.time.time", return_value=now + 350):
                await resolver.prefetch(manager, TENANT, AGENT)
            self.assertEqual(resolver.resolve(AGENT, TENANT), refreshed)
            with patch("token_cache.time.time", return_value=now + 3950):
                self.assertIsNone(resolver.resolve(AGENT, TENANT))
        acquire.assert_called_with(TENANT, AGENT, "assertion")

    async def test_rejects_wrong_principal_delegation_audience_and_expiry(self):
        manager = Mock()
        manager.get_default_connection.return_value.get_agentic_application_token = AsyncMock(
            return_value="assertion"
        )
        for overrides in [
            {"scp": ""},
            {"azp": CALLER},
            {"tid": CALLER},
            {"aud": "wrong-resource"},
            {"exp": time.time() - 1},
        ]:
            with self.subTest(overrides=overrides):
                resolver = AppTokenResolver()
                with patch("token_cache._acquire", return_value={"access_token": _token(**overrides)}):
                    with self.assertRaises(ValueError):
                        await resolver.prefetch(manager, TENANT, AGENT)
                self.assertIsNone(resolver.resolve(AGENT, TENANT))

    async def test_acquisition_failure_has_backoff_and_anonymous_turns_do_not_acquire(self):
        resolver = AppTokenResolver()
        manager = Mock()
        manager.get_default_connection.return_value.get_agentic_application_token = AsyncMock(
            side_effect=RuntimeError("test acquisition failed")
        )
        with self.assertRaises(RuntimeError):
            await resolver.prefetch(manager, TENANT, AGENT)
        await resolver.prefetch(manager, TENANT, AGENT)
        await resolver.prefetch(manager, "", "")
        manager.get_default_connection.assert_called_once()


class ToolModel(FakeMessagesListChatModel):
    def bind_tools(self, tools, **kwargs):
        return self


class TraceTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.env = patch.dict(os.environ, {
            "ENABLE_OBSERVABILITY": "true",
            "ENABLE_A365_OBSERVABILITY_EXPORTER": "false",
            "BEARER_TOKEN": "",
        })
        cls.env.start()
        cls.provider = TracerProvider()
        trace.set_tracer_provider(cls.provider)
        cls.exporter = InMemorySpanExporter()
        cls.provider.add_span_processor(SimpleSpanProcessor(cls.exporter))

    @classmethod
    def tearDownClass(cls):
        cls.provider.shutdown()
        cls.env.stop()

    async def asyncSetUp(self):
        self.exporter.clear()

    async def test_real_graph_emits_all_four_operations_with_runtime_context(self):
        @tool
        def echo(text: str) -> str:
            """Echo the supplied text."""
            return text

        model = ToolModel(responses=[
            AIMessage(content="", tool_calls=[{
                "name": "echo", "args": {"text": "hello"}, "id": "call-1", "type": "tool_call",
            }]),
            AIMessage(content="done"),
        ])
        agent = LangChainAgent.__new__(LangChainAgent)
        agent.model = model
        agent.tool_service = SimpleNamespace(
            get_mcp_tools=AsyncMock(return_value=([echo], None))
        )
        activity = SimpleNamespace(
            id="activity-1",
            recipient=SimpleNamespace(agentic_app_id=AGENT, tenant_id=TENANT, name="Test Agent"),
            from_property=SimpleNamespace(id="channel-user", aad_object_id=CALLER, name="Caller"),
            conversation=SimpleNamespace(id="conversation-1"),
            channel_data={"sessionId": "session-1"},
            channel_id="msteams",
        )
        response = await agent.invoke_agent_with_scope(
            "hello", Mock(), "TEST", SimpleNamespace(activity=activity)
        )
        self.assertEqual(response, "done")
        self.provider.force_flush()
        spans = self.exporter.get_finished_spans()
        operations = [span.attributes.get("gen_ai.operation.name") for span in spans]
        self.assertEqual(operations.count("invoke_agent"), 1)
        self.assertEqual(operations.count("chat"), 2)
        self.assertEqual(operations.count("execute_tool"), 1)
        self.assertEqual(operations.count("output_messages"), 1)
        root = next(span for span in spans if span.attributes["gen_ai.operation.name"] == "invoke_agent")
        for span in spans:
            self.assertEqual(span.context.trace_id, root.context.trace_id)
            self.assertEqual(span.attributes["gen_ai.agent.id"], AGENT)
            self.assertEqual(span.attributes["gen_ai.conversation.id"], "conversation-1")
            self.assertEqual(span.attributes["microsoft.channel.name"], "msteams")
            self.assertEqual(span.attributes["user.id"], CALLER)
            if span is not root:
                self.assertEqual(span.parent.span_id, root.context.span_id)
        tool_span = next(span for span in spans if span.attributes["gen_ai.operation.name"] == "execute_tool")
        self.assertEqual(tool_span.attributes["gen_ai.tool.name"], "echo")
        self.assertIn("hello", tool_span.attributes["gen_ai.tool.call.arguments"])
        self.assertEqual(tool_span.attributes["gen_ai.tool.call.result"], "hello")
        for span in spans:
            if span.attributes["gen_ai.operation.name"] == "chat":
                self.assertIn("gen_ai.input.messages", span.attributes)
                self.assertIn("gen_ai.output.messages", span.attributes)
                self.assertIn("gen_ai.request.model", span.attributes)
                self.assertIn("gen_ai.provider.name", span.attributes)

    async def test_anonymous_turn_preserves_agent_behavior_without_export_identity(self):
        agent = LangChainAgent.__new__(LangChainAgent)
        agent.invoke_agent = AsyncMock(return_value="local response")
        context = SimpleNamespace(activity=SimpleNamespace(recipient=None))
        self.assertEqual(
            await agent.invoke_agent_with_scope("hello", Mock(), "", context),
            "local response",
        )
        self.provider.force_flush()
        self.assertEqual(self.exporter.get_finished_spans(), ())

    async def test_host_prefetches_using_the_existing_connection_manager(self):
        with patch.dict(os.environ, {
            "CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTID": AGENT,
            "CONNECTIONS__SERVICE_CONNECTION__SETTINGS__TENANTID": TENANT,
            "CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTSECRET": "test-secret",
            "AUTH_HANDLER_NAME": "",
        }):
            host = MyAgent(Mock())
        context = SimpleNamespace(activity=SimpleNamespace(
            recipient=SimpleNamespace(agentic_app_id=AGENT, tenant_id=TENANT),
        ))
        with patch.dict(os.environ, {"ENABLE_A365_OBSERVABILITY_EXPORTER": "true"}):
            with patch("hosting.OBS_TOKENS.prefetch", new_callable=AsyncMock) as prefetch:
                await host._setup_observability_token(context)
                prefetch.assert_awaited_once_with(host.connection_manager, TENANT, AGENT)


if __name__ == "__main__":
    unittest.main()
