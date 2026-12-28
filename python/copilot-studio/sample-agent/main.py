# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""
Copilot Studio Sample Agent – Server Entry Point

Hosts :class:`MyAgent` using the Microsoft 365 Agents SDK (aiohttp adapter)
with Agent 365 Observability, Notification handling, and JWT authentication.
"""

# It is important to load environment variables before importing other modules.
import asyncio
import logging
import os
from contextlib import contextmanager
from os import environ

from aiohttp.web import Application, Request, Response, json_response, run_app
from aiohttp.web_middlewares import middleware as web_middleware
from dotenv import load_dotenv

load_dotenv()

from microsoft.opentelemetry import use_microsoft_opentelemetry
from microsoft.opentelemetry.a365.core import (
    AgentDetails,
    BaggageBuilder,
    InvokeAgentScope,
    InvokeAgentScopeDetails,
    OutputScope,
)
from microsoft.opentelemetry.a365.core import Request as TelemetryRequest
from microsoft.opentelemetry.a365.core.models.caller_details import CallerDetails
from microsoft.opentelemetry.a365.core.models.response import (
    Response as TelemetryResponse,
)
from microsoft.opentelemetry.a365.core.models.user_details import UserDetails
from microsoft_agents.activity import (
    Activity,
    load_configuration_from_env,
)
from microsoft_agents.authentication.msal import MsalConnectionManager
from microsoft_agents.hosting.aiohttp import (
    CloudAdapter,
    jwt_authorization_middleware,
    start_agent_process,
)
from microsoft_agents.hosting.core import (
    AgentApplication,
    AgentAuthConfiguration,
    AuthenticationConstants,
    Authorization,
    ClaimsIdentity,
    MemoryStorage,
    TurnContext,
    TurnState,
)
from microsoft_agents_a365.notifications import EmailResponse
from microsoft_agents_a365.notifications.agent_notification import (
    AgentNotification,
    AgentNotificationActivity,
    ChannelId,
    NotificationTypes,
)

from agent import MyAgent
from observability import (
    AppTokenResolver,
    activity_attributes,
    conversation_id,
    runtime_identity,
)

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)

ms_agents_logger = logging.getLogger("microsoft_agents")
ms_agents_logger.setLevel(logging.INFO)

# Observability / exporter — DEBUG to see export HTTP responses
logging.getLogger("microsoft_agents_a365.observability").setLevel(logging.DEBUG)
logging.getLogger("microsoft.opentelemetry").setLevel(logging.DEBUG)

logger = logging.getLogger(__name__)

agents_sdk_config = load_configuration_from_env(environ)

# ---------------------------------------------------------------------------
# App-only telemetry tokens; workload authentication remains agentic-user.
# ---------------------------------------------------------------------------
# A365 Observability — best-effort instrumentation (verify against official sample)
OBS_TOKENS = AppTokenResolver()


# ---------------------------------------------------------------------------
# Agent host
# ---------------------------------------------------------------------------


class CopilotStudioAgentHost:
    """Hosts the Copilot Studio sample agent."""

    # -- init ---------------------------------------------------------------

    def __init__(self) -> None:
        # Auth handler name — defaults to empty (no auth handler)
        # Set AUTH_HANDLER_NAME=AGENTIC for production agentic auth
        self.auth_handler_name: str | None = os.getenv("AUTH_HANDLER_NAME", "") or None
        if self.auth_handler_name:
            logger.info("Using auth handler: %s", self.auth_handler_name)
        else:
            logger.info("No auth handler configured (AUTH_HANDLER_NAME not set)")

        self.agent_instance: MyAgent | None = None

        self.storage = MemoryStorage()
        self.connection_manager = MsalConnectionManager(**agents_sdk_config)
        self.adapter = CloudAdapter(connection_manager=self.connection_manager)
        self.authorization = Authorization(
            self.storage, self.connection_manager, **agents_sdk_config
        )
        self.agent_app: AgentApplication[TurnState] = AgentApplication[TurnState](
            storage=self.storage,
            adapter=self.adapter,
            authorization=self.authorization,
            **agents_sdk_config,
        )
        self.agent_notification = AgentNotification(self.agent_app)
        self._setup_handlers()
        logger.info("Notification handlers registered successfully")

    # -- observability token ------------------------------------------------

    async def _setup_observability_token(
        self, context: TurnContext, tenant_id: str, agent_id: str
    ) -> None:
        """Prefetch an app-only token without changing workload authentication."""
        if environ.get("ENABLE_OBSERVABILITY", "true").lower() != "true":
            return
        try:
            await OBS_TOKENS.prefetch(self.connection_manager, tenant_id, agent_id)
        except Exception as exc:
            logger.exception(
                "App-only observability token unavailable (%s)", type(exc).__name__
            )

    async def _validate_agent_and_setup_context(self, context: TurnContext):
        """Validate agent availability and set up observability context."""
        tenant_id, agent_id = runtime_identity(context)

        if not self.agent_instance:
            logger.error("Agent not available")
            await context.send_activity("Sorry, the agent is not available.")
            return None

        await self._setup_observability_token(context, tenant_id, agent_id)
        return tenant_id, agent_id

    # A365 Observability — best-effort instrumentation (verify against official sample)
    @contextmanager
    def _invocation(self, context, tenant_id, agent_id):
        if (
            not tenant_id
            or not agent_id
            or environ.get("ENABLE_OBSERVABILITY", "true").lower() != "true"
        ):
            yield None
            return
        activity = context.activity
        recipient = activity.recipient
        caller_id = getattr(activity.from_property, "aad_object_id", None)
        user = UserDetails(user_id=caller_id) if caller_id else None
        run_id = conversation_id(context)
        channel = str(activity.channel_id or "unknown")
        blueprint_id = environ.get(
            "CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTID", ""
        )
        details = AgentDetails(
            agent_id=agent_id,
            tenant_id=tenant_id,
            agent_name="Copilot Studio Sample Agent",
            agent_blueprint_id=blueprint_id or None,
            agentic_user_id=getattr(recipient, "agentic_user_id", None),
        )
        request = TelemetryRequest(content=activity.text or "", conversation_id=run_id)
        baggage = (
            BaggageBuilder()
            .tenant_id(tenant_id)
            .agent_id(agent_id)
            .agent_name(details.agent_name)
            .conversation_id(run_id)
            .session_id(run_id)
            .channel_name(channel)
        )
        if blueprint_id:
            baggage.agent_blueprint_id(blueprint_id)
        if caller_id:
            baggage.user_id(caller_id)
        if details.agentic_user_id:
            baggage.agentic_user_id(details.agentic_user_id)
        with (
            baggage.build(),
            InvokeAgentScope.start(
                request,
                InvokeAgentScopeDetails(),
                details,
                CallerDetails(user_details=user) if user else None,
            ) as scope,
        ):
            scope.record_attributes(activity_attributes(context))
            scope.record_input_messages([activity.text or ""])
            yield (scope, request, details, user)

    async def _send_output(self, context, response, invocation):
        if invocation is None:
            await context.send_activity(response)
            return
        scope, request, details, user = invocation
        scope.record_output_messages([response])
        with OutputScope.start(
            request, TelemetryResponse(messages=[response]), details, user
        ) as output_scope:
            output_scope.record_attributes(activity_attributes(context))
            await context.send_activity(response)

    # -- handler registration -----------------------------------------------

    def _setup_handlers(self) -> None:
        handler_config = (
            {"auth_handlers": [self.auth_handler_name]}
            if self.auth_handler_name
            else {}
        )

        # --- Installation Update (hire / remove) ---
        @self.agent_app.activity("installationUpdate")
        async def on_installation_update(context: TurnContext, _: TurnState) -> None:
            action = context.activity.action
            from_prop = context.activity.from_property
            logger.info(
                "InstallationUpdate — Action: '%s', DisplayName: '%s', UserId: '%s'",
                action or "(none)",
                getattr(from_prop, "name", "(unknown)") if from_prop else "(unknown)",
                getattr(from_prop, "id", "(unknown)") if from_prop else "(unknown)",
            )
            if action == "add":
                await context.send_activity(
                    "Thank you for hiring me! Looking forward to assisting you "
                    "in your professional journey!"
                )
            elif action == "remove":
                await context.send_activity(
                    "Thank you for your time, I enjoyed working with you."
                )

        # --- Direct messages ---
        @self.agent_app.activity("message", **handler_config)
        async def on_message(context: TurnContext, _: TurnState) -> None:
            try:
                result = await self._validate_agent_and_setup_context(context)
                if result is None:
                    return
                tenant_id, agent_id = result

                with self._invocation(context, tenant_id, agent_id) as invocation:
                    user_message = context.activity.text or ""
                    if not user_message.strip():
                        await context.send_activity(
                            "Please send me a message and I'll forward it to Copilot Studio!"
                        )
                        return

                    # Multiple messages pattern: immediate ack
                    await context.send_activity("Got it — working on it…")
                    await context.send_activity(Activity(type="typing"))

                    # Typing indicator loop — refreshes the "..." animation
                    # every ~4 s (it times out after ~5 s). Only visible in
                    # 1:1 and small group chats.
                    async def _typing_loop() -> None:
                        try:
                            while True:
                                await asyncio.sleep(4)
                                await context.send_activity(Activity(type="typing"))
                        except asyncio.CancelledError:
                            pass  # Expected on cancel.

                    typing_task = asyncio.create_task(_typing_loop())
                    try:
                        response = await self.agent_instance.process_user_message(
                            user_message,
                            self.agent_app.auth,
                            self.auth_handler_name,
                            context,
                        )
                        await self._send_output(context, response, invocation)
                    finally:
                        typing_task.cancel()
                        try:
                            await typing_task
                        except asyncio.CancelledError:
                            pass

            except Exception as exc:
                logger.exception("Error handling message")
                await context.send_activity(f"Sorry, I encountered an error: {exc}")

        # --- Agent notifications (email, Teams, etc.) ---
        @self.agent_notification.on_agent_notification(
            channel_id=ChannelId(channel="agents", sub_channel="*"),
            **handler_config,
        )
        async def on_notification(
            context: TurnContext,
            state: TurnState,
            notification_activity: AgentNotificationActivity,
        ) -> None:
            if (
                notification_activity.notification_type
                == NotificationTypes.EMAIL_NOTIFICATION
                and environ.get("ENABLE_EMAIL_RESPONSES", "true").lower() != "true"
            ):
                logger.info("Email notification skipped: email responses disabled")
                return
            try:
                result = await self._validate_agent_and_setup_context(context)
                if result is None:
                    return
                tenant_id, agent_id = result

                with BaggageBuilder().tenant_id(tenant_id).agent_id(agent_id).build():
                    logger.info(
                        "Notification: %s", notification_activity.notification_type
                    )

                    response = (
                        await self.agent_instance.handle_agent_notification_activity(
                            notification_activity,
                            self.agent_app.auth,
                            self.auth_handler_name,
                            context,
                        )
                    )

                    if (
                        notification_activity.notification_type
                        == NotificationTypes.EMAIL_NOTIFICATION
                    ):
                        response_activity = (
                            EmailResponse.create_email_response_activity(response)
                        )
                        await context.send_activity(response_activity)
                        return

                    await context.send_activity(response)

            except Exception as exc:
                logger.exception("Notification error")
                await context.send_activity(
                    f"Sorry, I encountered an error processing the notification: {exc}"
                )

    # -- agent lifecycle ----------------------------------------------------

    async def initialize_agent(self) -> None:
        if self.agent_instance is None:
            logger.info("Initializing MyAgent...")
            self.agent_instance = MyAgent()
            await self.agent_instance.initialize()

    async def cleanup(self) -> None:
        if self.agent_instance:
            try:
                await self.agent_instance.cleanup()
            except Exception as exc:
                logger.error("Cleanup error: %s", exc)

    # -- auth config --------------------------------------------------------

    def create_auth_configuration(self) -> AgentAuthConfiguration | None:
        client_id = environ.get("CLIENT_ID")
        tenant_id = environ.get("TENANT_ID")
        client_secret = environ.get("CLIENT_SECRET")

        if client_id and tenant_id and client_secret:
            logger.info("Using Client Credentials authentication")
            return AgentAuthConfiguration(
                client_id=client_id,
                tenant_id=tenant_id,
                client_secret=client_secret,
                scopes=["5a807f24-c9de-44ee-a3a7-329e88a00ffc/.default"],
            )

        if (
            self.auth_handler_name
            or environ.get("ENVIRONMENT", "").lower() == "production"
        ):
            raise RuntimeError(
                "Authenticated hosting requires CLIENT_ID, TENANT_ID and CLIENT_SECRET"
            )

        if environ.get("BEARER_TOKEN"):
            logger.info("Anonymous dev mode")
        else:
            logger.warning("No auth env vars; running anonymous")
        return None

    # -- HTTP server --------------------------------------------------------

    def start_server(
        self, auth_configuration: AgentAuthConfiguration | None = None
    ) -> None:
        async def entry_point(req: Request) -> Response:
            return await start_agent_process(
                req, req.app["agent_app"], req.app["adapter"]
            )

        async def health(_req: Request) -> Response:
            return json_response(
                {
                    "status": "healthy",
                    "agent_type": "CopilotStudioAgent",
                    "agent_initialized": self.agent_instance is not None,
                    "timestamp": __import__("datetime").datetime.utcnow().isoformat(),
                }
            )

        middlewares: list = []
        if auth_configuration:

            @web_middleware
            async def jwt_with_health_bypass(request, handler):
                # Skip JWT for health endpoint so container orchestrators
                # (Azure Container Apps, Kubernetes, App Service) can probe.
                if request.path == "/api/health":
                    return await handler(request)
                return await jwt_authorization_middleware(request, handler)

            middlewares.append(jwt_with_health_bypass)

        @web_middleware
        async def anonymous_claims(request, handler):
            if not auth_configuration:
                request["claims_identity"] = ClaimsIdentity(
                    {
                        AuthenticationConstants.AUDIENCE_CLAIM: "anonymous",
                        AuthenticationConstants.APP_ID_CLAIM: "anonymous-app",
                    },
                    False,
                    "Anonymous",
                )
            return await handler(request)

        middlewares.append(anonymous_claims)

        app = Application(middlewares=middlewares)
        app.router.add_post("/api/messages", entry_point)
        app.router.add_get("/api/messages", lambda _: Response(status=200))
        app.router.add_get("/api/health", health)

        app["agent_configuration"] = auth_configuration
        app["agent_app"] = self.agent_app
        app["adapter"] = self.agent_app.adapter

        app.on_startup.append(lambda _app: self.initialize_agent())
        app.on_shutdown.append(lambda _app: self.cleanup())

        is_production = (
            environ.get("WEBSITE_SITE_NAME") is not None  # Azure App Service
            or environ.get("K_SERVICE") is not None  # GCP Cloud Run
            or environ.get("ENVIRONMENT", "").lower() == "production"
        )
        host = "0.0.0.0" if is_production else "localhost"

        port_str = environ.get("PORT")
        if port_str:
            try:
                port = int(port_str)
                logger.info("Using PORT from environment: %d", port)
            except ValueError:
                logger.warning("Invalid PORT value '%s', using default 3978", port_str)
                port = 3978
        else:
            port = 3978

        print("=" * 80)
        print("Copilot Studio Sample Agent (Python)")
        print("=" * 80)
        print(f"Auth: {'Enabled' if auth_configuration else 'Anonymous'}")
        print(f"Server: {host}:{port}")
        print(f"Endpoint: http://{host}:{port}/api/messages")
        print(f"Health:   http://{host}:{port}/api/health")
        print()

        try:
            run_app(app, host=host, port=port, handle_signals=True)
        except KeyboardInterrupt:
            print("\nServer stopped")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def main() -> None:
    # Configure observability from .env
    # ENABLE_OBSERVABILITY=true/false controls whether tracing is set up.
    if environ.get("ENABLE_OBSERVABILITY", "true").lower() == "true":
        # A365 Observability — best-effort instrumentation (verify against official sample)
        use_microsoft_opentelemetry(
            enable_a365=True,
            enable_azure_monitor=False,
            a365_enable_observability_exporter=True,
            a365_use_s2s_endpoint=True,
            a365_token_resolver=OBS_TOKENS.resolve,
        )
        logger.info("Observability configured with app-only S2S export")
    else:
        logger.info("Observability disabled (ENABLE_OBSERVABILITY=false)")

    host = CopilotStudioAgentHost()
    auth_config = host.create_auth_configuration()
    host.start_server(auth_config)


if __name__ == "__main__":
    main()
