import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileChecklist, extractYaml } from "../src/compiler/compile.js";
import type { LlmClient } from "../src/compiler/llm.js";
import { loadContract } from "../src/contract/load.js";
import { startStripeMerchant } from "../src/demo/stripe-merchant.js";
import { formatTerminal } from "../src/report/format.js";
import { runContract } from "../src/runner/run.js";

const checklist = readFileSync("examples/stripe-go-live-checklist.md", "utf8");
const recorded = readFileSync("test/fixtures/stripe-model-response.md", "utf8");

test(
  "a recorded model response compiles to a contract and that contract verifies",
  { timeout: 30_000 },
  async () => {
    const llm: LlmClient = {
      provider: "scripted",
      complete: async () => recorded,
    };
    const drafted = await compileChecklist(checklist, llm);
    const reviewedYaml = readFileSync("contracts/stripe.payment-intents.yaml", "utf8").trim();
    assert.equal(extractYaml(recorded), reviewedYaml);
    const reviewed = loadContract("contracts/stripe.payment-intents.yaml");
    assert.equal(drafted.contract.metadata.id, reviewed.metadata.id);
    assert.deepEqual(
      drafted.contract.rules.map((rule) => rule.id),
      reviewed.rules.map((rule) => rule.id),
    );

    const merchant = await startStripeMerchant({ mode: "fixed" });
    try {
      const report = await runContract({ contract: drafted.contract, merchantUrl: merchant.url });
      assert.equal(report.failed, 0, formatTerminal(report));
      assert.equal(report.contractId, "stripe.payment-intents");
    } finally {
      await merchant.close();
    }
  },
);
