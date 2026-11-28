#!/usr/bin/env python3
"""Idempotent FlagForge bootstrapper for self-hosted Flagsmith.

Ensures an organisation, Master API Key, FlagForge demo project, environments,
multivariate + boolean flags, built-in Postgres warehouse connection, metric,
and running A/B experiment exist on the local Flagsmith instance, then writes
`.flagforge.json` at the repository root.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT_DIR / ".flagforge.json"
FLAGSMITH_URL = os.environ.get("FLAGSMITH_URL", "http://127.0.0.1:8000").rstrip("/")
FLAGSMITH_CONTAINER = os.environ.get("FLAGSMITH_CONTAINER", "toggle-wars-flagsmith-1")
PROJECT_NAME = "FlagForge Studio"


def api_request(
    method: str,
    path: str,
    *,
    token: str | None = None,
    env_key: str | None = None,
    payload: Any = None,
) -> tuple[int, Any]:
    """Perform a JSON HTTP request against self-hosted Flagsmith."""
    url = f"{FLAGSMITH_URL}{path}"
    headers = {"Accept": "application/json"}
    data: bytes | None = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    if token:
        headers["Authorization"] = (
            token if token.startswith(("Token ", "Api-Key ")) else f"Token {token}"
        )
    if env_key:
        headers["X-Environment-Key"] = env_key

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            body = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            body = raw
        return err.code, body


def wait_for_health(timeout_seconds: int = 90) -> None:
    """Wait until Flagsmith responds 200 on /health."""
    deadline = time.time() + timeout_seconds
    while time.time() < deadline:
        try:
            req = urllib.request.Request(f"{FLAGSMITH_URL}/health", method="GET")
            with urllib.request.urlopen(req, timeout=4) as resp:
                if resp.status == 200:
                    return
        except Exception:
            pass
        time.sleep(2)
    raise RuntimeError(f"Flagsmith did not become healthy at {FLAGSMITH_URL} within {timeout_seconds}s")


def resolve_container_name() -> str:
    """Find the running Flagsmith server container name."""
    candidates = [FLAGSMITH_CONTAINER, "toggle-wars-flagsmith-1", "flagsmith"]
    out = subprocess.check_output(
        ["docker", "ps", "--format", "{{.Names}}"], text=True
    ).splitlines()
    for name in candidates:
        if name in out:
            return name
    for name in out:
        if "flagsmith" in name and "postgres" not in name and "processor" not in name:
            return name
    raise RuntimeError("Could not find a running Flagsmith container. Start Docker services first.")


def bootstrap_org_and_tokens(container_name: str) -> tuple[int, str, str, str]:
    """Ensure an admin user, organisation, DRF Token, and MasterAPIKey exist."""
    existing_token: str | None = None
    existing_master: str | None = None
    if CONFIG_PATH.exists():
        try:
            existing = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            existing_token = existing.get("apiToken")
            existing_master = existing.get("masterApiKey")
        except Exception:
            existing_token = None

    if existing_token:
        status, orgs = api_request("GET", "/api/v1/organisations/", token=existing_token)
        if status == 200 and isinstance(orgs, dict):
            for org in orgs.get("results", []):
                if org["name"] == PROJECT_NAME:
                    return int(org["id"]), str(org["name"]), existing_token, str(existing_master or "")

    django_script = """
import json
from django.contrib.auth import get_user_model
from rest_framework.authtoken.models import Token
from organisations.models import Organisation, OrganisationRole
from api_keys.models import MasterAPIKey

User = get_user_model()
user = User.objects.order_by("id").first()
if user is None:
    user = User.objects.create_superuser(
        email="admin@flagforge.local",
        password="flagforge-dev-password",
        first_name="FlagForge",
        last_name="Admin",
    )

org, _ = Organisation.objects.get_or_create(name="FlagForge Studio")
if not user.organisations.filter(id=org.id).exists():
    user.add_organisation(org, OrganisationRole.ADMIN)
