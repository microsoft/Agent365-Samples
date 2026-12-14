# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""
Observability Configuration Module

Handles one-time initialization of Agent 365 Observability SDK.
This module should be imported early in the application lifecycle to ensure
observability is configured before any agents are instantiated.
"""

import logging
import os

from microsoft.opentelemetry import use_microsoft_opentelemetry
from opentelemetry.sdk.resources import Resource
from observability_token_service import create_observability_token_resolver, prepare_trace_export

logger = logging.getLogger(__name__)

# Flag to track if observability has been configured
_observability_configured = False


def _initialize_observability_once() -> bool:
    """Initialize observability SDK once at module level before any agent instances are created"""
    global _observability_configured

    if _observability_configured:
        logger.debug("Observability already configured, skipping")
        return True

    prepare_trace_export()
    token_resolver = create_observability_token_resolver()
    try:
        use_microsoft_opentelemetry(
            enable_a365=True,
            a365_use_s2s_endpoint=True,
            a365_token_resolver=token_resolver,
            a365_exporter_disable_offline_storage=True,
            instrumentation_options={"openai_agents": {"enabled": False}},
            enable_console=token_resolver is None,
            disable_logging=True,
            disable_metrics=True,
            resource=Resource.create({
                "service.name": os.getenv("OBSERVABILITY_SERVICE_NAME", "claude-sample-agent"),
                "service.namespace": os.getenv("OBSERVABILITY_SERVICE_NAMESPACE", "agent365-samples"),
            }),
        )

        _observability_configured = True
        logger.info("✅ Agent 365 Observability configured successfully")
        return True

    except Exception as e:
        logger.error(f"❌ Error setting up observability: {e}")
        return False


def is_observability_configured() -> bool:
    """Check if observability has been configured"""
    return _observability_configured


# Initialize observability immediately at module load time
_initialize_observability_once()
