import { fileURLToPath } from "node:url";
import { loadContract } from "../contract/load.js";
import { formatTerminal, writeReport } from "../report/format.js";
import { runContract } from "../runner/run.js";
import { errorMessage } from "../text.js";
import { PLANTED_BUGS, startMerchant, type MerchantMode } from "./merchant.js";
import { STRIPE_PLANTED_BUGS, startStripeMerchant } from "./stripe-merchant.js";

const razorpayContract = fileURLToPath(new URL("../../contracts/razorpay.payments.yaml", import.meta.url));
const stripeContract = fileURLToPath(new URL("../../contracts/stripe.payment-intents.yaml", import.meta.url));

export async function runDemo(mode: MerchantMode, provider: "razorpay" | "stripe" = "razorpay"): Promise<number> {
  const merchant =
    provider === "stripe" ? await startStripeMerchant({ mode }) : await startMerchant({ mode });
  const reportDir = provider === "stripe" ? `shipcert-report/stripe-${mode}` : `shipcert-report/${mode}`;
  const planted = provider === "stripe" ? STRIPE_PLANTED_BUGS : PLANTED_BUGS;
  try {
    const contract = loadContract(provider === "stripe" ? stripeContract : razorpayContract);
    const report = await runContract({ contract, merchantUrl: merchant.url });
    writeReport(reportDir, report);
    process.stdout.write(
      formatTerminal(report, { color: process.stdout.isTTY === true && !process.env.NO_COLOR }),
    );
    const actual = report.rules.filter((rule) => rule.status === "fail").map((rule) => rule.id);
    const expected = mode === "buggy" ? [...planted] : [];
    const same = actual.length === expected.length && actual.every((id, index) => id === expected[index]);
    if (!same) {
      process.stderr.write(
        `Demo check failed for mode=${mode}.\nExpected failing rules: ${expected.join(", ") || "(none)"}\nActual failing rules: ${actual.join(", ") || "(none)"}\n`,
      );
      return 1;
    }
    if (mode === "buggy") {
      process.stdout.write(
        `Demo check: red, as expected. Failing rules: ${expected.join(", ")}.\nReport: ${reportDir}\n`,
      );
    } else {
      process.stdout.write(`Demo check: green. All ${report.passed} rules passed.\nReport: ${reportDir}\n`);
    }
    return 0;
  } finally {
    await merchant.close();
  }
}

const entry = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (entry.endsWith("/demo/run.ts") || entry.endsWith("/demo/run.js")) {
  const mode = process.argv.includes("--mode") ? process.argv[process.argv.indexOf("--mode") + 1] : undefined;
  const provider = process.argv.includes("--provider")
    ? process.argv[process.argv.indexOf("--provider") + 1]
    : "razorpay";
  if (mode !== "buggy" && mode !== "fixed") {
    process.stderr.write("Usage: demo/run --mode buggy|fixed [--provider razorpay|stripe]\n");
    process.exit(2);
  }
  if (provider !== "razorpay" && provider !== "stripe") {
    process.stderr.write("Usage: demo/run --mode buggy|fixed [--provider razorpay|stripe]\n");
    process.exit(2);
  }
  runDemo(mode, provider)
    .then((code) => {
      process.exit(code);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${errorMessage(err)}\n`);
      process.exit(1);
    });
}
