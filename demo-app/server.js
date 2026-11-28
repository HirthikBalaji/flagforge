const express = require("express");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(ROOT_DIR, ".flagforge.json");
const PORT = Number(process.env.PORT || 3000);

function loadFlagForgeConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(
      `Missing ${CONFIG_PATH}. Run setup.ps1 or 'python bootstrap/seed_flagsmith.py' first.`
    );
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
}

async function flagsmithFetch(apiPath, options = {}) {
  const cfg = loadFlagForgeConfig();
  const url = `${cfg.apiUrl}${apiPath}`;
  const headers = {
    Accept: "application/json",
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.useAdmin
      ? { Authorization: `Token ${cfg.apiToken}` }
      : { "X-Environment-Key": options.envKey || cfg.environments.Development.apiKey }),
    ...options.headers,
  };
  const res = await fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  if (!res.ok) {
    throw new Error(`Flagsmith ${res.status} (${apiPath}): ${JSON.stringify(json)}`);
  }
  return json;
}

class LocalFlagsmithSdk {
  constructor(flags) {
    this.flags = new Map(flags.map((f) => [f.feature.name, f]));
  }
  hasFeature(name) {
    return Boolean(this.flags.get(name)?.enabled);
  }
  getValue(name, fallback = null) {
    const entry = this.flags.get(name);
    if (!entry || !entry.enabled) return fallback;
    return entry.feature_state_value ?? fallback;
  }
}

async function evaluateIdentity(identifier, envName = "Development") {
  const cfg = loadFlagForgeConfig();
  const envKey = cfg.environments[envName]?.apiKey;
  if (!envKey) {
    throw new Error(`Unknown environment: ${envName}`);
  }
  const data = await flagsmithFetch(
    `/api/v1/identities/?identifier=${encodeURIComponent(identifier)}`,
    { envKey }
  );
  const flagsmith = new LocalFlagsmithSdk(data.flags || []);

  // FlagLens scans these exact SDK calls inline in VS Code!
  const onboardingVariant = String(
    flagsmith.getValue("onboarding_experience", "six_step_wizard")
  );
  const exposureVariantKey =
    onboardingVariant === "two_step_instant" ? "two_step_instant" : "control";
  const showCopilotHints = flagsmith.hasFeature("ai_copilot_hints");
  const showExpressBanner = flagsmith.hasFeature("checkout_express_banner");

  return {
    identifier,
    environment: envName,
    onboardingVariant,
    exposureVariantKey,
    showCopilotHints,
    showExpressBanner,
    rawFlags: data.flags || [],
  };
}

async function sendEvents(events, envName = "Development") {
  const cfg = loadFlagForgeConfig();
  const envKey = cfg.environments[envName]?.apiKey;
  return flagsmithFetch("/api/v1/events/", {
    method: "POST",
    envKey,
    body: { events },
  });
}

async function refreshAndReadExperiment(envName = "Development", triggerRefresh = false) {
  const cfg = loadFlagForgeConfig();
  const envKey = cfg.environments[envName]?.apiKey;
  const expsResp = await flagsmithFetch(
    `/api/v1/environments/${envKey}/experiments/`,
    { useAdmin: true }
  );
  const exps = Array.isArray(expsResp) ? expsResp : expsResp.results || [];
  const exp = exps.find((e) => e.id === cfg.experimentId) || exps[0];
  if (!exp) {
    return { experiment: null, exposures: null, results: null };
  }

  if (triggerRefresh && exp.started_at && exp.status !== "completed") {
    try {
      await flagsmithFetch(
        `/api/v1/environments/${envKey}/experiments/${exp.id}/exposures/refresh/`,
        { method: "POST", useAdmin: true }
      );
    } catch {
      // Refresh cooldown is expected if clicked within 5 minutes
    }
    try {
      await flagsmithFetch(
        `/api/v1/environments/${envKey}/experiments/${exp.id}/results/refresh/`,
        { method: "POST", useAdmin: true }
      );
    } catch {
      // Refresh cooldown is expected if clicked within 5 minutes
    }
    await new Promise((r) => setTimeout(r, 1800));
  }

  const [exposuresResp, resultsResp] = await Promise.all([
    flagsmithFetch(
      `/api/v1/environments/${envKey}/experiments/${exp.id}/exposures/`,
      { useAdmin: true }
    ),
    flagsmithFetch(
      `/api/v1/environments/${envKey}/experiments/${exp.id}/results/`,
      { useAdmin: true }
    ),
  ]);

  return {
    experiment: exp,
    exposures: exposuresResp.exposures,
    results: resultsResp.results,
  };
}

