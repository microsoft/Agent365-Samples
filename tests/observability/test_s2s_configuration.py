# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

"""Offline configuration regressions, not token acquisition or live export tests."""

import ast
import asyncio
import json
import math
import os
from pathlib import Path
import re
import subprocess
import tomllib
import xml.etree.ElementTree as ET
from types import SimpleNamespace
from datetime import timedelta

import pytest


ROOT = Path(__file__).resolve().parents[2]
PYTHON_CONFIGS = (
    "python/agent-framework/sample-agent/host_agent_server.py",
    "python/autonomous/github-trending/main.py",
    "python/claude/sample-agent/observability_config.py",
    "python/copilot-studio/sample-agent/main.py",
    "python/crewai/sample_agent/host_agent_server.py",
    "python/crewai/sample_agent/start_with_generic_host.py",
    "python/google-adk/sample-agent/main.py",
    "python/observability-with-azure-monitor/main.py",
    "python/observability-with-langgraph/main.py",
    "python/observability-with-otlp/main.py",
    "python/openai/sample-agent/agent.py",
)
NODE_CONFIGS = {
    "nodejs/claude/sample-agent/src/otel.ts": "distro",
    "nodejs/google-adk/sample-agent/instrumentation.ts": "distro",
    "nodejs/langchain/sample-agent/src/index.ts": "distro",
    "nodejs/autonomous/github-trending/src/index.ts": "exporter",
    "nodejs/openai/sample-agent/src/otel.ts": "distro",
    "nodejs/copilot-studio/sample-agent/src/otel.ts": "distro",
    "nodejs/devin/sample-agent/src/otel.ts": "distro",
    "nodejs/perplexity/sample-agent/src/otel.ts": "distro",
    "nodejs/vercel-sdk/sample-agent/src/otel.ts": "distro",
    "scenarios/career-coach/src/telemetry.ts": "distro",
    "scenarios/chief-of-staff/src/otel.ts": "distro",
    "scenarios/scrum-master/src/otel.ts": "distro",
}
DOTNET_CONFIGS = {
    "dotnet/agent-framework/sample-agent/Program.cs": ["o.Agent365.Exporter"],
    "dotnet/semantic-kernel/sample-agent/Program.cs": ["o.Agent365.Exporter"],
    "dotnet/autonomous/github-trending/sample-agent/Program.cs": ["o.Agent365.Exporter"],
    "dotnet/w365-computer-use/sample-agent/Telemetry/ObservabilityServiceCollectionExtensions.cs":
        ["options.Agent365", "options"],
}


def source(path):
    return (ROOT / path).read_text(encoding="utf-8")


@pytest.mark.parametrize("path", PYTHON_CONFIGS)
def test_python_s2s_is_literal_and_preserves_resolver(path):
    tree = ast.parse(source(path), filename=path)
    calls = [
        node for node in ast.walk(tree)
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "use_microsoft_opentelemetry"
    ]
    assert len(calls) == 1
    keywords = {kw.arg: kw.value for kw in calls[0].keywords}
    assert ast.literal_eval(keywords["a365_use_s2s_endpoint"]) is True
    assert any(
        isinstance(node, ast.ImportFrom) and node.module == "microsoft.opentelemetry"
        and any(alias.name == "use_microsoft_opentelemetry" for alias in node.names)
        for node in ast.walk(tree)
    )
    resolver = lambda agent_id, tenant_id: f"token:{agent_id}:{tenant_id}"
    namespace = {
        "self": SimpleNamespace(token_resolver=resolver),
        "token_resolver": resolver,
        "_resolve_observability_token": resolver,
        "OBS_TOKENS": SimpleNamespace(resolve=resolver),
        "os": os,
    }
    assert eval(compile(ast.Expression(keywords["a365_token_resolver"]), path, "eval"), namespace) is resolver
    if "crewai" in path:
        cluster = eval(compile(ast.Expression(keywords["a365_cluster_category"]), path, "eval"), namespace)
        assert cluster == os.getenv("PYTHON_ENVIRONMENT", "development")


