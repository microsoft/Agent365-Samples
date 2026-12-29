# Code Walkthrough: LangChain Sample Agent

This document provides a detailed technical walkthrough of the simplified LangChain Sample Agent implementation, covering architecture, key components, and design decisions.

## 📁 File Structure Overview

```
sample-agent/
├── src/
│   ├── agent.ts               # 🔵 Main agent implementation (40 lines)
│   ├── client.ts              # 🔵 LangChain client factory and wrapper
│   └── index.ts               # 🔵 Express server entry point
├── ToolingManifest.json       # 🔧 MCP tools definition (unused)
├── package.json               # 📦 Dependencies and scripts
├── tsconfig.json              # 🔧 TypeScript configuration
├── .env.example               # ⚙️ Environment template
└── Documentation files...
```

## 🏗️ Architecture Overview

### Design Principles
1. **LangChain Integration**: Uses basic LangChain agents
2. **Event-Driven**: Bot Framework activity handlers for message types
3. **Simplified**: Minimal implementation without advanced features

### Key Components
```
┌─────────────────────────────────────────────────────┐
│                agent.ts Structure                   │
├─────────────────────────────────────────────────────┤
│  Imports & Dependencies              (Lines 1-5)    │
│  A365Agent Class                    (Lines 7-40)    │
│   ├── Constructor & Event Routing  (Lines 13-19)    │
│   └── Message Activity Handler     (Lines 21-37)    │
│  Agent Application Export          (Line 40)        │
└─────────────────────────────────────────────────────┘
```

## 🔍 Core Components Deep Dive

### 1. A365Agent Class

**Location**: Lines 7-40

#### 1.1 Constructor and Event Routing (Lines 13-19)
```typescript
constructor() {
  super();

  this.onActivity(ActivityTypes.Message, async (context: TurnContext, state: TurnState) => {
    await this.handleAgentMessageActivity(context, state);
  });

  // Route agent notifications
  this.onAgentNotification("*", async (context: TurnContext, state: TurnState, agentNotificationActivity: AgentNotificationActivity) => {
    await this.handleAgentNotificationActivity(context, state, agentNotificationActivity);
  });
}
```

**Key Features**:
- **Message Activity Routing**: Registers handler for message activities
- **Notification Handling**: Routes agent notifications with wildcard pattern
- **Bot Framework Integration**: Uses standard TurnState with event handlers

#### 1.2 Message Activity Handler (Lines 21-37)
```typescript
async handleAgentMessageActivity(turnContext: TurnContext, state: TurnState): Promise<void> {
  const userMessage = turnContext.activity.text?.trim() || '';

  if (!userMessage) {
    await turnContext.sendActivity('Please send me a message and I\'ll help you!');
    return;
  }

  try {
    const response = await withTurnClient(
      this.authorization, A365Agent.authHandlerName, turnContext,
      client => client.invokeInferenceScope(userMessage), turnContext.activity.from?.name,
    );
    await turnContext.sendActivity(response);
  } catch (error) {
    console.error('LLM query error:', error);
    const err = error as any;
    await turnContext.sendActivity(`Error: ${err.message || err}`);
  }
}
```

**Process Flow**:
1. **Input Validation**: Checks for non-empty user message
2. **Client Creation**: Registers MCP tools for this turn
3. **Message Processing**: Runs inference and closes this turn's MCP sessions before sending the reply
4. **Response**: Returns AI-generated response with telemetry tracking
5. **Error Handling**: Provides user-friendly error messages

#### 1.3 Agent Notification Handler
```typescript
async handleAgentNotificationActivity(context: TurnContext, state: TurnState, agentNotificationActivity: AgentNotificationActivity): Promise<void> {
  await context.sendActivity("Received an AgentNotification!");
  /* your logic here... */
}
```

**Notification Processing**:
- **Event Recognition**: Receives and processes agent notification activities
- **Response Handling**: Sends acknowledgment message
- **Extensibility**: Placeholder for custom notification logic

## 🔧 Supporting Files

### 1. client.ts - LangChain Integration

**Purpose**: Factory and wrapper for LangChain agents with MCP tool integration

**Key Components**:

#### A. Imports and Setup
```typescript
import { McpToolRegistrationService } from '@microsoft/agents-a365-tooling-extensions-langchain';

import {
  InferenceScope,
} from '@microsoft/opentelemetry';

// Observability is initialized by the Microsoft OpenTelemetry distro in index.ts.
// See: https://github.com/microsoft/opentelemetry-distro-javascript

const toolService = new McpToolRegistrationService();
```

**Tooling Service**:
- **MCP Integration**: Initializes service for MCP tool servers
- **A365 Extensions**: Uses Microsoft 365 tooling extensions for LangChain

#### B. Turn-scoped MCP sessions

[`withTurnClient`](src/client.ts) calls `addToolServersToAgent` with the current authorization, handler name, turn context, and optional development bearer token. It passes the **returned agent** to the callback, then awaits `closeToolServers` on that same agent in `finally`, even if inference fails. A registration failure is logged and the callback runs with the personalized agent without MCP tools.

The [email handler](src/agent.ts) retrieves the message and drafts its reply inside one callback. Closing after the first inference would invalidate its tools before the second call. Concurrent turns register and close their own agents independently.

**Authentication Options**:

1. **OBO (On-Behalf-Of) Authentication**:
```
BEARER_TOKEN=<your-mcp-bearer-token>
```