else:
    from organisations.models import UserOrganisation
    UserOrganisation.objects.filter(user=user, organisation=org).update(role=OrganisationRole.ADMIN)

token_obj, _ = Token.objects.get_or_create(user=user)
MasterAPIKey.objects.filter(organisation=org, name="FlagForge Bootstrap Key").delete()
_, raw_master_key = MasterAPIKey.objects.create_key(
    name="FlagForge Bootstrap Key",
    organisation=org,
    is_admin=True,
)
print(json.dumps({
    "org_id": org.id,
    "org_name": org.name,
    "api_token": token_obj.key,
    "master_key": raw_master_key,
}))
"""
    raw = subprocess.check_output(
        ["docker", "exec", "-i", container_name, "python", "manage.py", "shell"],
        input=django_script,
        text=True,
    )
    for line in reversed(raw.strip().splitlines()):
        line = line.strip()
        if line.startswith("{") and line.endswith("}"):
            parsed = json.loads(line)
            return (
                int(parsed["org_id"]),
                str(parsed["org_name"]),
                str(parsed["api_token"]),
                str(parsed["master_key"]),
            )
    raise RuntimeError(f"Failed to bootstrap Flagsmith tokens:\n{raw}")


def ensure_project(token: str, org_id: int) -> dict[str, Any]:
    """Find or create the FlagForge Studio project."""
    status, data = api_request("GET", f"/api/v1/projects/?organisation={org_id}", token=token)
    if status != 200:
        raise RuntimeError(f"Failed to list projects ({status}): {data}")
    projects = data if isinstance(data, list) else data.get("results", [])
    for proj in projects:
        if proj["name"] == PROJECT_NAME:
            return proj
    status, created = api_request(
        "POST",
        "/api/v1/projects/",
        token=token,
        payload={"name": PROJECT_NAME, "organisation": org_id},
    )
    if status not in (200, 201):
        raise RuntimeError(f"Failed to create project ({status}): {created}")
    return created


def ensure_environment(token: str, project_id: int, name: str) -> dict[str, Any]:
    """Find or create an environment inside the project."""
    status, data = api_request("GET", f"/api/v1/environments/?project={project_id}", token=token)
    if status != 200:
        raise RuntimeError(f"Failed to list environments ({status}): {data}")
    envs = data if isinstance(data, list) else data.get("results", [])
    for env in envs:
        if env["name"] == name:
            return env
    status, created = api_request(
        "POST",
        "/api/v1/environments/",
        token=token,
        payload={"name": name, "project": project_id},
    )
    if status not in (200, 201):
        raise RuntimeError(f"Failed to create environment {name} ({status}): {created}")
    return created


def ensure_feature(
    token: str,
    project_id: int,
    name: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    """Find or create a feature in the project."""
    status, data = api_request("GET", f"/api/v1/projects/{project_id}/features/?search={name}", token=token)
    if status != 200:
        raise RuntimeError(f"Failed to list features ({status}): {data}")
    features = data if isinstance(data, list) else data.get("results", [])
    for feat in features:
        if feat["name"] == name:
            return feat
    status, created = api_request(
        "POST",
        f"/api/v1/projects/{project_id}/features/",
        token=token,
        payload=payload,
    )
    if status not in (200, 201):
        raise RuntimeError(f"Failed to create feature {name} ({status}): {created}")
    return created


def ensure_feature_enabled_in_env(
    token: str,
    env_key: str,
    feature_id: int,
    enabled: bool,
    feature_value: str | None = None,
) -> None:
    """Set initial enabled state for a standard feature in an environment."""
    status, data = api_request(
        "GET",
        f"/api/v1/environments/{env_key}/featurestates/?feature={feature_id}",
        token=token,
    )
    if status != 200:
        return
    states = data if isinstance(data, list) else data.get("results", [])
    if not states:
        return
    state = states[0]
    patch_body: dict[str, Any] = {"enabled": enabled}
    if feature_value is not None:
        patch_body["feature_state_value"] = feature_value
    api_request(
        "PATCH",
        f"/api/v1/environments/{env_key}/featurestates/{state['id']}/",
        token=token,
        payload=patch_body,
    )


def ensure_warehouse_connection(token: str, env_key: str) -> dict[str, Any]:
    """Ensure the built-in Flagsmith Postgres warehouse connection exists."""
    status, data = api_request(
        "GET", f"/api/v1/environments/{env_key}/warehouse-connections/", token=token
    )
    if status == 200:
        conns = data if isinstance(data, list) else data.get("results", [])
        if conns:
            return conns[0]
    status, created = api_request(
        "POST",
        f"/api/v1/environments/{env_key}/warehouse-connections/",
        token=token,
        payload={
            "warehouse_type": "postgres",
            "name": "Flagsmith Built-in Analytics DB",
            "config": {"source": "flagsmith_database"},
        },
    )
    if status not in (200, 201):
        raise RuntimeError(f"Failed to create warehouse connection ({status}): {created}")
    api_request(
        "POST",
        f"/api/v1/environments/{env_key}/warehouse-connections/{created['id']}/verify/",
        token=token,
    )
    return created


def ensure_metric(token: str, env_key: str, name: str, event_name: str) -> dict[str, Any]:
    """Ensure an occurrence conversion metric exists in the environment."""
    status, data = api_request(
        "GET", f"/api/v1/environments/{env_key}/experiment-metrics/", token=token
    )
    if status == 200:
        metrics = data if isinstance(data, list) else data.get("results", [])
        for metric in metrics:
            if metric["name"] == name:
                return metric
    status, created = api_request(
        "POST",
        f"/api/v1/environments/{env_key}/experiment-metrics/",
        token=token,
        payload={
            "name": name,
            "description": "Tracks users who complete the onboarding flow.",
            "aggregation": "occurrence",
            "direction": "up",
            "definition": {"version": 1, "event": event_name},
        },
    )
    if status not in (200, 201):
        raise RuntimeError(f"Failed to create metric ({status}): {created}")
    return created


def ensure_experiment(
    token: str,
    env_key: str,
    feature: dict[str, Any],
    metric: dict[str, Any],
) -> dict[str, Any]:
    """Ensure the onboarding A/B experiment exists and is running."""
    status, data = api_request(
        "GET", f"/api/v1/environments/{env_key}/experiments/", token=token
    )
    if status == 200:
        exps = data if isinstance(data, list) else data.get("results", [])
        for exp in exps:
            if exp["feature"]["id"] == feature["id"] and exp["status"] != "completed":
                if exp["status"] == "created":
                    api_request(
                        "POST",
                        f"/api/v1/environments/{env_key}/experiments/{exp['id']}/start/",
                        token=token,
                    )
                return exp

    mv_options = feature.get("multivariate_options", [])
    if not mv_options:
        raise RuntimeError("Multivariate feature has no multivariate_options.")

    exp_payload = {
        "feature": feature["id"],
        "name": "Instant 2-Step vs 6-Step Onboarding",
        "hypothesis": (
            "Replacing the 6-field multi-step setup wizard (control) with a "
            "2-field instant onboarding flow (variant) increases onboarding completion rate."
        ),
        "metrics": [{"metric": metric["id"], "expected_direction": "increase"}],
        "experiment_rollout": {
            "enabled": True,
            "rollout_percentage": 100.0,
            "feature_state_value": {"type": "string", "value": "six_step_wizard"},
            "multivariate_feature_state_values": [
                {
                    "multivariate_feature_option": mv_options[0]["id"],
                    "percentage_allocation": 50.0,
                }
            ],
        },
    }
    status, created = api_request(
        "POST",
        f"/api/v1/environments/{env_key}/experiments/",
        token=token,
        payload=exp_payload,
    )
    if status not in (200, 201):
        raise RuntimeError(f"Failed to create experiment ({status}): {created}")

    start_status, started = api_request(
        "POST",
        f"/api/v1/environments/{env_key}/experiments/{created['id']}/start/",
        token=token,
    )
    if start_status not in (200, 201):
        raise RuntimeError(f"Failed to start experiment ({start_status}): {started}")
    return started


def main() -> int:
    print(f"[FlagForge] Waiting for Flagsmith at {FLAGSMITH_URL} ...")
    wait_for_health()
    container = resolve_container_name()
    print(f"[FlagForge] Using Flagsmith container: {container}")

    org_id, org_name, api_token, master_key = bootstrap_org_and_tokens(container)
    print(f"[FlagForge] Authenticated to org '{org_name}' (id={org_id})")

    project = ensure_project(api_token, org_id)
    project_id = int(project["id"])
    dev_env = ensure_environment(api_token, project_id, "Development")
    prod_env = ensure_environment(api_token, project_id, "Production")
    dev_key = dev_env["api_key"]
    prod_key = prod_env["api_key"]

    onboarding_feature = ensure_feature(
        api_token,
        project_id,
        "onboarding_experience",
        {
            "name": "onboarding_experience",
            "description": "A/B test comparing 6-step setup wizard (control) vs 2-step instant start (variant).",
            "type": "MULTIVARIATE",
            "initial_value": "six_step_wizard",
            "default_enabled": True,
            "multivariate_options": [
                {
                    "type": "unicode",
                    "key": "two_step_instant",
                    "string_value": "two_step_instant",
                    "default_percentage_allocation": 50,
                }
            ],
        },
    )
    copilot_feature = ensure_feature(
        api_token,
        project_id,
        "ai_copilot_hints",
        {
            "name": "ai_copilot_hints",
            "description": "Show live AI onboarding tips inside the FlagForge workspace.",
            "type": "STANDARD",
            "initial_value": "Enabled",
            "default_enabled": True,
        },
    )
    banner_feature = ensure_feature(
        api_token,
        project_id,
        "checkout_express_banner",
        {
            "name": "checkout_express_banner",
            "description": "Displays an express upgrade banner in the demo workspace.",
            "type": "STANDARD",
            "initial_value": "Upgrade in 1 click with Express Checkout",
            "default_enabled": False,
        },
    )

    ensure_feature_enabled_in_env(api_token, dev_key, copilot_feature["id"], True, "Enabled")
    ensure_feature_enabled_in_env(
        api_token, dev_key, banner_feature["id"], False, "Upgrade in 1 click with Express Checkout"
    )

    warehouse = ensure_warehouse_connection(api_token, dev_key)
    metric = ensure_metric(
        api_token, dev_key, "Onboarding Completed", "onboarding_completed"
    )
    experiment = ensure_experiment(api_token, dev_key, onboarding_feature, metric)

    config = {
        "apiUrl": FLAGSMITH_URL,
        "organisationId": org_id,
        "organisationName": org_name,
        "apiToken": api_token,
        "masterApiKey": master_key,
        "projectId": project_id,
        "projectName": PROJECT_NAME,
        "environments": {
            "Development": {"id": dev_env["id"], "apiKey": dev_key},
            "Production": {"id": prod_env["id"], "apiKey": prod_key},
        },
        "warehouseId": warehouse["id"],
        "metricId": metric["id"],
        "experimentId": experiment["id"],
        "features": {
            "onboarding_experience": onboarding_feature["id"],
            "ai_copilot_hints": copilot_feature["id"],
            "checkout_express_banner": banner_feature["id"],
        },
    }
    CONFIG_PATH.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
    print(f"[FlagForge] Wrote {CONFIG_PATH}")
    print(f"[FlagForge] Flagsmith UI: {FLAGSMITH_URL} (Project: {PROJECT_NAME}, Experiment ID: {experiment['id']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
