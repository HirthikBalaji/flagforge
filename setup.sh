#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

echo "==> [1/4] Starting Self-Hosted Flagsmith Docker Stack..."
if command -v docker-compose >/dev/null 2>&1; then
  docker-compose up -d
else
  docker compose up -d
fi

echo "==> [2/4] Bootstrapping Project, Flags, Postgres Warehouse & Experiment..."
python3 "$ROOT/bootstrap/seed_flagsmith.py"

echo "==> [3/4] Installing Demo App dependencies..."
if [ -f "$ROOT/demo-app/package.json" ]; then
  (cd "$ROOT/demo-app" && npm install --no-audit --no-fund)
fi

echo "==> [4/4] Building VS Code FlagLens Extension..."
if [ -f "$ROOT/vscode-flaglens/package.json" ]; then
  (cd "$ROOT/vscode-flaglens" && npm install --no-audit --no-fund && npm run compile)
fi

echo ""
echo "FlagForge is ready!"
echo "  1) Self-hosted Flagsmith UI : http://127.0.0.1:8000"
echo "  2) Start Demo App & Lab     : (cd demo-app && npm start)"
echo "  3) Run AI Rollout Agent     : python3 agent/flag_agent.py audit"
