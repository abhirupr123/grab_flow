import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TranscriptEntry } from "../simulator/server.js";

export type Assertion = {
  name: string;
  ok: boolean;
  expected: unknown;
  actual: unknown;
};

export type RuleResult = {
  id: string;
  title: string;
  description: string;
  severity: "critical" | "high" | "medium";
  docs: string[];
  fault: string;
  status: "pass" | "fail";
  durationMs: number;
  assertions: Assertion[];
  evidence: string[];
  transcript: TranscriptEntry[];
};

export type Report = {
  tool: "shipcert";
  version: string;
  contractId: string;
  provider: string;
  title: string;
  merchantUrl: string;
  gatewayUrl: string;
  startedAt: string;
  finishedAt: string;
  verdict: "pass" | "fail";
  passed: number;
  failed: number;
  rules: RuleResult[];
};

export function formatTerminal(report: Report, options: { color?: boolean } = {}): string {
  const color = options.color === true;
  const lines = [
    `shipcert  ${report.contractId}`,
    `merchant  ${report.merchantUrl}`,
    `gateway   ${report.gatewayUrl}`,
    "",
  ];
  for (const rule of report.rules) {
    const label = rule.status === "pass" ? paint("PASS", "32", color) : paint("FAIL", "31", color);
    lines.push(`${label}  ${rule.id}  ${rule.durationMs}ms`);
    lines.push(`      ${rule.title}`);
    if (rule.status === "fail") {
      lines.push(`      fault: ${rule.fault}`);
      for (const line of rule.evidence) lines.push(`      ${line}`);
      for (const doc of rule.docs) lines.push(`      doc: ${doc}`);
    }
  }
  lines.push("");
  lines.push(`${report.passed} passed, ${report.failed} failed`);
  lines.push("");
  return lines.join("\n");
}

export function formatMarkdown(report: Report): string {
  const lines = [
    `# shipcert report: ${report.contractId}`,
    "",
    `Verdict: **${report.verdict}** (${report.passed} passed, ${report.failed} failed)`,
    "",
    `- Merchant: \`${report.merchantUrl}\``,
    `- Gateway: \`${report.gatewayUrl}\``,
    `- Started: ${report.startedAt}`,
    `- Finished: ${report.finishedAt}`,
    "",
  ];
  for (const rule of report.rules) {
    lines.push(`## ${rule.status.toUpperCase()} \`${rule.id}\``);
    lines.push("");
    lines.push(rule.title);
    lines.push("");
    lines.push(rule.description);
    lines.push("");
    lines.push(`- Severity: ${rule.severity}`);
    lines.push(`- Fault: ${rule.fault}`);
    lines.push(`- Duration: ${rule.durationMs}ms`);
    if (rule.assertions.length > 0) {
      lines.push("- Assertions:");
      for (const check of rule.assertions) {
        lines.push(
          `  - ${check.ok ? "pass" : "fail"} \`${check.name}\`: expected \`${JSON.stringify(check.expected)}\`, got \`${JSON.stringify(check.actual)}\``,
        );
      }
    }
    if (rule.evidence.length > 0) {
      lines.push("- Evidence:");
      for (const line of rule.evidence) lines.push(`  - ${line}`);
    }
    lines.push("- Docs:");
    for (const doc of rule.docs) lines.push(`  - ${doc}`);
    lines.push("");
  }
  return lines.join("\n");
}

export function formatHtml(report: Report): string {
  const rules = report.rules
    .map((rule) => {
      const evidence =
        rule.evidence.length === 0
          ? ""
          : `<pre>${escapeHtml(rule.evidence.join("\n"))}</pre>`;
      const docs = rule.docs
        .map((doc) => `<li><a href="${escapeHtml(doc)}">${escapeHtml(doc)}</a></li>`)
        .join("");
      return `<section class="${rule.status}">
        <h2><span class="${rule.status}">${rule.status.toUpperCase()}</span> ${escapeHtml(rule.id)}</h2>
        <p>${escapeHtml(rule.title)}</p>
        <p>${escapeHtml(rule.description)}</p>
        <p>Fault: ${escapeHtml(rule.fault)} · ${rule.durationMs}ms · ${escapeHtml(rule.severity)}</p>
        ${evidence}
        <ul>${docs}</ul>
      </section>`;
    })
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>shipcert report: ${escapeHtml(report.contractId)}</title>
  <style>
    :root { color-scheme: light; }
    body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 2rem auto; max-width: 48rem; line-height: 1.45; color: #1c1917; }
    h1 { font-size: 1.4rem; }
    a { color: #143d66; }
    .pass { color: #0a7a32; }
    .fail { color: #b42318; }
    pre { background: #f5f5f4; padding: 0.75rem 1rem; overflow: auto; font-family: ui-monospace, monospace; font-size: 0.85rem; }
    section { border-top: 1px solid #e7e5e4; padding-top: 0.5rem; }
  </style>
</head>
<body>
  <h1>shipcert report: ${escapeHtml(report.contractId)}</h1>
  <p class="${report.verdict}">${report.verdict.toUpperCase()} · ${report.passed} passed, ${report.failed} failed</p>
  <p>Merchant <code>${escapeHtml(report.merchantUrl)}</code><br>Gateway <code>${escapeHtml(report.gatewayUrl)}</code></p>
  ${rules}
</body>
</html>
`;
}

export function writeReport(dir: string, report: Report): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(dir, "report.md"), formatMarkdown(report));
  writeFileSync(join(dir, "report.html"), formatHtml(report));
}

function paint(text: string, code: string, enabled: boolean): string {
  if (!enabled) return text;
  return `\u001b[${code}m${text}\u001b[0m`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
