<!--
---
name: "Observability — LangGraph with the Microsoft OpenTelemetry distro"
page_type: sample
languages:
- python
products:
- agent-365
description: "Add Agent 365 observability to a Python LangGraph agent while preserving its existing OpenTelemetry exporter."
---
-->

# Observability — LangGraph with the Microsoft OpenTelemetry distro

This sample uses the [Microsoft OpenTelemetry distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry) (`microsoft-opentelemetry` 1.6.0) to configure one tracer provider. It sends traces to the console or an OTLP collector and can export eligible spans separately to Agent 365.

## Demonstrates

- Configure the distro before creating the agent or model client; do not install another global tracer provider.
- Use the console exporter, or select OTLP with `OTEL_EXPORTER_OTLP_ENDPOINT`.
- Wrap a LangGraph run in `InvokeAgentScope`; the distro instruments LangChain model and tool calls.

## Prerequisites

- Python 3.11+
- An OpenAI or Azure OpenAI key

No collector or external service is required — the sample defaults to `ConsoleSpanExporter` so spans print to stdout.

## Setup

1. Copy the env template and fill in your values:

   ```bash
   cp .env.template .env
   ```

   The template enables scope tracing and leaves Agent 365 HTTP export off.

2. Create a virtualenv and install:

   ```bash
   python -m venv .venv
   source .venv/bin/activate    # Windows: .venv\Scripts\activate
   pip install -e .
   ```

## Run

```bash
python main.py
```

Expected output (truncated):

- A one-line weather answer for Seattle.
- Multiple JSON span dumps printed by `ConsoleSpanExporter`. Look for spans named `invoke_agent WeatherAgent`, `chat ChatOpenAI` (typically twice — one per ReAct cycle), and `execute_tool get_weather`.

## Swap to a real OTLP endpoint

Set `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` for a local OTLP/HTTP collector; no code change is needed. Leave the endpoint unset to print spans to the console. For authenticated endpoints supply the headers or credentials required by that collector.

## What to look for

The console output (or your OTLP backend) should contain a span tree rooted at `invoke_agent WeatherAgent`. Inside it you'll see the LangGraph ReAct loop nested under the `agent` and `tools` graph nodes, with three spans that matter for Agent 365 telemetry:

- `invoke_agent WeatherAgent` (the outer span — one per user turn; emitted by `InvokeAgentScope`)
- `chat ChatOpenAI` — one per LLM call (twice for a tool-using turn); the LangChain instrumentor renames LLM runs to `chat <run_name>` when the underlying response carries a chat-completion id, matching the [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-spans/)
- `execute_tool get_weather` — the tool runs (renamed by the same instrumentor; carries `gen_ai.operation.name=execute_tool` and `gen_ai.tool.name=get_weather`)

The instrumentor also emits internal LangGraph spans (`LangGraph`, `agent`, `tools`, `call_model`, `should_continue`, `RunnableSequence`, `Prompt`) — those are normal and reflect the underlying graph execution. The Agent 365 backend receives eligible GenAI spans with a tenant and agent identity when the dedicated app-only OBS exporter below is enabled.

## Where the integration happens

In [`main.py`](main.py), `use_microsoft_opentelemetry(...)` configures console or OTLP export as part of the same provider as the Agent 365 span processors. When `ENABLE_A365_OBSERVABILITY_EXPORTER=true`, the sample validates the dedicated OBS settings and supplies an app-only resolver. Otherwise no OBS credentials are needed. Failed Agent 365 payloads are not queued to disk.

The distro registers the LangChain instrumentor before creating the agent. `force_flush()` drains batched spans before exit.

## Going further

