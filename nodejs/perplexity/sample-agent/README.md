<!--
---
name: "Perplexity Sample Agent - Node.js"
page_type: sample
languages:
- typescript
products:
- agent-365
description: "Build a Perplexity agent in TypeScript with Agent 365 observability."
---
-->

# Perplexity Sample Agent - Node.js


This sample demonstrates how to build an agent using Perplexity in Node.js with the Microsoft Agent 365 SDK. It covers:

- **Observability**: Agent invocation, Perplexity inference, and response-delivery spans
- **Search**: Perplexity's provider-side web search and citations (not MCP execution)
- **Hosting Patterns**: Hosting with Microsoft 365 Agents SDK

This sample uses the following Microsoft Agents and Agent 365 packages:

- [Microsoft OpenTelemetry distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry)
- [@microsoft/agents-activity - npm](https://www.npmjs.com/package/@microsoft/agents-activity)
- [@microsoft/agents-hosting - npm](https://www.npmjs.com/package/@microsoft/agents-hosting)

For comprehensive documentation and guidance on building agents with the Microsoft Agent 365 SDK, including how to add tooling, observability, and notifications, visit the [Microsoft Agent 365 Developer Documentation](https://learn.microsoft.com/microsoft-agent-365/developer/).

## Prerequisites

- Node.js `^22.23.4 || ^24.22.1 || >=26.12.1` (required by the unified telemetry distro)
- Microsoft Agent 365 SDK
- Perplexity API credentials

## Configuration

### Observability export

The sample supports Agent 365 as its only remote telemetry destination. Its bootstrap ignores ambient OTLP and Application Insights endpoints and disables distro SDKStats. With export off, telemetry stays local.

`src/index.ts` imports `src/otel.ts` first. This sample uses
the [Microsoft OpenTelemetry distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry); with
`a365.useS2SEndpoint: true`, exports post to
`/observabilityService/tenants/{tenant}/otlp/agents/{agent}/traces?api-version=1`.
Leave `ENABLE_A365_OBSERVABILITY_PER_REQUEST_EXPORT` unset. This sample rejects the retired per-request token mode; the distro always uses the dedicated app-only resolver. Batches are network-only; no telemetry is spooled to disk.

When `ENABLE_A365_OBSERVABILITY_EXPORTER=true`, set `AGENT365_OBS_TENANT_ID`,
`AGENT365_OBS_AGENT_ID`, `AGENT365_OBS_BLUEPRINT_CLIENT_ID`, and
`AGENT365_OBS_BLUEPRINT_CLIENT_SECRET` from the template. `AGENT365_OBS_AGENT_ID`
must be the actual agent instance client ID. The sample-local resolver uses
blueprint credentials plus `fmi_path` to acquire T1, then the agent identity's
`client_credentials` grant for OBS. It fails closed on delegated `scp` tokens,
identity, tenant, audience, role, expiry, or response-shape mismatches. Business
MCP, Graph, Power Platform, and OBO calls remain separate.

**Single-instance limitation:** this resolver exports for one statically configured
agent instance and tenant (`AGENT365_OBS_*`). It needs its own copy of the
blueprint secret and has no managed-identity option. Multi-instance or multi-tenant
deployments should reuse the hosting connection per agent/tenant instead of sharing
this static provider.

Sovereign clouds are not supported by this sample provider because the authority is
hard-coded to `login.microsoftonline.com`. Authorization depends on the existing
agent/blueprint registration and tenant service policy. Verify export using the
configured instance; do not change permissions automatically to resolve an export
failure.


## Working with User Identity

On every incoming message, the A365 platform populates `activity.from` with basic user
information — always available with no API calls or token acquisition:

| Field | Description |
|---|---|
| `activity.from.id` | Channel-specific user ID (e.g., `29:1AbcXyz...` in Teams) |
| `activity.from.name` | Display name as known to the channel |
| `activity.from.aadObjectId` | Azure AD Object ID — use this to call Microsoft Graph |

The sample injects the display name into the LLM system instructions for personalized
responses. Telemetry uses the human caller's Entra object ID, not the Teams channel ID.
The runtime `recipient.agenticAppId` identifies the exporting agent; the blueprint
ID is recorded separately. Turns without a valid runtime agent/tenant pair still
receive model responses, but skip A365 tracing with an explicit warning.

## Sending Multiple Messages in Teams

Agent365 agents can send multiple discrete messages in response to a single user prompt in Teams. This is achieved by calling `sendActivity` multiple times within a single turn.

> **Important**: Streaming responses are not supported for agentic identities in Teams. The SDK detects agentic identity and buffers the stream into a single message. Use `sendActivity` directly to send immediate, discrete messages to the user.

The sample demonstrates this in the message activity handler ([agent.ts](src/agent.ts)):

```typescript
// Message 1: immediate ack — reaches the user right away
await context.sendActivity('Got it — working on it…');

// ... LLM processing ...

// Message 2: the LLM response
await context.sendActivity(modelResponse);
```

Each `sendActivity` call produces a separate Teams message. You can call it as many times as needed to send progress updates, partial results, or a final answer.

### Typing Indicators

The agent sends typing indicators in a loop every ~4 seconds to keep the `...` animation alive while the LLM processes the request:

```typescript
let typingInterval: ReturnType<typeof setInterval> | undefined;
const startTypingLoop = () => {
  typingInterval = setInterval(async () => {
    await context.sendActivity(Activity.fromObject({ type: ActivityTypes.Typing }));
  }, 4000);
};
const stopTypingLoop = () => { clearInterval(typingInterval); };

startTypingLoop();
try {
  // ... LLM processing ...
} finally {
  stopTypingLoop();
}
```

> **Note**: Typing indicators are only visible in 1:1 chats and small group chats — not in channels.

## Running the Agent

To set up and test this agent, refer to the [Configure Agent Testing](https://learn.microsoft.com/microsoft-agent-365/developer/testing?tabs=nodejs) guide for complete instructions.

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.template .env }
# Fill in the Perplexity key, existing hosting credentials and dedicated OBS settings locally.
npm install
npm test
npm start
```

Do not overwrite an existing `.env`. Keep it out of source control. The repository
ignores npm lockfiles; dependency validation must include fresh `npm install`
resolution, not only a previously installed dependency tree.

Production installs retain TypeScript and its type dependencies so the existing
`npm install --omit=dev` followed by `npm run build` deployment path still works.
The template defaults to `NODE_ENV=development` for local Agents Playground testing.
Before deploying to Azure App Service, set `NODE_ENV=production` in the App Service
application settings. Use the same setting when exposing the sample through a
public tunnel: it enables JWT validation and binds the server to `0.0.0.0`.
Anonymous tunnel access does not bypass application authentication. Both `/health`
and `/api/health` are unauthenticated health endpoints.

Failed turns log the error name, message and HTTP status when available, even
when telemetry export is disabled. Request/response objects are not dumped.

### Agent 365 telemetry

The sample uses the stable `@microsoft/opentelemetry` distro. Configure the
`AGENT365_OBS_*` settings above and set `ENABLE_A365_OBSERVABILITY_EXPORTER=true`.
It initializes before the agent modules and emits nested `invoke_agent`, `chat`,
and `output_messages` spans. The Perplexity SDK has no framework adapter here,
so those scopes are manually instrumented; validate real exports before production.

Telemetry uses S2S transport with an app-only token for the runtime agent identity.
The dedicated resolver uses the configured blueprint credential for the FMI
assertion and validates the token's principal, tenant, audience, expiry, response
shape and app-only claims. Workload authorization is unchanged. Reuse an existing
agent instance rather than configuring the blueprint ID as the exporting identity.

For export diagnostics, uncomment both `OTEL_LOG_LEVEL` and
`A365_OBSERVABILITY_LOG_LEVEL` in the environment template. Export acceptance is
not proof of downstream Defender/Purview visibility; verify the current run's time
window independently. Shutdown flushes pending telemetry.

This sample does not register or execute MCP tools, so it does not emit
`execute_tool` spans. Perplexity search results are not evidence of MCP execution.
Presence credentials are optional; leave both unset to skip registry/presence
updates without blocking startup.

## Support

For issues, questions, or feedback:

- **Issues**: Please file issues in the [GitHub Issues](https://github.com/microsoft/Agent365-nodejs/issues) section
- **Getting help**: See [SUPPORT.md](../../../SUPPORT.md) for how to file issues and get help
- **Documentation**: See the [Microsoft Agent 365 Developer documentation](https://learn.microsoft.com/microsoft-agent-365/developer/)
- **Security**: For security issues, please see [SECURITY.md](../../../SECURITY.md)

## Contributing

This project welcomes contributions and suggestions. Most contributions require you to agree to a Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us the rights to use your contribution. For details, visit <https://cla.opensource.microsoft.com>.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions provided by the bot. You will only need to do this once across all repos using our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/). For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.

## Additional Resources

- [Microsoft Agent 365 SDK - Node.js repository](https://github.com/microsoft/Agent365-nodejs)
- [Microsoft 365 Agents SDK - Node.js repository](https://github.com/Microsoft/Agents-for-js)
- [Perplexity API documentation](https://docs.perplexity.ai/)
- [Node.js API documentation](https://learn.microsoft.com/javascript/api/?view=m365-agents-sdk&preserve-view=true)

## Trademarks

Microsoft, Windows, Microsoft Azure and/or other Microsoft products and services referenced in the documentation may be either trademarks or registered trademarks of Microsoft in the United States and/or other countries. The licenses for this project do not grant you rights to use any Microsoft names, logos, or trademarks. Microsoft's general trademark guidelines can be found at [Microsoft Trademark and Brand Guidelines](http://go.microsoft.com/fwlink/?LinkID=254653).

## License

Copyright (c) Microsoft Corporation. All rights reserved.

Licensed under the MIT License - see the [LICENSE](../../../LICENSE.md) file for details.