@pytest.mark.parametrize("path,kind", NODE_CONFIGS.items())
def test_node_s2s_is_explicit_in_exporter_configuration(path, kind):
    text = source(path)
    code = re.sub(r"(?m)^\s*//.*$", "", text)
    if kind == "distro":
        # Match the closing indentation so nested delivery options do not hide the resolver.
        config = re.search(r"(?ms)^([ \t]*)a365:\s*\{(.*?)^\1\}", code)
        assert config
        assert re.search(r"\buseS2SEndpoint:\s*true\b", config.group(2))
        assert re.search(r"\btokenResolver:\s*(?:createObservabilityTokenResolver\(|createAppTokenResolver\(|appTokenResolver\b)", config.group(2))
    else:
        assert re.search(r"new Agent365Exporter\(\{[^}]*useS2SEndpoint:\s*true\b", code)
    assert not re.search(r"useS2SEndpoint\s*[:=]\s*false\b", text)


@pytest.mark.parametrize("path,receivers", DOTNET_CONFIGS.items())
def test_dotnet_s2s_uses_the_published_version_api(path, receivers):
    text = source(path)
    for receiver in receivers:
        assert f"{receiver}.UseS2SEndpoint = true;" in text
    assert not re.search(r"UseS2SEndpoint\s*=\s*false\b", text)


def test_salesforce_metadata_cannot_select_legacy_route():
    text = source(
        "agent-platforms/salesforce/apex-observability/"
        "force-app/main/default/classes/A365ObsConfig.cls"
    )
    accessor = re.search(r"Boolean useS2SEndpoint\(\)\s*\{([^}]+)\}", text).group(1)
    path = re.search(r"String tracesPath\(\)\s*\{([^}]+)\}", text).group(1)
    assert "return true;" in accessor
    assert "UseS2SEndpoint__c" not in accessor
    assert "return '/observabilityService/tenants/' + tenantId()" in path
    assert "'observability'" not in path


def test_all_observability_initializers_are_covered():
    # Audit repository samples, not untracked personal copies or generated dependencies.
    tracked_paths = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "python", "nodejs", "scenarios"], cwd=ROOT,
    ).decode("utf-8").split("\0")
    python_paths = set()
    for relative in tracked_paths:
        if not relative.startswith("python/") or not relative.endswith(".py"):
            continue
        if any(part in {".venv", "venv", "node_modules", "__pycache__"} for part in Path(relative).parts):
            continue
        tree = ast.parse(source(relative), filename=relative)
        if any(
            isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
            and node.func.id in {"configure", "configure_observability", "use_microsoft_opentelemetry"}
            for node in ast.walk(tree)
        ):
            python_paths.add(relative)
    assert python_paths == set(PYTHON_CONFIGS)

    node_paths = set()
    for relative in tracked_paths:
        if not relative.startswith(("nodejs/", "scenarios/")) or not relative.endswith(".ts"):
            continue
        if any(part in {"node_modules", "dist", "build"} for part in Path(relative).parts):
            continue
        if re.search(r"(?:useMicrosoftOpenTelemetry|ObservabilityManager\.configure)\(",
                     source(relative)):
            node_paths.add(relative)
    assert node_paths == set(NODE_CONFIGS)


def test_sample_manifests_use_only_stable_v3_agent365_packages():
    paths = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "**/*.csproj", "**/package.json", "**/pyproject.toml"],
        cwd=ROOT,
    ).decode().split("\0")
    checked = set()
    errors = []
    for path in filter(None, paths):
        if path.endswith(".csproj"):
            pin = r"\[3\.\d+\.\d+\]"
            packages = [
                (ref.get("Include", ""), ref.get("Version", ""))
                for ref in ET.fromstring(source(path)).iter("PackageReference")
                if ref.get("Include", "").lower().startswith("microsoft.agents.a365.")
            ]
        elif path.endswith("package.json"):
            pin = r"3\.\d+\.\d+"
            manifest = json.loads(source(path))
            packages = [
                (name, version)
                for group in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies")
                for name, version in manifest.get(group, {}).items()
                if name.startswith("@microsoft/agents-a365-")
            ]
        else:
            pin = r"==\s*3\.\d+\.\d+"
            project = tomllib.loads(source(path))["project"]
            requirements = [*project.get("dependencies", [])]
            for group in project.get("optional-dependencies", {}).values():
                requirements.extend(group)
            packages = []
            for requirement in requirements:
                match = re.match(r"(microsoft[-_.]agents[-_.]a365[-_.][\w.-]+)(.*)", requirement, re.I)
                if match:
                    packages.append((match[1], match[2].strip()))
        for name, version in packages:
            checked.add(Path(path).suffix)
            if re.search(r"a365[-_.]observability", name, re.I) or not re.fullmatch(pin, version):
                errors.append(f"{path}: {name} {version}")
    assert checked == {".csproj", ".json", ".toml"}
    assert not errors, "Expected maintained Agent 365 packages pinned to stable v3:\n" + "\n".join(errors)


