# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""
MCP Tool Registration Service for Semantic Kernel.

Thin wrapper around the Agent365 SDK's McpToolServerConfigurationService that
discovers MCP servers, builds properly authenticated headers, and registers
them as Semantic Kernel plugins via the MCP connector.
"""

import json
import asyncio
import logging
import uuid
import os
from ipaddress import ip_address
from typing import Dict, List, Optional
from urllib.parse import urlsplit

from microsoft_agents.hosting.core import Authorization, TurnContext
from local_authentication_options import is_development

from microsoft_agents_a365.runtime.utility import Utility
from microsoft_agents_a365.tooling.models import ToolOptions
from microsoft_agents_a365.tooling.services.mcp_tool_server_configuration_service import (
    McpToolServerConfigurationService,
)
from microsoft_agents_a365.tooling.utils.constants import Constants
from microsoft_agents_a365.tooling.utils.utility import (
    get_mcp_platform_authentication_scope,
    resolve_token_scope_for_server,
)

MANUAL_RPC_TIMEOUT_SECONDS = 30.0


def _resolve_local_schema_refs(schema: dict) -> dict:
    """Inline local references before SK extracts separate parameter schemas."""
    def resolve(value, active_refs=()):
        if isinstance(value, list):
            return [resolve(item, active_refs) for item in value]
        if not isinstance(value, dict):
            return value
        if "$ref" in value:
            reference = value["$ref"]
            if not isinstance(reference, str) or not reference.startswith("#/"):
                raise ValueError("Manual MCP schemas require local JSON Pointer references")
            if reference in active_refs:
                raise ValueError("Recursive references are unsupported in manual MCP schemas")
            target = schema
            try:
                for part in reference[2:].split("/"):
                    key = part.replace("~1", "/").replace("~0", "~")
                    target = target[int(key)] if isinstance(target, list) else target[key]
            except (KeyError, IndexError, TypeError, ValueError) as error:
                raise ValueError("Unresolved local reference in manual MCP schema") from error
            resolved = resolve(target, (*active_refs, reference))
            siblings = resolve(
                {key: item for key, item in value.items() if key != "$ref"}, active_refs,
            )
            return {"allOf": [resolved, siblings]} if siblings else resolved
        result = {}
        for key, item in value.items():
            if key in ("$defs", "definitions"):
                continue
            if key in ("properties", "patternProperties", "dependentSchemas"):
                result[key] = {name: resolve(child, active_refs) for name, child in item.items()}
            elif key in ("const", "enum", "default", "examples"):
                result[key] = item
            else:
                result[key] = resolve(item, active_refs)
        return result

    return resolve(schema)


def _is_explicit_development() -> bool:
    return is_development()


class _DiscoveryConfigurationService(McpToolServerConfigurationService):
    def _is_development_scenario(self) -> bool:
        # The SDK defaults to Development; this hosted sample must fail closed.
        return _is_explicit_development()

    async def _attach_per_audience_tokens(self, servers, acquire):
        # Discovery and authentication are separate: the selected turn auth mode
        # below must win over the SDK's Development process-wide token acquirer.
        return servers


class McpToolRegistrationService:
    """
    Service for managing MCP tools and servers for Semantic Kernel agents.

    Delegates all discovery and configuration to the SDK's
    McpToolServerConfigurationService and exposes results so they can be
    registered as Semantic Kernel plugins.
    """

    _orchestrator_name: str = "SemanticKernel"

    def __init__(self, logger: Optional[logging.Logger] = None) -> None:
        self._logger = logger or logging.getLogger(self.__class__.__name__)
        self._config_service = _DiscoveryConfigurationService(logger=self._logger)
        self._server_configs: list = []
        self._mcp_plugins: list = []  # Track connected plugins for cleanup
        self._auth_token: Optional[str] = None
        self._headers: Dict[str, str] = {}
        self._server_headers: dict[str, dict[str, str]] = {}
        self._manual_sessions: list[tuple[str, dict[str, str]]] = []

    # ------------------------------------------------------------------
    # Discovery
    # ------------------------------------------------------------------

    async def discover_servers(
        self,
        auth: Authorization,
        auth_handler_name: str | None,
        context: TurnContext,
        auth_token: Optional[str] = None,
    ) -> None:
        """
        Discover MCP servers via the SDK and prepare authentication headers.

        Gateway responses (including an empty list) are authoritative outside
        explicit Development. A selected auth handler always exchanges each
        server's audience token; process-wide static tokens are Development-only.

        Args:
            auth: Authorization handler for token exchange.
            auth_handler_name: Name of the authorization handler.
            context: Turn context for the current operation.
            auth_token: Optional gateway token, or Development static token.
        """
        self._server_configs = []
        self._server_headers = {}
        is_development = _is_explicit_development()
        if not auth_handler_name and not is_development:
            raise ValueError("MCP servers require an authorization handler outside Development")

        # --- Authenticate ------------------------------------------------
        if auth_token is None or auth_token.strip() == "":
            if not auth_handler_name:
                raise ValueError(
                    "MCP token exchange requires an auth handler. For Playground, "
                    "set USE_AGENTIC_AUTH=false and provide BEARER_TOKEN."
                )
            scopes = get_mcp_platform_authentication_scope()
            self._logger.info("Exchanging token with scopes: %s", scopes)
            auth_result = await auth.exchange_token(context, scopes, auth_handler_name)
            if not auth_result or not auth_result.token:
                raise RuntimeError(
                    f"Auth handler '{auth_handler_name}' failed to provide a token."
                )
            auth_token = auth_result.token

        self._auth_token = auth_token

        # --- Discover servers via SDK ------------------------------------
        agentic_app_id = Utility.resolve_agent_identity(context, auth_token)
        options = ToolOptions(orchestrator_name=self._orchestrator_name)

        self._logger.info("Listing MCP tool servers for agent %s", agentic_app_id)
        try:
            server_configs = await self._config_service.list_tool_servers(
                agentic_app_id=agentic_app_id,
                auth_token=auth_token,
                options=options,
                authorization=auth,
                auth_handler_name=auth_handler_name,
                turn_context=context,
            )
        except Exception:
            if not is_development:
                raise
            self._logger.warning("Development SDK discovery failed; using local manifest")
            server_configs = self._config_service._load_servers_from_manifest()

        if not server_configs and is_development:
            self._logger.info("Falling back to ToolingManifest.json for server discovery")
            server_configs = self._config_service._load_servers_from_manifest()

        self._server_configs = server_configs
        self._logger.info("Loaded %d MCP server configurations", len(server_configs))

        # --- Build headers (same logic as the SDK extensions) ------------
        self._headers = {
            Constants.Headers.AUTHORIZATION: (
                f"{Constants.Headers.BEARER_PREFIX} {auth_token}"
            ),
            Constants.Headers.USER_AGENT: Utility.get_user_agent_header(
                self._orchestrator_name
            ),
        }
        for config in server_configs:
            name = config.mcp_server_name or config.mcp_server_unique_name
            headers = dict(getattr(config, "headers", None) or {})
            if auth_handler_name:
                result = await auth.exchange_token(
                    context, [resolve_token_scope_for_server(config)], auth_handler_name,
                )
                if not result or not result.token:
                    raise RuntimeError(f"No audience-specific token for MCP server '{name}'")
                headers = {key: value for key, value in headers.items() if key.lower() != "authorization"}
                headers["Authorization"] = f"Bearer {result.token}"
            else:
                token = os.getenv(f"BEARER_TOKEN_{name.upper()}") or auth_token
                headers = {key: value for key, value in headers.items() if key.lower() != "authorization"}
                if token.lower().startswith("bearer "):
                    token = token[7:]
                headers["Authorization"] = f"Bearer {token}"
            if not any(key.lower() == "user-agent" for key in headers):
                headers[Constants.Headers.USER_AGENT] = self._headers[Constants.Headers.USER_AGENT]
            self._server_headers[name] = headers

    # ------------------------------------------------------------------
    # Semantic Kernel Registration
    # ------------------------------------------------------------------

    async def add_tools_to_kernel(self, kernel) -> int:
        """
        Register discovered MCP servers as Semantic Kernel plugins.

        Uses the Semantic Kernel MCP connector to register each MCP server
        as a plugin with auto-discovered tools.

        Args:
            kernel: The Semantic Kernel instance to register plugins with.

        Returns:
            Number of MCP servers registered.
        """
        if not self._server_configs:
            self._logger.info("No MCP servers to register with kernel")
            return 0

        registered = 0
        for config in self._server_configs:
            server_name = config.mcp_server_name or config.mcp_server_unique_name
            server_url = config.url

            headers = self._server_headers[server_name]
            self._validate_transport(server_url)
            try:
                # Use Semantic Kernel's MCP plugin loading
                # SK Python supports adding MCP servers as plugins
                plugin = self._create_plugin(
                    url=server_url,
                    headers=dict(headers),
                    name=server_name,
                )
                # Must connect before tools are available
                self._mcp_plugins.append(plugin)
                await plugin.connect()
                kernel_plugin = kernel.add_plugin(plugin, plugin_name=server_name)
                if not kernel_plugin.functions:
                    raise RuntimeError(f"MCP server '{server_name}' returned no tools")
                registered += 1
                self._logger.info(
                    "Registered MCP server '%s' at %s as SK plugin (%d tools loaded)",
                    server_name,
                    server_url,
                    len(kernel_plugin.functions),
                )
            except ImportError:
                self._logger.warning(
                    "MCPStreamableHttpPlugin not available in this semantic-kernel version. "
                    "Falling back to manual MCP tool registration for '%s'.",
                    server_name,
                )
                # Fallback: register tools manually via httpx MCP calls
                if await self._register_mcp_tools_manually(kernel, server_name, server_url, headers):
                    registered += 1
                else:
                    raise RuntimeError(f"MCP server '{server_name}' returned no tools")
            except Exception as e:
                self._logger.error(
                    "Failed to register MCP server '%s': %s", server_name, e
                )
                raise

        return registered

    @staticmethod
    def _create_plugin(**kwargs):
        McpToolRegistrationService._validate_transport(kwargs["url"])
        from semantic_kernel.connectors.mcp import MCPStreamableHttpPlugin

        class TurnPlugin(MCPStreamableHttpPlugin):
            # SK 1.47 only signals shutdown after tool loading. Cancellation before
            # then must cancel/join the owner task and unwind its stack in that task.
            async def _inner_connect(self, ready_event):
                try:
                    await super()._inner_connect(ready_event)
                finally:
                    await self._exit_stack.aclose()

            async def connect(self):
                try:
                    await super().connect()
                except asyncio.CancelledError:
                    task = self._current_task
                    if task is not None:
                        task.cancel()
                        results = await asyncio.gather(task, return_exceptions=True)
                        if isinstance(results[0], Exception):
                            logging.getLogger(__name__).warning(
                                "MCP connection cleanup failed during cancellation: %s",
                                type(results[0]).__name__,
                            )
                    self._current_task = None
                    self.session = None
                    raise

        return TurnPlugin(**kwargs)

    @staticmethod
    def _validate_transport(server_url: str) -> None:
        parsed = urlsplit(server_url)
        hostname = parsed.hostname
        if not hostname or parsed.username is not None or parsed.password is not None:
            raise ValueError("MCP endpoint must be an absolute URL without embedded credentials")
        if parsed.scheme == "https":
            return
        is_loopback = hostname.lower() == "localhost"
        try:
            is_loopback = is_loopback or ip_address(hostname).is_loopback
        except ValueError:
            pass
        if parsed.scheme != "http" or not is_loopback:
            raise ValueError("Remote MCP endpoints require HTTPS before sending credentials")

    async def _register_mcp_tools_manually(
        self, kernel, server_name: str, server_url: str, headers: dict[str, str]
    ) -> bool:
        """
        Fallback: manually discover and register MCP tools as kernel functions.

        Uses the MCP JSON-RPC protocol to list tools and creates kernel functions
        for each discovered tool.

        Args:
            kernel: The Semantic Kernel instance.
            server_name: Name of the MCP server.
            server_url: URL of the MCP server.
        """
        import httpx
        from semantic_kernel.functions import KernelFunction, KernelPlugin

        self._validate_transport(server_url)
        headers = dict(headers)
        headers["Accept"] = "application/json, text/event-stream"
        session_id = None

        def remember_session(response):
            nonlocal session_id
            received_id = response.headers.get("mcp-session-id")
            if received_id and session_id is None:
                session_id = received_id
                session_headers = dict(headers)
                session_headers["mcp-session-id"] = session_id
                self._manual_sessions.append((server_url, session_headers))

        try:
            # Initialize MCP session
            async with httpx.AsyncClient(timeout=30.0) as client:
                # Send initialize request
                init_response, _ = await self._send_mcp_request(
                    client,
                    server_url,
                    "initialize",
                    {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": {
                                "name": "semantic-kernel-agent",
                                "version": "1.0.0",
                            },
                    },
                    headers,
                    on_response=remember_session,
                )
                remember_session(init_response)

                headers_with_session = dict(headers)
                if session_id:
                    headers_with_session["mcp-session-id"] = session_id

                # Send initialized notification
                async with asyncio.timeout(MANUAL_RPC_TIMEOUT_SECONDS):
                    notification_response = await client.post(
                        server_url,
                        json={
                            "jsonrpc": "2.0",
                            "method": "notifications/initialized",
                        },
                        headers=headers_with_session,
                    )
                    notification_response.raise_for_status()

                tools = []
                params = {}
                seen_cursors = set()
                while True:
                    _, tools_data = await self._send_mcp_request(
                        client, server_url, "tools/list", params, headers_with_session,
                    )
                    result = tools_data["result"]
                    tools.extend(result.get("tools", []))
                    cursor = result.get("nextCursor")
                    if cursor is None:
                        break
                    if not isinstance(cursor, str) or cursor in seen_cursors:
                        raise RuntimeError(f"MCP tools/list returned an invalid or repeated cursor for '{server_name}'")
                    seen_cursors.add(cursor)
                    params = {"cursor": cursor}

                self._logger.info(
                    "Discovered %d tools from MCP server '%s'", len(tools), server_name
                )

                # Create kernel functions for each tool
                functions = []
                for tool in tools:
                    tool_name = tool.get("name", "unknown")
                    tool_description = tool.get("description", "")
                    input_schema = tool.get("inputSchema", {})

                    # Create a closure-based kernel function for each MCP tool
                    fn = self._create_mcp_tool_function(
                        server_name=server_name,
                        server_url=server_url,
                        session_id=session_id,
                        tool_name=tool_name,
                        tool_description=tool_description,
                        input_schema=input_schema,
                        headers=headers,
                    )
                    functions.append(fn)

                if functions:
                    plugin = KernelPlugin(name=server_name, functions=functions)
                    kernel.add_plugin(plugin)
                    self._logger.info(
                        "Registered %d tools from '%s' as kernel plugin",
                        len(functions),
                        server_name,
                    )
                    return True

                self._logger.warning("MCP server '%s' returned no tools", server_name)
                return False

        except Exception as e:
            self._logger.error(
                "Failed to discover tools from MCP server '%s': %s", server_name, e
            )
            raise

    @staticmethod
    async def _send_mcp_request(client, server_url, method, params, headers, *, on_response=None):
        McpToolRegistrationService._validate_transport(server_url)
        request_id = str(uuid.uuid4())
        headers = {key: value for key, value in headers.items() if key.lower() != "accept"}
        headers["Accept"] = "application/json, text/event-stream"
        async with asyncio.timeout(MANUAL_RPC_TIMEOUT_SECONDS), client.stream(
            "POST", server_url,
            json={
                "jsonrpc": "2.0",
                "id": request_id,
                "method": method,
                "params": params,
            },
            headers=headers,
        ) as response:
            if on_response:
                on_response(response)
            response.raise_for_status()
            if response.headers.get("content-type", "").split(";", 1)[0].strip().lower() == "text/event-stream":
                payload = None
                data_lines = []
                async for line in McpToolRegistrationService._iter_sse_lines(response):
                    if not line:
                        if data_lines:
                            event = json.loads("\n".join(data_lines))
                            if isinstance(event, dict) and event.get("id") == request_id:
                                payload = event
                                break
                            data_lines = []
                    elif line.startswith("data:"):
                        value = line[5:]
                        data_lines.append(value[1:] if value.startswith(" ") else value)
            else:
                await response.aread()
                payload = response.json()
        if not isinstance(payload, dict) or payload.get("id") != request_id:
            raise RuntimeError(f"MCP {method} returned an invalid response ID")
        if "error" in payload:
            error = payload["error"]
            raise RuntimeError(f"MCP {method} failed: {error}")
        if not isinstance(payload.get("result"), dict):
            raise RuntimeError(f"MCP {method} returned no result object")
        return response, payload

    @staticmethod
    async def _iter_sse_lines(response):
        # httpx.aiter_lines()/str.splitlines() also split U+2028/U+2029,
        # which are valid JSON string content, not SSE line delimiters.
        characters = []
        skip_lf = False
        async for chunk in response.aiter_text():
            for character in chunk:
                if skip_lf:
                    skip_lf = False
                    if character == "\n":
                        continue
                if character in "\r\n":
                    line = "".join(characters)
                    characters.clear()
                    skip_lf = character == "\r"
                    yield line
                else:
                    characters.append(character)
        if characters:
            yield "".join(characters)
        yield ""

    def _create_mcp_tool_function(
        self,
        server_name: str,
        server_url: str,
        session_id: Optional[str],
        tool_name: str,
        tool_description: str,
        input_schema: dict,
        headers: dict[str, str],
    ) -> "KernelFunction":
        """
        Create a KernelFunction that calls an MCP tool via JSON-RPC.

        Args:
            server_name: Name of the MCP server.
            server_url: URL of the MCP server.
            session_id: MCP session ID from initialization.
            tool_name: Name of the tool.
            tool_description: Description of the tool.
            input_schema: JSON schema for tool input.

        Returns:
            A KernelFunction wrapping the MCP tool call.
        """
        from semantic_kernel.functions import KernelFunctionFromMethod, KernelParameterMetadata, kernel_function

        input_schema = _resolve_local_schema_refs(input_schema)
        headers = dict(headers)
        if session_id:
            headers["mcp-session-id"] = session_id

        @kernel_function(name=tool_name, description=tool_description)
        async def mcp_tool_call(**kwargs) -> str:
            """Execute an MCP tool via JSON-RPC."""
            import httpx

            # Filter out SK internal kwargs
            arguments = {
                name: kwargs[name]
                for name in input_schema.get("properties", {})
                if name in kwargs
            }
            missing = set(input_schema.get("required", [])) - arguments.keys()
            if missing:
                raise ValueError(f"Missing MCP tool parameters: {', '.join(sorted(missing))}")

            try:
                async with httpx.AsyncClient(timeout=60.0) as client:
                    _, result = await self._send_mcp_request(
                        client,
                        server_url,
                        "tools/call",
                        {
                                "name": tool_name,
                                "arguments": arguments,
                        },
                        headers,
                    )
                    tool_result = result.get("result", {})
                    if tool_result.get("isError"):
                        raise RuntimeError(f"MCP tool '{tool_name}' reported failure")

                    # Extract content from MCP response
                    content_list = tool_result.get("content", [])
                    text_parts = []
                    for item in content_list:
                        if item.get("type") == "text":
                            text_parts.append(item.get("text", ""))

                    return "\n".join(text_parts) if text_parts else json.dumps(tool_result)

            except Exception as e:
                self._logger.error("Error calling MCP tool '%s': %s", tool_name, e)
                raise

        return KernelFunctionFromMethod(
            method=mcp_tool_call,
            plugin_name=server_name,
            parameters=[
                KernelParameterMetadata(
                    name=name, description=schema.get("description"),
                    is_required=name in input_schema.get("required", []),
                    schema_data=schema,
                )
                for name, schema in input_schema.get("properties", {}).items()
            ],
        )

    # ------------------------------------------------------------------
    # Accessors
    # ------------------------------------------------------------------

    def get_server_names(self) -> List[str]:
        """Get list of discovered MCP server names."""
        return [
            c.mcp_server_name or c.mcp_server_unique_name
            for c in self._server_configs
        ]

    def get_server_count(self) -> int:
        """Get number of discovered MCP servers."""
        return len(self._server_configs)

    # ------------------------------------------------------------------
    # Cleanup
    # ------------------------------------------------------------------

    async def cleanup(self) -> None:
        """Clean up all MCP server connections."""
        for plugin in self._mcp_plugins:
            try:
                await plugin.close()
            except Exception as e:
                self._logger.warning("Error closing MCP plugin: %s", e)
        self._mcp_plugins = []
        sessions = getattr(self, "_manual_sessions", [])
        self._manual_sessions = []
        if sessions:
            import httpx

            async with httpx.AsyncClient(timeout=10.0) as client:
                for server_url, headers in sessions:
                    try:
                        self._validate_transport(server_url)
                        response = await client.delete(server_url, headers=headers)
                        response.raise_for_status()
                    except Exception as e:
                        self._logger.warning("Error terminating MCP session: %s", e)
        self._server_configs = []
        self._auth_token = None
        self._headers = {}
        self._server_headers = {}
        self._logger.info("MCP tool registration service cleaned up")
