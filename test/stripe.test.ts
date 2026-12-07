import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { loadContract } from "../src/contract/load.js";
import { STRIPE_PLANTED_BUGS, startStripeMerchant } from "../src/demo/stripe-merchant.js";
import { formatTerminal } from "../src/report/format.js";
import { runContract } from "../src/runner/run.js";
import { startSimulator } from "../src/simulator/server.js";

const contract = loadContract("contracts/stripe.payment-intents.yaml");

test("stripe create uses the secret key as basic username and replays Idempotency-Key", async () => {
  const simulator = await startSimulator(contract);
  try {
    const first = await postIntent(simulator.gatewayUrl, "idem_one");
    assert.equal(first.status, 200);
    const created = first.json as { id?: string; status?: string; currency?: string; object?: string };
    assert.equal(created.object, "payment_intent");
    assert.equal(created.status, "requires_payment_method");
    assert.equal(created.currency, "usd");
    assert.equal(created.id?.startsWith("pi_"), true);

    const replay = await postIntent(simulator.gatewayUrl, "idem_one");
    assert.equal(replay.status, 200);
    assert.equal((replay.json as { id?: string }).id, created.id);

    const second = await postIntent(simulator.gatewayUrl, "idem_two");
    assert.equal(second.status, 200);
    assert.notEqual((second.json as { id?: string }).id, created.id);

    const missing = await postIntent(simulator.gatewayUrl, undefined);
    assert.equal(missing.status, 400);

    const wrongPassword = await postIntent(simulator.gatewayUrl, "idem_auth", "sk_test_shipcert:nope");
    assert.equal(wrongPassword.status, 401);
  } finally {
    await simulator.close();
  }
});

test("stripe webhook signature is t.payload, not the raw body alone", async () => {
  const simulator = await startSimulator(contract);
  try {
    const created = await postIntent(simulator.gatewayUrl, "idem_hook");
    const orderId = (created.json as { id: string }).id;
    await postJson(`${simulator.controlUrl}/authorize`, { orderId, method: "card" });
    await postJson(`${simulator.controlUrl}/capture`, { orderId });
    const built = await postJson(`${simulator.controlUrl}/webhook-payload`, {
      orderId,
      event: "payment_intent.succeeded",
      tamper: false,
    });
    const body = built.json as { body: string; headers: Record<string, string> };
    const header = body.headers["Stripe-Signature"] ?? "";
    const timestamp = header.split(",").find((part) => part.startsWith("t="))?.slice(2);
    const v1 = header.split(",").find((part) => part.startsWith("v1="))?.slice(3);
    assert.ok(timestamp);
    assert.ok(v1);
    const expected = createHmac("sha256", "whsec_shipcert_test")
      .update(`${timestamp}.${body.body}`)
      .digest("hex");
    assert.equal(v1, expected);
    const rawOnly = createHmac("sha256", "whsec_shipcert_test").update(body.body).digest("hex");
    assert.notEqual(v1, rawOnly);
    const parsed = JSON.parse(body.body) as { id: string; type: string; data: { object: { status: string } } };
    assert.equal(parsed.type, "payment_intent.succeeded");
    assert.equal(parsed.data.object.status, "succeeded");
    assert.equal(parsed.id.startsWith("evt_"), true);
    assert.equal(body.headers["x-razorpay-event-id"], undefined);
  } finally {
    await simulator.close();
  }
});

test("the fixed stripe merchant passes every PaymentIntent rule", { timeout: 30_000 }, async () => {
  const merchant = await startStripeMerchant({ mode: "fixed" });
  try {
    const report = await runContract({ contract, merchantUrl: merchant.url });
    assert.equal(report.failed, 0, formatTerminal(report));
    assert.equal(report.rules.length, 5);
  } finally {
    await merchant.close();
  }
});

test("the buggy stripe merchant fails only the three planted bugs", { timeout: 30_000 }, async () => {
  const merchant = await startStripeMerchant({ mode: "buggy" });
  try {
    const report = await runContract({ contract, merchantUrl: merchant.url });
    const failed = report.rules.filter((rule) => rule.status === "fail").map((rule) => rule.id);
    assert.deepEqual(failed, [...STRIPE_PLANTED_BUGS], formatTerminal(report));
  } finally {
    await merchant.close();
  }
});

async function postIntent(
  gatewayUrl: string,
  key: string | undefined,
  userpass = "sk_test_shipcert:",
): Promise<{ status: number; json: unknown }> {
  const body = new URLSearchParams();
  body.set("amount", "2000");
  body.set("currency", "usd");
  body.set("metadata[shipcert_attempt]", key ?? "none");
  const headers: Record<string, string> = {
    authorization: `Basic ${Buffer.from(userpass).toString("base64")}`,
    "content-type": "application/x-www-form-urlencoded",
  };
  if (key) headers["idempotency-key"] = key;
  const response = await fetch(`${gatewayUrl}/v1/payment_intents`, { method: "POST", headers, body });
  const json: unknown = await response.json().catch(() => null);
  return { status: response.status, json };
}

async function postJson(url: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as unknown };
}
