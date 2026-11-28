import { execFile } from "child_process";
import * as path from "path";
import * as vscode from "vscode";
import { scanDocumentForFlags } from "./flagScanner";
import {
  ExperimentInfo,
  FeatureStateInfo,
  FlagsmithAdminClient,
  loadConfigFromWorkspace,
} from "./flagsmithClient";
import { FlagLensTreeProvider, FlagNode } from "./treeProvider";

const SUPPORTED_LANGUAGES = [
  "javascript",
  "typescript",
  "javascriptreact",
  "typescriptreact",
  "python",
  "html",
];

class FlagLensState {
  client: FlagsmithAdminClient | null = null;
  activeEnv = "Development";
  flags = new Map<string, FeatureStateInfo>();
  experiments = new Map<string, ExperimentInfo>();
  readonly codeLensChanged = new vscode.EventEmitter<void>();
}

function formatFlagInlineSummary(
  flag: FeatureStateInfo,
  experiment: ExperimentInfo | undefined,
  envName: string
): string {
  const badge = flag.enabled ? "ON" : "OFF";
  const parts = [`[${envName}] ${flag.name}: ${badge}`];

  if (flag.variants.length > 0) {
    const controlPct = Math.max(
      0,
      100 - flag.variants.reduce((acc, v) => acc + v.allocation, 0)
    );
    const variantStr = [
      `${String(flag.value ?? "control")} (${controlPct}%)`,
      ...flag.variants.map((v) => `${v.value} (${v.allocation}%)`),
    ].join(" / ");
    parts.push(`Variants: ${variantStr}`);
  } else if (flag.value !== null && flag.value !== "") {
    parts.push(`Value: "${String(flag.value)}"`);
  }

  if (experiment) {
    let expText = `Experiment: ${experiment.status}`;
    if (experiment.variants.length > 0) {
      const sorted = [...experiment.variants].sort(
        (a, b) => (b.chanceToBeatControl ?? 0) - (a.chanceToBeatControl ?? 0)
      );
      const leader = sorted[0];
      if (
        leader.chanceToBeatControl !== null &&
        leader.chanceToBeatControl !== undefined
      ) {
        expText += ` | Leader ${leader.name}: ${(
          leader.chanceToBeatControl * 100
        ).toFixed(1)}% win prob`;
      }
    }
    parts.push(expText);
  }
  return parts.join(" | ");
}

function getWorkspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
}

