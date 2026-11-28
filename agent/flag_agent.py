#!/usr/bin/env python3
"""FlagForge Human-in-the-Loop AI Agent for Self-Hosted Flagsmith.

Capabilities:
1. Audits codebase for Flagsmith SDK references vs live self-hosted flags.
2. Reads live Flagsmith Experimentation exposures & Bayesian results.
3. Uses local Ollama / Gemini / OpenAI (or deterministic fallback) to summarize
   a safe rollout or flag-creation plan.
4. Enforces an explicit Human Approval Gate before mutating Flagsmith.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = ROOT_DIR / ".flagforge.json"
PLAN_CACHE_PATH = ROOT_DIR / ".flagforge-last-plan.json"

FLAG_REGEXES = [
    re.compile(r"""\b(?:hasFeature|has_feature|getValue|get_feature_value|getFlag|evaluateFlag)\(\s*["']([a-zA-Z0-9_.-]+)["']"""),
    re.compile(r"""flagsmith\.(?:hasFeature|getValue|getState)\(\s*["']([a-zA-Z0-9_.-]+)["']"""),
]

SCAN_DIRS = ["demo-app", "src", "app"]
SCAN_EXTS = {".js", ".ts", ".jsx", ".tsx", ".py"}


def load_config() -> dict[str, Any]:
    if not CONFIG_PATH.exists():
        raise RuntimeError(f"Missing {CONFIG_PATH}. Run setup.ps1 first.")
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def flagsmith_request(
    cfg: dict[str, Any], method: str, path: str, payload: Any = None
) -> Any:
    url = f"{cfg['apiUrl'].rstrip('/')}{path}"
    headers = {
        "Accept": "application/json",
        "Authorization": f"Token {cfg['apiToken']}",
    }
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=12) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else {}


def scan_codebase_flags() -> dict[str, list[str]]:
    """Return {flag_name: [relative_file:line, ...]} found across workspace code."""
    refs: dict[str, list[str]] = {}
    for subdir in SCAN_DIRS:
        base = ROOT_DIR / subdir
        if not base.exists():
            continue
        for file_path in base.rglob("*"):
            if "node_modules" in file_path.parts or file_path.suffix not in SCAN_EXTS:
                continue
            try:
                lines = file_path.read_text(encoding="utf-8", errors="ignore").splitlines()
            except OSError:
                continue
            rel = file_path.relative_to(ROOT_DIR).as_posix()
            for idx, line in enumerate(lines, start=1):
                for pat in FLAG_REGEXES:
                    for match in pat.finditer(line):
                        flag_name = match.group(1)
                        loc = f"{rel}:{idx}"
                        locs = refs.setdefault(flag_name, [])
                        if loc not in locs:
                            locs.append(loc)
    return refs


