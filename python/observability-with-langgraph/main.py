# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""LangGraph framework tracing with console/OTLP and optional Agent 365 export."""

import json
import os

from dotenv import load_dotenv
from microsoft.opentelemetry import use_microsoft_opentelemetry
from microsoft.opentelemetry.a365.core import (
    AgentDetails,
    BaggageBuilder,
    InvokeAgentScope,
    InvokeAgentScopeDetails,
    Request,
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
    instrumentation_options={"openai_agents": {"enabled": False}},
    # The distro adds its OTLP exporter when OTEL_EXPORTER_OTLP_ENDPOINT is set.
    enable_console=not (os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT") or os.getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")),
    disable_logging=True,
    disable_metrics=True,
    resource=Resource.create({
        "service.name": os.getenv("OTEL_SERVICE_NAME", "sample-agent-langgraph"),
        "service.namespace": "agent365-samples",
    }),
)

# ---------------------------------------------------------------------------
# Build the LangGraph prebuilt ReAct agent (auto-instrumented).
# ---------------------------------------------------------------------------
from langchain_core.tools import tool
from langchain_openai import ChatOpenAI
from langgraph.prebuilt import create_react_agent


@tool
def get_weather(city: str) -> str:
    """Return the current weather for ``city`` as a JSON string."""
    return json.dumps({"city": city, "temperature_f": 72, "conditions": "sunny"})


MODEL = os.environ.get("OPENAI_MODEL", "gpt-4o-mini")
llm = ChatOpenAI(model=MODEL)
agent = create_react_agent(model=llm, tools=[get_weather])

AGENT = AgentDetails(
    agent_id=token_resolver.agent_id if token_resolver else "sample-agent",
    agent_name="WeatherAgent",
    tenant_id=token_resolver.tenant_id if token_resolver else os.environ.get("TENANT_ID", "sample-tenant"),
)

# ---------------------------------------------------------------------------
# Run a single turn, wrapping the LangGraph invocation in a manual
# `InvokeAgentScope`. Google's reference guide does the equivalent with a
# generic `tracer.start_as_current_span("invoke agent")`; using the Agent 365
# scope gives the standard `invoke_agent <agent_name>` span name and request /
# response attributes for free.
# ---------------------------------------------------------------------------
def main() -> None:
    user_message = "What's the weather in Seattle?"

    with BaggageBuilder().tenant_id(AGENT.tenant_id).agent_id(AGENT.agent_id).build(), InvokeAgentScope.start(
        scope_details=InvokeAgentScopeDetails(),
        agent_details=AGENT,
        request=Request(content=[user_message]),
    ) as invoke_scope:
        result = agent.invoke(
            {"messages": [{"role": "user", "content": user_message}]}
        )
        final = result["messages"][-1].content
        invoke_scope.record_response(final)
        print(final)

    # Force span flush so both your existing exporter and the Agent 365
    # exporter drain before the process exits.
    trace.get_tracer_provider().force_flush()


if __name__ == "__main__":
    main()
