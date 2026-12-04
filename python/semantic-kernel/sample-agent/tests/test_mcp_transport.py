# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

import asyncio
import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import httpx
from mcp import types
from semantic_kernel import Kernel
from semantic_kernel.functions import KernelArguments

from mcp_tool_registration_service import McpToolRegistrationService


URL = "https://example.invalid/mcp"
HEADERS = {"Authorization": "Bearer synthetic"}
ENVIRONMENTS = (
    "PYTHON_ENVIRONMENT", "ENVIRONMENT", "ASPNETCORE_ENVIRONMENT", "DOTNET_ENVIRONMENT",
)


class OpenStream(httpx.AsyncByteStream):
    def __init__(self, chunks):
        self.chunks = chunks
        self.closed = False
        self.waited_for_eof = False

    async def __aiter__(self):
        for chunk in self.chunks:
            yield chunk
        self.waited_for_eof = True
        await asyncio.Event().wait()

    async def aclose(self):
        self.closed = True


class HeartbeatStream(httpx.AsyncByteStream):
    def __init__(self):
        self.closed = False
        self.heartbeats = 0

    async def __aiter__(self):
        while True:
            self.heartbeats += 1
            yield b": keepalive\n\n"
            await asyncio.sleep(0.001)

    async def aclose(self):
        self.closed = True