def test_published_distro_does_not_replay_legacy_route_choices():
    assert "durableDelivery: { enabled: false }" in source("nodejs/langchain/sample-agent/src/index.ts")


@pytest.mark.parametrize("from_recipient", [True, False])
def test_google_adk_obs_uses_application_identity_not_agent_user(monkeypatch, from_recipient):
    tree = ast.parse(source("python/google-adk/sample-agent/agent.py"))
    assignments = [
        node for node in ast.walk(tree) if isinstance(node, ast.Assign)
        and any(isinstance(target, ast.Name) and target.id == "agent_id"
                for target in node.targets)
    ]
    assert len(assignments) == 1
    application = "22222222-2222-2222-2222-222222222222"
    user = "33333333-3333-3333-3333-333333333333"
    monkeypatch.setenv("AGENT365_OBS_AGENT_ID", application)
    monkeypatch.setenv("AGENTIC_USER_ID", user)
    recipient = SimpleNamespace(
        agentic_app_id=application if from_recipient else None, agentic_user_id=user,
    )
    value = eval(compile(ast.Expression(assignments[0].value), "google-adk", "eval"), {
        "recipient": recipient, "os": os,
    })
    assert value == application
    assert recipient.agentic_user_id == user


def test_autonomous_python_rejects_missing_obs_token():
    path = "python/autonomous/github-trending/main.py"
    tree = ast.parse(source(path))
    function = next(
        node for node in tree.body
        if isinstance(node, ast.FunctionDef) and node.name == "_resolve_observability_token"
    )
    cache = SimpleNamespace(get_cached_token=lambda agent, tenant: None)
    namespace = {"token_cache": cache}
    exec(compile(ast.Module(body=[function], type_ignores=[]), path, "exec"), namespace)
    with pytest.raises(RuntimeError, match="unavailable"):
        namespace["_resolve_observability_token"]("agent", "tenant")
    cache.get_cached_token = lambda agent, tenant: "offline-application-token"
    assert namespace["_resolve_observability_token"]("agent", "tenant") == "offline-application-token"


@pytest.mark.parametrize("expiry", [None, True, 0, 300, "invalid", float("nan"), 3600])
@pytest.mark.parametrize("token", ["offline-app-token", None, "", " ", 1])
def test_autonomous_python_caches_only_reported_valid_expiry(expiry, token):
    path = "python/autonomous/github-trending/observability_token_service.py"
    tree = ast.parse(source(path))
    function = next(
        node for node in tree.body
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "_acquire_and_register_token"
    )
    cached = []
    result = {"access_token": token, "expires_in": expiry}
    namespace = {
        "msal": SimpleNamespace(ConfidentialClientApplication=lambda **kwargs:
            SimpleNamespace(acquire_token_for_client=lambda **kwargs: result)),
        "_acquire_t1_via_client_secret": lambda *args: "offline-parent",
        "OBSERVABILITY_SCOPES": ["api://9b975845-388f-4429-889e-eab1ef63949c/.default"],
        "token_cache": SimpleNamespace(cache_token=lambda *args, **kwargs: cached.append((args, kwargs))),
        "logger": SimpleNamespace(info=lambda *args: None), "timedelta": timedelta, "math": math,
    }
    exec(compile(ast.Module(body=[function], type_ignores=[]), path, "exec"), namespace)
    operation = namespace["_acquire_and_register_token"]("tenant", "agent", "blueprint", "secret", False)
    if not isinstance(token, str) or not token.strip():
        with pytest.raises(RuntimeError, match="instance registration") as error:
            asyncio.run(operation)
        assert "service policy" in str(error.value)
        assert "application permissions" not in str(error.value)
        assert cached == []
    elif expiry == 3600:
        asyncio.run(operation)
        assert cached[0][1]["expires_in"] == timedelta(hours=1)
    else:
        with pytest.raises(RuntimeError, match="expiry"):
            asyncio.run(operation)
        assert cached == []
