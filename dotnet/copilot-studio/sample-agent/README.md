# Copilot Studio Sample Agent (.NET)

This sample demonstrates how to integrate a **Microsoft Copilot Studio** agent with the **Microsoft 365 Agents SDK** and **Agent 365 SDK** in .NET. It enables enterprise developers to bridge low-code Copilot Studio agents into Agent 365 managed environments with full feature parity.

## Overview

The sample forwards messages using the user's existing Copilot Studio OBO flow.
Its own Agent 365 telemetry uses a separate app-only OBS token for the runtime
agent instance. Copilot Studio's telemetry is independent and does not prove that
this proxy has exported its own spans.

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
- **Observability**: End-to-end tracing with OpenTelemetry spans for Copilot Studio calls
- **Notifications**: Handle email notifications from Agent 365 and return responses
- **Hosting Patterns**: Hosting with Microsoft 365 Agents SDK

This sample uses the [Microsoft.Agents.CopilotStudio.Client](https://github.com/Microsoft/Agents-for-net) package and the [Microsoft Agent 365 SDK for .NET](https://github.com/microsoft/Agent365-dotnet).

For comprehensive documentation and guidance on building agents with the Microsoft Agent 365 SDK, including how to add tooling, observability, and notifications, visit the [Microsoft Agent 365 Developer Documentation](https://learn.microsoft.com/en-us/microsoft-agent-365/developer/).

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

The agent does **not** call an LLM directly. Instead, it delegates all reasoning to a published Copilot Studio agent via the Power Platform API.

The downstream Copilot Studio conversation ID is stored per caller in the upstream
conversation state and restored into a fresh client on each turn. Follow-up
messages retain context without reusing a previous turn's authentication closure.
Initialization can return its conversation ID only in an HTTP header, with no
initial activity. The first question uses that SDK-managed session; a conversation
ID on a subsequent response activity is then saved for later turns. If no activity
ever supplies an ID, a warning notes that the next turn cannot resume the session.
Separate upstream conversations and group-chat users keep separate downstream sessions.
When a restored session fails before returning any message, the client clears it,
starts one replacement conversation, and retries once. Cancellation and failures in
a conversation just started that turn are not retried. Retrying after a partial
response is also avoided to limit duplicate work. MemoryStorage
is used for local testing; deployed agents need durable conversation storage to
retain this mapping across restarts or multiple hosting instances.

## Prerequisites

- [.NET 10.0 SDK](https://dotnet.microsoft.com/download/dotnet/10.0) or later
- Microsoft Agent 365 SDK
- Access to **Microsoft Copilot Studio** (Frontier preview program)
- A published Copilot Studio agent with Web channel enabled
- Azure/Microsoft 365 tenant with administrative permissions
- A **Microsoft 365 Copilot license** (required to publish agents in Copilot Studio)

## Required Setup Steps

This sample requires additional configuration beyond the standard Agent 365 setup:

### 1. Add CopilotStudio.Copilots.Invoke API Permission

The `CopilotStudio.Copilots.Invoke` scope must be added to your Microsoft Entra ID app registration and blueprint:

1. Go to [Azure Portal](https://portal.azure.com) → **Microsoft Entra ID** → **App registrations**
2. Select your agent's app registration
3. Go to **API permissions** → **Add a permission**
4. Select **APIs my organization uses** → search for **Power Platform API**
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

> **Note:** Individual users cannot be granted access directly — you must use security groups or organization-wide sharing. Authentication must be configured with **Microsoft Entra ID** and **"Require users to sign in"** enabled.

For more details, see [Share agents with other users](https://learn.microsoft.com/en-us/microsoft-copilot-studio/admin-share-bots).

### 3. Agentic Authentication with Power Platform Audience

This sample uses the agentic authentication flow to request a token with the **Power Platform audience** (`https://api.powerplatform.com/.default`). This token is required to access and invoke Copilot Studio agents.

```csharp
// Token provider acquires the agentic OBO token for Copilot Studio API
Func<string, Task<string>> tokenProvider = async (scope) =>
{
    var token = await authorization.GetTurnTokenAsync(turnContext, authHandlerName);
    return token;
};
```

## Copilot Studio Setup

Before running this sample, you need a Copilot Studio agent:

1. Go to [Copilot Studio](https://copilotstudio.microsoft.com)
2. Create a new agent (or use an existing one)
3. **Publish** your agent
4. Go to **Settings > Advanced > Metadata** and copy:
   - **Environment ID**
   - **Schema Name** (agent identifier)

   Or copy the **Direct Connect URL** from the agent's channel settings.

## Configuration

### Option 1: Direct Connect URL (Recommended)

Get the Direct Connect URL from Copilot Studio → Settings → Advanced → Metadata.

In `appsettings.json`:
```json
{
  "CopilotStudio": {
    "DirectConnectUrl": "https://your-direct-connect-url"
  }
}
```

### Option 2: Environment ID + Schema Name

```json
{
  "CopilotStudio": {
    "EnvironmentId": "Default-your-tenant-id",
    "SchemaName": "your_agent_schema_name",
    "Cloud": "Prod"
  }
}
```

### Authentication

The agent uses agentic authentication to acquire tokens scoped to `https://api.powerplatform.com/.default` for calling the Copilot Studio API.

Configure the blueprint connection in `appsettings.json` under `Connections` > `ServiceConnection`.

Token validation is enabled by default. Keep it enabled for deployed agents; the
Development and Playground configurations disable it only for local testing.
Never commit credentials. Store the connection secret using .NET user secrets:

```powershell
dotnet user-secrets set "Connections:ServiceConnection:Settings:ClientSecret" "<your-client-secret>"
```

## Observability

### Required OBS-only application credentials

Export is disabled by default, matching the other .NET samples. To export this
sample's spans, configure the separate blueprint credentials and enable export:

```json
{
  "EnableAgent365Exporter": true,
  "Agent365Observability": {
    "AgentName": "Copilot Studio Agent",
    "AgentDescription": "Routes messages to a published Copilot Studio agent",
    "AgentBlueprintId": "<<BLUEPRINT_CLIENT_ID>>",
    "BlueprintClientId": "<<BLUEPRINT_CLIENT_ID>>",
    "UseManagedIdentity": true,
    "ManagedIdentityClientId": ""
  }
}
```

No runtime `AgentId` or `TenantId` is required at startup. Each authenticated
incoming activity supplies the runtime agent **application/client ID** through
`Activity.Recipient.AgenticAppId` and the tenant through
`Activity.Recipient.TenantId` (or `Activity.Conversation.TenantId`).
These same identities are attached to the semantic spans and passed by the
exporter to the [sample-local OBS provider](Observability/ObservabilityAppTokenProvider.cs).
The provider acquires an app-only token through the blueprint FMI exchange and
validates its audience, tenant, agent identity, expiry and application claims
against that specific export's runtime pair.

Tokens and refresh locks are isolated per `(agentId, tenantId)`. Parallel exports
for one pair share a refresh, while different pairs do not share tokens or block
each other's refresh. Failed refreshes never return stale tokens. A blueprint ID,
empty/invalid runtime IDs, mismatched token identities and delegated tokens are
rejected; there is no configured runtime identity, user/OBO, or business
credential fallback. This provider extends the other .NET samples' app-only
exchange protocol with activity-derived identities and per-pair caching.

Legacy `Agent365Observability:AgentId` and `Agent365Observability:TenantId`
settings in user secrets, environment variables or older configuration are
ignored. Remove them to avoid confusion; only the runtime activity determines
those values. `AgentBlueprintId` remains blueprint metadata, while
`BlueprintClientId`/`BlueprintClientSecret` remain the blueprint credentials.

An empty `ManagedIdentityClientId` selects the system-assigned identity. For a
user-assigned identity, supply its client ID. The managed identity must already
be configured as a federated credential on the blueprint. For local secret-based
testing, set `UseManagedIdentity=false` and supply the OBS-only secret separately:

```powershell
dotnet user-secrets set "Agent365Observability:BlueprintClientSecret" "<your-blueprint-client-secret>"
```

Environment variables use the standard double-underscore form, for example
`Agent365Observability__BlueprintClientSecret`. Never commit credentials.
The existing `Connections:ServiceConnection` settings, Copilot Studio OBO tokens,
and Graph/MCP permissions are independent and are not changed by OBS export.

One process can export for multiple runtime agent/tenant pairs authorized to use
the configured blueprint credential. The cache is process-local and its token
entries are released on shutdown. This does not provision instances, authorize
new tenants, or bypass Entra's blueprint/agent authorization. Never rewrite turn
identities to match configuration. Hosting unrelated blueprints requires
separately routed credentials. Sovereign clouds require provider changes; the
provider uses the public Entra authority.
For AI Teammates, complete the observability application-role step printed by
`a365 setup all --aiteammate`. See the repository's
[S2S observability guide](../../../docs/observability-s2s.md) for the token contract.

### Semantic spans and run context

Each observed message emits exactly one `invoke_agent` scope. The delegated
Copilot Studio call is recorded as a `chat` inference with model name
`copilot-studio:<schemaName>` and an `execute_tool` child named
`copilot_studio_agent`. The model name describes delegated reasoning; it does not
identify Copilot Studio's underlying model or imply a direct model API call.
Input/output messages, JSON tool arguments, responses, and sanitized failures
are recorded on these scopes.

Agent identity and agent-user context come from `Activity.Recipient`; human
caller context comes from `Activity.From`, keeping the two identities separate.
Email is read from the account's `email`/`userPrincipalName` properties or an
email-valued channel ID. Missing caller or agent-user IDs produce a warning naming
the missing attributes, without logging personal values. Unavailable email
enrichment is logged at Debug level because channels do not always supply it;
email addresses are never fabricated or fetched using new Graph permissions.
Client address uses the incoming HTTP peer address;
`0.0.0.0` denotes an unavailable address outside an HTTP turn.
Conversation, channel, session, and identity baggage is shared by child spans.
Turns without a valid runtime agent/tenant identity are processed without A365
scopes and log an explicit warning.

Production exports only to Agent 365. Development and Playground additionally
enable console export. **Telemetry contains conversation content and identity
data**; enable export only with appropriate data-handling approval, and do not
collect or share prompts containing credentials. Console output and transcript
logs must remain limited to controlled local testing.

### Verify this sample's export

1. Configure OBS credentials and enable export in the running deployment.
2. Send a new message through the deployed agent, not just the health endpoint.
3. Check exporter diagnostics for token/identity failures and successful export.
4. Confirm matching `InvokeAgent`, `InferenceCall`, and `ExecuteToolBySDK`
   records for the **runtime agent ID** in Defender after ingestion.

Purview events generated by Copilot Studio, successful HTTP health checks,
console spans, and passing offline tests are not proof that this sample's spans
reached Agent 365 or Defender.

## Working with User Identity

On every incoming message, the A365 platform populates `Activity.From` with basic user information — always available with no API calls or token acquisition:

| Field | Description |
|---|---|
| `Activity.From.Id` | Channel-specific user ID (e.g., `29:1AbcXyz...` in Teams) |
| `Activity.From.Name` | Display name as known to the channel |
| `Activity.From.AadObjectId` | Azure AD Object ID — use this to call Microsoft Graph |

The sample logs these fields at the start of every turn in `OnMessageAsync` ([MyAgent.cs](Agent/MyAgent.cs)):

```csharp
var fromAccount = turnContext.Activity.From;
_logger.LogDebug(
    "Turn received from user — DisplayName: '{Name}', UserId: '{Id}', AadObjectId: '{AadObjectId}'",
    fromAccount?.Name ?? "(unknown)",
    fromAccount?.Id ?? "(unknown)",
    fromAccount?.AadObjectId ?? "(none)");
```

## Email Notifications

The email-specific notification route runs before generic message handling.
It reads the notification's `EmailReference` ID, conversation ID, and HTML body,
then forwards that context to Copilot Studio even when `Activity.Text` is empty.
Email content is explicitly marked as untrusted data in the request.

Replies use `EmailResponse.CreateEmailResponseActivity`, not a plain-text chat
activity. Copilot Studio's reply is HTML-encoded before it is embedded in the
email response entity. Email notifications do not send chat acknowledgments or
typing indicators. Missing email context and downstream errors also produce an
email-formatted response.

When a notification contains a reference but no body, the published Copilot
Studio agent needs its own configured tool/connector to retrieve the email.
This proxy does not silently acquire new Graph permissions or read the mailbox.

## Handling Agent Install and Uninstall

When a user installs (hires) or uninstalls (removes) the agent, the A365 platform sends an `InstallationUpdate` activity. The sample handles this in `OnInstallationUpdateAsync` ([MyAgent.cs](Agent/MyAgent.cs)):

| Action | Description |
|---|---|
| `add` | Agent was installed — send a welcome message |
| `remove` | Agent was uninstalled — send a farewell message |

```csharp
if (turnContext.Activity.Action == InstallationUpdateActionTypes.Add)
{
    await turnContext.SendActivityAsync(MessageFactory.Text(AgentHireMessage), cancellationToken);
}
else if (turnContext.Activity.Action == InstallationUpdateActionTypes.Remove)
{
    await turnContext.SendActivityAsync(MessageFactory.Text(AgentFarewellMessage), cancellationToken);
}
```

Install/uninstall handlers support both agentic and local lifecycle events.
Message invocation is registered only for agentic requests; local lifecycle
handling does not imply support for unauthenticated Copilot Studio calls.

## Sending Multiple Messages in Teams

Agent365 agents can send multiple discrete messages in response to a single user prompt in Teams. This is achieved by calling `SendActivityAsync` multiple times within a single turn.

> **Important**: Streaming responses are not supported for agentic identities in Teams. The SDK detects agentic identity and buffers the stream into a single message. Use `SendActivityAsync` directly to send immediate, discrete messages to the user.

The sample demonstrates this in `OnMessageAsync` ([MyAgent.cs](Agent/MyAgent.cs)) by sending an immediate acknowledgment before the Copilot Studio response:

```csharp
// Message 1: immediate ack — reaches the user right away
await turnContext.SendActivityAsync(MessageFactory.Text("Got it — working on it…"), cancellationToken);

// ... Copilot Studio processing ...

// Message 2: the Copilot Studio response
await turnContext.SendActivityAsync(MessageFactory.Text(response), cancellationToken);
```

Each `SendActivityAsync` call produces a separate Teams message. You can call it as many times as needed to send progress updates, partial results, or a final answer.

### Typing Indicators

For long-running operations, send a typing indicator to show a "..." progress animation in Teams:

```csharp
// Typing indicator loop — refreshes every ~4s for long-running operations.
using var typingCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
var typingTask = Task.Run(async () =>
{
    try
    {
        while (!typingCts.IsCancellationRequested)
        {
            await Task.Delay(TimeSpan.FromSeconds(4), typingCts.Token);
            await turnContext.SendActivityAsync(Activity.CreateTypingActivity(), typingCts.Token);
        }
    }
    catch (OperationCanceledException) { /* expected on cancel */ }
}, typingCts.Token);

try { /* ... do work ... */ }
finally
{
    typingCts.Cancel();
    try { await typingTask; } catch (OperationCanceledException) { }
}
```

> **Note**: Typing indicators are only visible in 1:1 chats and small group chats — not in channels.
> Channels that reject typing activities (such as email notifications) are logged
> at Debug level and continue without typing indicators.

## Running the Agent

To set up and test this agent, refer to the [Configure Agent Testing](https://learn.microsoft.com/en-us/microsoft-agent-365/developer/testing?tabs=dotnet) guide for complete instructions.

### Local startup check (does not invoke Copilot Studio)

After replacing the non-secret configuration placeholders:

```powershell
dotnet build
dotnet run --no-launch-profile -- --environment Development
```

The local endpoint is `http://localhost:3978/api/messages`; use
`http://localhost:3978/api/health` to verify startup. Development disables incoming
token validation, so do not expose this endpoint publicly.

### Invoke Copilot Studio

Only authenticated **agentic requests** can invoke Copilot Studio in this sample.
Test through the configured Agent 365 channel (for example Teams/email), or
an A365 Playground session that supplies the agentic user token and recipient
identity. Keep production token validation enabled on any publicly reachable
endpoint, including a dev tunnel.

The standalone Microsoft 365 Agents Playground, WebChat, and Bot Framework
Emulator do not supply this sample's required agentic exchange context and are
not end-to-end invocation options. Selecting the `Playground` launch profile
only changes local configuration; it does not supply a token. The sample has no
`BEARER_TOKEN` path, no non-agentic OBO handler, and no MCP skip setting.

## Project Structure

```
sample-agent/
├── Agent/
│   └── MyAgent.cs                  # Main agent — routes messages to Copilot Studio
├── Client/
│   └── CopilotStudioAgentClient.cs # Copilot Studio client wrapper + factory
├── Observability/                  # Sample-local OBS app-token factory and provider
├── telemetry/
│   ├── AgentOTELExtensions.cs      # OpenTelemetry setup
│   ├── AgentMetrics.cs             # Custom metrics and tracing
│   └── A365OtelWrapper.cs          # A365 observability wrapper
├── Program.cs                      # Entry point and DI configuration
├── AspNetExtensions.cs             # JWT token validation
├── appsettings.json                # Production configuration (fill in your values)
├── appsettings.Development.json    # Local-only token validation and logging overrides
├── appsettings.Playground.json     # Local development configuration
└── CopilotStudioSampleAgent.csproj
```

## Key Dependencies

| Package | Purpose |
|---------|---------|
| `Microsoft.Agents.CopilotStudio.Client` | Core Copilot Studio client SDK |
| `Microsoft.Agents.Hosting.AspNetCore` | Agent 365 hosting infrastructure |
| `Microsoft.Agents.Authentication.Msal` | MSAL-based authentication |
| `Microsoft.Agents.A365.Notifications` | A365 notification support |
| `Microsoft.OpenTelemetry` | Version 1.2.0; unified OpenTelemetry distribution and A365 exporter |
| `Azure.Identity` | Managed identity assertions for OBS-only token acquisition |

## Troubleshooting

### No Agent 365 Activity telemetry

- Check for identity-resolution warnings; local turns without an agent identity
  are processed without A365 scopes.
- Verify `EnableAgent365Exporter` is enabled, the runtime agent instance is
  registered, and its observability application authorization is configured.
- Configure only blueprint credentials for OBS, not the runtime agent/tenant.
  Incoming activity identities must be present for scopes to be exported.
- The OBS provider must receive app-only tokens for each export's runtime pair.
  Token acquisition or identity mismatches fail explicitly without falling back
  to the Copilot Studio OBO token.
- Use the runtime agent identity, not the blueprint ID, when filtering activity.
- Inspect console spans only in Development/Playground. Console output alone does
  not confirm that the authenticated A365 export succeeded.

### Offline observability checks

From the repository root:

```powershell
dotnet test tests\e2e\Agent365.E2E.Tests.csproj --filter FullyQualifiedName~CopilotStudio
```

These tests capture actual SDK scopes, mock token HTTP exchanges, verify
conversation-state persistence, and exercise email routing and response entities.
They do not contact Entra, Copilot Studio, or Agent 365.

### Authentication errors

**Error:** `401 Unauthorized` when connecting to Copilot Studio

**Solution:**
- Verify that `CopilotStudio.Copilots.Invoke` permission is added to your Entra ID app registration
- Ensure the permission is granted admin consent
- Check that your agent ID and environment ID are correct
- Verify you have shared access to your Copilot to other users in your organization

### Consent errors

**Error:** `AADSTS65001: consent_required`

**Solution:**
- Grant admin consent for the `CopilotStudio.Copilots.Invoke` delegated permission on the Power Platform API
- Ensure oauth2PermissionGrants include `CopilotStudio.Copilots.Invoke` for all relevant service principals

### Wrong Environment ID

**Error:** `404` or empty responses from Copilot Studio

**Solution:**
- Use the Power Platform environment ID (e.g., `Default-your-tenant-id`), not just the tenant ID
- Verify the schema name matches your published bot exactly

## Support

For issues, questions, or feedback:

- **Issues**: Please file issues in the [GitHub Issues](https://github.com/microsoft/Agent365-Samples/issues) section
- **Documentation**: See the [Microsoft Agents 365 Developer documentation](https://learn.microsoft.com/en-us/microsoft-agent-365/developer/)
- **Copilot Studio**: See [Copilot Studio documentation](https://learn.microsoft.com/en-us/microsoft-copilot-studio/)
- **Security**: For security issues, please see [SECURITY.md](../../../SECURITY.md)

## Contributing

This project welcomes contributions and suggestions. Most contributions require you to agree to a Contributor License Agreement (CLA) declaring that you have the right to, and actually do, grant us the rights to use your contribution. For details, visit <https://cla.opensource.microsoft.com>.

When you submit a pull request, a CLA bot will automatically determine whether you need to provide a CLA and decorate the PR appropriately (e.g., status check, comment). Simply follow the instructions provided by the bot. You will only need to do this once across all repos using our CLA.

This project has adopted the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/). For more information see the [Code of Conduct FAQ](https://opensource.microsoft.com/codeofconduct/faq/) or contact [opencode@microsoft.com](mailto:opencode@microsoft.com) with any additional questions or comments.

## Additional Resources

- [Microsoft Agent 365 SDK - .NET repository](https://github.com/microsoft/Agent365-dotnet)
- [Microsoft 365 Agents SDK - .NET repository](https://github.com/Microsoft/Agents-for-net)
- [Microsoft.Agents.CopilotStudio.Client package](https://github.com/Microsoft/Agents-for-net)
- [Copilot Studio documentation](https://learn.microsoft.com/en-us/microsoft-copilot-studio/)
- [.NET API documentation](https://learn.microsoft.com/dotnet/api/?view=m365-agents-sdk&preserve-view=true)

## Trademarks

*Microsoft, Windows, Microsoft Azure and/or other Microsoft products and services referenced in the documentation may be either trademarks or registered trademarks of Microsoft in the United States and/or other countries. The licenses for this project do not grant you rights to use any Microsoft names, logos, or trademarks. Microsoft's general trademark guidelines can be found at http://go.microsoft.com/fwlink/?LinkID=254653.*

## License

Copyright (c) Microsoft Corporation. All rights reserved.

Licensed under the MIT License - see the [LICENSE](../../../LICENSE.md) file for details.
