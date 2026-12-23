# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Trace individual LangChain model and tool calls using unified A365 telemetry."""

# A365 Observability — best-effort instrumentation (verify against official sample)
from uuid import UUID

from langchain_core.callbacks import AsyncCallbackHandler
from langchain_core.messages import BaseMessage
from langchain_core.outputs import LLMResult
from microsoft.opentelemetry.a365.core import (
    AgentDetails,
    ExecuteToolScope,
    InferenceCallDetails,
    InferenceOperationType,
    InferenceScope,
    Request,
    SpanDetails,
    ToolCallDetails,
    UserDetails,
)
from opentelemetry import context


class A365Callbacks(AsyncCallbackHandler):
    def __init__(
        self,
        request: Request,
        agent_details: AgentDetails,
        user_details: UserDetails,
        model: str,
        provider: str,
    ):
        self.request = request
        self.agent_details = agent_details
        self.user_details = user_details
        self.model = model
        self.provider = provider
        self.parent_context = context.get_current()
        self._inferences: dict[UUID, InferenceScope] = {}
        self._tools: dict[UUID, ExecuteToolScope] = {}

    async def on_chat_model_start(
        self, serialized: dict, messages: list[list[BaseMessage]], *, run_id: UUID, **kwargs
    ) -> None:
        scope = InferenceScope.start(
            request=self.request,
            details=InferenceCallDetails(
                operationName=InferenceOperationType.CHAT,
                model=self.model,
                providerName=self.provider,
            ),
            agent_details=self.agent_details,
            user_details=self.user_details,
            span_details=SpanDetails(parent_context=self.parent_context),
        )
        scope.record_input_messages([str(message.content) for batch in messages for message in batch])
        self._inferences[run_id] = scope

    async def on_llm_end(self, response: LLMResult, *, run_id: UUID, **kwargs) -> None:
        scope = self._inferences.pop(run_id, None)
        if scope is not None:
            try:
                scope.record_output_messages([
                    generation.text for batch in response.generations for generation in batch
                ])
            finally:
                scope.dispose()

    async def on_llm_error(self, error: BaseException, *, run_id: UUID, **kwargs) -> None:
        scope = self._inferences.pop(run_id, None)
        if scope is not None:
            self._end_failed_scope(scope, error)

    async def on_tool_start(
        self, serialized: dict, input_str: str, *, run_id: UUID, **kwargs
    ) -> None:
        self._tools[run_id] = ExecuteToolScope.start(
            request=self.request,
            details=ToolCallDetails(
                tool_name=serialized["name"],
                tool_type="extension",
                tool_call_id=kwargs.get("tool_call_id") or str(run_id),
                arguments=input_str,
            ),
            agent_details=self.agent_details,
            user_details=self.user_details,
            span_details=SpanDetails(parent_context=self.parent_context),
        )

    async def on_tool_end(self, output: object, *, run_id: UUID, **kwargs) -> None:
        scope = self._tools.pop(run_id, None)
        if scope is not None:
            try:
                scope.record_response(str(getattr(output, "content", output)))
            finally:
                scope.dispose()

    async def on_tool_error(self, error: BaseException, *, run_id: UUID, **kwargs) -> None:
        scope = self._tools.pop(run_id, None)
        if scope is not None:
            self._end_failed_scope(scope, error)

    @staticmethod
    def _end_failed_scope(scope: InferenceScope | ExecuteToolScope, error: BaseException) -> None:
        try:
            if isinstance(error, Exception):
                scope.record_error(error)
            else:
                scope.record_cancellation()
        finally:
            scope.dispose()

    def close(self) -> None:
        # Callback starts and completions may run in different asyncio contexts.
        # Dispose without entering a scope, so context tokens never cross tasks.
        for scope in [*self._inferences.values(), *self._tools.values()]:
            scope.record_cancellation()
            scope.dispose()
        self._inferences.clear()
        self._tools.clear()
