# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.
#!/usr/bin/env python3
"""
Example: Direct usage of Generic Agent Host with CrewAI wrapper.

IMPORTANT: Observability must be configured BEFORE importing CrewAI 
to prevent CrewAI from setting up its own TracerProvider.
"""

import sys
import os

# -----------------------------------------------------------------------------
# Ensure ChromaDB has a compatible sqlite3 (App Service images can be too old)
# -----------------------------------------------------------------------------
try:
    import pysqlite3  # type: ignore

    sys.modules["sqlite3"] = pysqlite3
except (ImportError, ModuleNotFoundError):
    # Fall back to built-in sqlite3; may fail if version is too old
    pass

from constants import DEFAULT_SERVICE_NAME, DEFAULT_SERVICE_NAMESPACE

# ============================================================
# CRITICAL: Configure observability BEFORE importing CrewAI
# CrewAI sets up its own TracerProvider which would override ours
# ============================================================
def _configure_observability_early() -> bool:
    """Configure observability before any CrewAI imports."""
    from dotenv import load_dotenv
    load_dotenv()
    
    enable_observability = os.getenv("ENABLE_OBSERVABILITY", "true").lower() in ("true", "1", "yes")
    if not enable_observability:
        print("ℹ️ Observability disabled (ENABLE_OBSERVABILITY=false)")
        return False

    from observability_token_service import create_observability_token_resolver, prepare_trace_export
    prepare_trace_export()
    token_resolver = create_observability_token_resolver()
    try:
        # Import and configure observability FIRST
        from microsoft.opentelemetry import use_microsoft_opentelemetry
        from opentelemetry.sdk.resources import Resource
        
        service_name = os.getenv("OBSERVABILITY_SERVICE_NAME", DEFAULT_SERVICE_NAME)
        service_namespace = os.getenv("OBSERVABILITY_SERVICE_NAMESPACE", DEFAULT_SERVICE_NAMESPACE)
        
        use_microsoft_opentelemetry(
            enable_a365=True,
            a365_use_s2s_endpoint=True,
            a365_token_resolver=token_resolver,
            a365_exporter_disable_offline_storage=True,
            instrumentation_options={"openai_agents": {"enabled": False}},
            enable_console=token_resolver is None,
            disable_logging=True,
            disable_metrics=True,
            a365_cluster_category=os.getenv("PYTHON_ENVIRONMENT", "development"),
            resource=Resource.create({
                "service.name": service_name,
                "service.namespace": service_namespace,
            }),
        )
        print("✅ Observability configured (before CrewAI import)")
        return True
    except Exception as e:
        print(f"⚠️ Failed to configure observability early: {e}")
        return False

# Configure observability BEFORE importing CrewAI
_observability_configured = _configure_observability_early()

try:
    from agent import CrewAIAgent
    from host_agent_server import create_and_run_host
except ImportError as e:
    print(f"Import error: {e}")
    print("Please ensure you're running from the correct directory")
    sys.exit(1)


def main():
    """Main entry point - start the generic host with CrewAIAgent."""
    try:
        print("Starting Generic Agent Host with CrewAIAgent...")
        print()
        create_and_run_host(CrewAIAgent, observability_configured=_observability_configured)
    except Exception as e:
        print(f"Failed to start server: {e}")
        import traceback

        traceback.print_exc()
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
