<!--
---
name: "LangChain Sample Agent - Node.js"
page_type: sample
languages:
- typescript
products:
- agent-365
description: "Build a LangChain agent in TypeScript with Agent 365 observability, notifications, and MCP tools."
---
-->

# LangChain Sample Agent - Node.js


This sample demonstrates how to build an agent using LangChain in Node.js with the Microsoft Agent 365 SDK. It covers:

- **Observability**: End-to-end tracing, caching, and monitoring for agent applications
- **Notifications**: Services and models for managing user notifications
- **Tools**: Model Context Protocol tools for building advanced agent solutions
- **Hosting Patterns**: Hosting with Microsoft 365 Agents SDK

This sample uses the following Microsoft Agents and Agent 365 packages:

- [@microsoft/agents-a365-notifications - npm](https://www.npmjs.com/package/@microsoft/agents-a365-notifications)
- [@microsoft/agents-a365-tooling-extensions-langchain - npm](https://www.npmjs.com/package/@microsoft/agents-a365-tooling-extensions-langchain)
- [@microsoft/agents-activity - npm](https://www.npmjs.com/package/@microsoft/agents-activity)
- [@microsoft/agents-hosting - npm](https://www.npmjs.com/package/@microsoft/agents-hosting)
- [@microsoft/opentelemetry - npm](https://www.npmjs.com/package/@microsoft/opentelemetry)

For comprehensive documentation and guidance on building agents with the Microsoft Agent 365 SDK, including how to add tooling, observability, and notifications, visit the [Microsoft Agent 365 Developer Documentation](https://learn.microsoft.com/microsoft-agent-365/developer/).

## Prerequisites
>
> To run the template in your local dev machine, you will need:
>
> - [Node.js](https://nodejs.org/): 22.23.4+ on Node 22, 24.22.1+ on Node 24, or 26.12.1+ (supported by `@microsoft/opentelemetry` 1.6.0).
> - [Microsoft 365 Agents Toolkit Visual Studio Code Extension](https://aka.ms/teams-toolkit) latest version 
> - Prepare your own Azure/openAI API credentials
> - Azure CLI signed in with `az login`

> - Microsoft Agent 365 SDK
> - LangChain 1.0.1 or higher
> - A365 CLI: Required for agent deployment and management.

## Configuration

### Azure AI Foundry endpoints

For OpenAI-compatible endpoints whose URL path contains a complete `/v1`
API suffix (`/openai/v1` or a trailing `/v1`), set `AZURE_OPENAI_ENDPOINT` to that URL and configure
`AZURE_OPENAI_API_KEY` and `AZURE_OPENAI_DEPLOYMENT`. The sample preserves the
origin and path through `/v1`, uses `ChatOpenAI` with its standard bearer-key
authentication, and does not append `api-version` or set `temperature` by
default, allowing reasoning deployments that reject that parameter.
Project routing prefixes (including projects named `v1`) are preserved. Standard Azure endpoints
(including hostnames starting with `v1-`) continue to use `AzureChatOpenAI`.

### Observability export

`src/index.ts` imports the observability bootstrap first. With
`useS2SEndpoint: true` and the app-only `tokenResolver`, OBS posts to
`/observabilityService/tenants/{tenant}/otlp/agents/{agent}/traces?api-version=1`.
Export is opt-in (`ENABLE_A365_OBSERVABILITY_EXPORTER=true`) and network-only.
Leave the retired `ENABLE_A365_OBSERVABILITY_PER_REQUEST_EXPORT` switch unset; the sample rejects per-request token export.
The resolver uses `AGENT365_OBS_TENANT_ID`, `AGENT365_OBS_AGENT_ID`,
`AGENT365_OBS_BLUEPRINT_CLIENT_ID`, and `AGENT365_OBS_BLUEPRINT_CLIENT_SECRET`;
`AGENT365_OBS_AGENT_ID` must be the actual agent instance client ID. Business MCP,
Graph, and OBO calls remain separate from OBS authentication.

**Single-instance limitation:** this resolver exports for one statically configured
agent instance and tenant (`AGENT365_OBS_*`). It needs its own copy of the
blueprint secret and has no managed-identity option. Multi-instance or multi-tenant
deployments should reuse the hosting connection per agent/tenant instead of sharing
this static provider.

Sovereign clouds are not supported by this sample provider because the authority is
hard-coded to `login.microsoftonline.com`. For AI Teammates, complete the
`Agent365.Observability.OtelWrite` application-role step printed by
`a365 setup all --aiteammate`; AI Teammate S2S without it has not been validated.

The message and email handlers open one explicit `invoke_agent` scope per turn.
LangChain auto-instrumentation is disabled to avoid a second LangGraph agent
span. Model-call middleware creates one child inference span per actual model
request, with tool spans as siblings rather than including tool latency in model
latency. Tool failures are detected from structured error
status and logged without response bodies; successful mailbox contents are
never inspected for error-like text or written to application logs.
Ordinary tool failures remain error messages the model can recover from, with
failed tool spans recorded; interrupts and cancellation still propagate.
Tool spans inherit the effective turn channel, including the Outlook override
for email notifications.
Message content, tool arguments, results, and detailed tool errors are excluded
from spans by default. Set
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` only when explicitly
opting into sensitive-data capture, including any console exporter output.
Opt-in inference capture preserves string messages and JSON-serializes structured
content blocks rather than coercing them to plain strings.
The agent user object ID comes from `recipient.aadObjectId`; its validated UPN
comes from `recipient.agenticUserId`. Placeholder or invalid agent/tenant IDs
leave Playground turns untraced.

The Mail MCP manifest retains the existing shared audience and
`McpServers.Mail.All` permission, so existing Blueprint grants are unchanged.

Run the offline endpoint, logging, identity, and exported-span regression tests
with `npm test` after installing dependencies.


## Running the Agent from the command line

1. Install dependencies:

   ```bash
   npm install
   ```

1. If `.env` already exists, keep it and go to the next step. Otherwise, create it from the template before starting the agent:

   ```bash
   cp .env.example .env
   ```

   On Windows PowerShell, use `Copy-Item .env.example .env`.

1. In `.env`, set either `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT`, and `AZURE_OPENAI_DEPLOYMENT` (Azure OpenAI), or `OPENAI_API_KEY` (OpenAI). Leave `ENABLE_A365_OBSERVABILITY_EXPORTER=false` until you have real `AGENT365_OBS_*` values.

1. Start the agent:

   ```bash
   npm run dev
   ```

   When the agent is running, the console shows `Server listening on http://127.0.0.1:3978`, and `http://127.0.0.1:3978/api/health` returns `{"status":"healthy",...}`. Messages are received on `/api/messages`.

If startup reports `OpenAI configuration is incomplete`, check the settings in your existing `.env`. After saving it, type `rs` in the `nodemon` terminal or rerun `npm run dev`.

## Running the Agent in Microsoft 365 Agents Playground

1. First, select the Microsoft 365 Agents Toolkit icon on the left in the VS Code toolbar.
1. In file *env/.env.playground.user*, fill in your Azure OpenAI key `SECRET_AZURE_OPENAI_API_KEY=<your-key>`, endpoint `AZURE_OPENAI_ENDPOINT=<your-endpoint>`, and deployment name `AZURE_OPENAI_DEPLOYMENT_NAME=<your-deployment>` if you're using Azure OpenAI.
1. If you're using OpenAI instead, uncomment and set `SECRET_OPENAI_API_KEY` in `env/.env.playground.user`. Also uncomment the `OPENAI_API_KEY` mapping in [m365agents.playground.yml](m365agents.playground.yml) so the Playground passes the key to the agent.
1. In file *env/.env.playground*, fill in your custom app registration client id `CLIENT_APP_ID`.
1. Press F5 to start debugging which launches your agent in Microsoft 365 Agents Playground using a web browser. Select `Debug in Microsoft 365 Agents Playground`.
1. You can send any message to get a response from the agent.

**Congratulations**! You are running an agent that can now interact with users in Microsoft 365 Agents Playground.

## Handling Agent Install and Uninstall

When a user installs (hires) or uninstalls (removes) the agent, the A365 platform sends an `InstallationUpdate` activity — also referred to as the `agentInstanceCreated` event. The sample handles this in `handleInstallationUpdateActivity` ([agent.ts](src/agent.ts)):

| Action | Description |
|---|---|
| `add` | Agent was installed — send a welcome message |
| `remove` | Agent was uninstalled — send a farewell message |

```typescript
if (context.activity.action === 'add') {
  await context.sendActivity('Thank you for hiring me! Looking forward to assisting you in your professional journey!');
} else if (context.activity.action === 'remove') {
  await context.sendActivity('Thank you for your time, I enjoyed working with you.');
}
```

To test with Agents Playground, use **Mock an Activity → Install application** to send a simulated `installationUpdate` activity.

## Sending Multiple Messages in Teams

Agent365 agents can send multiple discrete messages in response to a single user prompt in Teams. This is achieved by calling `sendActivity` multiple times within a single turn.

> **Important**: Streaming responses are not supported for agentic identities in Teams. The SDK detects agentic identity and buffers the stream into a single message. Use `sendActivity` directly to send immediate, discrete messages to the user.

The sample demonstrates this in `handleAgentMessageActivity` ([agent.ts](src/agent.ts)):

```typescript
// Message 1: immediate ack — reaches the user right away
await turnContext.sendActivity('Got it — working on it…');

// ... LLM processing ...

// Message 2: the LLM response
await turnContext.sendActivity(response);
```

Each `sendActivity` call produces a separate Teams message. You can call it as many times as needed to send progress updates, partial results, or a final answer.

### Typing Indicators

The agent sends typing indicators in a loop every ~4 seconds to keep the `...` animation alive while the LLM processes the request:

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

## Running the Agent

To set up and test this agent, refer to the [Configure Agent Testing](https://learn.microsoft.com/microsoft-agent-365/developer/testing?tabs=nodejs) guide for complete instructions.
For a detailed explanation of the agent code and implementation, see the [Agent Code Walkthrough](Agent-Code-Walkthrough.md).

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
- [LangChain documentation](https://js.langchain.com/)
- [Node.js API documentation](https://learn.microsoft.com/javascript/api/?view=m365-agents-sdk&preserve-view=true)

## Trademarks

Microsoft, Windows, Microsoft Azure and/or other Microsoft products and services referenced in the documentation may be either trademarks or registered trademarks of Microsoft in the United States and/or other countries. The licenses for this project do not grant you rights to use any Microsoft names, logos, or trademarks. Microsoft's general trademark guidelines can be found at [Microsoft Trademark and Brand Guidelines](http://go.microsoft.com/fwlink/?LinkID=254653).

## License

Copyright (c) Microsoft Corporation. All rights reserved.

Licensed under the MIT License - see the [LICENSE](../../../LICENSE.md) file for details.