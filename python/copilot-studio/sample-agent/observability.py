# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

# A365 Observability — best-effort instrumentation (verify against official sample)
"""Cache app-only export tokens acquired using the existing hosting connection."""

import asyncio
import base64
import json
import os
import threading
import time

import msal


def runtime_identity(context):
    """Resolve a real runtime identity, never the hosting blueprint."""
    recipient = context.activity.recipient
    tenant_id = getattr(recipient, "tenant_id", None) or os.getenv(
        "AGENTIC_TENANT_ID", ""
    )
    agent_id = getattr(recipient, "agentic_app_id", None) or os.getenv(
        "AGENTIC_APP_ID", ""
    )
    blueprint_id = os.getenv("CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTID", "")
    if agent_id and agent_id.lower() == blueprint_id.lower():
        agent_id = ""
    return tenant_id, agent_id


def conversation_id(context):
    conversation = context.activity.conversation
    return getattr(conversation, "id", None) or context.activity.id or ""


def activity_attributes(context):
    activity = context.activity
    attributes = {
        "gen_ai.conversation.id": conversation_id(context),
        "microsoft.session.id": conversation_id(context),
        "microsoft.channel.name": str(activity.channel_id or "unknown"),
    }
    caller_id = getattr(activity.from_property, "aad_object_id", None)
    if caller_id:
        attributes["user.id"] = caller_id
    agent_user = getattr(activity.recipient, "agentic_user_id", None)
    if agent_user:
        attributes["microsoft.agent.user.id"] = agent_user
    return attributes


OBSERVABILITY_SCOPE = "api://9b975845-388f-4429-889e-eab1ef63949c/.default"
OBSERVABILITY_AUDIENCES = {
    "api://9b975845-388f-4429-889e-eab1ef63949c",
    "9b975845-388f-4429-889e-eab1ef63949c",
}


class AppTokenResolver:
    def __init__(self):
        self._tokens = {}
        self._failures = {}
        self._lock = threading.Lock()

    def _cached(self, agent_id, tenant_id, skew):
        if not agent_id or not tenant_id:
            return None
        with self._lock:
            cached = self._tokens.get((tenant_id.lower(), agent_id.lower()))
        if cached and time.time() < cached[1] - skew:
            return cached[0]
        return None

    def resolve(self, agent_id, tenant_id):
        return self._cached(agent_id, tenant_id, 60)

    async def prefetch(self, connection_manager, tenant_id, agent_id):
        if not agent_id or not tenant_id or self._cached(agent_id, tenant_id, 300):
            return
        key = (tenant_id.lower(), agent_id.lower())
        with self._lock:
            retry_after = self._failures.get(key, 0)
        if time.time() < retry_after:
            return
        try:
            connection = connection_manager.get_default_connection()
            assertion = await connection.get_agentic_application_token(
                tenant_id, agent_id
            )
            if not assertion:
                raise RuntimeError("Hosting connection returned no FMI assertion")
            result = await asyncio.to_thread(_acquire, tenant_id, agent_id, assertion)
            token = result.get("access_token")
            if not token:
                raise RuntimeError("App-only observability token acquisition failed")
            payload = token.split(".")[1]
            claims = json.loads(
                base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))
            )
            principal = str(claims.get("azp") or claims.get("appid") or "").lower()
            if (
                "scp" in claims
                or principal != agent_id.lower()
                or str(claims.get("tid", "")).lower() != tenant_id.lower()
                or claims.get("aud") not in OBSERVABILITY_AUDIENCES
            ):
                raise RuntimeError(
                    "Observability token is not bound to the exporting identity"
                )
            expires_at = float(claims.get("exp", 0))
            if expires_at <= time.time() + 60:
                raise RuntimeError("Observability token is expired or near expiry")
            with self._lock:
                self._tokens[key] = (token, expires_at)
                self._failures.pop(key, None)
        except Exception:
            with self._lock:
                self._failures[key] = time.time() + 60
            raise


def _acquire(tenant_id, agent_id, assertion):
    app = msal.ConfidentialClientApplication(
        agent_id,
        client_credential={"client_assertion": lambda: assertion},
        authority=f"https://login.microsoftonline.com/{tenant_id}",
    )
    return app.acquire_token_for_client(scopes=[OBSERVABILITY_SCOPE])
