# Agent Code Walkthrough

Step-by-step walkthrough of the complete agent implementation in `sample_agent\agent.py`.

## Overview

| Component | Purpose |
|-----------|---------|
| **AgentFramework SDK** | Core AI orchestration and conversation management |
| **Microsoft 365 Agents SDK** | Enterprise hosting and authentication integration |
| **Agent Notifications** | Handle @mentions from Outlook, Word, and Excel |
| **MCP Servers** | External tool access and integration |
| **Microsoft Agent 365 Observability** | Comprehensive tracing and monitoring |

## File Structure and Organization

The code is organized into well-defined sections using XML tags for documentation automation and clear visual separators for developer readability.

Each section follows this pattern:

```python
# =============================================================================
# SECTION NAME
# =============================================================================
# <XmlTagName>
[actual code here]
# </XmlTagName>
```

---

## Step 1: Dependency Imports

```python
# AgentFramework SDK
from agent_framework.openai import OpenAIChatClient
from agent_framework import RawAgent
from azure.identity import AzureCliCredential

# Agent Interface
from agent_interface import AgentInterface

# Microsoft Agents SDK
from local_authentication_options import LocalAuthenticationOptions
from microsoft_agents.hosting.core import Authorization, TurnContext

# Notifications
from microsoft_agents_a365.notifications.agent_notification import NotificationTypes

# Observability Components
# Observability is initialized by the Microsoft OpenTelemetry distro in
# host_agent_server.py via use_microsoft_opentelemetry().
# See: https://github.com/microsoft/opentelemetry-distro-python

# MCP Tooling
from microsoft_agents_a365.tooling.extensions.agentframework.services.mcp_tool_registration_service import (
    McpToolRegistrationService,
)
```

**What it does**: Brings in all the external libraries and tools the agent needs to work.

**Key Imports**:
- **AgentFramework**: Tools to talk to AI models and manage conversations
- **Microsoft 365 Agents**: Enterprise security and hosting features
- **Notifications**: Handle @mentions from Outlook, Word, and Excel
- **MCP Tooling**: Connects the agent to external tools and services
- **Observability**: Tracks what the agent is doing for monitoring and debugging

---

## Step 2: Agent Initialization

```python
def __init__(self):
    """Initialize the AgentFramework agent."""
    self.logger = logging.getLogger(self.__class__.__name__)

    # Initialize authentication options
    self.auth_options = LocalAuthenticationOptions.from_environment()

    # Create Azure OpenAI chat client
    self._create_chat_client()
```

## Step 3: Chat Client Creation

```python
def _create_chat_client(self):
    """Create the Azure OpenAI chat client"""
    endpoint = os.getenv("AZURE_OPENAI_ENDPOINT")
    deployment = os.getenv("AZURE_OPENAI_DEPLOYMENT")
    api_version = os.getenv("AZURE_OPENAI_API_VERSION")
    api_key = os.getenv("AZURE_OPENAI_API_KEY")

    if not endpoint:
        raise ValueError("AZURE_OPENAI_ENDPOINT environment variable is required")
    if not deployment:
        raise ValueError("AZURE_OPENAI_DEPLOYMENT environment variable is required")
    if not api_version:
        raise ValueError(
            "AZURE_OPENAI_API_VERSION environment variable is required"
        )

    self.credential = None if api_key else AzureCliCredential()
    self.chat_client = OpenAIChatClient(
        azure_endpoint=endpoint,
        api_key=api_key,
        credential=self.credential,
        model=deployment,
        api_version=api_version,
    )
```

## Step 4: Agent Creation

Create the `RawAgent` for the current turn. Without MCP authorization, it uses the same Azure OpenAI client but has no tools. The registration example below shows both paths.

## Step 5: Observability Configuration

The host initializes the Microsoft OpenTelemetry distro before creating the agent:

```python
from microsoft.opentelemetry import use_microsoft_opentelemetry
from observability_token_service import create_observability_token_resolver

use_microsoft_opentelemetry(
    enable_a365=True,
    a365_exporter_disable_offline_storage=True,
    a365_use_s2s_endpoint=True,
    a365_token_resolver=create_observability_token_resolver(),
)
```

