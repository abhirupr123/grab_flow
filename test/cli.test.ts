import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "../src/cli.js";

test("rules prints the contract id and a documentation URL", async () => {
  let stdout = "";
  let stderr = "";
  const code = await main(["rules", "--contract", "contracts/razorpay.payments.yaml"], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  assert.equal(code, 0, stderr);
  assert.match(stdout, /razorpay\.payments/);
  assert.match(stdout, /payment\.reconcile-pending/);
  assert.match(stdout, /https:\/\/razorpay.com\/docs\/api\/orders\/create\//);
});

test("verify without a merchant is a usage error", async () => {
  let stderr = "";
  const code = await main(["verify", "--contract", "contracts/razorpay.payments.yaml"], {
    stdout: () => undefined,
    stderr: (text) => {
      stderr += text;
    },
  });
  assert.equal(code, 2);
  assert.match(stderr, /--merchant is required/);
});

test("compile --dry-run prints the prompt and writes nothing", async () => {
  let stdout = "";
  const code = await main(
    ["compile", "--checklist", "examples/razorpay-go-live-checklist.md", "--dry-run"],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => undefined,
    },
  );
  assert.equal(code, 0);
  assert.match(stdout, /SYSTEM/);
  assert.match(stdout, /https:\/\/razorpay.com\/docs\/api\/orders\/create\//);
});
