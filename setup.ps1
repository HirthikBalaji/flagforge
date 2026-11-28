# One-command FlagForge setup script for Windows PowerShell
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

Write-Host "==> [1/4] Starting Self-Hosted Flagsmith Docker Stack..." -ForegroundColor Cyan

function Ensure-FlagsmithStack {
    if (Get-Command docker-compose -ErrorAction SilentlyContinue) {
        docker-compose up -d
        return
    }
    $composeCheck = docker compose version 2>&1
    if ($LASTEXITCODE -eq 0) {
        docker compose up -d
        return
    }

    Write-Host "    (docker compose plugin not found; managing containers via docker CLI)" -ForegroundColor Yellow
    $netExists = docker network ls --format "{{.Name}}" | Where-Object { $_ -eq "toggle-wars_default" }
    if (-not $netExists) {
        docker network create toggle-wars_default | Out-Null
    }
    $volExists = docker volume ls --format "{{.Name}}" | Where-Object { $_ -eq "toggle-wars_pgdata" }
    if (-not $volExists) {
        docker volume create toggle-wars_pgdata | Out-Null
    }

    $pgRunning = docker ps -a --format "{{.Names}}" | Where-Object { $_ -eq "flagsmith_postgres" }
    if (-not $pgRunning) {
        docker run -d --name flagsmith_postgres --network toggle-wars_default `
            -e POSTGRES_PASSWORD=password -e POSTGRES_DB=flagsmith `
            -v toggle-wars_pgdata:/var/lib/postgresql/data `
            --restart unless-stopped postgres:15.5-alpine | Out-Null
    } else {
        docker start flagsmith_postgres | Out-Null
    }

    Start-Sleep -Seconds 4

    $envArgs = @(
        "-e", "DATABASE_URL=postgresql://postgres:password@flagsmith_postgres:5432/flagsmith",
        "-e", "USE_POSTGRES_FOR_ANALYTICS=true",
        "-e", "ENVIRONMENT=production",
        "-e", "DJANGO_ALLOWED_HOSTS=*",
        "-e", "FLAGSMITH_DOMAIN=localhost:8000",
        "-e", "DJANGO_SECRET_KEY=secret",
        "-e", "WAREHOUSE_CREDENTIALS_SECRET=secret",
        "-e", "TASK_RUN_METHOD=TASK_PROCESSOR",
        "-e", "PROMETHEUS_ENABLED=true",
        "-e", "EXPERIMENTATION_ENABLED=true"
    )

    docker run --rm --network toggle-wars_default @envArgs docker.flagsmith.com/flagsmith/flagsmith:latest migrate | Out-Null

    $apiExists = docker ps -a --format "{{.Names}}" | Where-Object { $_ -eq "toggle-wars-flagsmith-1" }
    if (-not $apiExists) {
        docker run -d --name toggle-wars-flagsmith-1 --network toggle-wars_default `
            @envArgs -p 8000:8000 --restart unless-stopped `
            docker.flagsmith.com/flagsmith/flagsmith:latest serve | Out-Null
    } else {
        docker start toggle-wars-flagsmith-1 | Out-Null
    }

    $workerExists = docker ps -a --format "{{.Names}}" | Where-Object { $_ -eq "toggle-wars-flagsmith-task-processor-1" }
    if (-not $workerExists) {
        docker run -d --name toggle-wars-flagsmith-task-processor-1 --network toggle-wars_default `
            @envArgs -p 8001:8000 --restart unless-stopped `
            docker.flagsmith.com/flagsmith/flagsmith:latest run-task-processor | Out-Null
    } else {
        docker start toggle-wars-flagsmith-task-processor-1 | Out-Null
    }
}

Ensure-FlagsmithStack

Write-Host "==> [2/4] Bootstrapping Project, Flags, Postgres Warehouse & Experiment..." -ForegroundColor Cyan
python "$Root\bootstrap\seed_flagsmith.py"

Write-Host "==> [3/4] Installing Demo App & Agent dependencies..." -ForegroundColor Cyan
if (Test-Path "$Root\demo-app\package.json") {
    Push-Location "$Root\demo-app"
    npm install --no-audit --no-fund
    Pop-Location
}

Write-Host "==> [4/4] Building VS Code FlagLens Extension..." -ForegroundColor Cyan
if (Test-Path "$Root\vscode-flaglens\package.json") {
    Push-Location "$Root\vscode-flaglens"
    npm install --no-audit --no-fund
    npm run compile
    Pop-Location
}

Write-Host ""
Write-Host "FlagForge is ready!" -ForegroundColor Green
Write-Host "  1) Self-hosted Flagsmith UI : http://127.0.0.1:8000"
Write-Host "  2) Start Demo App & Lab     : cd demo-app; npm start  (http://127.0.0.1:3000)"
Write-Host "  3) Run AI Rollout Agent     : python agent\flag_agent.py audit"
Write-Host "  4) Install VS Code Ext      : open vscode-flaglens in VS Code and press F5 (or install .vsix)"
