import * as vscode from "vscode";

export interface FlagReference {
  flagName: string;
  range: vscode.Range;
  line: number;
}

const FLAGSMITH_CALL_PATTERNS: RegExp[] = [
  /\b(?:hasFeature|has_feature|getValue|get_feature_value|getFlag|evaluateFlag)\s*\(\s*["']([a-zA-Z0-9_.-]+)["']/g,
  /flagsmith\.(?:hasFeature|getValue|getState)\s*\(\s*["']([a-zA-Z0-9_.-]+)["']/g,
  /flags\.isFeatureEnabled\s*\(\s*["']([a-zA-Z0-9_.-]+)["']/g,
  /flags\.getFeatureValue\s*\(\s*["']([a-zA-Z0-9_.-]+)["']/g,
];

export function scanDocumentForFlags(
  document: vscode.TextDocument
): FlagReference[] {
  const results: FlagReference[] = [];
  const seen = new Set<string>();

  for (let lineIdx = 0; lineIdx < document.lineCount; lineIdx++) {
    const lineText = document.lineAt(lineIdx).text;
    for (const pattern of FLAGSMITH_CALL_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(lineText)) !== null) {
        const flagName = match[1];
        const nameStart = match.index + match[0].lastIndexOf(flagName);
        const key = `${lineIdx}:${nameStart}:${flagName}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        results.push({
          flagName,
          line: lineIdx,
          range: new vscode.Range(
            lineIdx,
            nameStart,
            lineIdx,
            nameStart + flagName.length
          ),
        });
      }
    }
  }
  return results;
}