2. **Agentic Authentication**:
```
USE_AGENTIC_AUTH=true

connections__service_connection__settings__clientId=<client-id>
connections__service_connection__settings__clientSecret=<client-secret>
connections__service_connection__settings__tenantId=<tenant-id>

connectionsMap__0__serviceUrl=*
connectionsMap__0__connection=service_connection

agentic_altBlueprintConnectionName=service_connection
agentic_scopes=ea9ffc3e-8a23-4a7d-836d-234d7c7565c1/.default
```

#### C. LangChain client

[`LangChainClient`](src/client.ts) invokes the registered agent and returns its final message. Its middleware creates an inference span for each model call and a separate span for each tool call when the turn has a valid agent and tenant identity. It records token counts from model usage metadata when available. Message and tool payloads are excluded by default.

**Client Interface**:
```typescript
export interface Client {
  invokeInferenceScope(prompt: string, channelName?: string): Promise<string>;
}
```

### 2. index.ts - Express Server

**Purpose**: HTTP server entry point with Bot Framework integration

**Features**:
- **Environment Loading**: Loads configuration from `.env` files
- **Authentication**: JWT-based authorization middleware using `loadAuthConfigFromEnv()`
- **Bot Framework**: CloudAdapter for handling Bot Framework messages
- **Simplified Setup**: Basic server without advanced telemetry

### 3. ToolingManifest.json

**Purpose**: MCP tools configuration for connecting to external tool servers

**Configuration Requirements**:
- Must be located in the current working directory (cwd)
- Should include at least one MCP server definition
- Tools are dynamically loaded at runtime via `McpToolRegistrationService`

**Integration**:
- The client reads this manifest to discover available MCP tool servers
- Tools are registered with the LangChain agent during client initialization

## 🎯 Design Patterns and Best Practices

### 1. Factory Pattern

**Implementation**:
- Client factory creates basic LangChain agents
- Separation of concerns between agent and client logic

**Benefits**:
- Testability through dependency injection
- Clean separation of LangChain specifics

### 2. Event-Driven Architecture

**Bot Framework Integration**:
```typescript
this.onActivity(ActivityTypes.Message, async (context, state) => {
  await this.handleAgentMessageActivity(context, state);
});

this.onAgentNotification("*", async (context, state, agentNotificationActivity) => {
  await this.handleAgentNotificationActivity(context, state, agentNotificationActivity);
});
```

**Benefits**:
- Scalable message handling
- Type-safe event routing
- Notification support for asynchronous agent events

### 3. Observability Pattern

The [turn handler](src/agent.ts) opens one `invoke_agent` scope around the model and tool calls. Email retrieval and reply share that scope and use the Outlook channel. See [Observability export](README.md#observability-export) for export and sensitive-data capture settings.

**Benefits**:
- Comprehensive telemetry capture
- Performance monitoring
- Token usage tracking
- Multi-tenant context preservation

## 🔍 Current Limitations

### 1. Notification Handling
- Email notifications retrieve the message and draft a reply. Other notification types receive an acknowledgment.

### 2. Environment Configuration
- Requires proper setup of environment variables for MCP and authentication
- Multiple authentication modes need careful configuration

## 🛠️ Extension Points

### 1. Adding Custom Tools
For additional MCP servers, update `ToolingManifest.json`. For local tools, pass them to `createAgent` before registration. Do not copy the SDK-returned MCP tools into another array or retain them past the turn.

### 2. Enhanced Observability
The observability scope can be extended with additional metrics:
```typescript
scope?.recordCustomMetric('metric-name', value);
scope?.addTags({ key: 'value' });
```

### 3. Advanced Notification Logic
Implement custom business logic in `handleAgentNotificationActivity`:
```typescript
async handleAgentNotificationActivity(context, state, agentNotificationActivity) {
  // Parse notification payload
  // Execute business logic
  // Send appropriate responses
}
```

### 4. Additional Activity Handlers
New handlers can be added in the constructor:
```typescript
this.onActivity(ActivityTypes.InstallationUpdate, async (context, state) => {
  // Handle installation events
});
```

## 📊 Current Capabilities

### 1. Conversational AI with Tools
- Handles user messages with LangChain agent
- Dynamically loads MCP tools for extended functionality
- Generates AI responses using GPT-4o-mini
- Provides error feedback

### 2. Bot Framework Integration
- Works with Microsoft Bot Framework
- Supports standard messaging protocols
- Handles authentication through Express middleware
- Processes agent notifications

### 3. Observability and Monitoring
- Tracks inference operations with detailed telemetry
- Records token usage and performance metrics
- Maintains tenant and agent context
- Provides service-level monitoring

## 🔄 Potential Enhancements

### 1. Dynamic Token Tracking
- Replace hardcoded token counts with actual usage from LangChain
- Implement token consumption analysis and optimization

### 2. Advanced Notification Workflows
- Build complex notification routing logic
- Add notification persistence and retry mechanisms
- Implement notification filtering and prioritization

### 3. Enhanced State Management
- Add conversation history tracking
- Implement custom state interfaces for complex scenarios
- Add state persistence mechanisms

### 4. Authentication Enhancements
- Support additional authentication providers
- Implement token refresh mechanisms
- Add fine-grained access control

---

**Summary**: This LangChain agent implementation provides conversational AI capabilities through the Microsoft Bot Framework with integrated MCP tooling, observability tracking, and notification handling. The agent dynamically loads tools from MCP servers, tracks inference operations with comprehensive telemetry, and supports both message-based interactions and asynchronous agent notifications.