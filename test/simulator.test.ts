import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { loadContract } from "../src/contract/load.js";
import { startSimulator, type Simulator } from "../src/simulator/server.js";

const contract = loadContract("contracts/razorpay.payments.yaml");

function authHeader(): string {
  const token = Buffer.from(`${contract.credentials.keyId}:${contract.credentials.keySecret}`).toString("base64");
  return `Basic ${token}`;
}

async function postOrder(
  simulator: Simulator,
  body: Record<string, unknown>,
  init: { auth?: boolean } = {},
): Promise<{ status: number; json: Record<string, unknown> | null; error?: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${simulator.gatewayUrl}/v1/orders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(init.auth === false ? {} : { authorization: authHeader() }),
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return { status: 0, json: null, error: err };
  }
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: response.status, json };
}

test("orders, receipt replay, auth, capture, and signatures follow the contract", async () => {
  const simulator = await startSimulator(contract);
  try {
    const denied = await postOrder(simulator, { amount: 50000, currency: "INR", receipt: "rcpt_auth" }, { auth: false });
    assert.equal(denied.status, 401);

    const created = await postOrder(simulator, {
      amount: 50000,
      currency: "INR",
      receipt: "rcpt_demo_1",
      notes: { shipcert_attempt: "att_1" },
    });
    assert.equal(created.status, 200);
    assert.equal(created.json?.entity, "order");
    assert.equal(created.json?.amount, 50000);
    assert.equal(created.json?.status, "created");
    assert.equal(created.json?.currency, "INR");
    const orderId = created.json?.id;
    assert.equal(typeof orderId, "string");

    const duplicate = await postOrder(simulator, { amount: 50000, currency: "INR", receipt: "rcpt_demo_1" });
    assert.equal(duplicate.status, 400);
    assert.equal((duplicate.json?.error as { description?: string } | undefined)?.description?.includes("Duplicate request"), true);

    const replay = await postOrder(simulator, {
      amount: 50000,
      currency: "INR",
      receipt: "rcpt_demo_1",
      unique_receipt: true,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json?.id, orderId);

    const longReceipt = await postOrder(simulator, {
      amount: 50000,
      currency: "INR",
      receipt: "r".repeat(41),
    });
    assert.equal(longReceipt.status, 400);

    const smallAmount = await postOrder(simulator, { amount: 50, currency: "INR", receipt: "rcpt_small" });
    assert.equal(smallAmount.status, 400);

    const controlOnGateway = await fetch(`${simulator.gatewayUrl}/authorize`, { method: "POST" });
    assert.equal(controlOnGateway.status, 404);

    const authorized = await fetch(`${simulator.controlUrl}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId, method: "upi" }),
    });
    assert.equal(authorized.status, 200);
    const authorizedBody = (await authorized.json()) as { paymentId: string };
    const payment = await fetch(`${simulator.gatewayUrl}/v1/payments/${authorizedBody.paymentId}`, {
      headers: { authorization: authHeader() },
    });
    const paymentBody = (await payment.json()) as { status: string; captured: boolean; order_id: string };
    assert.equal(payment.status, 200);
    assert.equal(paymentBody.status, "authorized");
    assert.equal(paymentBody.captured, false);
    assert.equal(paymentBody.order_id, orderId);

    const captured = await fetch(`${simulator.controlUrl}/capture`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId }),
    });
    assert.equal(captured.status, 200);
    const after = await fetch(`${simulator.gatewayUrl}/v1/payments/${authorizedBody.paymentId}`, {
      headers: { authorization: authHeader() },
    });
    const afterBody = (await after.json()) as { status: string; captured: boolean };
    assert.equal(afterBody.status, "captured");
    assert.equal(afterBody.captured, true);

    const callback = await fetch(`${simulator.controlUrl}/callback-payload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId, tamper: false }),
    });
    const callbackBody = (await callback.json()) as {
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    };
    const expectedPaymentSig = createHmac("sha256", contract.credentials.keySecret)
      .update(`${callbackBody.razorpay_order_id}|${callbackBody.razorpay_payment_id}`)
      .digest("hex");
    assert.equal(callbackBody.razorpay_signature, expectedPaymentSig);

    const webhook = await fetch(`${simulator.controlUrl}/webhook-payload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId, event: "payment.captured", tamper: false }),
    });
    const webhookBody = (await webhook.json()) as { body: string; headers: Record<string, string> };
    const expectedWebhookSig = createHmac("sha256", contract.credentials.webhookSecret)
      .update(webhookBody.body)
      .digest("hex");
    assert.equal(webhookBody.headers["X-Razorpay-Signature"], expectedWebhookSig);
    const parsed = JSON.parse(webhookBody.body) as { event: string; payload: { payment: { entity: { status: string } } } };
    assert.equal(parsed.event, "payment.captured");
    assert.equal(parsed.payload.payment.entity.status, "captured");

    const tampered = await fetch(`${simulator.controlUrl}/webhook-payload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId, event: "payment.authorized", tamper: true }),
    });
    const tamperedBody = (await tampered.json()) as { body: string; headers: Record<string, string> };
    const honest = createHmac("sha256", contract.credentials.webhookSecret).update(tamperedBody.body).digest("hex");
    assert.notEqual(tamperedBody.headers["X-Razorpay-Signature"], honest);
    const late = JSON.parse(tamperedBody.body) as { payload: { payment: { entity: { status: string; captured: boolean } } } };
    assert.equal(late.payload.payment.entity.status, "authorized");
    assert.equal(late.payload.payment.entity.captured, false);
  } finally {
    await simulator.close();
  }
});

test("a timed-out create still stores the order and the same receipt replays it", async () => {
  const simulator = await startSimulator(contract);
  try {
    const armed = await fetch(`${simulator.controlUrl}/faults`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timeoutOnce: true }),
    });
    assert.equal(armed.status, 200);
    const dropped = await postOrder(simulator, {
      amount: 50000,
      currency: "INR",
      receipt: "rcpt_timeout",
      unique_receipt: true,
    });
    assert.equal(dropped.status, 0);
    assert.ok(dropped.error);

    const state = (await (await fetch(`${simulator.controlUrl}/state`)).json()) as {
      orders: Array<{ id: string; receipt: string }>;
      transcript: Array<{ timedOut?: boolean; receipt?: string }>;
    };
    assert.equal(state.orders.length, 1);
    assert.equal(state.orders[0]?.receipt, "rcpt_timeout");
    assert.equal(state.transcript[0]?.timedOut, true);

    const replay = await postOrder(simulator, {
      amount: 50000,
      currency: "INR",
      receipt: "rcpt_timeout",
      unique_receipt: true,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json?.id, state.orders[0]?.id);

    const again = (await (await fetch(`${simulator.controlUrl}/state`)).json()) as { orders: unknown[] };
    assert.equal(again.orders.length, 1);
  } finally {
    await simulator.close();
  }
});
