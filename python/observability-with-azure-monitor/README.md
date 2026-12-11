<!--
---
name: "Observability — OpenAI Agents with Azure Monitor and Agent 365"
page_type: sample
languages:
- python
products:
- agent-365
description: "Add Agent 365 observability to a Python app that already exports OpenTelemetry spans to Azure Monitor."
---
-->

# Observability — OpenAI Agents with Azure Monitor and Agent 365

This sample uses the [Microsoft OpenTelemetry distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry) (`microsoft-opentelemetry` 1.6.0) to configure one tracer provider. It sends OpenAI Agents traces to Azure Monitor and can export eligible spans separately to Agent 365.

## Demonstrates

- Configure the distro before creating the agent or model client; do not install another global tracer provider.
- Use the built-in Azure Monitor exporter and automatic OpenAI Agents instrumentation.
- Preserve the request’s agent and tenant identity for S2S export.

## Prerequisites

- Python 3.11+
- An OpenAI or Azure OpenAI key
- An Application Insights resource (connection string)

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

Expected stdout: a one-line weather answer for Seattle.

## What to look for

In Azure Portal → your Application Insights resource → **Transaction search**, look for spans with the custom-dimension attribute `gen_ai.operation.name`. You should see three operation types across one turn:

- `invoke_agent` — the agent invocation (root span; display name `invoke_agent WeatherAgent`)
- `chat` — one or more LLM call spans (display name e.g. `chat gpt-4.1`; the distro uses lowercase `chat` per the [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-spans/))
- `execute_tool` — the `get_weather` tool span (display name `execute_tool get_weather`)

If you see those three operation types, the integration is working. The Agent 365 backend receives eligible GenAI spans with a tenant and agent identity when the dedicated app-only OBS exporter below is enabled.

## Where the integration happens

In [`main.py`](main.py), `use_microsoft_opentelemetry(...)` configures Azure Monitor with `enable_azure_monitor=True` and the Application Insights connection string. When `ENABLE_A365_OBSERVABILITY_EXPORTER=true`, the sample validates the dedicated OBS settings and supplies an app-only resolver. Otherwise no OBS credentials are needed. Failed Agent 365 payloads are not queued to disk.

The distro instruments the installed OpenAI Agents SDK; do not call a second instrumentor. `force_flush()` drains batched spans before exit.

## Going further

- Integration patterns and pitfalls: [Use existing OpenTelemetry instrumentation with the distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry#use-existing-opentelemetry-instrumentation-with-the-distro)
- Manual instrumentation example (no agent framework): [`python/observability-with-otlp`](../observability-with-otlp)

## Troubleshooting

- **No manual spans** — check that `ENABLE_OBSERVABILITY` and `ENABLE_A365_OBSERVABILITY` are not explicitly false.
- **Missing Application Insights connection string** — set the env var via `.env`. The connection string is on your App Insights resource → **Overview** → **Connection String**.
- **No spans visible in App Insights** — wait 1–2 minutes for ingestion; confirm the connection string targets the right resource. If the agent ran successfully but spans never appear, temporarily add a `ConsoleSpanExporter` to prove the SDK is producing them.
- **OpenAI auth errors** — verify `OPENAI_API_KEY` (or `AZURE_OPENAI_*` variables) in `.env`. The OpenAI Agents SDK reads these directly.

## Optional A365 S2S export

The destinations here are Azure Monitor and optional Agent 365, not OTLP. Unset inherited `OTEL_EXPORTER_OTLP_ENDPOINT` and signal-specific `OTEL_EXPORTER_OTLP_*_ENDPOINT` settings before starting. To send traces to a collector, use the [OTLP sample](../observability-with-otlp).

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
