<!--
---
name: "Copilot Studio Sample Agent - Node.js"
page_type: sample
languages:
- typescript
products:
- agent-365
description: "Bridge a Microsoft Copilot Studio agent to Agent 365 with TypeScript hosting, notifications, and observability."
---
-->

# Copilot Studio Sample Agent - Node.js


This sample demonstrates how to integrate a **Microsoft Copilot Studio** agent with the **Microsoft Agent 365 SDK**. It enables enterprise developers to bridge low-code Copilot Studio agents into Agent 365 managed environments with full feature parity.

## Why use this integration?

| Copilot Studio | Agent 365 SDK | Together |
|----------------|---------------|----------|
| Low-code agent building | Enterprise identity (Entra ID) | Best of both worlds |
| Visual flow designer | Microsoft 365 notifications | Low-code agents with enterprise features |
| Built-in connectors | OpenTelemetry observability | Full compliance and monitoring |
| Quick prototyping | Secure Graph access (MCP) | Production-ready deployment |

## Demonstrates

This sample demonstrates:

- **Copilot Studio Integration**: Forward messages to your low-code Copilot Studio agent
- **Notifications**: Handle email notifications from Agent 365 and return responses
- **Observability**: End-to-end tracing with OpenTelemetry spans for Copilot Studio calls
- **Hosting Patterns**: Hosting with Microsoft 365 Agents SDK

This sample uses the following Microsoft Agents and Agent 365 packages:

