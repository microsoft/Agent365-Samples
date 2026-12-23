# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""App-only telemetry tokens acquired using the existing hosting connection."""

# A365 Observability — best-effort instrumentation (verify against official sample)
import asyncio
import base64
import json
import logging
import math
import threading
import time

import msal
from microsoft_agents.authentication.msal import MsalConnectionManager

logger = logging.getLogger(__name__)

OBSERVABILITY_RESOURCE = "9b975845-388f-4429-889e-eab1ef63949c"
OBSERVABILITY_SCOPE = f"api://{OBSERVABILITY_RESOURCE}/.default"


class AppTokenResolver:
    """Cache validated app-only tokens per tenant and runtime agent identity."""

    def __init__(self):
        self._tokens: dict[tuple[str, str], tuple[str, float]] = {}
        self._retry_after: dict[tuple[str, str], float] = {}
        self._lock = threading.Lock()

    def _cached(self, agent_id: str, tenant_id: str, skew: int) -> str | None:
        with self._lock:
            cached = self._tokens.get((tenant_id.lower(), agent_id.lower()))
        if cached and time.time() < cached[1] - skew:
            return cached[0]
        return None

    def resolve(self, agent_id: str, tenant_id: str) -> str | None:
        token = self._cached(agent_id, tenant_id, 60)
        if token is None:
            logger.debug("No unexpired app-only telemetry token is cached")
        return token

    async def prefetch(
        self, connection_manager: MsalConnectionManager, tenant_id: str, agent_id: str
    ) -> None:
        if not tenant_id or not agent_id:
            logger.debug("Skipping telemetry token acquisition without a runtime identity")
            return
        if self._cached(agent_id, tenant_id, 300):
            return
        key = (tenant_id.lower(), agent_id.lower())
        with self._lock:
            retry_after = self._retry_after.get(key, 0)
        if time.time() < retry_after:
            logger.debug("Telemetry token acquisition is in retry backoff")
            return
        try:
            connection = connection_manager.get_default_connection()
            assertion = await connection.get_agentic_application_token(tenant_id, agent_id)
            if not assertion:
                raise RuntimeError("The hosting connection returned no FMI assertion")
            result = await asyncio.to_thread(_acquire, tenant_id, agent_id, assertion)
            token = result.get("access_token")
            if not isinstance(token, str) or not token:
                raise RuntimeError("The app-only observability token request failed")
            payload = token.split(".")[1]
            claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
            if "scp" in claims:
                raise ValueError("A delegated token cannot be used for telemetry")
            client_id = str(claims.get("azp") or claims.get("appid") or "")
            if client_id.lower() != agent_id.lower():
                raise ValueError("Telemetry token does not match the runtime agent identity")
            if str(claims.get("tid", "")).lower() != tenant_id.lower():
                raise ValueError("Telemetry token does not match the runtime tenant")
            if claims.get("aud") not in {OBSERVABILITY_RESOURCE, f"api://{OBSERVABILITY_RESOURCE}"}:
                raise ValueError("Telemetry token has the wrong audience")
            expires_at = float(claims["exp"])
            if not math.isfinite(expires_at) or expires_at <= time.time() + 60:
                raise ValueError("Telemetry token is expired or expires too soon")
            with self._lock:
                self._tokens[key] = (token, expires_at)
                self._retry_after.pop(key, None)
        except Exception:
            with self._lock:
                self._retry_after[key] = time.time() + 60
            raise


def _acquire(tenant_id: str, agent_id: str, assertion: str) -> dict:
    app = msal.ConfidentialClientApplication(
        agent_id,
        client_credential={"client_assertion": assertion},
        authority=f"https://login.microsoftonline.com/{tenant_id}",
    )
    return app.acquire_token_for_client(scopes=[OBSERVABILITY_SCOPE])


OBS_TOKENS = AppTokenResolver()
