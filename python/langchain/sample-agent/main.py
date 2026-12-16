# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

# Internal imports
import os

# Server imports
from aiohttp.web import Application, Request, Response, run_app
from aiohttp.web_middlewares import middleware as web_middleware

# Microsoft Agents SDK imports
from microsoft_agents.hosting.core import AgentApplication, ClaimsIdentity, AuthenticationConstants
from microsoft_agents.hosting.core.authorization import AgentAuthConfiguration
from microsoft_agents.hosting.aiohttp import start_agent_process, jwt_authorization_middleware

# Microsoft Agent 365 Observability Imports
# A365 Observability — best-effort instrumentation (verify against official sample)
from microsoft.opentelemetry import use_microsoft_opentelemetry
from token_cache import OBS_TOKENS

# Load environment variables from .env file
from dotenv import load_dotenv
load_dotenv()

# Logging — respect LOG_LEVEL from .env
import logging
log_level = getattr(logging, os.getenv("LOG_LEVEL", "INFO").upper(), logging.INFO)
logging.basicConfig(level=log_level, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

# SDK-specific loggers
ms_agents_logger = logging.getLogger("microsoft_agents")
ms_agents_logger.addHandler(logging.StreamHandler())
ms_agents_logger.setLevel(logging.INFO)

observability_logger = logging.getLogger("microsoft_agents_a365.observability")

logger = logging.getLogger(__name__)


def start_server(agent_app: AgentApplication):
    """Start the agent application server."""
    isProduction = (
        os.getenv("WEBSITE_SITE_NAME") is not None       # Azure App Service
        or os.getenv("K_SERVICE") is not None            # GCP Cloud Run
        or os.getenv("ENVIRONMENT", "").lower() == "production"  # Explicit flag
    )

    async def entry_point(req: Request) -> Response:
        return await start_agent_process(req, agent_app, agent_app.adapter)

    # Build auth configuration
    def _env(name: str) -> str | None:
        """Read an env var, returning None for empty strings and <<…>> placeholders."""
        v = os.getenv(name)
        if not v or v.startswith("<<"):
            return None
        return v

    agent_auth_config = None
    client_id = (
        _env("CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTID")
        or _env("CLIENT_ID")
    )
    tenant_id = (
        _env("CONNECTIONS__SERVICE_CONNECTION__SETTINGS__TENANTID")
        or _env("TENANT_ID")
    )
    client_secret = (
        _env("CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTSECRET")
        or _env("CLIENT_SECRET")
    )
    scopes = _env("CONNECTIONS__SERVICE_CONNECTION__SETTINGS__SCOPES") or "5a807f24-c9de-44ee-a3a7-329e88a00ffc/.default"
    if client_id and tenant_id and client_secret:
        try:
            agent_auth_config = AgentAuthConfiguration(
                client_id=client_id,
                tenant_id=tenant_id,
                client_secret=client_secret,
                scopes=[scopes],
            )
            logger.info("JWT auth configured (client_id=%s)", client_id)
        except Exception as e:
            logger.warning("Failed to build AgentAuthConfiguration, running anonymous: %s", e)
    else:
        logger.info("No auth credentials found — running in anonymous mode")

    # Configure middlewares
    # Anonymous claims — only applied when auth is NOT configured.
    @web_middleware
    async def anonymous_claims(request, handler):
        if not agent_auth_config:
            request['claims_identity'] = ClaimsIdentity(
                {
                    AuthenticationConstants.AUDIENCE_CLAIM: "anonymous",
                    AuthenticationConstants.APP_ID_CLAIM: "anonymous-app",
                },
                False,
                "Anonymous",
            )
        return await handler(request)

    # JWT auth — excludes health/readiness endpoints.
    @web_middleware
    async def auth_with_exclusions(request, handler):
        path = request.path.lower()
        if path in ["/", "/robots933456.txt", "/api/health"]:
            return await handler(request)
        return await jwt_authorization_middleware(request, handler)

    middlewares = []
    if agent_auth_config:
        middlewares.append(auth_with_exclusions)
        logger.info("JWT authorization middleware enabled")
    middlewares.append(anonymous_claims)

    # Health / readiness endpoints
    async def health_check(req: Request) -> Response:
        import json as _json
        from datetime import datetime, timezone
        body = _json.dumps({"status": "healthy", "timestamp": datetime.now(timezone.utc).isoformat()})
        return Response(text=body, status=200, content_type="application/json")

    # Configure App
    app = Application(middlewares=middlewares)
    app.router.add_get("/", health_check)
    app.router.add_get("/robots933456.txt", health_check)
    app.router.add_get("/api/health", health_check)
    app.router.add_post("/api/messages", entry_point)
    app["agent_configuration"] = agent_auth_config

    try:
        host = "0.0.0.0" if isProduction else "localhost"

        port_str = os.getenv("PORT")
        if port_str:
            try:
                port = int(port_str)
                logger.info("Using PORT from environment: %d", port)
            except ValueError:
                logger.warning("Invalid PORT value '%s', using default 3978", port_str)
                port = 3978
        else:
            port = 3978
            logger.info("PORT not set, using default: %d", port)

        logger.info("Listening on %s:%d/api/messages", host, port)
        run_app(app, host=host, port=port, handle_signals=True)
    except KeyboardInterrupt:
        logger.info("\nShutting down server gracefully...")


def main():
    """Main function to run the sample agent application."""
    if os.getenv("ENABLE_OBSERVABILITY", "true").lower() == "true":
        use_microsoft_opentelemetry(
            service_name=os.getenv("OBSERVABILITY_SERVICE_NAME", "LangChainSampleAgent"),
            service_namespace=os.getenv("OBSERVABILITY_SERVICE_NAMESPACE", "LangChainTesting"),
            enable_a365=True,
            a365_enable_observability_exporter=(
                os.getenv("ENABLE_A365_OBSERVABILITY_EXPORTER", "false").lower() == "true"
            ),
            a365_token_resolver=OBS_TOKENS.resolve,
            a365_use_s2s_endpoint=True,
            a365_exporter_disable_offline_storage=True,
            disable_logging=True,
            disable_metrics=True,
            # Existing callbacks provide model/tool spans; avoid duplicate instrumentation.
            instrumentation_options={
                "openai": {"enabled": False},
                "openai_v2": {"enabled": False},
                "openai_agents": {"enabled": False},
                "langchain": {"enabled": False},
            },
        )
        logger.info(
            "Observability configured (service=%s, a365_exporter=%s)",
            os.getenv("OBSERVABILITY_SERVICE_NAME", "LangChainSampleAgent"),
            os.getenv("ENABLE_A365_OBSERVABILITY_EXPORTER", "false"),
        )
    else:
        logger.info("Observability disabled (ENABLE_OBSERVABILITY=false)")

    from hosting import MyAgent
    from agent import LangChainAgent

    agent_application = MyAgent(LangChainAgent())
    start_server(agent_application)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        logger.info("\nShutting down gracefully...")
    except Exception as e:
        logger.error("Application error: %s", e)
        raise