OBS uses `/observabilityService` for AI Teammate and OBO turns alike. The dedicated
resolver validates the four `AGENT365_OBS_*` settings in the README and acquires an
app-only token through the two-step FMI flow, using the actual agent instance client
ID (not the blueprint). Permissionless S2S export is conditional on eligible agent
registration for the exact agent instance, not merely Entra identity creation or
selecting the S2S endpoint. The resolver checks tenant/agent identity, accepts
absent/empty `roles` only with `idtyp=app` or with absent `idtyp` and `oid` equal to `sub`,
and also supports valid nonempty roles on legacy app tokens without `idtyp`. It rejects any `scp` claim and refreshes from real token expiry.
Failures never return stale/empty tokens or fall back to `/observability`.
MCP/Graph/OBO authentication and original caller/agent baggage remain unchanged;
workload permissions remain independent.

**What it does**: Turns on detailed logging and monitoring so you can see what your agent is doing.

**What happens**:
1. Sets up tracking with a service name (like giving your agent an ID badge)
2. Automatically records all AI conversations and tool usage
3. Helps you debug problems and understand performance

**Environment Variables**:
- `OBSERVABILITY_SERVICE_NAME`: What to call your agent in logs (default: "agentframework-agent")
- `OBSERVABILITY_SERVICE_NAMESPACE`: Which group it belongs to (default: "agent365-samples")
- `ENABLE_A365_OBSERVABILITY_EXPORTER`: Set to "false" for console output during development

**Why it's useful**: Like having a detailed diary of everything your agent does - great for troubleshooting!

---

## Step 6: MCP Server Setup

Create a registration service for this turn. Run the returned agent before closing its connections; never reuse authenticated tools across callers. If MCP setup fails, the turn fails, unless `ENVIRONMENT=Development` and `SKIP_TOOLING_ON_ERRORS=true`, in which case the turn continues without MCP tools (same as the OpenAI sample).

```python
@asynccontextmanager
async def turn_agent(self, auth, auth_handler_name, context, instructions):
    """Do not reuse an agent or authenticated MCP tools between turns."""
    use_agentic_auth = os.getenv("USE_AGENTIC_AUTH", "false").lower() == "true"
    token = None if use_agentic_auth else self.auth_options.bearer_token
    if not (use_agentic_auth or token or auth_handler_name):
        yield RawAgent(client=self.chat_client, instructions=instructions)
        return

    service = McpToolRegistrationService()
    try:
        try:
            agent = await service.add_tool_servers_to_agent(
                chat_client=self.chat_client,
                agent_instructions=instructions,
                initial_tools=[],
                auth=auth,
                auth_handler_name=auth_handler_name,
                turn_context=context,
                auth_token=token,
            )
        except Exception:
            if not self.should_skip_tooling_on_errors():
                raise
            logger.warning("MCP setup failed; using an agent without tools", exc_info=True)
            agent = RawAgent(client=self.chat_client, instructions=instructions)
        yield agent
    finally:
        await service.cleanup()
```

## Step 7: Message Processing

```python
async def process_user_message(
    self, message: str, auth: Authorization, auth_handler_name: Optional[str], context: TurnContext
) -> str:
    """Process user message using the AgentFramework SDK"""
    # Log the user identity from activity.from_property — set by the A365 platform on every message.
    from_prop = context.activity.from_property
    logger.info(
        "Turn received from user — DisplayName: '%s', UserId: '%s', AadObjectId: '%s'",
        getattr(from_prop, "name", None) or "(unknown)",
        getattr(from_prop, "id", None) or "(unknown)",
        getattr(from_prop, "aad_object_id", None) or "(none)",
    )

    try:
        # The prompt is personalized with this turn's user name
        async with self.turn_agent(auth, auth_handler_name, context, self._get_instructions(context)) as agent:
            result = await agent.run(message)
        return self._extract_result(result) or "I couldn't process your request at this time."
    except Exception as e:
        logger.error(f"Error processing message: {e}")
        return f"Sorry, I encountered an error: {str(e)}"
```

## Step 8: Notification Handling

Email, Word comments and generic notifications also use `turn_agent(...)` with `self._get_instructions(context)`, so the prompt names the sender. All model calls for a notification run on the agent authorized for that turn. See `handle_agent_notification_activity` in [`agent.py`](agent.py).

