# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

import inspect
import io
import os
import unittest
from contextlib import redirect_stdout
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

os.environ["ENABLE_A365_OBSERVABILITY_EXPORTER"] = "false"
os.environ["MICROSOFT_OTEL_SDKSTATS_DISABLED"] = "true"
os.environ["APPLICATIONINSIGHTS_STATSBEAT_DISABLED_ALL"] = "true"

from aiohttp.test_utils import TestClient, TestServer
from agent_interface import AgentInterface
from host_agent_server import GenericAgentHost
from microsoft_agents.activity import Activity, ResourceResponse
from microsoft_agents.hosting.core import AgentAuthConfiguration, AuthTypes, ClaimsIdentity, TurnContext


SETTINGS = {
    "CLIENTID": "11111111-1111-4111-8111-111111111111",
    "TENANTID": "22222222-2222-4222-8222-222222222222",
    "CLIENTSECRET": "synthetic",
}


def identity(authenticated=False):
    if hasattr(ClaimsIdentity, "allow_anonymous"):
        return ClaimsIdentity(
            {"aud": SETTINGS["CLIENTID"]} if authenticated else {},
            authentication_type="JWT" if authenticated else "Anonymous",
            security_token="synthetic-verified-token" if authenticated else None,
        )
    return ClaimsIdentity(
        {"aud": SETTINGS["CLIENTID"]} if authenticated else {},
        authenticated, "JWT" if authenticated else "Anonymous",
    )


class SyntheticAgent(AgentInterface):
    async def initialize(self):
        pass

    async def cleanup(self):
        pass

    async def process_user_message(self, message, auth, context, auth_handler_name=None):
        return "synthetic reply"


class HostAuthTests(unittest.TestCase):
    def test_anonymous_requires_explicit_development_at_both_entry_points(self):
        host = GenericAgentHost.__new__(GenericAgentHost)
        host.auth_handler_name = None
        for environment in ("", "Production", "Staging"):
            with self.subTest(environment=environment), patch.dict(
                os.environ, {"ENVIRONMENT": environment}
            ):
                with self.assertRaisesRegex(ValueError, "ENVIRONMENT=Development"):
                    host.create_auth_configuration()
                with self.assertRaisesRegex(ValueError, "ENVIRONMENT=Development"):
                    host.start_server()
        with patch.dict(os.environ, {"ENVIRONMENT": "Development"}):
            self.assertIsNone(host.create_auth_configuration())

    def test_service_connection_is_reused_without_losing_sdk_auth_policy(self):
        for auth_type in ("ClientSecret", "certificate", "WorkloadIdentity"):
            with self.subTest(auth_type=auth_type):
                config = SimpleNamespace(
                    CLIENT_ID=SETTINGS["CLIENTID"], TENANT_ID=SETTINGS["TENANTID"],
                    CLIENT_SECRET="synthetic" if auth_type == "ClientSecret" else None,
                    AUTH_TYPE=auth_type, AUTHORITY="https://login.microsoftonline.us",
                    ISSUERS=["https://issuer.example.invalid"], VALIDATE_ISSUER=True,
                    CERT_PFX_FILE="synthetic.pfx", FEDERATED_TOKEN_FILE="synthetic.jwt",
                )
                host = GenericAgentHost.__new__(GenericAgentHost)
                host.auth_handler_name = "AGENTIC"
                host.connection_manager = SimpleNamespace(
                    get_default_connection_configuration=lambda: config
                )
                self.assertIs(host.create_auth_configuration(), config)

    def test_real_sdk_configuration_is_preserved(self):
        policy = {"AUTHORITY": "https://login.microsoftonline.us"}
        if "validate_issuer" in inspect.signature(AgentAuthConfiguration).parameters:
            policy.update(VALIDATE_ISSUER=True, ISSUERS=["https://issuer.example.invalid"])
        config = AgentAuthConfiguration(**SETTINGS, **policy)
        host = GenericAgentHost.__new__(GenericAgentHost)
        host.auth_handler_name = "AGENTIC"
        host.connection_manager = SimpleNamespace(
            get_default_connection_configuration=lambda: config
        )
        self.assertIs(host.create_auth_configuration(), config)
        self.assertEqual(config.AUTHORITY, "https://login.microsoftonline.us")
        if "VALIDATE_ISSUER" in policy:
            self.assertTrue(config.VALIDATE_ISSUER)
            self.assertEqual(config.ISSUERS, policy["ISSUERS"])

    def test_sdk_certificate_and_workload_configuration_need_no_client_secret(self):
        parameters = inspect.signature(AgentAuthConfiguration).parameters
        certificate = (
            {"cert_pfx_file": "synthetic.pfx"} if "cert_pfx_file" in parameters
            else {"cert_pem_file": "synthetic.pem", "cert_key_file": "synthetic.key"}
        )
        configurations = [AgentAuthConfiguration(
            client_id=SETTINGS["CLIENTID"], tenant_id=SETTINGS["TENANTID"],
            auth_type=AuthTypes.certificate, **certificate,
        )]
        if hasattr(AuthTypes, "workload_identity"):
            configurations.append(AgentAuthConfiguration(
                client_id=SETTINGS["CLIENTID"], tenant_id=SETTINGS["TENANTID"],
                auth_type=AuthTypes.workload_identity, federated_token_file="synthetic.jwt",
            ))
        host = GenericAgentHost.__new__(GenericAgentHost)
        host.auth_handler_name = "AGENTIC"
        for config in configurations:
            host.connection_manager = SimpleNamespace(
                get_default_connection_configuration=lambda: config
            )
            self.assertIs(host.create_auth_configuration(), config)

    def test_missing_authenticated_config_fails_before_start(self):
        host = GenericAgentHost.__new__(GenericAgentHost)
        host.auth_handler_name = "AGENTIC"
        with self.assertRaisesRegex(ValueError, "valid authentication"):
            host.start_server()
        host.connection_manager = SimpleNamespace(
            get_default_connection_configuration=lambda: None
        )
        with self.assertRaisesRegex(ValueError, "requires service connection"):
            host.create_auth_configuration()
        with patch.dict(os.environ, {"ENVIRONMENT": "Production"}):
            with self.assertRaisesRegex(ValueError, "ENVIRONMENT=Development"):
                host.start_server(SimpleNamespace(ANONYMOUS_ALLOWED=True))

    def test_selected_credential_requirements_are_enforced_at_both_entry_points(self):
        for auth_type, fields in (
            ("ClientSecret", {"CLIENT_SECRET": ""}),
            ("certificate", {"CERT_PFX_FILE": " "}),
            ("certificate", {"CERT_PEM_FILE": "synthetic.pem", "CERT_KEY_FILE": ""}),
            ("certificate", {"CERT_PEM_FILE": "", "CERT_KEY_FILE": "synthetic.key"}),
            ("WorkloadIdentity", {"FEDERATED_TOKEN_FILE": " "}),
            ("FederatedCredentials", {"FEDERATED_CLIENT_ID": None}),
        ):
            with self.subTest(auth_type=auth_type, fields=fields):
                config = SimpleNamespace(
                    CLIENT_ID=SETTINGS["CLIENTID"], TENANT_ID=SETTINGS["TENANTID"],
                    AUTH_TYPE=auth_type, **fields,
                )
                host = GenericAgentHost.__new__(GenericAgentHost)
                host.auth_handler_name = "AGENTIC"
                host.connection_manager = SimpleNamespace(
                    get_default_connection_configuration=lambda: config
                )
                with self.assertRaisesRegex(ValueError, "requires service connection"):
                    host.create_auth_configuration()
                with self.assertRaisesRegex(ValueError, "requires service connection"):
                    host.start_server(config)


class HostRoutingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.environment = patch.dict(os.environ, {
            "ENVIRONMENT": "Development", "AUTH_HANDLER_NAME": "", "PORT": "0",
        })
        self.environment.start()
        self.config = patch("host_agent_server.agents_sdk_config", {
            "CONNECTIONS": {"SERVICE_CONNECTION": {"SETTINGS": SETTINGS}},
        })
        self.config.start()
        with redirect_stdout(io.StringIO()):
            self.host = GenericAgentHost(SyntheticAgent)
        self.host.agent_instance = SyntheticAgent()
        self.host.agent_instance.process_user_message = AsyncMock(return_value="synthetic reply")
        self.host.agent_instance.handle_agent_notification_activity = AsyncMock(
            return_value="synthetic notification reply"
        )
        self.host.cleanup = AsyncMock()

    async def asyncTearDown(self):
        self.config.stop()
        self.environment.stop()

    def context(self, **overrides):
        payload = {
            "type": "message", "text": "hello", "channelId": "msteams",
            "conversation": {"id": "synthetic-conversation"},
            "recipient": {"id": "synthetic-agent"},
            "from": {"id": "synthetic-user"},
        }
        payload.update(overrides)
        context = TurnContext(
            self.host.adapter, Activity.model_validate(payload),
            identity(),
        )
        context.send_activity = AsyncMock()
        return context

    async def dispatch(self, context):
        await self.host.agent_app._on_activity(context, SimpleNamespace())

    async def test_email_entity_precedes_generic_message(self):
        context = self.context(entities=[{
            "type": "emailNotification", "id": "synthetic-email", "htmlBody": "hello",
        }])
        await self.dispatch(context)
        self.host.agent_instance.process_user_message.assert_not_awaited()
        self.host.agent_instance.handle_agent_notification_activity.assert_awaited_once()
        response = context.send_activity.await_args.args[0]
        self.assertTrue(any(entity.type == "emailResponse" for entity in response.entities))

    async def test_email_invoke_goes_through_adapter_and_returns_invoke_response(self):
        factory = self.host.adapter._channel_service_client_factory
        connector = SimpleNamespace(
            close=AsyncMock(),
            conversations=SimpleNamespace(
                send_to_conversation=AsyncMock(return_value=ResourceResponse(id="synthetic-reply")),
            ),
        )
        token_client = SimpleNamespace(close=AsyncMock())
        payload = {
            "type": "invoke", "name": "agent/notification", "channelId": "agents",
            "serviceUrl": "https://example.invalid",
            "conversation": {"id": "synthetic-conversation"},
            "from": {"id": "synthetic-user"}, "recipient": {"id": "synthetic-agent"},
            "entities": [{"type": "emailNotification", "id": "synthetic-email", "htmlBody": "hello"}],
        }
        with patch.object(factory, "create_connector_client", AsyncMock(return_value=connector)), patch.object(
            factory, "create_user_token_client", AsyncMock(return_value=token_client),
        ):
            async def dispatch(context):
                await self.dispatch(context)

            response = await self.host.adapter.process_activity(
                identity(), Activity.model_validate(payload), dispatch,
            )
        self.assertEqual(response.status, 200)
        self.host.agent_instance.handle_agent_notification_activity.assert_awaited_once()
        self.host.agent_instance.process_user_message.assert_not_awaited()
        sent = connector.conversations.send_to_conversation.await_args.args[1]
        self.assertTrue(any(entity.type == "emailResponse" for entity in sent.entities))

    async def test_invoke_notification_failures_return_status_without_diagnostic_reply(self):
        for malformed in (False, True):
            with self.subTest(malformed=malformed):
                notification = self.context(
                    type="invoke", name="agent/notification", channelId="agents",
                    entities=[{"type": "emailNotification", "htmlBody": {"bad": "value"}}]
                    if malformed else [{"type": "emailNotification", "htmlBody": "hello"}],
                )
                self.host.agent_instance.handle_agent_notification_activity.side_effect = RuntimeError(
                    "synthetic private diagnostics"
                )
                await self.dispatch(notification)
                self.assertEqual(notification.send_activity.await_count, 1)
                activity = notification.send_activity.await_args.args[0]
                self.assertEqual(activity.type, "invokeResponse")
                self.assertEqual(activity.value["status"], 400 if malformed else 500)
                self.assertNotIn("diagnostics", str(activity.value))

    async def test_plain_messages_and_whitespace_help(self):
        await self.dispatch(self.context())
        self.host.agent_instance.process_user_message.assert_awaited_once()
        self.host.agent_instance.process_user_message.reset_mock()
        context = self.context(text="  /help \n")
        await self.dispatch(context)
        self.assertIn("Welcome", context.send_activity.await_args.args[0])
        self.host.agent_instance.process_user_message.assert_not_awaited()

    async def test_provider_errors_never_become_mail_or_diagnostic_replies(self):
        self.host.agent_instance.handle_agent_notification_activity.side_effect = RuntimeError(
            "synthetic provider diagnostics"
        )
        notification = self.context(entities=[{"type": "emailNotification"}])
        await self.dispatch(notification)
        notification.send_activity.assert_not_awaited()
        self.host.agent_instance.process_user_message.side_effect = RuntimeError(
            "synthetic provider diagnostics"
        )
        message = self.context()
        await self.dispatch(message)
        self.assertIn("Please try again", message.send_activity.await_args.args[0])
        self.assertNotIn("provider diagnostics", message.send_activity.await_args.args[0])

    async def test_unrelated_channel_activities_are_not_notifications(self):
        for channel in ("msteams", "agents"):
            for activity_type, name in (
                ("typing", "synthetic"), ("event", "continueConversation"),
                ("invoke", "unrelated/invoke"),
            ):
                await self.dispatch(self.context(
                    type=activity_type, name=name, channelId=channel,
                ))
        self.host.agent_instance.handle_agent_notification_activity.assert_not_awaited()
        self.host.agent_instance.process_user_message.assert_not_awaited()

    async def test_recognized_comment_and_lifecycle_notifications(self):
        for context in (
            self.context(entities=[{"type": "wpxComment"}]),
            self.context(type="event", name="agentLifecycle", channelId="agents"),
        ):
            await self.dispatch(context)
        self.assertEqual(
            self.host.agent_instance.handle_agent_notification_activity.await_count, 2
        )
        self.host.agent_instance.process_user_message.assert_not_awaited()

    async def test_unsupported_channel_and_unknown_entity_fall_through(self):
        for overrides in (
            {"channelId": "emulator", "entities": [{"type": "emailNotification"}]},
            {"entities": [{"type": "unknownNotification"}]},
        ):
            await self.dispatch(self.context(**overrides))
        self.assertEqual(self.host.agent_instance.process_user_message.await_count, 2)
        self.host.agent_instance.handle_agent_notification_activity.assert_not_awaited()

    async def test_malformed_recognized_notifications_are_dropped_not_chat(self):
        for channel in ("agents", "msteams"):
            for entity in (
                {"type": "emailNotification", "htmlBody": {"bad": "value"}},
                {"type": "wpxComment", "commentId": {"bad": "value"}},
            ):
                for other_entities in ([], [{"type": "emailNotification", "htmlBody": "valid"}]):
                    with self.subTest(channel=channel, entity=entity):
                        context = self.context(
                            channelId=channel, entities=[entity, *other_entities],
                        )
                        with self.assertLogs("host_agent_server", level="WARNING") as logs:
                            await self.dispatch(context)
                        self.assertIn("Dropping malformed notification", logs.output[0])
                        context.send_activity.assert_not_awaited()
        self.host.agent_instance.process_user_message.assert_not_awaited()
        self.host.agent_instance.handle_agent_notification_activity.assert_not_awaited()

    async def test_prefetch_requires_sdk_authenticated_identity_not_payload(self):
        context = self.context(recipient={
            "id": "synthetic-agent", "agenticAppId": SETTINGS["CLIENTID"],
            "tenantId": SETTINGS["TENANTID"],
        })
        details = SimpleNamespace(tenant_id=SETTINGS["TENANTID"], agent_id=SETTINGS["CLIENTID"])
        with patch("host_agent_server.EXPORT_ENABLED", True), patch(
            "host_agent_server.extract_turn_context_details", return_value=details
        ), patch("host_agent_server.OBS_TOKENS.prefetch", new_callable=AsyncMock) as prefetch:
            await self.host._validate_agent_and_setup_context(context)
            prefetch.assert_not_awaited()
            context._identity = identity(True)
            await self.host._validate_agent_and_setup_context(context)
            prefetch.assert_awaited_once_with(
                self.host.connection_manager, SETTINGS["TENANTID"], SETTINGS["CLIENTID"]
            )

    async def test_playground_post_uses_real_adapter_with_empty_anonymous_claims(self):
        factory = self.host.adapter._channel_service_client_factory
        connector = SimpleNamespace(close=AsyncMock())
        token_client = SimpleNamespace(close=AsyncMock())
        original = self.host.adapter.process_activity
        identities = []

        async def capture(identity, activity, callback):
            identities.append(identity)
            return await original(identity, activity, callback)

        with patch.object(factory, "create_connector_client", AsyncMock(return_value=connector)), patch.object(
            factory, "create_user_token_client", AsyncMock(return_value=token_client)
        ), patch.object(self.host.adapter, "process_activity", side_effect=capture), patch(
            "host_agent_server.run_app"
        ) as run, redirect_stdout(io.StringIO()):
            self.host.start_server()
            app = run.call_args.args[0]
            async with TestClient(TestServer(app)) as client:
                response = await client.post("/api/messages", json={
                    "type": "message", "text": " /help ", "channelId": "emulator",
                    "serviceUrl": "https://example.invalid",
                    "deliveryMode": "expectReplies",
                    "conversation": {"id": "synthetic-conversation"},
                    "from": {"id": "synthetic-user"}, "recipient": {"id": "synthetic-agent"},
                })
                self.assertEqual(response.status, 200, await response.text())
                body = await response.json()
                self.assertIn("Welcome", body["activities"][0]["text"])
        self.assertEqual(identities[0].claims, {})
        if hasattr(identities[0], "allow_anonymous"):
            self.assertTrue(identities[0].allow_anonymous)
            self.assertIsNone(identities[0].security_token)
        else:
            self.assertFalse(identities[0].is_authenticated)
        self.assertEqual(identities[0].authentication_type, "Anonymous")

    async def test_authenticated_message_endpoint_rejects_missing_bearer_token(self):
        self.host.auth_handler_name = "AGENTIC"
        with patch.dict(os.environ, {"ENVIRONMENT": "Production"}), patch(
            "host_agent_server.run_app"
        ) as run, redirect_stdout(io.StringIO()):
            self.host.start_server(self.host.create_auth_configuration())
            async with TestClient(TestServer(run.call_args.args[0])) as client:
                response = await client.post("/api/messages", json={
                    "type": "message", "text": "hello", "channelId": "emulator",
                    "conversation": {"id": "synthetic-conversation"},
                })
                self.assertEqual(response.status, 401, await response.text())
        self.host.agent_instance.process_user_message.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
