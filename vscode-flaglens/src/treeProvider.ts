import * as vscode from "vscode";
import { ExperimentInfo, FeatureStateInfo } from "./flagsmithClient";

export type TreeNode = SectionNode | FlagNode | ExperimentNode | InfoNode;

class SectionNode extends vscode.TreeItem {
  constructor(
    public readonly sectionId: "env" | "flags" | "experiments",
    label: string,
    description?: string
  ) {
    super(label, vscode.TreeItemCollapsibleState.Expanded);
    this.description = description;
    this.contextValue = "section";
  }
}

export class FlagNode extends vscode.TreeItem {
  constructor(public readonly flag: FeatureStateInfo, envName: string) {
    super(flag.name, vscode.TreeItemCollapsibleState.None);
    const statusText = flag.enabled ? "ON" : "OFF";
    const variantSummary =
      flag.variants.length > 0
        ? ` | ${flag.variants.map((v) => `${v.value}:${v.allocation}%`).join(", ")}`
        : flag.value
        ? ` | ${String(flag.value)}`
        : "";
    this.description = `${statusText}${variantSummary}`;
    this.tooltip = new vscode.MarkdownString(
      `**${flag.name}** (${envName})\n\n- State: \`${statusText}\`\n- Type: \`${flag.type}\`\n- Description: ${flag.description || "_none_"}`
    );
    this.iconPath = new vscode.ThemeIcon(
      flag.enabled ? "pass-filled" : "circle-large-outline"
    );
    this.contextValue = "flagItem";
    this.command = {
      command: "flaglens.toggleFlag",
      title: "Toggle Flag",
      arguments: [this],
    };
  }
}

class ExperimentNode extends vscode.TreeItem {
  constructor(public readonly experiment: ExperimentInfo) {
    super(experiment.name, vscode.TreeItemCollapsibleState.None);
    let summary = `${experiment.status.toUpperCase()} (${experiment.featureName})`;
    if (experiment.variants.length > 0) {
      const top = [...experiment.variants].sort(
        (a, b) => (b.chanceToBeatControl ?? 0) - (a.chanceToBeatControl ?? 0)
      )[0];
      const pct =
        top.chanceToBeatControl !== null && top.chanceToBeatControl !== undefined
          ? `${(top.chanceToBeatControl * 100).toFixed(1)}% win prob`
          : `${(top.rate * 100).toFixed(1)}% conv`;
      summary = `${experiment.status.toUpperCase()} | ${top.name}: ${pct}`;
    }
    this.description = summary;
    this.iconPath = new vscode.ThemeIcon("beaker");
    this.tooltip = new vscode.MarkdownString(
      `**${experiment.name}**\n\nFeature: \`${experiment.featureName}\`\n\nHypothesis: ${experiment.hypothesis}`
    );
    this.contextValue = "experimentItem";
  }
}

class InfoNode extends vscode.TreeItem {
  constructor(label: string, description: string, command?: vscode.Command) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.command = command;
  }
}

export class FlagLensTreeProvider
  implements vscode.TreeDataProvider<TreeNode>
{
  private readonly onDidChangeEmitter = new vscode.EventEmitter<
    TreeNode | undefined | void
  >();
  readonly onDidChangeTreeData = this.onDidChangeEmitter.event;

  private activeEnv = "Development";
  private flags: FeatureStateInfo[] = [];
  private experiments: ExperimentInfo[] = [];
  private statusMessage = "Connecting...";

  updateState(params: {
    activeEnv: string;
    flags: FeatureStateInfo[];
    experiments: ExperimentInfo[];
    statusMessage?: string;
  }): void {
    this.activeEnv = params.activeEnv;
    this.flags = params.flags;
    this.experiments = params.experiments;
    this.statusMessage = params.statusMessage || "Connected";
    this.onDidChangeEmitter.fire();
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: TreeNode): TreeNode[] {
    if (!element) {
      return [
        new SectionNode("env", "Environment", this.activeEnv),
        new SectionNode(
          "flags",
          "Feature Flags",
          `${this.flags.length} flags`
        ),
        new SectionNode(
          "experiments",
          "Experiments",
          `${this.experiments.length} active`
        ),
      ];
    }

    if (element instanceof SectionNode) {
      if (element.sectionId === "env") {
        return [
          new InfoNode("Active Environment", this.activeEnv, {
            command: "flaglens.switchEnvironment",
            title: "Switch Environment",
          }),
          new InfoNode("Status", this.statusMessage),
          new InfoNode("AI Rollout Agent", "Analyze & approve rollout", {
            command: "flaglens.runAgent",
            title: "Run AI Rollout Agent",
          }),
        ];
      }
      if (element.sectionId === "flags") {
        return this.flags.map((flag) => new FlagNode(flag, this.activeEnv));
      }
      if (element.sectionId === "experiments") {
        if (this.experiments.length === 0) {
          return [new InfoNode("No experiments found", "Run setup or simulator")];
        }
        return this.experiments.map((exp) => new ExperimentNode(exp));
      }
    }
    return [];
  }
}
