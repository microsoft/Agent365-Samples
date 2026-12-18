# Devin Sample Agent Design (Node.js/TypeScript)

## Overview

This sample demonstrates an agent built using Cognition's Devin AI as the orchestrator. It showcases integration patterns for Devin's code-focused capabilities with Microsoft Agent 365.

## What This Sample Demonstrates

- Devin AI integration
- Code-focused agent capabilities
- MCP server tool registration
- Microsoft Agent 365 observability
- TypeScript implementation

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                       index.ts                                   │
│  Express server + /api/messages endpoint                         │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                       agent.ts                                   │
│  MyAgent extends AgentApplication<TurnState>                     │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                       client.ts                                  │
│  DevinClient - Devin API integration                             │
└─────────────────────────────────────────────────────────────────┘
```

## Key Components

### src/otel.ts
`src/index.ts` imports this bootstrap before the agent. It initializes `@microsoft/opentelemetry` with `a365.useS2SEndpoint: true` and a dedicated app-only token resolver. Export is opt-in; business authentication is independent. Manual scopes use the distro's `A365Request`, `AgentDetails`, and `UserDetails` types.

### src/client.ts
Devin-specific client:
- Devin API configuration
- Code task handling
- Response processing

## Configuration

### .env file
```bash
# Devin Configuration
DEVIN_API_KEY=...
DEVIN_API_ENDPOINT=...

# Authentication
BEARER_TOKEN=...
CLIENT_ID=...
TENANT_ID=...

# Observability
ENABLE_A365_OBSERVABILITY_EXPORTER=true
AGENT365_OBS_TENANT_ID=<<YOUR_TENANT_ID>>
AGENT365_OBS_AGENT_ID=<<YOUR_AGENT_INSTANCE_CLIENT_ID>>
AGENT365_OBS_BLUEPRINT_CLIENT_ID=<<YOUR_BLUEPRINT_CLIENT_ID>>
AGENT365_OBS_BLUEPRINT_CLIENT_SECRET=<<YOUR_BLUEPRINT_CLIENT_SECRET>>
```

## Message Flow

```
1. HTTP POST /api/messages
2. MyAgent routes to Devin client
3. Devin processes code-related tasks
4. Response returned
```

## Dependencies

```json
{
  "dependencies": {
    "@microsoft/agents-hosting": "^0.0.1",
    "@microsoft/opentelemetry": "1.6.0",
    "express": "^4.18.0"
  }
}
```

## Running the Agent

```bash
npm install
npm run build
npm start
```

## Extension Points

1. **Task Types**: Configure Devin task categories
2. **Code Contexts**: Provide repository context
3. **Tool Integration**: MCP tools for code operations
