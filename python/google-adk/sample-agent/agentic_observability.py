# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Runtime-identity S2S export using the agent's hosting connection."""

import asyncio
import logging
import os
import threading
import time
from collections.abc import Callable
from uuid import UUID

from microsoft_agents.hosting.core import AccessTokenProviderBase
from msal import ConfidentialClientApplication

from observability_token_service import (
    OBSERVABILITY_SCOPE,
    REFRESH_SKEW_SECONDS,
    ObservabilityTokenError,
    ObservabilityTokenResolver,
)

logger = logging.getLogger(__name__)
FAILURE_BACKOFF_SECONDS = 60


def runtime_identity(agent_id: str | None, tenant_id: str | None) -> tuple[str, str] | None:
    try:
        agent = UUID(agent_id)
        tenant = UUID(tenant_id)
    except (ValueError, TypeError, AttributeError):
        return None
    return (str(agent), str(tenant)) if agent.int and tenant.int else None


class AgenticObservabilityTokenResolver:
    """Prefetch on the event loop; serve validated tokens to exporter threads."""

    def __init__(self):
        self._get_connection: Callable[[], AccessTokenProviderBase] | None = None
        self._cache: dict[tuple[str, str], tuple[str, float]] = {}
        self._pending: dict[tuple[str, str], asyncio.Task[bool]] = {}
        self._failed_until: dict[tuple[str, str], float] = {}
        self._lock = threading.Lock()

    def configure(self, get_connection: Callable[[], AccessTokenProviderBase]) -> None:
        self._get_connection = get_connection

    def __call__(self, agent_id: str, tenant_id: str) -> str | None:
        key = runtime_identity(agent_id, tenant_id)
        with self._lock:
            cached = self._cache.get(key) if key else None
            # Refresh happens on the event loop; queued spans can use an unexpired token.
            if cached and time.time() < cached[1]:
                return cached[0]
        logger.warning("Agent 365 export has no valid cached app-only token for this runtime identity.")
        return None

    async def prepare(self, agent_id: str, tenant_id: str) -> bool:
        key = runtime_identity(agent_id, tenant_id)
        if key is None:
            logger.warning("Skipping Agent 365 export: a valid runtime agent and tenant identity is required.")
            return False
        with self._lock:
            cached = self._cache.get(key)
            if cached and time.time() < cached[1] - REFRESH_SKEW_SECONDS:
                return True
            if cached and time.time() >= cached[1]:
                self._cache.pop(key, None)
            if time.monotonic() < self._failed_until.get(key, 0):
                return False
        task = self._pending.get(key)
        if task is None:
            task = asyncio.create_task(self._refresh(key))
            self._pending[key] = task
        return await asyncio.shield(task)

    async def _refresh(self, key: tuple[str, str]) -> bool:
        agent_id, tenant_id = key
        try:
            token, expires_at = await asyncio.wait_for(self._acquire(agent_id, tenant_id), timeout=30)
            with self._lock:
                self._cache[key] = (token, expires_at)
                self._failed_until.pop(key, None)
            return True
        except (ObservabilityTokenError, TimeoutError):
            with self._lock:
                self._failed_until[key] = time.monotonic() + FAILURE_BACKOFF_SECONDS
            logger.warning(
                "Agent 365 app-only token acquisition or claim validation failed; "
                "export is unavailable for this identity and will retry after backoff. "
                "Check the hosting credential, agent registration and OBS authorization."
            )
            return False
        finally:
            self._pending.pop(key, None)

    async def _acquire(self, agent_id: str, tenant_id: str) -> tuple[str, float]:
        try:
            if self._get_connection is None:
                raise ObservabilityTokenError("Observability hosting connection is not initialized.")
            connection = self._get_connection()
            assertion = await connection.get_agentic_application_token(tenant_id, agent_id)
            if not isinstance(assertion, str) or not assertion.strip():
                raise ObservabilityTokenError("No agentic application assertion was acquired.")

            def exchange():
                client = ConfidentialClientApplication(
                    client_id=agent_id,
                    authority=f"https://login.microsoftonline.com/{tenant_id}",
                    client_credential={"client_assertion": assertion},
                    timeout=30,
                )
                return client.acquire_token_for_client(scopes=[OBSERVABILITY_SCOPE])

            requested_at = time.time()
            result = await asyncio.to_thread(exchange)
            if (
                not isinstance(result, dict)
                or result.get("error")
                or not isinstance(result.get("access_token"), str)
                or not result["access_token"].strip()
                or str(result.get("token_type", "")).lower() != "bearer"
            ):
                raise ObservabilityTokenError("No usable Observability token was acquired.")
            return ObservabilityTokenResolver.validate_app_token(
                result, requested_at, tenant_id, agent_id
            )
        except Exception:
            # SDK/MSAL errors can contain assertions, response bodies or credentials.
            raise ObservabilityTokenError("Agentic Observability token acquisition failed.") from None


def create_observability_token_resolver() -> AgenticObservabilityTokenResolver | None:
    enabled = os.getenv("ENABLE_A365_OBSERVABILITY_EXPORTER", "false").strip().lower()
    return AgenticObservabilityTokenResolver() if enabled in {"true", "1", "yes", "on"} else None