def try_llm_summary(context_payload: dict[str, Any], default_summary: str) -> tuple[str, str]:
    """Optionally enrich explanation via Ollama, Gemini, or OpenAI; fall back cleanly."""
    prompt = (
        "You are a cautious release-engineering AI agent for self-hosted Flagsmith. "
        "Given this JSON audit of codebase flags and experiment results, write a concise "
        "2-sentence engineering recommendation explaining what should be changed and why "
        "human approval is requested.\n\n"
        + json.dumps(context_payload, indent=2)
    )

    # 1. Local Ollama (zero-cost if running on host)
    ollama_url = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
    ollama_model = os.environ.get("OLLAMA_MODEL", "llama3.2")
    try:
        req = urllib.request.Request(
            f"{ollama_url}/api/generate",
            data=json.dumps({"model": ollama_model, "prompt": prompt, "stream": False}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=4) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            if body.get("response"):
                return f"ollama:{ollama_model}", body["response"].strip()
    except Exception:
        pass

    # 2. Gemini API if key set
    gemini_key = os.environ.get("GEMINI_API_KEY")
    if gemini_key:
        try:
            url = (
                "https://generativelanguage.googleapis.com/v1beta/models/"
                f"gemini-2.5-flash:generateContent?key={gemini_key}"
            )
            req = urllib.request.Request(
                url,
                data=json.dumps({"contents": [{"parts": [{"text": prompt}]}]}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=8) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                text = body["candidates"][0]["content"]["parts"][0]["text"]
                return "gemini:gemini-2.5-flash", text.strip()
        except Exception:
            pass

    return "deterministic-policy-engine", default_summary


def build_proposal(env_name: str = "Development") -> dict[str, Any]:
    cfg = load_config()
    env_key = cfg["environments"][env_name]["apiKey"]

    features_resp = flagsmith_request(
        cfg, "GET", f"/api/v1/projects/{cfg['projectId']}/features/?page_size=200"
    )
    features = features_resp if isinstance(features_resp, list) else features_resp.get("results", [])
    known_names = {f["name"]: f for f in features}

    code_refs = scan_codebase_flags()
    missing_flags = [
        {"name": name, "locations": locs}
        for name, locs in code_refs.items()
        if name not in known_names
    ]

    exps_resp = flagsmith_request(cfg, "GET", f"/api/v1/environments/{env_key}/experiments/")
    exps = exps_resp if isinstance(exps_resp, list) else exps_resp.get("results", [])

    actions: list[dict[str, Any]] = []
    experiment_snapshots: list[dict[str, Any]] = []

    for missing in missing_flags:
        actions.append(
            {
                "type": "create_missing_flag",
                "flagName": missing["name"],
                "locations": missing["locations"],
                "method": "POST",
                "endpoint": f"/api/v1/projects/{cfg['projectId']}/features/",
                "payload": {
                    "name": missing["name"],
                    "description": f"Auto-created after human approval (found at {missing['locations'][0]})",
                    "type": "STANDARD",
                    "default_enabled": False,
                },
            }
        )

    for exp in exps:
        exp_id = exp["id"]
        res_wrap = flagsmith_request(
            cfg, "GET", f"/api/v1/environments/{env_key}/experiments/{exp_id}/results/"
        )
        res_payload = (res_wrap.get("results") or {}).get("payload") or {}
        metrics = res_payload.get("metrics") or []
        variants_map = metrics[0].get("variants", {}) if metrics else {}
        inference_map = metrics[0].get("inference", {}) if metrics else {}

        normalized_variants: list[dict[str, Any]] = []
        if isinstance(variants_map, dict):
            for key, stats in variants_map.items():
                n = int(stats.get("n") or 0)
                s = float(stats.get("sum") or 0.0)
                inf = inference_map.get(key) or {}
                normalized_variants.append(
                    {
                        "name": key,
                        "exposures": n,
                        "conversions": int(s),
                        "rate": (s / n) if n > 0 else 0.0,
                        "lift": inf.get("lift"),
                        "chance_to_win": inf.get("chance_to_win"),
                    }
                )

        snapshot = {
            "id": exp_id,
            "name": exp["name"],
            "feature": exp["feature"]["name"],
            "status": exp["status"],
            "variants": normalized_variants,
        }
        experiment_snapshots.append(snapshot)

        if exp["status"] == "running" and normalized_variants:
            best = max(
                normalized_variants,
                key=lambda v: (
                    float(v.get("chance_to_win") or 0.0),
                    float(v.get("rate") or 0.0),
                ),
            )
            exposures = int(best.get("exposures") or 0)
            win_prob = best.get("chance_to_win")
            mv_options = exp["feature"].get("multivariate_options") or []

            matched_opt = next(
                (
                    opt
                    for opt in mv_options
                    if str(opt.get("key") or opt.get("string_value")) == str(best["name"])
                ),
                None,
            )

            if exposures >= 20 and (win_prob is None or float(win_prob) >= 0.85):
                if matched_opt:
                    rollout_payload = {
                        "rollout_decision": "variant",
                        "rollout_variant": matched_opt["id"],
                    }
                    label = str(matched_opt.get("string_value"))
                else:
                    rollout_payload = {"rollout_decision": "control"}
                    label = "control"

                actions.append(
                    {
                        "type": "complete_and_rollout_winner",
                        "experimentId": exp_id,
                        "experimentName": exp["name"],
                        "featureName": exp["feature"]["name"],
                        "winner": label,
                        "exposures": exposures,
                        "winProbability": win_prob,
                        "method": "POST",
                        "endpoint": f"/api/v1/environments/{env_key}/experiments/{exp_id}/complete/",
                        "payload": rollout_payload,
                    }
                )

    if actions:
        action_desc = "; ".join(
            (
                f"Create missing flag '{a['flagName']}'"
                if a["type"] == "create_missing_flag"
                else f"Complete experiment '{a['experimentName']}' & roll out winner '{a['winner']}'"
            )
            for a in actions
        )
        default_summary = f"Proposed {len(actions)} safe Flagsmith change(s) awaiting human approval: {action_desc}."
    else:
        default_summary = (
            "All codebase flags match self-hosted Flagsmith, and no running experiment "
            "has reached >=20 exposures with >=85% win confidence yet. Run the traffic simulator first."
        )

    backend, summary = try_llm_summary(
        {
            "environment": env_name,
            "codebaseFlagsCount": len(code_refs),
            "missingFlags": missing_flags,
            "experiments": experiment_snapshots,
            "proposedActions": actions,
        },
        default_summary,
    )

    plan = {
        "environment": env_name,
        "llmBackend": backend,
        "humanApprovalRequired": True,
        "summary": summary,
        "codebaseFlags": code_refs,
        "experiments": experiment_snapshots,
        "actions": actions,
    }
    PLAN_CACHE_PATH.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
    return plan


def apply_plan(auto_yes: bool) -> dict[str, Any]:
    cfg = load_config()
    plan = (
        json.loads(PLAN_CACHE_PATH.read_text(encoding="utf-8"))
        if PLAN_CACHE_PATH.exists()
        else build_proposal()
    )
    actions = plan.get("actions") or []
    if not actions:
        return {"applied": 0, "message": "No pending actions to apply."}

    if not auto_yes:
        print("\n=== FlagForge AI Agent — Human Approval Gate ===")
        print(f"Summary: {plan['summary']}")
        for idx, act in enumerate(actions, start=1):
            print(f"  [{idx}] {act['method']} {act['endpoint']} -> {json.dumps(act['payload'])}")
        answer = input("\nApprove and execute against self-hosted Flagsmith? [y/N]: ").strip().lower()
        if answer not in ("y", "yes"):
            return {"applied": 0, "message": "Aborted by human operator."}

    results = []
    for act in actions:
        resp = flagsmith_request(cfg, act["method"], act["endpoint"], act["payload"])
        results.append({"type": act["type"], "endpoint": act["endpoint"], "status": "applied", "response": resp})

    return {
        "applied": len(results),
        "message": f"Applied {len(results)} human-approved change(s) to self-hosted Flagsmith.",
        "results": results,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="FlagForge Human-in-the-Loop Flagsmith AI Agent")
    sub = parser.add_subparsers(dest="cmd", required=True)

    for name in ("audit", "propose"):
        p = sub.add_parser(name)
        p.add_argument("--env", default="Development")
        p.add_argument("--json", action="store_true")

    p_apply = sub.add_parser("apply")
    p_apply.add_argument("--yes", action="store_true", help="Confirm human approval non-interactively")
    p_apply.add_argument("--json", action="store_true")

    args = parser.parse_args()
    if args.cmd in ("audit", "propose"):
        plan = build_proposal(args.env)
        if args.json:
            print(json.dumps(plan, indent=2))
        else:
            print(f"[{plan['llmBackend']}] {plan['summary']}")
            for act in plan["actions"]:
                print(f"  - {act['type']}: {act['method']} {act['endpoint']}")
        return 0

    if args.cmd == "apply":
        out = apply_plan(args.yes)
        if args.json:
            print(json.dumps(out, indent=2))
        else:
            print(out["message"])
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
