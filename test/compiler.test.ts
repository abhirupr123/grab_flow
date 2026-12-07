import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CompileError, compileChecklist, extractYaml } from "../src/compiler/compile.js";
import type { LlmClient } from "../src/compiler/llm.js";
import { buildCompilePrompt } from "../src/compiler/prompt.js";

const checklist = readFileSync("examples/razorpay-go-live-checklist.md", "utf8");
const contractYaml = readFileSync("contracts/razorpay.payments.yaml", "utf8");

test("a fenced draft that cites only checklist URLs becomes a contract", async () => {
  const llm: LlmClient = {
    provider: "scripted",
    complete: async () => `Here is the contract:\n\`\`\`yaml\n${contractYaml}\n\`\`\``,
  };
  const drafted = await compileChecklist(checklist, llm);
  assert.equal(drafted.contract.metadata.id, "razorpay.payments");
  assert.equal(extractYaml(`\`\`\`yaml\n${contractYaml}\n\`\`\``).includes("apiVersion:"), true);
});

test("a draft that invents a documentation URL is rejected", async () => {
  let calls = 0;
  const llm: LlmClient = {
    provider: "scripted",
    complete: async () => {
      calls += 1;
      return contractYaml.replaceAll(
        "https://razorpay.com/docs/api/orders/create/",
        "https://example.com/not-in-the-checklist",
      );
    },
  };
  await assert.rejects(() => compileChecklist(checklist, llm), CompileError);
  assert.equal(calls, 2);
});

test("dry-run prompt includes the checklist and does not call a model", () => {
  const prompt = buildCompilePrompt(checklist);
  assert.match(prompt.system, /shipcert.dev\/v1/);
  assert.match(prompt.user, /https:\/\/razorpay.com\/docs\/api\/orders\/create\//);
});