class McpTransportTests(unittest.IsolatedAsyncioTestCase):
    async def test_complete_rpc_deadline_expires_despite_continuous_sse_heartbeats(self):
        for method in ("initialize", "tools/list", "tools/call"):
            with self.subTest(method=method):
                stream = HeartbeatStream()

                def respond(request):
                    return httpx.Response(
                        200, headers={"content-type": "text/event-stream"}, stream=stream,
                    )

                with patch("mcp_tool_registration_service.MANUAL_RPC_TIMEOUT_SECONDS", 0.2):
                    async with httpx.AsyncClient(
                        transport=httpx.MockTransport(respond), timeout=0.02,
                    ) as client:
                        async with asyncio.timeout(2):
                            with self.assertRaises(TimeoutError):
                                await McpToolRegistrationService._send_mcp_request(
                                    client, URL, method, {}, HEADERS,
                                )
                self.assertGreater(stream.heartbeats, 1)
                self.assertTrue(stream.closed)

    async def test_manual_setup_deadline_unwinds_response_and_turn_session_cleanup(self):
        from agent import SemanticKernelAgent

        client_type = httpx.AsyncClient
        for stalled_method in ("initialize", "notifications/initialized", "tools/list"):
            with self.subTest(stalled_method=stalled_method):
                stream = HeartbeatStream()
                deletes = []
                service = McpToolRegistrationService()
                service._server_configs = [SimpleNamespace(mcp_server_name="mail", url=URL)]
                service._server_headers = {"mail": HEADERS}
                service.discover_servers = AsyncMock()
                service._create_plugin = Mock(side_effect=ImportError("synthetic missing connector"))

                def respond(request):
                    if request.method == "DELETE":
                        deletes.append(request.headers["mcp-session-id"])
                        return httpx.Response(204)
                    rpc = json.loads(request.content)
                    if rpc["method"] == stalled_method:
                        return httpx.Response(
                            200, headers={
                                "content-type": "text/event-stream",
                                "mcp-session-id": "synthetic-session",
                            }, stream=stream,
                        )
                    if rpc["method"] == "notifications/initialized":
                        return httpx.Response(202)
                    return httpx.Response(
                        200, headers={"mcp-session-id": "synthetic-session"},
                        json={"id": rpc["id"], "result": {}},
                    )

                agent = SemanticKernelAgent.__new__(SemanticKernelAgent)
                with patch.dict(os.environ, {
                    "ENVIRONMENT": "Production", "USE_AGENTIC_AUTH": "true",
                    "SKIP_TOOLING_ON_ERRORS": "false",
                }), patch(
                    "mcp_tool_registration_service.MANUAL_RPC_TIMEOUT_SECONDS", 0.2,
                ), patch("agent.McpToolRegistrationService", return_value=service), patch(
                    "httpx.AsyncClient", side_effect=lambda **kw: client_type(
                        transport=httpx.MockTransport(respond), **kw,
                    ),
                ):
                    async with asyncio.timeout(2):
                        with self.assertRaises(TimeoutError):
                            await agent.setup_mcp_tools(None, "AGENTIC", None, Kernel())
                self.assertGreater(stream.heartbeats, 1)
                self.assertTrue(stream.closed)
                self.assertEqual(deletes, ["synthetic-session"])
                self.assertEqual(service._manual_sessions, [])

    async def test_native_connector_registers_real_kernel_plugin_and_invokes_tool(self):
        session = SimpleNamespace(
            _request_id=1,
            list_tools=AsyncMock(return_value=types.ListToolsResult(tools=[
                types.Tool(
                    name="echo", description="Echo input",
                    inputSchema={
                        "type": "object", "properties": {"text": {"type": "string"}},
                        "required": ["text"],
                    },
                ),
            ])),
            call_tool=AsyncMock(return_value=types.CallToolResult(content=[
                types.TextContent(type="text", text="synthetic result"),
            ])),
        )
        service = McpToolRegistrationService()
        service._server_configs = [SimpleNamespace(mcp_server_name="mail", url=URL)]
        service._server_headers = {"mail": HEADERS}
        plugin = service._create_plugin(
            name="mail", url=URL, session=session, load_prompts=False,
        )
        self.assertFalse(hasattr(plugin, "functions"))
        kernel = Kernel()
        with patch.object(service, "_create_plugin", return_value=plugin):
            try:
                self.assertEqual(await service.add_tools_to_kernel(kernel), 1)
                self.assertIn("echo", kernel.plugins["mail"].functions)
                result = await kernel.invoke(
                    plugin_name="mail", function_name="echo",
                    arguments=KernelArguments(text="hello"),
                )
                self.assertIn("synthetic result", str(result))
                self.assertEqual(session.call_tool.await_args.args[0], "echo")
                self.assertEqual(session.call_tool.await_args.kwargs["arguments"], {"text": "hello"})
                owner = plugin._current_task
            finally:
                await service.cleanup()
        self.assertTrue(owner.done())
        self.assertIsNone(plugin.session)

    async def test_native_connector_empty_tool_list_is_not_reported_as_registered(self):
        service = McpToolRegistrationService()
        service._server_configs = [SimpleNamespace(mcp_server_name="mail", url=URL)]
        service._server_headers = {"mail": HEADERS}
        plugin = service._create_plugin(
            name="mail", url=URL, load_prompts=False,
            session=SimpleNamespace(
                _request_id=1, list_tools=AsyncMock(return_value=types.ListToolsResult(tools=[])),
            ),
        )
        with patch.object(service, "_create_plugin", return_value=plugin):
            try:
                with self.assertRaisesRegex(RuntimeError, "returned no tools"):
                    await service.add_tools_to_kernel(Kernel())
                owner = plugin._current_task
            finally:
                await service.cleanup()
        self.assertTrue(owner.done())

    async def test_sse_returns_before_eof_and_preserves_unicode_and_split_crlf(self):
        streams = []
        expected = "first\u2028second\u2029third"

        def respond(request):
            rpc = json.loads(request.content)
            self.assertEqual(request.headers["accept"], "application/json, text/event-stream")
            body = json.dumps({
                "jsonrpc": "2.0", "id": rpc["id"],
                "result": {"content": [{"type": "text", "text": expected}]},
            }, ensure_ascii=False)
            # Include an unrelated notification and multiline data. CRLF is
            # deliberately split across chunks; U+2028/U+2029 must not be.
            body = body.replace('"result":', '\r\ndata: "result":', 1)
            stream = OpenStream([
                b": keepalive\r", b"\nevent: message\r\ndata: {\"method\":\"notification\"}\r\n\r\n",
                ("data: " + body + "\r").encode("utf-8"), b"\n\r", b"\n",
            ])
            streams.append(stream)
            return httpx.Response(200, headers={"content-type": "text/event-stream; charset=utf-8"}, stream=stream)

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            response, payload = await asyncio.wait_for(
                McpToolRegistrationService._send_mcp_request(
                    client, URL, "tools/call", {}, HEADERS,
                ), 2,
            )
        self.assertEqual(payload["result"]["content"][0]["text"], expected)
        self.assertTrue(response.is_closed)
        self.assertTrue(streams[0].closed)
        self.assertFalse(streams[0].waited_for_eof)

    async def test_json_success_and_protocol_http_errors(self):
        for scenario in ("success", "wrong_id", "rpc_error", "no_result", "http_error"):
            with self.subTest(scenario=scenario):
                def respond(request):
                    rpc = json.loads(request.content)
                    payload = {"jsonrpc": "2.0", "id": rpc["id"], "result": {"tools": []}}
                    if scenario == "wrong_id":
                        payload["id"] = "unrelated"
                    if scenario == "rpc_error":
                        payload["error"] = {"code": -32603, "message": "synthetic failure"}
                    if scenario == "no_result":
                        payload.pop("result")
                    return httpx.Response(403 if scenario == "http_error" else 200, json=payload)

                async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                    call = McpToolRegistrationService._send_mcp_request(
                        client, URL, "tools/list", {}, HEADERS,
                    )
                    if scenario == "success":
                        response, payload = await call
                        self.assertEqual(payload["result"], {"tools": []})
                        self.assertEqual(response.status_code, 200)
                    else:
                        with self.assertRaises(httpx.HTTPStatusError if scenario == "http_error" else RuntimeError):
                            await call

    async def test_sse_cr_only_delimiters_and_matching_error_close_stream(self):
        streams = []

        def respond(request):
            rpc = json.loads(request.content)
            stream = OpenStream([
                ('data: ' + json.dumps({
                    "id": rpc["id"], "error": {"code": -32603, "message": "synthetic RPC error"},
                }) + "\r\r").encode(),
            ])
            streams.append(stream)
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=stream)

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            with self.assertRaisesRegex(RuntimeError, "synthetic RPC error"):
                await asyncio.wait_for(McpToolRegistrationService._send_mcp_request(
                    client, URL, "tools/list", {}, HEADERS,
                ), 2)
        self.assertTrue(streams[0].closed)
        self.assertFalse(streams[0].waited_for_eof)

    async def test_manual_pagination_registers_every_tool_and_terminates_session(self):
        requests = []

        def respond(request):
            requests.append(request)
            if request.method == "DELETE":
                return httpx.Response(204)
            rpc = json.loads(request.content)
            if rpc["method"] == "notifications/initialized":
                return httpx.Response(202)
            result = {}
            headers = {}
            if rpc["method"] == "initialize":
                headers["mcp-session-id"] = "synthetic-session"
            elif rpc["method"] == "tools/list":
                self.assertEqual(request.headers["mcp-session-id"], "synthetic-session")
                second_page = rpc["params"].get("cursor") == "page-2"
                result = {"tools": [{
                    "name": "second" if second_page else "first",
                    "inputSchema": {"type": "object", "properties": {}},
                }]}
                if not second_page:
                    result["nextCursor"] = "page-2"
            return httpx.Response(200, headers=headers, json={"id": rpc["id"], "result": result})

        client_type = httpx.AsyncClient
        service, kernel = McpToolRegistrationService(), Kernel()
        with patch("httpx.AsyncClient", side_effect=lambda **kw: client_type(
            transport=httpx.MockTransport(respond), **kw,
        )):
            try:
                self.assertTrue(await service._register_mcp_tools_manually(kernel, "mail", URL, HEADERS))
                self.assertEqual(set(kernel.plugins["mail"].functions), {"first", "second"})
                self.assertEqual(len(service._manual_sessions), 1)
            finally:
                await service.cleanup()
            await service.cleanup()
        deletes = [r for r in requests if r.method == "DELETE"]
        self.assertEqual(len(deletes), 1)
        self.assertEqual(deletes[0].headers["mcp-session-id"], "synthetic-session")
        self.assertEqual(deletes[0].headers["authorization"], HEADERS["Authorization"])

    async def test_cleanup_continues_after_one_session_delete_fails(self):
        service = McpToolRegistrationService()
        service._manual_sessions = [
            (URL, {**HEADERS, "mcp-session-id": "first"}),
            (URL, {**HEADERS, "mcp-session-id": "second"}),
        ]
        terminated = []

        def respond(request):
            terminated.append(request.headers["mcp-session-id"])
            if terminated[-1] == "first":
                raise httpx.ConnectError("synthetic transport failure", request=request)
            return httpx.Response(204)

        client_type = httpx.AsyncClient
        with patch("httpx.AsyncClient", side_effect=lambda **kw: client_type(
            transport=httpx.MockTransport(respond), **kw,
        )):
            await service.cleanup()
        self.assertEqual(terminated, ["first", "second"])
        self.assertEqual(service._manual_sessions, [])

    async def test_failed_or_cancelled_initialize_still_tracks_session_for_cleanup(self):
        for scenario in ("invalid_payload", "cancelled", "notification_failure", "list_failure", "empty"):
            with self.subTest(scenario=scenario):
                requests, streams = [], []
                service = McpToolRegistrationService()

                def respond(request):
                    requests.append(request)
                    if request.method == "DELETE":
                        # Failed DELETE is best effort, and must not hide the
                        # original failure or prevent local state cleanup.
                        return httpx.Response(405)
                    rpc = json.loads(request.content)
                    if rpc["method"] == "notifications/initialized":
                        return httpx.Response(403 if scenario == "notification_failure" else 202)
                    if rpc["method"] == "initialize":
                        headers = {"mcp-session-id": "tracked-before-body"}
                        if scenario == "cancelled":
                            stream = OpenStream([])
                            streams.append(stream)
                            return httpx.Response(200, headers=headers, stream=stream)
                        return httpx.Response(200, headers=headers, json={
                            "id": "wrong" if scenario == "invalid_payload" else rpc["id"],
                            "result": {},
                        })
                    if scenario == "list_failure":
                        return httpx.Response(500)
                    return httpx.Response(200, json={"id": rpc["id"], "result": {"tools": []}})

                client_type = httpx.AsyncClient
                with patch("httpx.AsyncClient", side_effect=lambda **kw: client_type(
                    transport=httpx.MockTransport(respond), **kw,
                )):
                    try:
                        if scenario == "cancelled":
                            with self.assertRaises(TimeoutError):
                                await asyncio.wait_for(service._register_mcp_tools_manually(
                                    Kernel(), "mail", URL, HEADERS,
                                ), 0.1)
                        elif scenario == "empty":
                            self.assertFalse(await service._register_mcp_tools_manually(
                                Kernel(), "mail", URL, HEADERS,
                            ))
                        else:
                            with self.assertRaises((RuntimeError, httpx.HTTPStatusError)):
                                await service._register_mcp_tools_manually(Kernel(), "mail", URL, HEADERS)
                        self.assertEqual(len(service._manual_sessions), 1)
                    finally:
                        await service.cleanup()
                self.assertEqual(sum(r.method == "DELETE" for r in requests), 1)
                self.assertEqual(service._manual_sessions, [])
                if streams:
                    self.assertTrue(streams[0].closed)

    async def test_cursor_cycle_fails_instead_of_truncating_or_looping(self):
        for cursors in (["same", "same"], ["a", "b", "a"]):
            with self.subTest(cursors=cursors):
                service = McpToolRegistrationService()
                pages = iter(cursors)
                seen = []

                def respond(request):
                    if request.method == "DELETE":
                        return httpx.Response(204)
                    rpc = json.loads(request.content)
                    if rpc["method"] == "notifications/initialized":
                        return httpx.Response(204)
                    result = {}
                    headers = {"mcp-session-id": "cycle-session"}
                    if rpc["method"] == "tools/list":
                        seen.append(rpc["params"])
                        result = {"tools": [], "nextCursor": next(pages)}
                    return httpx.Response(200, headers=headers, json={"id": rpc["id"], "result": result})

                client_type = httpx.AsyncClient
                with patch("httpx.AsyncClient", side_effect=lambda **kw: client_type(
                    transport=httpx.MockTransport(respond), **kw,
                )):
                    try:
                        with self.assertRaisesRegex(RuntimeError, "repeated cursor"):
                            await service._register_mcp_tools_manually(Kernel(), "mail", URL, HEADERS)
                    finally:
                        await service.cleanup()
                self.assertEqual(len(seen), len(cursors))

    async def test_transport_guard_blocks_native_and_manual_remote_http_before_io(self):
        for url in (
            "http://example.invalid/mcp", "http://10.0.0.1/mcp",
            "http://localhost.example.invalid/mcp", "ftp://example.invalid/mcp",
            "https://user:password@example.invalid/mcp", "/relative",
        ):
            with self.subTest(url=url):
                service = McpToolRegistrationService()
                service._server_configs = [SimpleNamespace(mcp_server_name="mail", url=url)]
                service._server_headers = {"mail": HEADERS}
                with patch.object(service, "_create_plugin") as create, patch("httpx.AsyncClient") as client:
                    with self.assertRaises(ValueError):
                        await service.add_tools_to_kernel(Kernel())
                    create.assert_not_called()
                    with self.assertRaises(ValueError):
                        await service._register_mcp_tools_manually(Kernel(), "mail", url, HEADERS)
                    client.assert_not_called()
                with self.assertRaises(ValueError):
                    service._create_plugin(name="mail", url=url)
                client = SimpleNamespace(stream=Mock())
                with self.assertRaises(ValueError):
                    await service._send_mcp_request(client, url, "tools/call", {}, HEADERS)
                client.stream.assert_not_called()

    async def test_transport_guard_allows_https_and_loopback_http(self):
        for url in (URL, "http://localhost:3978/mcp", "http://127.0.0.1/mcp", "http://[::1]/mcp"):
            with self.subTest(url=url):
                def respond(request):
                    rpc = json.loads(request.content)
                    return httpx.Response(200, json={"id": rpc["id"], "result": {}})

                async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                    await McpToolRegistrationService._send_mcp_request(client, url, "tools/list", {}, HEADERS)


class McpDiscoveryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.environ = patch.dict(os.environ, {
            **dict.fromkeys(ENVIRONMENTS, ""), "BEARER_TOKEN": "process-static",
            "BEARER_TOKEN_MAIL": "process-mail",
        })
        self.environ.start()
        self.addCleanup(self.environ.stop)
        self.service = McpToolRegistrationService()
        self.config = SimpleNamespace(
            mcp_server_name="mail", audience="server-audience", scope="Tools.ListInvoke.All",
            headers={"authorization": "Bearer manifest-static", "Custom": "retained"},
        )
        self.auth = SimpleNamespace(exchange_token=AsyncMock(return_value=SimpleNamespace(token="turn-server")))
        self.context = object()
        self.identity = patch(
            "mcp_tool_registration_service.Utility.resolve_agent_identity", return_value="instance",
        )
        self.identity.start()
        self.addCleanup(self.identity.stop)

    async def test_unset_environment_uses_gateway_and_empty_is_authoritative(self):
        sdk = self.service._config_service
        with patch.object(sdk, "_load_servers_from_gateway", AsyncMock(return_value=[])) as gateway, patch.object(
            sdk, "_load_servers_from_manifest", return_value=[self.config],
        ) as manifest:
            await self.service.discover_servers(self.auth, "AGENTIC", self.context, "gateway-token")
        gateway.assert_awaited_once()
        manifest.assert_not_called()
        self.assertEqual(self.service.get_server_count(), 0)

    async def test_production_discovery_errors_propagate_without_manifest(self):
        sdk = self.service._config_service
        for failure in (RuntimeError("gateway unavailable"), PermissionError("gateway unauthorized")):
            with self.subTest(failure=failure), patch.object(
                sdk, "_load_servers_from_gateway", AsyncMock(side_effect=failure),
            ), patch.object(sdk, "_load_servers_from_manifest") as manifest:
                with self.assertRaises(type(failure)) as caught:
                    await self.service.discover_servers(self.auth, "AGENTIC", self.context, "gateway-token")
                self.assertIs(caught.exception, failure)
                manifest.assert_not_called()

    async def test_agentic_uses_turn_tokens_not_static_headers_in_every_environment(self):
        for environment in ("Production", "Development"):
            with self.subTest(environment=environment), patch.dict(os.environ, {"ENVIRONMENT": environment}):
                sdk = self.service._config_service
                self.auth.exchange_token.reset_mock()
                with patch.object(sdk, "_load_servers_from_gateway", AsyncMock(return_value=[self.config])) as gateway, patch.object(
                    sdk, "_load_servers_from_manifest", return_value=[self.config],
                ) as manifest:
                    await self.service.discover_servers(self.auth, "AGENTIC", self.context, "gateway-token")
                if environment == "Development":
                    manifest.assert_called_once()
                    gateway.assert_not_awaited()
                else:
                    gateway.assert_awaited_once()
                    manifest.assert_not_called()
                self.auth.exchange_token.assert_awaited_once_with(
                    self.context, ["server-audience/Tools.ListInvoke.All"], "AGENTIC",
                )
                headers = self.service._server_headers["mail"]
                self.assertEqual(headers["Authorization"], "Bearer turn-server")
                self.assertNotIn("authorization", headers)
                self.assertEqual(headers["Custom"], "retained")
                self.assertEqual(self.config.headers["authorization"], "Bearer manifest-static")

    async def test_agentic_platform_token_and_server_token_both_use_exchange(self):
        sdk = self.service._config_service
        self.auth.exchange_token.side_effect = [
            SimpleNamespace(token="turn-gateway"), SimpleNamespace(token="turn-server"),
        ]
        with patch.dict(os.environ, {"ENVIRONMENT": "Development"}), patch.object(
            sdk, "_load_servers_from_manifest", return_value=[self.config],
        ):
            await self.service.discover_servers(self.auth, "AGENTIC", self.context)
        self.assertEqual(self.auth.exchange_token.await_count, 2)
        self.assertEqual(self.service._auth_token, "turn-gateway")
        self.assertEqual(self.service._server_headers["mail"]["Authorization"], "Bearer turn-server")

    async def test_auth_failure_propagates_even_with_static_token_and_manifest(self):
        for environment in ("Production", "Development"):
            for failed_result in (None, SimpleNamespace(token=""), RuntimeError("exchange failed")):
                with self.subTest(environment=environment, failed_result=failed_result), patch.dict(
                    os.environ, {"ENVIRONMENT": environment},
                ):
                    self.auth.exchange_token.side_effect = failed_result if isinstance(failed_result, Exception) else None
                    self.auth.exchange_token.return_value = failed_result
                    sdk = self.service._config_service
                    with patch.object(sdk, "_load_servers_from_gateway", AsyncMock(return_value=[self.config])), patch.object(
                        sdk, "_load_servers_from_manifest", return_value=[self.config],
                    ):
                        with self.assertRaises(RuntimeError):
                            await self.service.discover_servers(self.auth, "AGENTIC", self.context, "gateway-token")

    async def test_static_mode_requires_explicit_development_and_ignores_manifest_auth(self):
        for key in ENVIRONMENTS:
            with self.subTest(environment_key=key), patch.dict(os.environ, {key: "Development"}), patch.object(
                self.service._config_service, "_load_servers_from_manifest", return_value=[self.config],
            ):
                if key == "ENVIRONMENT":
                    await self.service.discover_servers(None, None, self.context, "explicit-static")
                    self.assertEqual(self.service._server_headers["mail"]["Authorization"], "Bearer process-mail")
                else:
                    with self.assertRaisesRegex(ValueError, "outside Development"):
                        await self.service.discover_servers(None, None, self.context, "explicit-static")
        self.auth.exchange_token.assert_not_awaited()
        for environment in ("", "Production"):
            with patch.dict(os.environ, {"ENVIRONMENT": environment}):
                with self.assertRaisesRegex(ValueError, "outside Development"):
                    await self.service.discover_servers(None, None, self.context, "explicit-static")

    async def test_environment_is_authoritative_over_other_runtime_settings(self):
        sdk = self.service._config_service
        with patch.dict(os.environ, {
            "PYTHON_ENVIRONMENT": "Production", "ENVIRONMENT": "Development",
            "ASPNETCORE_ENVIRONMENT": "Production", "DOTNET_ENVIRONMENT": "Production",
        }), patch.object(sdk, "_load_servers_from_gateway", AsyncMock(return_value=[])) as gateway, patch.object(
            sdk, "_load_servers_from_manifest", return_value=[self.config],
        ) as manifest:
            await self.service.discover_servers(self.auth, "AGENTIC", self.context, "gateway-token")
        gateway.assert_not_awaited()
        manifest.assert_called_once()
        for result in ([], RuntimeError("production gateway denied")):
            with self.subTest(result=result), patch.dict(os.environ, {
                "ENVIRONMENT": "Production", "PYTHON_ENVIRONMENT": "Development",
                "ASPNETCORE_ENVIRONMENT": "Development", "DOTNET_ENVIRONMENT": "Development",
            }), patch.object(
                sdk, "_load_servers_from_gateway",
                AsyncMock(side_effect=result) if isinstance(result, Exception)
                else AsyncMock(return_value=result),
            ) as gateway, patch.object(sdk, "_load_servers_from_manifest") as manifest:
                if isinstance(result, Exception):
                    with self.assertRaisesRegex(RuntimeError, "production gateway denied"):
                        await self.service.discover_servers(self.auth, "AGENTIC", self.context, "gateway-token")
                else:
                    await self.service.discover_servers(self.auth, "AGENTIC", self.context, "gateway-token")
                    self.assertEqual(self.service.get_server_count(), 0)
                gateway.assert_awaited_once()
                manifest.assert_not_called()

    async def test_development_environment_is_trimmed_for_discovery(self):
        sdk = self.service._config_service
        with patch.dict(os.environ, {"ENVIRONMENT": "  Development \t"}), patch.object(
            sdk, "_load_servers_from_manifest", return_value=[self.config],
        ) as manifest, patch.object(sdk, "_load_servers_from_gateway", AsyncMock()) as gateway:
            await self.service.discover_servers(None, None, self.context, "explicit-static")
        manifest.assert_called_once()
        gateway.assert_not_awaited()

    async def test_manifest_fallback_is_permitted_only_in_explicit_development(self):
        sdk = self.service._config_service
        with patch.dict(os.environ, {"ENVIRONMENT": "Development"}), patch.object(
            sdk, "list_tool_servers", AsyncMock(side_effect=RuntimeError("discovery unavailable")),
        ), patch.object(sdk, "_load_servers_from_manifest", return_value=[self.config]) as manifest:
            await self.service.discover_servers(self.auth, "AGENTIC", self.context, "gateway-token")
        manifest.assert_called_once()
        self.assertEqual(self.service.get_server_names(), ["mail"])
        self.assertEqual(self.service._server_headers["mail"]["Authorization"], "Bearer turn-server")


if __name__ == "__main__":
    unittest.main()
