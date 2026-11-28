import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";

export interface FlagForgeEnv {
  id: number;
  apiKey: string;
}

export interface FlagForgeConfig {
  apiUrl: string;
  apiToken: string;
  projectId: number;
  projectName?: string;
  environments: Record<string, FlagForgeEnv>;
}

export interface FeatureStateInfo {
  stateId: number;
  featureId: number;
  name: string;
  type: "STANDARD" | "MULTIVARIATE" | string;
  description: string;
  enabled: boolean;
  value: string | number | boolean | null;
  variants: Array<{ id: number; value: string; allocation: number }>;
}

export interface ExperimentVariantResult {
  name: string;
  exposures: number;
  conversions: number;
  rate: number;
  chanceToBeatControl?: number | null;
}

export interface ExperimentInfo {
  id: number;
  name: string;
  featureName: string;
  featureId: number;
  hypothesis: string;
  status: string;
  variants: ExperimentVariantResult[];
}

export function loadConfigFromWorkspace(
  workspaceRoots: string[],
  overrides?: { apiUrl?: string; apiToken?: string; projectId?: number }
): FlagForgeConfig | null {
  for (const root of workspaceRoots) {
    const candidate = path.join(root, ".flagforge.json");
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf-8"));
        return {
          apiUrl: overrides?.apiUrl || parsed.apiUrl || "http://127.0.0.1:8000",
          apiToken: overrides?.apiToken || parsed.apiToken || "",
          projectId: overrides?.projectId || parsed.projectId || 0,
          projectName: parsed.projectName || "FlagForge Studio",
          environments: parsed.environments || {},
        };
      } catch {
        // Ignore malformed config and keep searching
      }
    }
  }
  if (overrides?.apiToken && overrides?.projectId) {
    return {
      apiUrl: overrides.apiUrl || "http://127.0.0.1:8000",
      apiToken: overrides.apiToken,
      projectId: overrides.projectId,
      environments: {},
    };
  }
  return null;
}

