import assert from "node:assert/strict";
import { test } from "node:test";
import { formatHtml, formatMarkdown, formatTerminal, type Report } from "../src/report/format.js";

const report: Report = {
  tool: "shipcert",
  version: "0.1.0",
  contractId: "razorpay.payments",
  provider: "razorpay",
  title: "Razorpay Orders and Payments go-live",
  merchantUrl: "http://127.0.0.1:3100",
  gatewayUrl: "http://127.0.0.1:4000",
  startedAt: "2026-12-06T00:00:00.000Z",
  finishedAt: "2026-12-06T00:00:01.000Z",
  verdict: "fail",
  passed: 1,
  failed: 1,
  rules: [
    {
      id: "receipt.unique",
      title: "Use a unique receipt",
      description: "Two attempts, two receipts.",
      severity: "high",
      docs: ["https://razorpay.com/docs/api/orders/create/"],
      fault: "none",
      status: "pass",
      durationMs: 12,
      assertions: [],
      evidence: [],
      transcript: [],
    },
    {
      id: "payment.reconcile-pending",
      title: "Do not fulfill an authorized payment from the redirect alone",
      description: "authorized is not captured.",
      severity: "critical",
      docs: ["https://razorpay.com/docs/developer-tools/integrations/standard-checkout/"],
      fault: "delay-capture",
      status: "fail",
      durationMs: 40,
      assertions: [{ name: "status", ok: false, expected: "pending", actual: "paid" }],
      evidence: ['status: expected "pending", got "paid"'],
      transcript: [],
    },
  ],
};

test("terminal, markdown, and html reports show the failure and the doc link", () => {
  const terminal = formatTerminal(report);
  assert.match(terminal, /PASS {2}receipt\.unique/);
  assert.match(terminal, /FAIL {2}payment\.reconcile-pending/);
  assert.match(terminal, /expected "pending", got "paid"/);
  assert.match(terminal, /1 passed, 1 failed/);
  assert.doesNotMatch(terminal, /\u001b/);

  const markdown = formatMarkdown(report);
  assert.match(markdown, /FAIL `payment\.reconcile-pending`/);
  assert.match(markdown, /standard-checkout/);

  const html = formatHtml(report);
  assert.match(html, /status: expected &quot;pending&quot;, got &quot;paid&quot;/);
  assert.match(html, /href="https:\/\/razorpay.com\/docs\/developer-tools\/integrations\/standard-checkout\/"/);
});
