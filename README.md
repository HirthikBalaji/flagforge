# FlagForge — Self-Hosted Flagsmith Studio, VS Code FlagLens & Human-Approved Rollout Agent

Built for **Toggle Wars: The Flagsmith Experimentation Hackathon** across:
- **Track 03 — Build on Open Source Flagsmith** *(Self-hosted Docker stack, 1-command bootstrapper, VS Code `FlagLens` extension, and reusable local experimentation toolkit)*
- **Track 01 — Test Something Real** *(Live SaaS onboarding A/B experiment powered by Flagsmith's native Postgres Experimentation engine)*
- **Track 02 — AI Agents and Feature Flags** *(Codebase-aware AI Flag & Rollout Agent with an explicit Human Approval gate)*

---

## Architecture

```mermaid
flowchart LR
    Setup["setup.ps1 / setup.sh\n+ bootstrap/seed_flagsmith.py"] -->|Seeds Org, Project, Flags,\nPostgres Warehouse & Experiment| FS["Self-Hosted Flagsmith\nDocker + Postgres :8000"]
    App["Demo App & Simulator\n:3000"] -->|"/api/v1/identities/\n+ /api/v1/events/ ($flag_exposure)"| FS
    VSC["VS Code Extension\nFlagLens"] -->|CodeLens, Hover, QuickFix,\nSidebar Toggle| FS
    Agent["AI Flag Agent\nagent/flag_agent.py"] -->|Audits code + reads results| FS
    Human["Human Developer"] -->|Approves rollout / flag creation| Agent
    Human -->|Presses F5 or clicks Toggle| VSC
```

---

## Quickstart (One Command, Zero Manual Setup)

### Prerequisites
- **Docker** (running)
- **Node.js 20+** and **Python 3.10+**
- **VS Code** (optional, to run the `FlagLens` extension)

### 1. Boot & Auto-Seed Everything
On **Windows (PowerShell)**:
```powershell
.\setup.ps1
```
On **macOS / Linux**:
```bash
chmod +x setup.sh && ./setup.sh
```
This automatically:
1. Starts self-hosted Flagsmith (`postgres`, `migrate`, `flagsmith` on `:8000`, `flagsmith-task-processor` on `:8001`).
2. Creates the `FlagForge Studio` org/project, `Development` & `Production` environments, multivariate & boolean flags, built-in Postgres Warehouse Connection, `onboarding_completed` metric, and running A/B experiment.
3. Writes `.flagforge.json` locally so every tool connects automatically.
4. Installs `demo-app` dependencies and compiles `vscode-flaglens`.

### 2. Run the Demo App & Experiment Simulator (Track 1)
```powershell
cd demo-app
npm start
```
Open **http://127.0.0.1:3000** and:
- Click **New Random User** to experience `six_step_wizard` (Control, 50%) vs `two_step_instant` (Variant, 50%) live.
- Click **Simulate 120 Users** to emit deterministic Flagsmith identity evaluations, `$flag_exposure`, and `onboarding_completed` events into self-hosted Flagsmith, then inspect results at **http://127.0.0.1:8000**.

### 3. Launch VS Code FlagLens Extension (Track 3)
Open this repo in VS Code and press **F5** (uses `.vscode/launch.json`), then open `demo-app/server.js`:
- See **inline CodeLens** above every Flagsmith call (`hasFeature`, `getValue`) showing environment status, variant split, and live Bayesian win probability.
- Click a CodeLens or use the **FlagLens** Activity Bar sidebar to toggle flags across environments.
- Reference any undefined flag in code (e.g. `hasFeature('new_beta_banner')`) to get a **Quick Fix** warning that creates the flag directly in self-hosted Flagsmith.
- Click the sparkle icon in the FlagLens sidebar (**AI Rollout Agent**) to review and approve proposed rollouts inside VS Code.

### 4. Run the Human-in-the-Loop AI Agent from CLI (Track 2)
```powershell
python agent/flag_agent.py propose --json
python agent/flag_agent.py apply
```
- `propose` is strictly read-only: it scans the codebase for flag drift, reads Flagsmith's Bayesian experiment results, uses local **Ollama** / **Gemini** (if configured) or a deterministic policy engine, and writes a structured proposal.
- `apply` prints every proposed Flagsmith API mutation and blocks until a human explicitly approves (`y/N` in CLI, or modal confirmation in VS Code / Demo UI).

---

## How Flagsmith Is Used
- **Self-Hosted Platform (`docker-compose.yml`):** Flagsmith server + Postgres + task processor running with `EXPERIMENTATION_ENABLED=true` and `USE_POSTGRES_FOR_ANALYTICS=true`.
- **Feature Flags (`STANDARD` + `MULTIVARIATE`):**
  - `onboarding_experience` (50% `control` / `six_step_wizard` vs 50% `two_step_instant`)
  - `ai_copilot_hints` (boolean + string config)
  - `checkout_express_banner` (boolean + string config)
- **Experimentation Engine:** Built-in Postgres Warehouse Connection, Occurrence Metric (`onboarding_completed`), `/api/v1/events/` ingestion (`$flag_exposure` + conversion events), Bayesian `chance_to_win` inference, and `/experiments/{id}/complete/` rollout graduation.