function requestJson<T>(
  baseUrl: string,
  method: string,
  apiPath: string,
  token: string,
  body?: unknown
): Promise<T> {
  return new Promise((resolve, reject) => {
    const fullUrl = new URL(apiPath, baseUrl);
    const isHttps = fullUrl.protocol === "https:";
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const authHeader =
      token.startsWith("Token ") || token.startsWith("Api-Key ")
        ? token
        : `Token ${token}`;

    const req = (isHttps ? https : http).request(
      fullUrl,
      {
        method,
        headers: {
          Accept: "application/json",
          Authorization: authHeader,
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: 8000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          if ((res.statusCode || 500) >= 400) {
            reject(new Error(`Flagsmith HTTP ${res.statusCode}: ${text}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : ({} as T));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("Request to self-hosted Flagsmith timed out"));
    });
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

export class FlagsmithAdminClient {
  constructor(private readonly config: FlagForgeConfig) {}

  getBaseUrl(): string {
    return this.config.apiUrl;
  }

  getEnvironmentNames(): string[] {
    return Object.keys(this.config.environments);
  }

  getEnvironmentKey(envName: string): string | null {
    return this.config.environments[envName]?.apiKey ?? null;
  }

  async listFlags(envName: string): Promise<FeatureStateInfo[]> {
    const envKey = this.getEnvironmentKey(envName);
    if (!envKey) {
      return [];
    }

    const [featuresResp, statesResp] = await Promise.all([
      requestJson<{ results?: any[] } | any[]>(
        this.config.apiUrl,
        "GET",
        `/api/v1/projects/${this.config.projectId}/features/?page_size=200`,
        this.config.apiToken
      ),
      requestJson<{ results?: any[] } | any[]>(
        this.config.apiUrl,
        "GET",
        `/api/v1/environments/${envKey}/featurestates/?page_size=200`,
        this.config.apiToken
      ),
    ]);

    const features = Array.isArray(featuresResp)
      ? featuresResp
      : featuresResp.results || [];
    const states = Array.isArray(statesResp)
      ? statesResp
      : statesResp.results || [];

    const stateByFeatureId = new Map<number, any>();
    for (const st of states) {
      if (!st.feature_segment && !st.identity) {
        stateByFeatureId.set(st.feature, st);
      }
    }

    return features.map((feat) => {
      const st = stateByFeatureId.get(feat.id);
      const mvOptions = Array.isArray(feat.multivariate_options)
        ? feat.multivariate_options
        : [];
      const mvStateValues = Array.isArray(st?.multivariate_feature_state_values)
        ? st.multivariate_feature_state_values
        : [];
      const allocByOptionId = new Map<number, number>();
      for (const mv of mvStateValues) {
        allocByOptionId.set(
          mv.multivariate_feature_option,
          mv.percentage_allocation
        );
      }

      const variants = mvOptions.map((opt: any) => ({
        id: opt.id,
        value: String(opt.string_value ?? opt.integer_value ?? opt.boolean_value ?? ""),
        allocation:
          allocByOptionId.get(opt.id) ?? opt.default_percentage_allocation ?? 0,
      }));

      return {
        stateId: st?.id ?? 0,
        featureId: feat.id,
        name: feat.name,
        type: feat.type,
        description: feat.description || "",
        enabled: Boolean(st?.enabled ?? feat.default_enabled),
        value: st?.feature_state_value ?? feat.initial_value ?? null,
        variants,
      };
    });
  }

  async toggleFlag(envName: string, flag: FeatureStateInfo): Promise<void> {
    const envKey = this.getEnvironmentKey(envName);
    if (!envKey || !flag.stateId) {
      throw new Error(`Missing feature state for ${flag.name} in ${envName}`);
    }
    await requestJson(
      this.config.apiUrl,
      "PATCH",
      `/api/v1/environments/${envKey}/featurestates/${flag.stateId}/`,
      this.config.apiToken,
      { enabled: !flag.enabled }
    );
  }

  async createFlag(name: string, description: string): Promise<void> {
    await requestJson(
      this.config.apiUrl,
      "POST",
      `/api/v1/projects/${this.config.projectId}/features/`,
      this.config.apiToken,
      {
        name,
        description,
        type: "STANDARD",
        default_enabled: false,
        initial_value: "",
      }
    );
  }

  async listExperiments(envName: string): Promise<ExperimentInfo[]> {
    const envKey = this.getEnvironmentKey(envName);
    if (!envKey) {
      return [];
    }
    const resp = await requestJson<{ results?: any[] } | any[]>(
      this.config.apiUrl,
      "GET",
      `/api/v1/environments/${envKey}/experiments/`,
      this.config.apiToken
    );
    const items = Array.isArray(resp) ? resp : resp.results || [];
    const output: ExperimentInfo[] = [];

    for (const exp of items) {
      let variants: ExperimentVariantResult[] = [];
      try {
        const resData = await requestJson<{ results?: any }>(
          this.config.apiUrl,
          "GET",
          `/api/v1/environments/${envKey}/experiments/${exp.id}/results/`,
          this.config.apiToken
        );
        const metrics = resData?.results?.payload?.metrics || [];
        const variantsMap = metrics[0]?.variants;
        const inferenceMap = metrics[0]?.inference || {};
        if (variantsMap && typeof variantsMap === "object" && !Array.isArray(variantsMap)) {
          variants = Object.entries(variantsMap).map(([key, stats]: [string, any]) => {
            const n = Number(stats?.n ?? 0);
            const sum = Number(stats?.sum ?? 0);
            const inf = inferenceMap[key];
            return {
              name: key,
              exposures: n,
              conversions: sum,
              rate: n > 0 ? sum / n : 0,
              chanceToBeatControl:
                inf?.chance_to_win !== undefined && inf?.chance_to_win !== null
                  ? Number(inf.chance_to_win)
                  : null,
            };
          });
        }
      } catch {
        // Results may not be computed yet
      }

      output.push({
        id: exp.id,
        name: exp.name,
        featureName: exp.feature?.name || "",
        featureId: exp.feature?.id || 0,
        hypothesis: exp.hypothesis || "",
        status: exp.status,
        variants,
      });
    }
    return output;
  }
}
