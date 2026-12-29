# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Manual invoke, inference and tool spans with console/OTLP and optional Agent 365 export."""

import json
import os

from dotenv import load_dotenv
from microsoft.opentelemetry import use_microsoft_opentelemetry
from microsoft.opentelemetry.a365.core import (
    AgentDetails,
    ExecuteToolScope,
    InferenceCallDetails,
    InferenceOperationType,
    InferenceScope,
    InvokeAgentScope,
    InvokeAgentScopeDetails,
    Request,
    ToolCallDetails,
)
from opentelemetry import trace
from opentelemetry.sdk.resources import Resource

from observability_token_service import create_observability_token_resolver, prepare_trace_export

load_dotenv()

# A single provider owns both destinations and instruments installed frameworks.
prepare_trace_export(allow_otlp=True)
token_resolver = create_observability_token_resolver()
use_microsoft_opentelemetry(
    enable_a365=True,
    a365_use_s2s_endpoint=True,
    a365_token_resolver=token_resolver,
    a365_exporter_disable_offline_storage=True,
    instrumentation_options={"openai_agents": {"enabled": False}, "openai": {"enabled": False}},
    # The distro adds its OTLP exporter when OTEL_EXPORTER_OTLP_ENDPOINT is set.
    enable_console=not (os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT") or os.getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")),
    disable_logging=True,
    disable_metrics=True,
    resource=Resource.create({
        "service.name": os.getenv("OTEL_SERVICE_NAME", "sample-agent-otlp"),
        "service.namespace": "agent365-samples",
    }),
)

# ---------------------------------------------------------------------------
# Agent setup: raw OpenAI client + a fake tool.
# No agent framework — we drive the loop manually so each SDK call is wrapped
# in the corresponding Agent 365 scope.
# ---------------------------------------------------------------------------
from openai import OpenAI

client = OpenAI()
MODEL = os.environ.get("OPENAI_MODEL", "gpt-4o-mini")


def get_weather(city: str) -> str:
    """Return the current weather for ``city`` as a JSON string."""
    return json.dumps({"city": city, "temperature_f": 72, "conditions": "sunny"})


WEATHER_TOOL_SCHEMA = {
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Get current weather for a city.",
        "parameters": {
            "type": "object",
            "properties": {"city": {"type": "string"}},
            "required": ["city"],
        },
    },
}

AGENT = AgentDetails(
    agent_id=token_resolver.agent_id if token_resolver else "sample-agent",
    agent_name="WeatherAgent",
    tenant_id=token_resolver.tenant_id if token_resolver else None,
)


# ---------------------------------------------------------------------------
# Run one turn manually, wrapping each SDK call in a scope.
# ---------------------------------------------------------------------------
def run_one_turn(user_message: str) -> str:
    with InvokeAgentScope.start(
        request=Request(content=[user_message]),
        scope_details=InvokeAgentScopeDetails(endpoint=None),
        agent_details=AGENT,
    ) as invoke_scope:
        messages = [
            {
                "role": "system",
                "content": "You answer weather questions using the get_weather tool.",
            },
            {"role": "user", "content": user_message},
        ]

        # First inference: model decides to call the tool.
        with InferenceScope.start(
            request=Request(content=[user_message]),
            details=InferenceCallDetails(
                operationName=InferenceOperationType.CHAT,
                model=MODEL,
                providerName="openai",
            ),
            agent_details=AGENT,
        ) as inf_scope:
            first = client.chat.completions.create(
                model=MODEL,
                messages=messages,
                tools=[WEATHER_TOOL_SCHEMA],
            )
            assistant_msg = first.choices[0].message
            inf_scope.record_response(assistant_msg.content or "<tool_call>")

        # If the model answered without calling the tool, return its text.
        if not assistant_msg.tool_calls:
            final = assistant_msg.content or ""
            invoke_scope.record_response(final)
            return final

        tool_call = assistant_msg.tool_calls[0]
        args = json.loads(tool_call.function.arguments)

        # Tool execution.
        with ExecuteToolScope.start(
            request=Request(content=[tool_call.function.arguments]),
            details=ToolCallDetails(
                tool_name=tool_call.function.name,
                arguments=args,
            ),
            agent_details=AGENT,
        ) as tool_scope:
            tool_result = get_weather(**args)
            tool_scope.record_response(tool_result)

        # Build messages for the follow-up call.
        messages.append(
            {
                "role": "assistant",
                "content": assistant_msg.content,
                "tool_calls": [
                    {
                        "id": tool_call.id,
                        "type": "function",
                        "function": {
                            "name": tool_call.function.name,
                            "arguments": tool_call.function.arguments,
                        },
                    }
                ],
            }
        )
        messages.append(
            {"role": "tool", "tool_call_id": tool_call.id, "content": tool_result}
        )

        # Second inference: model summarizes the tool result.
        with InferenceScope.start(
            request=Request(content=[tool_result]),
            details=InferenceCallDetails(
                operationName=InferenceOperationType.CHAT,
                model=MODEL,
                providerName="openai",
            ),
            agent_details=AGENT,
        ) as inf_scope:
            second = client.chat.completions.create(model=MODEL, messages=messages)
            final = second.choices[0].message.content or ""
            inf_scope.record_response(final)

        invoke_scope.record_response(final)
        return final


def main() -> None:
    print(run_one_turn("What's the weather in Seattle?"))
    trace.get_tracer_provider().force_flush()


if __name__ == "__main__":
    main()