- [@microsoft/agents-a365-notifications - npm](https://www.npmjs.com/package/@microsoft/agents-a365-notifications)
- [Microsoft OpenTelemetry distro](https://learn.microsoft.com/microsoft-agent-365/developer/microsoft-opentelemetry)
- [@microsoft/agents-activity - npm](https://www.npmjs.com/package/@microsoft/agents-activity)
- [@microsoft/agents-copilotstudio-client - npm](https://www.npmjs.com/package/@microsoft/agents-copilotstudio-client)
- [@microsoft/agents-hosting - npm](https://www.npmjs.com/package/@microsoft/agents-hosting)

## Prerequisites

- Node.js 22.23.4+ on 22.x, 24.22.1+ on 24.x, or 26.12.1+
- Microsoft Agent 365 SDK
- Access to **Microsoft Copilot Studio** (Frontier preview program)
- A published Copilot Studio agent with Web channel enabled
- Azure/Microsoft 365 tenant with administrative permissions

## Working with User Identity

On every incoming message, the A365 platform populates `activity.from` with basic user
information — always available with no API calls or token acquisition:

| Field | Description |
|---|---|
| `activity.from.id` | Channel-specific user ID (e.g., `29:1AbcXyz...` in Teams) |
| `activity.from.name` | Display name as known to the channel |
| `activity.from.aadObjectId` | Azure AD Object ID — use this to call Microsoft Graph |

Telemetry uses the human caller's `aadObjectId` separately from the runtime agent
application ID and agent user ID. The sample does not print caller identity details.

## Copilot Studio Setup

Before running this sample, you need a Copilot Studio agent:

1. Go to [Copilot Studio](https://copilotstudio.microsoft.com)
2. Create a new agent (or use an existing one)
3. **Publish** your agent
4. Go to **Settings > Advanced > Metadata** and copy:
   - **Environment ID**
   - **Schema Name** (agent identifier)

   Or copy the **Direct Connect URL** from the agent's channel settings.

## Required Setup Steps

This sample requires additional configuration beyond the standard Agent 365 setup:

### 1. Add CopilotStudio.Copilots.Invoke API Permission

The `CopilotStudio.Copilots.Invoke` scope must be added to your Microsoft Entra ID app registration and blueprint:

1. Go to [Azure Portal](https://portal.azure.com) → **Microsoft Entra ID** → **App registrations**
2. Select your agent's app registration
3. Go to **API permissions** → **Add a permission**
4. Select **APIs my organization uses** → search for **Power Platform API** or **Dataverse**
5. Add the `CopilotStudio.Copilots.Invoke` delegated permission
6. Grant admin consent for the permission
7. Update your blueprint to include this scope in the allowed permissions

### 2. Grant User Access to the Copilot Studio Agent

Users must have access to chat with your Copilot Studio agent:

- **Option A: Organization-wide access** (used in this sample)
  1. Open your agent in Copilot Studio
  2. Click **… (three dots)** → **Share**
  3. Select the option to share with everyone in your organization

- **Option B: Security group access**
  1. Create a security group in Microsoft Entra ID
  2. Add users who need access to the group
  3. Share the agent with that security group in Copilot Studio

> **Note:** Individual users cannot be granted access directly—you must use security groups or organization-wide sharing. Authentication must be configured with **Microsoft Entra ID** and **"Require users to sign in"** enabled.

For more details, see [Share agents with other users](https://learn.microsoft.com/microsoft-copilot-studio/admin-share-bots).

### 3. Microsoft 365 Copilot License Requirement

A **Microsoft 365 Copilot license** is required to publish agents in Copilot Studio. Ensure your tenant has the appropriate licensing before attempting to publish your agent.

### 4. Agentic Authentication with Power Platform Audience

This sample uses the agentic authentication flow to request a token with the **Power Platform audience** (`https://api.powerplatform.com/.default`). This token is required to access and invoke Copilot Studio agents.

```js
// Acquire token for Copilot Studio API
const tokenResult = await authorization.exchangeToken(turnContext, authHandlerName, {
   scopes: ['https://api.powerplatform.com/.default']
});
```

## Configuration

Copy `.env.template` to `.env` and configure:

```env
# Option 1: Direct Connect URL (recommended)
directConnectUrl=https://your-copilot.api.powerplatform.com/...

# Option 2: Environment ID + Agent Identifier
environmentId=your-environment-id
agentIdentifier=your-agent-schema-name

# Agent 365 Service Connection
connections__service_connection__settings__clientId=<<BLUEPRINT_CLIENT_ID>>
connections__service_connection__settings__clientSecret=<<BLUEPRINT_CLIENT_SECRET>>
connections__service_connection__settings__tenantId=<<TENANT_ID>>
```

### Getting the Connection String

1. In Copilot Studio, open your published agent
2. Go to **Settings > Channels > Custom website**
3. Copy the connection details (Environment ID and Schema Name)
4. Alternatively, use the Direct Connect URL if available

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
hard-coded to `login.microsoftonline.com`. For AI Teammates, complete the
`Agent365.Observability.OtelWrite` application-role step printed by
`a365 setup all --aiteammate`; AI Teammate S2S without it has not been validated.


## How to run this sample

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Configure environment**
   ```bash
   cp .env.template .env
   # Edit .env with your Copilot Studio and Agent 365 settings
   ```

3. **Run in development mode**
   ```bash
   npm run dev
   ```

4. **Build for production**
   ```bash
   npm run build
   npm start
   ```

The agent will start listening on `http://localhost:3978/api/messages`.
For a public tunnel, set `NODE_ENV=production` to retain signed-request validation.
Readiness is available at `/api/health`.

### Agent 365 turn scopes

The sample uses the dedicated app-only resolver and S2S telemetry bootstrap.
Copilot Studio workload calls retain agentic-user authentication. Turn scopes use
the incoming runtime agent/tenant identity, with the dedicated `AGENT365_OBS_*`
instance configuration as the fallback. No blueprint or placeholder identity is
substituted for a missing runtime agent identity. Turns without a valid identity
log a warning and continue without top-level A365 scopes.

For diagnostics, enable both `OTEL_LOG_LEVEL=INFO` and
`A365_OBSERVABILITY_LOG_LEVEL=info|warn|error`. Export remains opt-in.

`invoke_agent`, `chat`, and `output_messages` scopes capture prompts and replies.
Use non-sensitive test prompts and follow your tenant's telemetry retention policy.
Durable replay is disabled during the migration from delegated telemetry.
Tools executed inside the remote Copilot Studio agent are not local MCP calls:
confirm read-only execution using the remote agent's run/tool evidence. This bridge
does not fabricate `execute_tool` spans for calls it cannot observe.

### Focused validation

```bash
npm install
npm test
npm ls --all
```

Sample tests cover turn identity binding and scope cleanup. The repository's
`tests/observability` suite covers the shared app-only resolver contract.
No tenant permissions or identities are created by these tests. Successful export
does not by itself prove visibility in Teams, Defender, Purview, or MAC Activity.

## Sending Multiple Messages in Teams

Agent365 agents can send multiple discrete messages in response to a single user prompt in Teams. This is achieved by calling `sendActivity` multiple times within a single turn.

> **Important**: Streaming responses are not supported for agentic identities in Teams. The SDK detects agentic identity and buffers the stream into a single message. Use `sendActivity` directly to send immediate, discrete messages to the user.

The sample demonstrates this in `handleAgentMessageActivity` ([agent.ts](src/agent.ts)):

```typescript
// Message 1: immediate ack — reaches the user right away
await turnContext.sendActivity('Got it — working on it…');

// ... LLM processing (forwarded to Copilot Studio) ...

// Message 2: the Copilot Studio response
await turnContext.sendActivity(response);
```

Each `sendActivity` call produces a separate Teams message. You can call it as many times as needed to send progress updates, partial results, or a final answer.

### Typing Indicators

The agent sends typing indicators in a loop every ~4 seconds to keep the `...` animation alive while Copilot Studio processes the request:

```typescript
let typingInterval: ReturnType<typeof setInterval> | undefined;
const startTypingLoop = () => {
  typingInterval = setInterval(async () => {
    await turnContext.sendActivity({ type: 'typing' } as Activity);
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

## Testing

### Local Testing with Playground

```bash
npm run test-tool
```

This launches the Microsoft 365 Agents Playground for local testing.

## Troubleshooting

### Authentication errors

**Error:** `401 Unauthorized` when connecting to Copilot Studio

**Solution:**
- Verify that `CopilotStudio.Copilots.Invoke` permission is added to your Entra ID app registration
- Ensure the permission is granted admin consent
- Check that your agent ID and environment ID are correct
- Verify you have shared access to your Copilot to other users in your organization

## Extending this sample

### Adding multi-turn conversation support

The current implementation is stateless. To maintain conversation context:

```typescript
// Store conversation ID in state
state.setValue('conversation.conversationId', activity.conversation.id);

// Retrieve for subsequent messages
const conversationId = state.getValue<string>('conversation.conversationId');
```

### Adding Teams notification support

```typescript
// In agent.ts, add to handleAgentNotificationActivity:
case NotificationType.TeamsNotification:
  await this.handleTeamsNotification(context, state, agentNotificationActivity);
  break;
```

### Adding streaming responses

```typescript
// In client.ts, modify to stream responses:
for await (const activity of client.sendActivityStreaming(userActivity)) {
  if (activity.type === ActivityTypes.Typing) {
    await context.sendActivity(new Activity(ActivityTypes.Typing));
  } else if (activity.type === ActivityTypes.Message) {
    await context.sendActivity(activity);
  }
}
```

## Architecture

```
┌─────────────────┐      ┌──────────────────┐      ┌─────────────────────┐
│  Agent 365 SDK  │      │   This Sample    │      │  Copilot Studio     │
│  (Notifications)│─────>│   (MyAgent)      │─────>│  (Your Low-code     │
└─────────────────┘      └──────────────────┘      │   Agent)            │
        │                        │                 └─────────────────────┘
        │   Email notification   │                          │
        │───────────────────────>│   Forward message        │
        │                        │─────────────────────────>│
        │                        │                          │
        │                        │   Agent response         │
        │                        │<─────────────────────────│
        │   Email response       │                          │
        │<───────────────────────│                          │
```

## Support

For issues, questions, or feedback:

- **Issues**: Please file issues in the [GitHub Issues](https://github.com/microsoft/Agent365-Samples/issues) section
- **Getting help**: See [SUPPORT.md](../../../SUPPORT.md) for how to file issues and get help
- **Documentation**: See the [Microsoft Agent 365 Developer documentation](https://learn.microsoft.com/microsoft-agent-365/developer/)
- **Copilot Studio**: See [Copilot Studio documentation](https://learn.microsoft.com/microsoft-copilot-studio/)
- **Security**: For security issues, please see [SECURITY.md](../../../SECURITY.md)

## Contributing

This project welcomes contributions and suggestions. Most contributions require you to agree to a Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us the rights to use your contribution. For details, visit <https://cla.opensource.microsoft.com>.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions provided by the bot. You will only need to do this once across all repos using our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/). For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.

## Additional Resources

- [Microsoft Agent 365 SDK - Node.js repository](https://github.com/microsoft/Agent365-nodejs)
- [Microsoft 365 Agents SDK - Node.js repository](https://github.com/Microsoft/Agents-for-js)
- [@microsoft/agents-copilotstudio-client package](https://github.com/microsoft/Agents-for-js/tree/main/packages/agents-copilotstudio-client)
- [Copilot Studio documentation](https://learn.microsoft.com/microsoft-copilot-studio/)
- [Node.js API documentation](https://learn.microsoft.com/javascript/api/?view=m365-agents-sdk&preserve-view=true)

## Trademarks

Microsoft, Windows, Microsoft Azure and/or other Microsoft products and services referenced in the documentation may be either trademarks or registered trademarks of Microsoft in the United States and/or other countries. The licenses for this project do not grant you rights to use any Microsoft names, logos, or trademarks. Microsoft's general trademark guidelines can be found at [Microsoft Trademark and Brand Guidelines](http://go.microsoft.com/fwlink/?LinkID=254653).

## License

Copyright (c) Microsoft Corporation. All rights reserved.

Licensed under the MIT License - see the [LICENSE](../../../LICENSE.md) file for details.
