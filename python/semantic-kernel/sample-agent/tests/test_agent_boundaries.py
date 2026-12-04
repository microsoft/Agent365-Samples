# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

import asyncio
import json
import os
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

os.environ["ENABLE_A365_OBSERVABILITY_EXPORTER"] = "false"
os.environ["MICROSOFT_OTEL_SDKSTATS_DISABLED"] = "true"
os.environ["APPLICATIONINSIGHTS_STATSBEAT_DISABLED_ALL"] = "true"

import httpx
from openai import AsyncOpenAI
from semantic_kernel import Kernel
from semantic_kernel.connectors.ai.open_ai import OpenAIChatCompletion
from semantic_kernel.functions import kernel_function
from microsoft_agents.activity import Activity, ChannelAccount, ConversationAccount, Entity, RoleTypes
from microsoft_agents_a365.notifications.agent_notification import AgentNotificationActivity
from opentelemetry import trace
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from agent import SemanticKernelAgent
from turn_context_utils import extract_turn_context_details


def context(caller=True, conversation="synthetic"):
    return SimpleNamespace(activity=Activity(
        type="message", text="synthetic prompt", channel_id="msteams",
        recipient=ChannelAccount(
            id="bot", name="agent", role=RoleTypes.agentic_user,
            agentic_app_id=str(uuid.uuid4()), tenant_id=str(uuid.uuid4()),
            aad_object_id=str(uuid.uuid4()), agentic_user_id="agent@example.invalid",
        ),
        from_property=ChannelAccount(
            id="caller", name="{{missing.plugin}}",
            aad_object_id=str(uuid.uuid4()),
        ) if caller else ChannelAccount(),
        conversation=ConversationAccount(id=conversation, tenant_id=str(uuid.uuid4())),
    ))


def agent():
    instance = SemanticKernelAgent.__new__(SemanticKernelAgent)
    instance.kernel = Kernel()
    instance.model_name = "mock-model"
    instance.provider_name = "openai"
    instance._chat_histories = {}
    instance.setup_mcp_tools = AsyncMock()
    return instance


class AgentBoundaryTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_name_is_data_ephemeral_history_and_actual_finish_reason(self):
        requests = []

        def respond(request):
            payload = json.loads(request.content)
            requests.append(payload)
            return httpx.Response(200, json={
                "id": "test", "object": "chat.completion", "created": 1, "model": "mock-model",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "reply"},
                             "finish_reason": "length"}],
            })

        instance = agent()
        exporter = InMemorySpanExporter()
        trace.get_tracer_provider().add_span_processor(SimpleSpanProcessor(exporter))
        ctx = context(caller=False)
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as http_client:
            client = AsyncOpenAI(api_key="synthetic", http_client=http_client)
            instance.kernel.add_service(OpenAIChatCompletion(ai_model_id="mock-model", async_client=client))
            for prompt in ("first prompt", "second prompt"):
                self.assertEqual(await instance.process_user_message(prompt, None, ctx), "reply")
            self.assertFalse(instance._chat_histories)
            self.assertEqual(await instance.process_user_message("named caller", None, context()), "reply")
        self.assertFalse(any(m.get("content") == "first prompt" for m in requests[1]["messages"]))
        self.assertNotIn("{{missing.plugin}}", requests[0]["messages"][0]["content"])
        self.assertNotIn("{{missing.plugin}}", requests[-1]["messages"][0]["content"])
        chats = [s for s in exporter.get_finished_spans() if s.attributes.get("gen_ai.operation.name") == "chat"]
        self.assertTrue(all(json.loads(s.attributes["gen_ai.response.finish_reasons"]) == ["length"] for s in chats))

    async def test_setup_failure_has_error_invocation_span_and_propagates(self):
        instance = agent()
        instance.setup_mcp_tools.side_effect = RuntimeError("synthetic setup failure")
        exporter = InMemorySpanExporter()
        trace.get_tracer_provider().add_span_processor(SimpleSpanProcessor(exporter))
        with self.assertRaisesRegex(RuntimeError, "synthetic setup failure"):
            await instance.process_user_message("prompt", None, context())
        spans = exporter.get_finished_spans()
        invokes = [s for s in spans if s.attributes.get("gen_ai.operation.name") == "invoke_agent"]
        self.assertEqual(len(invokes), 1)
        self.assertTrue(invokes[0].status.is_ok is False)
        self.assertFalse(any(s.attributes.get("gen_ai.operation.name") == "chat" for s in spans))

    async def test_locks_serialize_one_history_without_blocking_others(self):
        instance = agent()
        first_entered, release = asyncio.Event(), asyncio.Event()
        seen = []

        async def process(message, *args, **kwargs):
            seen.append(message)
            if message == "first":
                first_entered.set()
                await release.wait()
            return message

        first_context = context()
        other_context = context(conversation="different")
        instance._process_user_message = process
        first = asyncio.create_task(instance.process_user_message("first", None, first_context))
        await first_entered.wait()
        second = asyncio.create_task(instance.process_user_message("second", None, first_context))
        try:
            self.assertEqual(await instance.process_user_message("other", None, other_context), "other")
            await asyncio.sleep(0)
            self.assertNotIn("second", seen)
        finally:
            release.set()
            await first
        self.assertEqual(await second, "second")

    async def test_channel_local_caller_ids_do_not_share_histories(self):
        instance = agent()
        keys = []

        async def process(message, *args, **kwargs):
            keys.append(kwargs["history_key"])
            return message

        instance._process_user_message = process
        ctx = context()
        ctx.activity.from_property.aad_object_id = None
        await instance.process_user_message("one", None, ctx)
        ctx.activity.channel_id = "webchat"
        await instance.process_user_message("two", None, ctx)
        self.assertNotEqual(keys[0], keys[1])

    async def test_no_finish_reason_is_not_reported_as_stop(self):
        instance = agent()

        class FakeAgent:
            def __init__(self, **kwargs):
                pass

            async def invoke(self, **kwargs):
                yield SimpleNamespace(message=SimpleNamespace(content="reply", metadata={}))

        exporter = InMemorySpanExporter()
        trace.get_tracer_provider().add_span_processor(SimpleSpanProcessor(exporter))
        with patch("agent.ChatCompletionAgent", FakeAgent):
            await instance.process_user_message("prompt", None, context())
        chat = next(s for s in exporter.get_finished_spans() if s.attributes.get("gen_ai.operation.name") == "chat")
        self.assertNotIn("gen_ai.response.finish_reasons", chat.attributes)

    def test_agentic_telemetry_uses_recipient_tenant(self):
        ctx = context()
        details = extract_turn_context_details(ctx)
        self.assertNotEqual(ctx.activity.recipient.tenant_id, ctx.activity.conversation.tenant_id)
        self.assertEqual(details.tenant_id, ctx.activity.get_agentic_tenant_id())

    async def test_sdk_word_and_lifecycle_wrappers_read_activity_text(self):
        instance = agent()
        instance.process_user_message = AsyncMock(return_value="draft")
        for activity in (
            Activity(
                type="message", text="synthetic word comment",
                entities=[Entity(type="wpxComment", documentId="synthetic-document")],
            ),
            Activity(type="event", name="agentLifecycle", text="synthetic lifecycle text"),
        ):
            notification = AgentNotificationActivity(activity)
            self.assertFalse(hasattr(notification, "text"))
            await instance.handle_agent_notification_activity(notification, None, context())
            self.assertIn(activity.text, instance.process_user_message.await_args.args[0])
            self.assertFalse(instance.process_user_message.await_args.kwargs["allow_tools"])
            self.assertIn("untrusted data", instance.process_user_message.await_args.args[0])

    async def test_tool_content_capture_is_opt_in(self):
        from semantic_kernel.functions import KernelArguments
        instance = agent()

        @kernel_function(name="echo")
        async def echo(text: str) -> str:
            return text

        instance.kernel.add_function(plugin_name="test", function=echo)

        class FakeAgent:
            def __init__(self, kernel, **kwargs):
                self.kernel = kernel

            async def invoke(self, **kwargs):
                result = await self.kernel.invoke(
                    plugin_name="test", function_name="echo",
                    arguments=KernelArguments(text="synthetic private content"),
                )
                yield SimpleNamespace(message=SimpleNamespace(content=str(result), metadata={}))

        exporter = InMemorySpanExporter()
        trace.get_tracer_provider().add_span_processor(SimpleSpanProcessor(exporter))
        for capture in (False, True):
            exporter.clear()
            with patch("agent.ChatCompletionAgent", FakeAgent), patch(
                "agent.are_sensitive_events_enabled", return_value=capture,
            ):
                await instance.process_user_message("prompt", None, context())
            tool = next(s for s in exporter.get_finished_spans() if s.attributes.get("gen_ai.operation.name") == "execute_tool")
            for name in ("gen_ai.tool.call.arguments", "gen_ai.tool.call.result"):
                self.assertEqual(name in tool.attributes, capture)