function runAgent(args) {
  const agentPath = path.join(ROOT_DIR, "agent", "flag_agent.py");
  return new Promise((resolve, reject) => {
    execFile("python", [agentPath, ...args], { cwd: ROOT_DIR }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr || err.message));
        return;
      }
      resolve(stdout);
    });
  });
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/evaluate", async (req, res) => {
  try {
    const identifier = String(req.query.identifier || `visitor_${Math.floor(Math.random() * 10000)}`);
    const envName = String(req.query.env || "Development");
    const evaluation = await evaluateIdentity(identifier, envName);
    await sendEvents(
      [
        {
          event: "$flag_exposure",
          feature_name: "onboarding_experience",
          identifier,
          value: evaluation.exposureVariantKey,
          timestamp: Date.now(),
        },
      ],
      envName
    );
    res.json(evaluation);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/convert", async (req, res) => {
  try {
    const { identifier, env = "Development", variant } = req.body || {};
    if (!identifier) {
      res.status(400).json({ error: "identifier is required" });
      return;
    }
    await sendEvents(
      [
        {
          event: "onboarding_completed",
          identifier,
          metadata: { variant: variant || "unknown" },
          timestamp: Date.now() + 500,
        },
      ],
      env
    );
    res.json({ ok: true, identifier, event: "onboarding_completed" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/simulate", async (req, res) => {
  try {
    const count = Math.min(400, Math.max(20, Number(req.body?.count || 120)));
    const envName = String(req.body?.env || "Development");
    const batch = [];
    const tally = {
      six_step_wizard: { exposed: 0, converted: 0 },
      two_step_instant: { exposed: 0, converted: 0 },
    };

    const batchTag = Date.now().toString(36);
    for (let i = 0; i < count; i++) {
      const identifier = `sim_${batchTag}_${i}`;
      const evalResult = await evaluateIdentity(identifier, envName);
      const variant = evalResult.onboardingVariant;
      const exposureKey = evalResult.exposureVariantKey;
      const now = Date.now() - 2000;

      batch.push({
        event: "$flag_exposure",
        feature_name: "onboarding_experience",
        identifier,
        value: exposureKey,
        timestamp: now,
      });

      const conversionProb = variant === "two_step_instant" ? 0.66 : 0.31;
      const converted = Math.random() < conversionProb;
      if (tally[variant]) {
        tally[variant].exposed += 1;
        if (converted) tally[variant].converted += 1;
      } else {
        tally[variant] = { exposed: 1, converted: converted ? 1 : 0 };
      }

      if (converted) {
        batch.push({
          event: "onboarding_completed",
          identifier,
          metadata: { variant, simulated: true },
          timestamp: now + 600,
        });
      }
    }

    await sendEvents(batch, envName);
    const experimentState = await refreshAndReadExperiment(envName, true);

    res.json({
      simulatedUsers: count,
      eventsSent: batch.length,
      localBatchTally: tally,
      ...experimentState,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/status", async (req, res) => {
  try {
    const cfg = loadFlagForgeConfig();
    const envName = String(req.query.env || "Development");
    const envKey = cfg.environments[envName]?.apiKey;
    const shouldRefresh = req.query.refresh === "1";
    const [flagsResp, experimentState] = await Promise.all([
      flagsmithFetch(`/api/v1/environments/${envKey}/featurestates/?page_size=50`, {
        useAdmin: true,
      }),
      refreshAndReadExperiment(envName, shouldRefresh),
    ]);
    res.json({
      flagsmithUiUrl: cfg.apiUrl,
      projectName: cfg.projectName,
      environment: envName,
      featureStates: Array.isArray(flagsResp) ? flagsResp : flagsResp.results || [],
      ...experimentState,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/agent/propose", async (_req, res) => {
  try {
    const raw = await runAgent(["propose", "--json"]);
    res.json(JSON.parse(raw));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/agent/apply", async (req, res) => {
  try {
    if (!req.body?.humanApproved) {
      res.status(400).json({ error: "Explicit humanApproved=true is required." });
      return;
    }
    const raw = await runAgent(["apply", "--yes", "--json"]);
    res.json(JSON.parse(raw));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, "127.0.0.1", () => {
  console.log(`[FlagForge Demo] Running at http://127.0.0.1:${PORT}`);
});
