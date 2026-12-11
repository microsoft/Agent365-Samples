# Agent Code Walkthrough

Step-by-step walkthrough of the complete agent implementation in `python/openai/sample-agent`.

## Overview

| Component                    | Purpose                                           |
|------------------------------|---------------------------------------------------|
| **OpenAI Agents SDK**        | Core AI orchestration and conversation management |
| **Microsoft 365 Agents SDK** | Enterprise hosting and authentication integration |
| **MCP Servers**              | External tool access and integration              |
| **Microsoft Agent 365 SDK**  | Comprehensive tracing and monitoring              |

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
# OpenAI Agents SDK
from agents import Agent, OpenAIChatCompletionsModel, Runner
from agents.model_settings import ModelSettings

# Microsoft Agents SDK
from local_authentication_options import LocalAuthenticationOptions
from openai import AsyncOpenAI
from microsoft_agents.hosting.core import Authorization, TurnContext

# MCP Tooling
from microsoft_agents_a365.tooling.services.mcp_tool_server_configuration_service import (
    McpToolServerConfigurationService,
)
from microsoft_agents_a365.tooling.extensions.openai import mcp_tool_registration_service

# Observability
from microsoft.opentelemetry import use_microsoft_opentelemetry

from opentelemetry import trace
```

**What it does**: Brings in all the external libraries and tools the agent needs to work.

**Key Imports**:
- **OpenAI**: Tools to talk to AI models and manage conversations
- **Microsoft 365 Agents**: Enterprise security and hosting features
- **MCP Tooling**: Connects the agent to external tools and services
- **Observability**: Tracks what the agent is doing for monitoring and debugging

---

## Step 2: Agent Initialization

```python
def __init__(self, openai_api_key: str | None = None):
    self.openai_api_key = openai_api_key or os.getenv("OPENAI_API_KEY")
    if not self.openai_api_key and (
        not os.getenv("AZURE_OPENAI_API_KEY") or not os.getenv("AZURE_OPENAI_ENDPOINT")
    ):
        raise ValueError("OpenAI API key or azure credentials are required")

    # Initialize observability
    self._setup_observability()

    endpoint = os.getenv("AZURE_OPENAI_ENDPOINT")
    api_key = os.getenv("AZURE_OPENAI_API_KEY")

    if endpoint and api_key:
        self.openai_client = AsyncAzureOpenAI(
            azure_endpoint=endpoint,
            api_key=api_key,
            api_version="2025-01-01-preview",
        )
        # Use Azure deployment name for Azure OpenAI
        model_name = os.getenv("AZURE_OPENAI_DEPLOYMENT", "gpt-4o-mini")
    else:
        self.openai_client = AsyncOpenAI(api_key=self.openai_api_key)
        # Use model name for OpenAI
        model_name = os.getenv("OPENAI_MODEL", "gpt-4o-mini")

    self.model = OpenAIChatCompletionsModel(
        model=model_name, openai_client=self.openai_client
    )

    # Configure model settings (optional parameters)
    self.model_settings = ModelSettings(temperature=0.7)

    # Configure authentication for per-turn MCP registration.
    self.auth_options = LocalAuthenticationOptions.from_environment()

    # Create the agent
    self.agent = Agent(
        name="MCP Agent",
        model=self.model,
        model_settings=self.model_settings,
        instructions=self._get_instructions("unknown"),
    )
```

## Step 3: Observability Configuration

The distro sets up OpenAI Agents instrumentation automatically. The dedicated resolver is validated before best-effort instrumentation.

```python
def _setup_observability(self):
    """Configure the distro before creating OpenAI Agents clients."""
    self.token_resolver = create_observability_token_resolver()
    try:
        # Step 1: Configure Agent 365 Observability with service information
        use_microsoft_opentelemetry(
            enable_a365=True,
            a365_use_s2s_endpoint=True,
            a365_token_resolver=self.token_resolver,
            a365_exporter_disable_offline_storage=True,
            enable_console=self.token_resolver is None,
            resource=Resource.create({
                "service.name": os.getenv("OBSERVABILITY_SERVICE_NAME", "openai-sample-agent"),
                "service.namespace": os.getenv("OBSERVABILITY_SERVICE_NAMESPACE", "agent365-samples"),
            }),
        )

        logger.info("✅ Agent 365 Observability configured successfully")

    except Exception as e:
        logger.error(f"❌ Error setting up observability: {e}")
```

## Step 4: MCP Server Setup

Create a registration service for this turn. Run the returned agent before closing its connections; never reuse authenticated tools across callers.

```python
@asynccontextmanager
async def turn_agent(self, auth, auth_handler_name, context, display_name="unknown"):
    """Use the v3 registration result only within the turn that authorized it."""
    agent = self.agent.clone(instructions=self._get_instructions(display_name), mcp_servers=[])
    use_agentic_auth = os.getenv("USE_AGENTIC_AUTH", "false").lower() == "true"
    token = None if use_agentic_auth else self.auth_options.bearer_token
    if not (use_agentic_auth or token or auth_handler_name):
        yield agent
        return

    service = McpToolRegistrationService()
    try:
        try:
            agent = await service.add_tool_servers_to_agent(
                agent=agent, auth=auth, auth_handler_name=auth_handler_name,
                context=context, auth_token=token,
            )
        except Exception:
            if not self.should_skip_tooling_on_errors():
                raise
            logger.warning("MCP setup failed; using an agent without tools", exc_info=True)
        yield agent
    finally:
        await service.cleanup_all_servers()
```

## Step 5: Message Processing

```python
async def process_user_message(
    self, message: str, auth: Authorization, auth_handler_name: str, context: TurnContext
) -> str:
    """Process user message using the OpenAI Agents SDK"""
    # Log the user identity from activity.from_property — set by the A365 platform on every message.
    from_prop = context.activity.from_property
    logger.info(
        "Turn received from user — DisplayName: '%s', UserId: '%s', AadObjectId: '%s'",
        getattr(from_prop, "name", None) or "(unknown)",
        getattr(from_prop, "id", None) or "(unknown)",
        getattr(from_prop, "aad_object_id", None) or "(none)",
    )
    display_name = getattr(from_prop, "name", None) or "unknown"
    try:
        async with self.turn_agent(auth, auth_handler_name, context, display_name) as agent:
            result = await Runner.run(starting_agent=agent, input=message, context=context)

        # Extract the response from the result
        if result and hasattr(result, "final_output") and result.final_output:
            return str(result.final_output)
        else:
            return "I couldn't process your request at this time."

    except Exception as e:
        logger.error(f"Error processing message: {e}")
        return f"Sorry, I encountered an error: {str(e)}"
```

## Step 6: Cleanup and Resource Management

```python
async def cleanup(self):
        """Clean up resources"""
        try:
            # Cleanup runner
            if hasattr(self.runner, "cleanup"):
                await self.runner.cleanup()

            logger.info("✅ Cleanup completed")
        except Exception as e:
            logger.error(f"❌ Error during cleanup: {e}")
```

**What it does**: Properly shuts down the agent and cleans up connections when it's done working.

**What happens**: 
- Safely closes connections to external tools
- Makes sure no resources are left hanging around
- Logs any cleanup issues but doesn't crash if something goes wrong

**Why it's important**: Like turning off the lights and locking the door when you leave - keeps everything tidy and prevents problems!

---

## Step 7: Main Entry Point

```python
async def main():
    """Main function to run the OpenAI Agent with MCP servers"""
    try:
        # Create and initialize the agent
        agent = OpenAIAgentWithMCP()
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