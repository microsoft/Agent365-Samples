<!--
---
name: "Observability — Manual agent, inference and tool instrumentation"
page_type: sample
languages:
- python
products:
- agent-365
description: "Instrument a Python agent manually with OpenTelemetry and Agent 365 tracing, with optional Agent 365 S2S export."
---
-->

# Observability — Manual agent, inference and tool instrumentation

## Optional A365 S2S export

Console/OTLP-only operation needs no OBS credentials. To enable A365 export, set:

```dotenv
ENABLE_A365_OBSERVABILITY_EXPORTER=true
AGENT365_OBS_TENANT_ID=<<YOUR_TENANT_ID>>
AGENT365_OBS_AGENT_ID=<<YOUR_AGENT_INSTANCE_CLIENT_ID>>
AGENT365_OBS_BLUEPRINT_CLIENT_ID=<<YOUR_BLUEPRINT_CLIENT_ID>>
AGENT365_OBS_BLUEPRINT_CLIENT_SECRET=<<YOUR_BLUEPRINT_CLIENT_SECRET>>
```

Use the actual instance **client ID**, not its blueprint or an object/user ID.
Permissionless S2S export is conditional on **eligible agent instance registration**
and authorization, not merely Entra identity creation or selecting the S2S
endpoint. This sample does not provision identities or grant OBS permissions;
workload permissions remain independent.

This sample provider is single-instance: one configured tenant and agent instance, plus a separate blueprint secret. It has no managed-identity option and requests tokens from `login.microsoftonline.com`, so sovereign clouds need provider changes. Multi-instance or multi-tenant deployments should cache per agent/tenant and reuse the hosting connection credential.

Absent or empty `roles` are accepted only with `idtyp=app`, or without `idtyp` when
`oid` equals `sub`. Valid nonempty roles also support legacy app tokens without
`idtyp`; any `scp` claim is rejected.

The standalone `observability_token_service.py` adapts the autonomous sample's
[two-step FMI flow](https://learn.microsoft.com/entra/agent-id/autonomous-agent-authentication-authorization-flow):
blueprint client credentials with `fmi_path=agent instance client ID` acquire T1 for
`api://AzureADTokenExchange/.default`; the instance uses T1 as its client assertion for
`api://9b975845-388f-4429-889e-eab1ef63949c/.default`. Both grants are
`client_credentials`. When enabled, demo `AgentDetails` uses these explicit IDs.
Existing business auth and caller baggage are not repurposed for export.

Active export rejects missing/placeholder config, mismatched tenant/agent identities,
and delegated `scp` tokens. The dedicated cache refreshes using real `expires_in`/`exp`
with a 60-second margin. Safe errors replace stale, empty or legacy-route fallback.
On 401/403 check IDs, blueprint credentials, registration and authorization
for the exact agent instance; do not rewrite incoming baggage. Client secrets are for
**development**; production should implement the documented certificate/managed-identity
blueprint assertion flow.

This sample uses the [Microsoft OpenTelemetry distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry) (`microsoft-opentelemetry` 1.6.0) to configure one tracer provider. It sends traces to the console or an OTLP collector and can export eligible spans separately to Agent 365.

## Demonstrates

- Configure the distro before creating the agent or model client; do not install another global tracer provider.
- Use the console exporter, or select OTLP with `OTEL_EXPORTER_OTLP_ENDPOINT`.
- Record agent, inference and tool spans.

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
- Multiple JSON span dumps printed by `ConsoleSpanExporter`. Look for spans named `invoke_agent WeatherAgent`, `Chat gpt-4o-mini` (twice), and `execute_tool get_weather`.

## Swap to a real OTLP endpoint

Set `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318` for a local OTLP/HTTP collector; no code change is needed. Leave the endpoint unset to print spans to the console. For authenticated endpoints supply the headers or credentials required by that collector.

## What to look for

The console output (or your OTLP backend) should contain a span tree:

- `invoke_agent WeatherAgent` (the outer span — one per user turn)
  - `Chat <model>` — first LLM call (the model decides to call the tool); `gen_ai.operation.name` attribute is `Chat`
  - `execute_tool get_weather` — the tool runs
  - `Chat <model>` — second LLM call (the model summarizes the tool result)

If those four spans show up, the integration is working. The `Chat` span name and `gen_ai.operation.name` attribute come from the `InferenceOperationType` passed to `InferenceScope.start(...)` (this sample uses `InferenceOperationType.CHAT`).

## Where the integration happens

In [`main.py`](main.py), `use_microsoft_opentelemetry(...)` configures console or OTLP export as part of the same provider as the Agent 365 span processors. When `ENABLE_A365_OBSERVABILITY_EXPORTER=true`, the sample validates the dedicated OBS settings and supplies an app-only resolver. Otherwise no OBS credentials are needed. Failed Agent 365 payloads are not queued to disk.

The sample wraps the request, model call and local tool in `InvokeAgentScope`, `InferenceScope` and `ExecuteToolScope`, respectively. `force_flush()` drains batched spans before exit.

## Going further

- Integration patterns and pitfalls: [Use existing OpenTelemetry instrumentation with the distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry#use-existing-opentelemetry-instrumentation-with-the-distro)
- Auto-instrumented OpenAI Agents SDK example: [`python/observability-with-azure-monitor`](../observability-with-azure-monitor)

## Troubleshooting

- **No manual spans** — check that `ENABLE_OBSERVABILITY` and `ENABLE_A365_OBSERVABILITY` are not explicitly false.
- **No spans printed to stdout** — `BatchSpanProcessor` may not have flushed; the sample calls `force_flush()` on exit, so make sure the script ran to completion. If the model answered without calling the tool, the sample skips the `execute_tool` span and returns the model's text directly.
- **`KeyError` or auth error from OpenAI** — verify `OPENAI_API_KEY` (or `AZURE_OPENAI_*` variables) in `.env`. The raw `openai` client reads these directly.
- **Spans missing from your OTLP backend (after swap)** — temporarily fall back to `ConsoleSpanExporter` to confirm the SDK is producing spans. If they appear on stdout but not in your backend, the issue is in the exporter / collector / network. 

## Support

- **Getting help**: See [SUPPORT.md](../../SUPPORT.md) for how to file issues and get help
- **Documentation**: See the [Microsoft Agent 365 Developer Documentation](https://learn.microsoft.com/microsoft-agent-365/developer/)
- **Security**: For security issues, please see [SECURITY.md](../../SECURITY.md)
