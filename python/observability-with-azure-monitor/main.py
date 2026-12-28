# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""OpenAI Agents tracing to Azure Monitor with optional Agent 365 export."""

import json
import os
from contextlib import nullcontext

from agents import Agent, Runner, function_tool, set_trace_processors
from dotenv import load_dotenv
from microsoft.opentelemetry import use_microsoft_opentelemetry
from microsoft.opentelemetry.a365.core import (
    BaggageBuilder,
)
from opentelemetry import trace
from opentelemetry.sdk.resources import Resource

from observability_token_service import create_observability_token_resolver, prepare_trace_export

load_dotenv()

# A single provider owns both destinations and instruments installed frameworks.
prepare_trace_export()
token_resolver = create_observability_token_resolver()
connection_string = os.environ.get("APPLICATIONINSIGHTS_CONNECTION_STRING")
if not connection_string:
    raise SystemExit("Set APPLICATIONINSIGHTS_CONNECTION_STRING in .env (see README.md).")
# The only trace destinations are Azure Monitor and optional Agent 365, not OpenAI.
set_trace_processors([])
use_microsoft_opentelemetry(
    enable_a365=True,
    a365_use_s2s_endpoint=True,
    a365_token_resolver=token_resolver,
    a365_exporter_disable_offline_storage=True,
    enable_azure_monitor=True,
    azure_monitor_connection_string=connection_string,
    resource=Resource.create({
        "service.name": os.getenv("OTEL_SERVICE_NAME", "sample-agent-azure-monitor"),
        "service.namespace": "agent365-samples",
    }),
)

# ---------------------------------------------------------------------------
# Build the tool-calling agent (auto-instrumented).
# ---------------------------------------------------------------------------
@function_tool
def get_weather(city: str) -> str:
    """Return the current weather for ``city`` as a JSON string."""
    return json.dumps({"city": city, "temperature_f": 72, "conditions": "sunny"})


agent = Agent(
    name="WeatherAgent",
    instructions=(
        "You are a helpful assistant that answers weather questions "
        "using the get_weather tool."
    ),
    tools=[get_weather],
)

# ---------------------------------------------------------------------------
# Run a single turn and exit, flushing spans on the way out.
# ---------------------------------------------------------------------------
def main() -> None:
    # This standalone demo has no incoming turn carrying an agent/tenant identity.
    context = (
        BaggageBuilder().tenant_id(token_resolver.tenant_id).agent_id(token_resolver.agent_id).build()
        if token_resolver else nullcontext()
    )
    with context:
        result = Runner.run_sync(agent, "What's the weather in Seattle?")
    print(result.final_output)
    # Force span flush so both Azure Monitor and Agent 365 exporters drain
    # before the process exits.
    trace.get_tracer_provider().force_flush()


if __name__ == "__main__":
    main()