## Step 9: Cleanup

MCP registration and cleanup are paired in `turn_agent`'s `finally` block.

## Step 8: Cleanup and Resource Management

The host owns the agent lifetime; turn-specific MCP resources close after each request.

## Step 9: Main Entry Point

```python
async def main():
    """Main function to run the AgentFramework Agent with MCP servers"""
    try:
        # Create and initialize the agent
        agent = AgentFrameworkAgent()
        await agent.initialize()

    except Exception as e:
        logger.error(f"Failed to start agent: {e}")
        print(f"Error: {e}")

    finally:
        # Cleanup
        if "agent" in locals():
            await agent.cleanup()


if __name__ == "__main__":
    asyncio.run(main())
```

**What it does**: This is the starting point that runs when you execute the agent file directly - like the "main" button that starts everything.

**What happens**:
- Starts the agent
- Ensures cleanup happens even if something goes wrong
- Provides a way to test the agent by running the file directly

**Why it's useful**: Makes it easy to test your agent and ensures it always shuts down properly!
    result = await agent_context.run(message)
```

### 3. **Interface Segregation**
Clean separation of concerns through interfaces:
```python
class AgentInterface(ABC):
    # Define contract without implementation details

class AgentFrameworkInterface(AgentInterface):
    # Specific implementation for AgentFramework
```

### 4. **Configuration Pattern**
Centralized configuration with validation:
```python
config = {
    "endpoint": os.environ.get("AZURE_OPENAI_ENDPOINT"),
    "deployment": os.environ.get("AZURE_OPENAI_DEPLOYMENT_NAME"),
    # ... other config
}
```

## 🔍 Observability Implementation

### 1. **Structured Logging**
```python
self.logger.info("🚀 Starting AgentFramework Agent initialization...")
self.logger.error(f"❌ Missing required environment variables: {missing}")
```

### 2. **Telemetry Configuration**
```python
from microsoft.opentelemetry import use_microsoft_opentelemetry
from observability_token_service import create_observability_token_resolver

token_resolver = create_observability_token_resolver()
use_microsoft_opentelemetry(
    enable_a365=True,
    a365_use_s2s_endpoint=True,
    a365_token_resolver=token_resolver,
    a365_exporter_disable_offline_storage=True,
    enable_console=token_resolver is None,
)
```

### 3. **Error Context**
```python
except Exception as ex:
    self.logger.error(f"❌ Agent initialization failed: {type(ex).__name__}: {ex}")
    self.logger.debug("Full error details:", exc_info=True)
```

## 🚀 Extension Points

### 1. **Adding New Capabilities**
Extend the `AgentInterface` to add new methods:
```python
@abstractmethod
async def custom_capability(self, params: Dict[str, Any]) -> Any:
    pass
```

### 2. **Custom MCP Servers**
MCP servers aren't added in code. `turn_agent` connects the servers configured for the agent on every turn: in development, the ones listed in `ToolingManifest.json` in this folder (add servers with `a365 develop add-mcp-servers`), and in production, the ones configured for the agent in Agent 365. No code change is needed when you add a server.

### 3. **Additional Endpoints**
Add new HTTP endpoints in the server:
```python
self.app.router.add_post("/custom", self.custom_handler)
```

## 📊 Performance Considerations

### 1. **Async Operations**
- All I/O operations are asynchronous
- Connection pooling for HTTP clients
- Efficient resource management

### 2. **Memory Management**
- Proper cleanup in finally blocks
- Context managers for resource handling
- Garbage collection friendly patterns

### 3. **Error Recovery**
- Graceful degradation on failures
- Retry mechanisms where appropriate
- Comprehensive error logging

## 🔧 Debugging Guide

### 1. **Enable Debug Logging**
```bash
export LOG_LEVEL=DEBUG
python agent.py
```

### 2. **Trace Network Calls**
```bash
export CONSOLE_TRACE_OUTPUT=true
python agent.py
```

### 3. **Test Authentication**
```python
from local_authentication_options import validate_auth_environment
validate_auth_environment()
```

This architecture provides a solid foundation for building production-ready AI agents with AgentFramework while maintaining flexibility for customization and extension.