- Integration patterns and pitfalls: [Use existing OpenTelemetry instrumentation with the distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry#use-existing-opentelemetry-instrumentation-with-the-distro)
- Manual instrumentation example (no agent framework): [`python/observability-with-otlp`](../observability-with-otlp)
- Auto-instrumented OpenAI Agents SDK example: [`python/observability-with-azure-monitor`](../observability-with-azure-monitor)
- Google Cloud reference this sample mirrors: [LangGraph + OpenTelemetry on Stackdriver](https://docs.cloud.google.com/stackdriver/docs/instrumentation/ai-agent-langgraph)

## Troubleshooting

- **No manual spans** — check that `ENABLE_OBSERVABILITY` and `ENABLE_A365_OBSERVABILITY` are not explicitly false.
- **No spans printed to stdout** — `BatchSpanProcessor` may not have flushed; the sample calls `force_flush()` on exit, so make sure the script ran to completion.
- **`KeyError` or auth error from OpenAI** — verify `OPENAI_API_KEY` (or `AZURE_OPENAI_*` variables) in `.env`. `langchain-openai` reads these directly.
- **Spans missing from your OTLP backend (after swap)** — temporarily fall back to `ConsoleSpanExporter` to confirm the SDK is producing spans. If they appear on stdout but not in your backend, the issue is in the exporter / collector / network.

## Optional A365 S2S export

Console/OTLP-only operation needs no OBS credentials. Enable A365 with:

```dotenv
ENABLE_A365_OBSERVABILITY_EXPORTER=true
AGENT365_OBS_TENANT_ID=<<YOUR_TENANT_ID>>
AGENT365_OBS_AGENT_ID=<<YOUR_AGENT_INSTANCE_CLIENT_ID>>
AGENT365_OBS_BLUEPRINT_CLIENT_ID=<<YOUR_BLUEPRINT_CLIENT_ID>>
AGENT365_OBS_BLUEPRINT_CLIENT_SECRET=<<YOUR_BLUEPRINT_CLIENT_SECRET>>
```

Use the actual instance **client ID**, never its blueprint or object/user IDs.
Permissionless S2S export is conditional on **eligible agent instance registration**
and authorization, not merely Entra identity creation or selecting the S2S
endpoint. This sample does not provision identities or grant OBS permissions;
workload permissions remain independent.

This sample provider is single-instance: one configured tenant and agent instance, plus a separate blueprint secret. It has no managed-identity option and requests tokens from `login.microsoftonline.com`, so sovereign clouds need provider changes. Multi-instance or multi-tenant deployments should cache per agent/tenant and reuse the hosting connection credential.

Absent or empty `roles` are accepted only with `idtyp=app`, or without `idtyp` when
`oid` equals `sub`. Valid nonempty roles also support legacy app tokens without
`idtyp`; any `scp` claim is rejected.

The sample-local resolver adapts the autonomous sample's
[two-step FMI flow](https://learn.microsoft.com/entra/agent-id/autonomous-agent-authentication-authorization-flow).
Blueprint credentials with `fmi_path=agent instance client ID` acquire T1 for
`api://AzureADTokenExchange/.default`; the instance uses T1 as its client assertion for
`api://9b975845-388f-4429-889e-eab1ef63949c/.default`. Both grants use
`client_credentials`. When enabled, the demo's `AgentDetails` uses the configured
tenant/agent, rather than demonstration IDs. Existing caller baggage is not repurposed.

Active export rejects missing/placeholder config, tenant/agent mismatches and delegated
`scp` tokens. The dedicated cache uses real `expires_in`/`exp` with a 60-second margin.
Safe errors replace stale, empty, delegated or legacy-route fallback. On 401/403
check IDs, blueprint credentials, registration and authorization for the exact agent
instance; never rewrite incoming baggage to bypass identity mismatches. Client secrets
are for **development**; production should implement the documented
certificate/managed-identity assertion flow.

## Support

- **Getting help**: See [SUPPORT.md](../../SUPPORT.md) for how to file issues and get help
- **Documentation**: See the [Microsoft Agent 365 Developer Documentation](https://learn.microsoft.com/microsoft-agent-365/developer/)
- **Security**: For security issues, please see [SECURITY.md](../../SECURITY.md)