export function activate(context: vscode.ExtensionContext): void {
  const state = new FlagLensState();
  const treeProvider = new FlagLensTreeProvider();
  const diagnostics =
    vscode.languages.createDiagnosticCollection("flaglens");

  context.subscriptions.push(
    diagnostics,
    vscode.window.registerTreeDataProvider("flaglens.flagsView", treeProvider)
  );

  const refreshDiagnostics = (doc?: vscode.TextDocument): void => {
    const docs = doc ? [doc] : vscode.workspace.textDocuments;
    for (const d of docs) {
      if (!SUPPORTED_LANGUAGES.includes(d.languageId)) {
        continue;
      }
      if (!state.client || state.flags.size === 0) {
        diagnostics.delete(d.uri);
        continue;
      }
      const refs = scanDocumentForFlags(d);
      const docDiags: vscode.Diagnostic[] = [];
      for (const ref of refs) {
        if (!state.flags.has(ref.flagName)) {
          const diag = new vscode.Diagnostic(
            ref.range,
            `Flag '${ref.flagName}' does not exist in self-hosted Flagsmith.`,
            vscode.DiagnosticSeverity.Warning
          );
          diag.source = "FlagLens";
          diag.code = `missing-flag:${ref.flagName}`;
          docDiags.push(diag);
        }
      }
      diagnostics.set(d.uri, docDiags);
    }
  };

  const refreshAll = async (): Promise<void> => {
    const cfgSetting = vscode.workspace.getConfiguration("flaglens");
    const config = loadConfigFromWorkspace(getWorkspaceRoots(), {
      apiUrl: cfgSetting.get<string>("apiUrl"),
      apiToken: cfgSetting.get<string>("apiToken"),
      projectId: cfgSetting.get<number>("projectId"),
    });

    if (!config || !config.apiToken || !config.projectId) {
      state.client = null;
      treeProvider.updateState({
        activeEnv: state.activeEnv,
        flags: [],
        experiments: [],
        statusMessage: "Run setup.ps1 to generate .flagforge.json",
      });
      return;
    }

    state.client = new FlagsmithAdminClient(config);
    const envs = state.client.getEnvironmentNames();
    if (envs.length > 0 && !envs.includes(state.activeEnv)) {
      state.activeEnv = envs[0];
    }

    try {
      const [flags, experiments] = await Promise.all([
        state.client.listFlags(state.activeEnv),
        state.client.listExperiments(state.activeEnv),
      ]);
      state.flags.clear();
      for (const flag of flags) {
        state.flags.set(flag.name, flag);
      }
      state.experiments.clear();
      for (const exp of experiments) {
        state.experiments.set(exp.featureName, exp);
      }
      treeProvider.updateState({
        activeEnv: state.activeEnv,
        flags,
        experiments,
        statusMessage: `Connected (${config.apiUrl})`,
      });
      state.codeLensChanged.fire();
      refreshDiagnostics();
    } catch (err: any) {
      treeProvider.updateState({
        activeEnv: state.activeEnv,
        flags: [],
        experiments: [],
        statusMessage: `Offline: ${err?.message || String(err)}`,
      });
    }
  };

  const codeLensProvider: vscode.CodeLensProvider = {
    onDidChangeCodeLenses: state.codeLensChanged.event,
    provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
      if (!state.client) {
        return [];
      }
      const refs = scanDocumentForFlags(document);
      const lenses: vscode.CodeLens[] = [];

      for (const ref of refs) {
        const lineRange = new vscode.Range(ref.line, 0, ref.line, 0);
        const flag = state.flags.get(ref.flagName);
        if (flag) {
          const exp = state.experiments.get(flag.name);
          lenses.push(
            new vscode.CodeLens(lineRange, {
              title: `$(beaker) ${formatFlagInlineSummary(
                flag,
                exp,
                state.activeEnv
              )}`,
              command: "flaglens.toggleFlag",
              arguments: [flag],
              tooltip: "Click to toggle this flag in self-hosted Flagsmith",
            })
          );
        } else {
          lenses.push(
            new vscode.CodeLens(lineRange, {
              title: `$(warning) Flag '${ref.flagName}' missing in Flagsmith — Click to Create`,
              command: "flaglens.createMissingFlag",
              arguments: [ref.flagName],
            })
          );
        }
      }
      return lenses;
    },
  };

  const hoverProvider: vscode.HoverProvider = {
    provideHover(
      document: vscode.TextDocument,
      position: vscode.Position
    ): vscode.Hover | null {
      const refs = scanDocumentForFlags(document);
      const hit = refs.find((r) => r.range.contains(position));
      if (!hit) {
        return null;
      }
      const flag = state.flags.get(hit.flagName);
      if (!flag) {
        return new vscode.Hover(
          new vscode.MarkdownString(
            `**FlagLens:** \`${hit.flagName}\` was not found in self-hosted Flagsmith.`
          )
        );
      }
      const exp = state.experiments.get(flag.name);
      const md = new vscode.MarkdownString();
      md.appendMarkdown(
        `### Flagsmith: \`${flag.name}\` (${state.activeEnv})\n\n`
      );
      md.appendMarkdown(
        `- **Status:** ${flag.enabled ? "Enabled" : "Disabled"}\n`
      );
      md.appendMarkdown(`- **Type:** \`${flag.type}\`\n`);
      if (flag.value !== null && flag.value !== "") {
        md.appendMarkdown(`- **Value:** \`${String(flag.value)}\`\n`);
      }
      if (flag.variants.length > 0) {
        md.appendMarkdown(
          `- **Variants:** ${flag.variants
            .map((v) => `\`${v.value}\` (${v.allocation}%)`)
            .join(", ")}\n`
        );
      }
      if (exp) {
        md.appendMarkdown(
          `\n**Experiment:** *${exp.name}* (\`${exp.status}\`)\n\n${exp.hypothesis}\n`
        );
      }
      return new vscode.Hover(md);
    },
  };

  const codeActionProvider: vscode.CodeActionProvider = {
    provideCodeActions(
      _document: vscode.TextDocument,
      _range: vscode.Range | vscode.Selection,
      context: vscode.CodeActionContext
    ): vscode.CodeAction[] {
      const actions: vscode.CodeAction[] = [];
      for (const diag of context.diagnostics) {
        if (
          typeof diag.code === "string" &&
          diag.code.startsWith("missing-flag:")
        ) {
          const flagName = diag.code.slice("missing-flag:".length);
          const fix = new vscode.CodeAction(
            `Create '${flagName}' in self-hosted Flagsmith`,
            vscode.CodeActionKind.QuickFix
          );
          fix.command = {
            command: "flaglens.createMissingFlag",
            title: "Create Flag in Self-Hosted Flagsmith",
            arguments: [flagName],
          };
          fix.diagnostics = [diag];
          fix.isPreferred = true;
          actions.push(fix);
        }
      }
      return actions;
    },
  };

  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(
      SUPPORTED_LANGUAGES,
      codeLensProvider
    ),
    vscode.languages.registerHoverProvider(SUPPORTED_LANGUAGES, hoverProvider),
    vscode.languages.registerCodeActionsProvider(
      SUPPORTED_LANGUAGES,
      codeActionProvider
    ),
    vscode.workspace.onDidOpenTextDocument(refreshDiagnostics),
    vscode.workspace.onDidChangeTextDocument((e) =>
      refreshDiagnostics(e.document)
    ),
    vscode.commands.registerCommand("flaglens.refresh", refreshAll),
    vscode.commands.registerCommand("flaglens.switchEnvironment", async () => {
      if (!state.client) {
        return;
      }
      const envs = state.client.getEnvironmentNames();
      const picked = await vscode.window.showQuickPick(envs, {
        placeHolder: "Select self-hosted Flagsmith environment",
      });
      if (picked && picked !== state.activeEnv) {
        state.activeEnv = picked;
        await refreshAll();
      }
    }),
    vscode.commands.registerCommand(
      "flaglens.toggleFlag",
      async (arg?: FeatureStateInfo | FlagNode) => {
        if (!state.client || !arg) {
          return;
        }
        const flag = arg instanceof FlagNode ? arg.flag : arg;
        await state.client.toggleFlag(state.activeEnv, flag);
        vscode.window.showInformationMessage(
          `FlagLens: Toggled '${flag.name}' in ${state.activeEnv}.`
        );
        await refreshAll();
      }
    ),
    vscode.commands.registerCommand(
      "flaglens.createMissingFlag",
      async (flagName?: string) => {
        if (!state.client || !flagName) {
          return;
        }
        await state.client.createFlag(
          flagName,
          "Created directly from VS Code FlagLens Quick Fix"
        );
        vscode.window.showInformationMessage(
          `FlagLens: Created '${flagName}' in self-hosted Flagsmith.`
        );
        await refreshAll();
      }
    ),
    vscode.commands.registerCommand("flaglens.openUi", async () => {
      const url = state.client?.getBaseUrl() || "http://127.0.0.1:8000";
      await vscode.env.openExternal(vscode.Uri.parse(url));
    }),
    vscode.commands.registerCommand("flaglens.runAgent", async () => {
      const roots = getWorkspaceRoots();
      if (roots.length === 0) {
        vscode.window.showErrorMessage("Open the toggle-wars workspace first.");
        return;
      }
      const agentScript = path.join(roots[0], "agent", "flag_agent.py");
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "FlagForge AI Agent: Auditing flags & experiment results...",
        },
        () =>
          new Promise<void>((resolve) => {
            execFile(
              "python",
              [agentScript, "propose", "--json"],
              { cwd: roots[0] },
              async (err, stdout, stderr) => {
                if (err) {
                  vscode.window.showErrorMessage(
                    `FlagForge Agent error: ${stderr || err.message}`
                  );
                  resolve();
                  return;
                }
                try {
                  const plan = JSON.parse(stdout);
                  const summary = String(plan.summary || "No actions proposed.");
                  const actions = Array.isArray(plan.actions) ? plan.actions : [];
                  if (actions.length === 0) {
                    vscode.window.showInformationMessage(summary);
                    resolve();
                    return;
                  }
                  const choice = await vscode.window.showWarningMessage(
                    `FlagForge AI Proposal (Human Approval Required): ${summary}`,
                    { modal: true },
                    "Approve & Apply"
                  );
                  if (choice === "Approve & Apply") {
                    execFile(
                      "python",
                      [agentScript, "apply", "--yes"],
                      { cwd: roots[0] },
                      async (applyErr, applyOut, applyStderr) => {
                        if (applyErr) {
                          vscode.window.showErrorMessage(
                            `Apply failed: ${applyStderr || applyErr.message}`
                          );
                        } else {
                          vscode.window.showInformationMessage(
                            applyOut.trim() || "Approved changes applied!"
                          );
                          await refreshAll();
                        }
                        resolve();
                      }
                    );
                    return;
                  }
                } catch (parseErr: any) {
                  vscode.window.showErrorMessage(
                    `Failed to parse agent proposal: ${parseErr?.message}`
                  );
                }
                resolve();
              }
            );
          })
      );
    })
  );

  void refreshAll();
}

export function deactivate(): void {}
