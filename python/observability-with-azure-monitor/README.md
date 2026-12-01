<!--
---
name: "Observability — Agent 365 SDK alongside Azure Monitor"
page_type: sample
languages:
- python
products:
- agent-365
description: "Add Agent 365 observability to a Python app that already exports OpenTelemetry spans to Azure Monitor."
---
-->

# Observability — Agent 365 SDK alongside Azure Monitor

This sample shows how to add the Microsoft Agent 365 Python SDK to an app that **already** uses [Azure Monitor / Application Insights OpenTelemetry](https://learn.microsoft.com/azure/azure-monitor/app/opentelemetry-overview). After running this, both Azure Monitor and the Agent 365 backend receive your agent's spans.

This sample uses the following Agent 365 packages:

- [microsoft-agents-a365-observability-core · PyPI](https://pypi.org/project/microsoft-agents-a365-observability-core/)
- [microsoft-agents-a365-observability-extensions-openai · PyPI](https://pypi.org/project/microsoft-agents-a365-observability-extensions-openai/)

> [!IMPORTANT]
> This sample uses the deprecated Agent 365 observability packages (`microsoft-agents-a365-observability-*`), which are retired in Agent 365 SDK v3. Don't use this pattern for a new observability integration. Use the [Microsoft OpenTelemetry distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry) (`microsoft-opentelemetry`) instead. To add the distro to an app that already uses OpenTelemetry, see [Use existing OpenTelemetry instrumentation with the distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry#use-existing-opentelemetry-instrumentation-with-the-distro).

> This is **not** a from-scratch tracing setup. For a full agent host with Microsoft 365 Agents SDK, see the [`python/openai/sample-agent`](../openai/sample-agent) sample.

## Demonstrates

- The recommended init order: existing OTel → Agent 365 `configure()` → OpenAI Agents SDK instrumentor.
- Auto-instrumentation via `microsoft-agents-a365-observability-extensions-openai` — no manual span code in the agent body.
- Both Azure Monitor and the Agent 365 backend receive every span produced by the agent.

## Prerequisites

- Python 3.11+
- An OpenAI or Azure OpenAI key
- An Application Insights resource (connection string)

## Setup

1. Copy the env template and fill in your values:

   ```bash
   cp .env.template .env
   ```

   The template includes `ENABLE_OBSERVABILITY=true` — leave this as-is. Without it, the SDK silently emits zero spans.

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

Expected stdout: a one-line weather answer for Seattle.

## What to look for

In Azure Portal → your Application Insights resource → **Transaction search**, look for spans with the custom-dimension attribute `gen_ai.operation.name`. You should see three operation types across one turn:

- `invoke_agent` — the agent invocation (root span; display name `invoke_agent WeatherAgent`)
- `chat` — one or more LLM call spans (display name e.g. `chat gpt-4.1`; the auto-instrumentation extension uses lowercase `chat` per the [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-spans/))
- `execute_tool` — the `get_weather` tool span (display name `execute_tool get_weather`)

If you see those three operation types, the integration is working. The Agent 365 backend receives the same spans when the dedicated app-only OBS exporter below is enabled.

## Where the integration happens

`main.py` is organized into the following sections (Step 2b is a sub-step that must run after Step 2):

1. **Step 1 — Azure Monitor.** `configure_azure_monitor(...)` installs an OTel TracerProvider and the Azure Monitor exporter. This is the part of the file you'd already have in your real app.
2. **Step 2 — Agent 365 `configure()`.** Detects the TracerProvider set by Step 1 and adds its processors to it. Optional A365 S2S export uses the sample-local app-only resolver; Azure Monitor authentication remains unchanged.
3. **Step 2b — `OpenAIAgentsTraceInstrumentor`.** Must run after `configure()`; the instrumentor raises `RuntimeError` otherwise. After this call, OpenAI Agents SDK spans flow through Agent 365's scope classes automatically.
4. **Step 3 — Build the agent.** Standard OpenAI Agents SDK code; no observability code needed (the instrumentor handles it).
5. **Step 4 — Run + flush.** `force_flush()` is critical — without it, batched spans may not export before the process exits.

To diff against your own app: copy Steps 1, 2, and 2b into the file where your app currently initializes Azure Monitor.

## Going further

- Integration patterns and pitfalls: [Use existing OpenTelemetry instrumentation with the distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry#use-existing-opentelemetry-instrumentation-with-the-distro)
- Manual instrumentation example (no agent framework): [`python/observability-with-otlp`](../observability-with-otlp)

## Troubleshooting

- **Sample runs without errors but no spans appear** — most commonly `ENABLE_OBSERVABILITY` is not set to a truthy value. The SDK gates span creation behind this env var and produces zero spans silently when it's missing. The sample's `.env.template` includes it; if you assembled `.env` manually, add `ENABLE_OBSERVABILITY=true`.
- **`SystemExit: APPLICATIONINSIGHTS_CONNECTION_STRING is not set`** — set the env var via `.env`. The connection string is on your App Insights resource → **Overview** → **Connection String**.
- **No spans visible in App Insights** — wait 1–2 minutes for ingestion; confirm the connection string targets the right resource. If the agent ran successfully but spans never appear, temporarily add a `ConsoleSpanExporter` to prove the SDK is producing them.
- **`SystemExit: Agent 365 observability configuration failed`** — check logs for the failing step and the dedicated OBS prerequisites below.
- **OpenAI auth errors** — verify `OPENAI_API_KEY` (or `AZURE_OPENAI_*` variables) in `.env`. The OpenAI Agents SDK reads these directly.

## Optional A365 S2S export

Azure Monitor/console-only operation needs no OBS credentials. Enable A365 with:

```dotenv
ENABLE_A365_OBSERVABILITY_EXPORTER=true
AGENT365_OBS_TENANT_ID=<<YOUR_TENANT_ID>>
AGENT365_OBS_AGENT_ID=<<YOUR_AGENT_INSTANCE_CLIENT_ID>>
AGENT365_OBS_BLUEPRINT_CLIENT_ID=<<YOUR_BLUEPRINT_CLIENT_ID>>
AGENT365_OBS_BLUEPRINT_CLIENT_SECRET=<<YOUR_BLUEPRINT_CLIENT_SECRET>>
```

The instance **client ID** must differ from its blueprint and object/user IDs.
Permissionless S2S export is conditional on **eligible agent instance registration**
and authorization, not merely Entra identity creation or selecting the S2S
endpoint. This sample does not provision identities or grant OBS permissions;
workload and Azure Monitor permissions remain independent.

This sample provider is single-instance: one configured tenant and agent instance, plus a separate blueprint secret. It has no managed-identity option and requests tokens from `login.microsoftonline.com`, so sovereign clouds need provider changes. Multi-instance or multi-tenant deployments should cache per agent/tenant and reuse the hosting connection credential.

Absent or empty `roles` are accepted only with `idtyp=app`, or without `idtyp` when
`oid` equals `sub`. Valid nonempty roles also support legacy app tokens without
`idtyp`; any `scp` claim is rejected.

The sample-local `observability_token_service.py` adapts the autonomous sample's
[two-step FMI flow](https://learn.microsoft.com/entra/agent-id/autonomous-agent-authentication-authorization-flow).
Blueprint credentials with `fmi_path=agent instance client ID` acquire T1 for
`api://AzureADTokenExchange/.default`; the instance exchanges T1 as its client assertion
for `api://9b975845-388f-4429-889e-eab1ef63949c/.default`. Both grants are
`client_credentials`. The standalone demo adds the configured tenant/agent baggage
around its invocation; it has no incoming user turn. Business auth is not reused.

Active export rejects missing/placeholder settings, tenant/agent mismatches and
delegated `scp` tokens. Its dedicated cache uses real `expires_in`/`exp` with a
60-second margin. Safe errors replace stale, empty, delegated or legacy-route fallback.
On 401/403 verify IDs, blueprint credentials, registration and authorization
for the exact agent instance; never rewrite incoming baggage to bypass a mismatch. Client
secrets are for **development**; production should implement the documented
certificate/managed-identity assertion flow.

## Support

- **Getting help**: See [SUPPORT.md](../../SUPPORT.md) for how to file issues and get help
- **Documentation**: See the [Microsoft Agent 365 Developer Documentation](https://learn.microsoft.com/microsoft-agent-365/developer/)
- **Security**: For security issues, please see [SECURITY.md](../../SECURITY.md)
