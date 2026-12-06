import assert from "node:assert/strict";
import { test } from "node:test";
import { loadContract } from "../src/contract/load.js";
import { PLANTED_BUGS, startMerchant } from "../src/demo/merchant.js";
import { formatTerminal } from "../src/report/format.js";
import { runContract } from "../src/runner/run.js";

test("the fixed merchant passes every Razorpay rule", { timeout: 30_000 }, async () => {
  const merchant = await startMerchant({ mode: "fixed" });
  try {
    const report = await runContract({
      contract: loadContract("contracts/razorpay.payments.yaml"),
      merchantUrl: merchant.url,
    });
    assert.equal(report.failed, 0, formatTerminal(report));
    assert.equal(report.verdict, "pass");
    assert.equal(report.rules.length, 6);
  } finally {
    await merchant.close();
  }
});

test("the buggy merchant fails only the three planted bugs", { timeout: 30_000 }, async () => {
  const merchant = await startMerchant({ mode: "buggy" });
  try {
    const report = await runContract({
      contract: loadContract("contracts/razorpay.payments.yaml"),
      merchantUrl: merchant.url,
    });
    const failed = report.rules.filter((rule) => rule.status === "fail").map((rule) => rule.id);
    assert.deepEqual(failed, [...PLANTED_BUGS], formatTerminal(report));
  } finally {
    await merchant.close();
  }
});
