import { createHmac, timingSafeEqual } from "node:crypto";
import express, { type Request, type Response } from "express";
import { closeServer, listen } from "../http.js";
import { errorMessage, isRecord } from "../text.js";

/**
 * Reference merchant for the Razorpay contract.
 *
 * mode "fixed" follows the go-live rules.
 * mode "buggy" is the same integration with three planted bugs:
 *
 * 1. trust-redirect (payment.reconcile-pending)
 *    A valid checkout callback fulfils the order without reading payment.status.
 *    `authorized` is not `captured`.
 * 2. skip-webhook-signature (webhook.signature)
 *    Webhooks are applied with no check of X-Razorpay-Signature.
 * 3. webhook-not-idempotent (webhook.idempotent-order)
 *    Every payment.captured fulfils again, and a late payment.authorized
 *    moves a paid attempt back to pending.
 */
export const PLANTED_BUGS = [
  "payment.reconcile-pending",
  "webhook.signature",
  "webhook.idempotent-order",
] as const;

export type MerchantMode = "buggy" | "fixed";

export type Merchant = {
  url: string;
  mode: MerchantMode;
  close: () => Promise<void>;
};

type Attempt = {
  attemptId: string;
  receipt: string;
  amount: number;
  currency: string;
  gatewayBaseUrl: string;
  keyId: string;
  keySecret: string;
  gatewayOrderId: string;
  gatewayPaymentId: string | null;
  status: "pending" | "paid" | "failed";
  fulfillmentCount: number;
};

type PaymentView = {
  id: string;
  status: string;
  captured: boolean;
};

class GatewayHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GatewayHttpError";
    this.status = status;
  }
}

export async function startMerchant(options: {
  mode: MerchantMode;
  port?: number;
  host?: string;
  pollMs?: number;
  maxPolls?: number;
}): Promise<Merchant> {
  const pollMs = options.pollMs ?? 50;
  const maxPolls = options.maxPolls ?? 60;
  const attempts = new Map<string, Attempt>();
  const seenEvents = new Set<string>();
  let generation = 0;
  let webhookSecret: string | undefined;
  const bugs = options.mode === "buggy";

  const app = express();
  app.disable("x-powered-by");

  app.get("/health", (_req, res) => {
    res.json({ ok: true, mode: options.mode });
  });

  app.post("/shipcert/webhook", express.raw({ type: "*/*", limit: "1mb" }), (req, res) => {
    void handleWebhook(req, res);
  });

  app.use(express.json({ limit: "1mb" }));

  app.post("/shipcert/reset", (_req, res) => {
    generation += 1;
    attempts.clear();
    seenEvents.clear();
    webhookSecret = undefined;
    res.status(204).end();
  });

  app.post("/shipcert/checkout", (req, res) => {
    void handleCheckout(req, res);
  });

  app.post("/shipcert/callback", (req, res) => {
    void handleCallback(req, res);
  });

  app.get("/shipcert/attempts/:attemptId", (req, res) => {
    const attempt = attempts.get(req.params.attemptId);
    if (!attempt) {
      res.status(404).json({ error: "unknown attempt" });
      return;
    }
    res.json(viewOf(attempt));
  });

  const bound = await listen(app, options.host ?? "127.0.0.1", options.port ?? 0);

  return {
    url: `http://127.0.0.1:${bound.port}`,
    mode: options.mode,
    async close() {
      generation += 1;
      await closeServer(bound.server);
    },
  };

  async function handleCheckout(req: Request, res: Response): Promise<void> {
    const body = isRecord(req.body) ? req.body : {};
    const attemptId = body.attemptId;
    const amount = body.amount;
    const currency = body.currency;
    const gatewayBaseUrl = body.gatewayBaseUrl;
    const keyId = body.keyId;
    const keySecret = body.keySecret;
    if (typeof attemptId !== "string" || !/^[A-Za-z0-9_-]+$/u.test(attemptId) || attemptId.length > 40) {
      res.status(400).json({ error: "attemptId must be 1-40 characters of letters, numbers, _ or -" });
      return;
    }
    if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0) {
      res.status(400).json({ error: "amount must be a positive integer in subunits" });
      return;
    }
    if (typeof currency !== "string" || currency.length !== 3) {
      res.status(400).json({ error: "currency must be a 3-letter code" });
      return;
    }
    if (typeof gatewayBaseUrl !== "string" || !isLocalGateway(gatewayBaseUrl)) {
      res.status(400).json({ error: "gatewayBaseUrl must be an http(s) URL on 127.0.0.1 or localhost" });
      return;
    }
    if (typeof keyId !== "string" || typeof keySecret !== "string" || typeof body.webhookSecret !== "string") {
      res.status(400).json({ error: "keyId, keySecret, and webhookSecret are required" });
      return;
    }

    webhookSecret = body.webhookSecret;
    const receipt = attemptId;
    const orderBody = {
      amount,
      currency,
      receipt,
      unique_receipt: true,
      notes: { shipcert_attempt: attemptId },
    };
    try {
      const order = await createOrder(gatewayBaseUrl, keyId, keySecret, orderBody);
      const attempt: Attempt = {
        attemptId,
        receipt: order.receipt,
        amount,
        currency,
        gatewayBaseUrl: gatewayBaseUrl.replace(/\/$/u, ""),
        keyId,
        keySecret,
        gatewayOrderId: order.id,
        gatewayPaymentId: null,
        status: "pending",
        fulfillmentCount: 0,
      };
      attempts.set(attemptId, attempt);
      res.json({
        attemptId,
        receipt: attempt.receipt,
        gatewayOrderId: attempt.gatewayOrderId,
        status: attempt.status,
      });
    } catch (err) {
      res.status(502).json({ error: errorMessage(err) });
    }
  }

  async function handleCallback(req: Request, res: Response): Promise<void> {
    const body = isRecord(req.body) ? req.body : {};
    const orderId = body.razorpay_order_id;
    const paymentId = body.razorpay_payment_id;
    const signature = body.razorpay_signature;
    if (typeof orderId !== "string" || typeof paymentId !== "string" || typeof signature !== "string") {
      res.status(400).json({ error: "missing razorpay callback fields" });
      return;
    }
    const attempt = findByOrder(orderId);
    if (!attempt || attempt.gatewayOrderId !== orderId) {
      res.status(404).json({ error: "unknown order" });
      return;
    }
    const expected = hmacSha256Hex(attempt.keySecret, `${attempt.gatewayOrderId}|${paymentId}`);
    if (!safeEqualHex(expected, signature)) {
      res.status(400).json({ error: "invalid payment signature" });
      return;
    }
    attempt.gatewayPaymentId = paymentId;

    if (bugs) {
      // BUG trust-redirect: a signed browser callback is treated as capture.
      fulfil(attempt, paymentId);
      res.json({ ok: true, status: attempt.status });
      return;
    }

    try {
      const payment = await fetchPayment(attempt, paymentId);
      if (payment.status === "captured" && payment.captured) {
        fulfil(attempt, payment.id);
      } else {
        void pollUntilCaptured(generation, attempt.attemptId);
      }
      res.json({ ok: true, status: attempt.status });
    } catch (err) {
      res.status(502).json({ error: errorMessage(err) });
    }
  }

  async function handleWebhook(req: Request, res: Response): Promise<void> {
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) {
      res.status(400).json({ error: "expected the raw webhook body" });
      return;
    }
    if (!webhookSecret) {
      res.status(400).json({ error: "webhook secret is not configured" });
      return;
    }
    const received = req.get("x-razorpay-signature") ?? "";
    const eventId = req.get("x-razorpay-event-id") ?? "";

    if (!bugs) {
      const expected = hmacSha256Hex(webhookSecret, raw);
      if (!safeEqualHex(expected, received)) {
        res.status(400).json({ error: "invalid webhook signature" });
        return;
      }
      if (!eventId) {
        res.status(400).json({ error: "missing x-razorpay-event-id" });
        return;
      }
      if (seenEvents.has(eventId)) {
        res.status(200).json({ ok: true, duplicate: true });
        return;
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8")) as unknown;
    } catch {
      res.status(400).json({ error: "webhook body was not json" });
      return;
    }
    const eventName = isRecord(parsed) && typeof parsed.event === "string" ? parsed.event : "";
    const payment = readWebhookPayment(parsed);

    if (bugs) {
      // BUG skip-webhook-signature: we are already past the point where the
      // signature would have been checked. BUG webhook-not-idempotent: capture
      // always fulfils, and authorized overwrites a paid attempt.
      if (payment && eventName === "payment.captured") {
        const attempt = findByOrder(payment.orderId);
        if (attempt) {
          attempt.gatewayPaymentId = payment.id;
          attempt.status = "paid";
          attempt.fulfillmentCount += 1;
        }
      } else if (payment && eventName === "payment.authorized") {
        const attempt = findByOrder(payment.orderId);
        if (attempt) attempt.status = "pending";
      }
      res.status(200).json({ ok: true });
      return;
    }

    seenEvents.add(eventId);
    if (payment && eventName === "payment.captured") {
      const attempt = findByOrder(payment.orderId);
      if (attempt) fulfil(attempt, payment.id);
    }
    res.status(200).json({ ok: true });
  }

  async function pollUntilCaptured(gen: number, attemptId: string): Promise<void> {
    for (let i = 0; i < maxPolls; i += 1) {
      if (gen !== generation) return;
      const attempt = attempts.get(attemptId);
      if (!attempt || attempt.status === "paid" || !attempt.gatewayPaymentId) return;
      try {
        const payment = await fetchPayment(attempt, attempt.gatewayPaymentId);
        if (gen !== generation) return;
        if (payment.status === "captured" && payment.captured) {
          fulfil(attempt, payment.id);
          return;
        }
      } catch {
        // A dropped fetch is not a capture. Keep polling until the budget ends.
      }
      await sleep(pollMs);
    }
  }

  function findByOrder(orderId: string): Attempt | undefined {
    for (const attempt of attempts.values()) {
      if (attempt.gatewayOrderId === orderId) return attempt;
    }
    return undefined;
  }
}

async function createOrder(
  gatewayBaseUrl: string,
  keyId: string,
  keySecret: string,
  body: Record<string, unknown>,
): Promise<{ id: string; receipt: string }> {
  try {
    return await postOrder(gatewayBaseUrl, keyId, keySecret, body);
  } catch (err) {
    if (err instanceof GatewayHttpError) throw err;
    return postOrder(gatewayBaseUrl, keyId, keySecret, body);
  }
}

async function postOrder(
  gatewayBaseUrl: string,
  keyId: string,
  keySecret: string,
  body: Record<string, unknown>,
): Promise<{ id: string; receipt: string }> {
  const response = await fetch(`${gatewayBaseUrl.replace(/\/$/u, "")}/v1/orders`, {
    method: "POST",
    headers: {
      authorization: basicAuth(keyId, keySecret),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const description =
      isRecord(json) && isRecord(json.error) && typeof json.error.description === "string"
        ? json.error.description
        : `gateway status ${response.status}`;
    throw new GatewayHttpError(description, response.status);
  }
  if (!isRecord(json) || typeof json.id !== "string" || typeof json.receipt !== "string") {
    throw new Error("order response was missing id or receipt");
  }
  return { id: json.id, receipt: json.receipt };
}

async function fetchPayment(attempt: Attempt, paymentId: string): Promise<PaymentView> {
  const response = await fetch(
    `${attempt.gatewayBaseUrl}/v1/payments/${encodeURIComponent(paymentId)}`,
    {
      headers: { authorization: basicAuth(attempt.keyId, attempt.keySecret) },
      signal: AbortSignal.timeout(2000),
    },
  );
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok || !isRecord(json)) {
    throw new GatewayHttpError(`payment fetch failed (${response.status})`, response.status);
  }
  if (typeof json.id !== "string" || typeof json.status !== "string" || typeof json.captured !== "boolean") {
    throw new Error("payment entity was missing id, status, or captured");
  }
  return { id: json.id, status: json.status, captured: json.captured };
}

function fulfil(attempt: Attempt, paymentId: string): void {
  attempt.gatewayPaymentId = paymentId;
  if (attempt.status === "paid") return;
  attempt.status = "paid";
  attempt.fulfillmentCount += 1;
}

function viewOf(attempt: Attempt): Record<string, unknown> {
  return {
    attemptId: attempt.attemptId,
    receipt: attempt.receipt,
    status: attempt.status,
    gatewayOrderId: attempt.gatewayOrderId,
    gatewayPaymentId: attempt.gatewayPaymentId,
    fulfillmentCount: attempt.fulfillmentCount,
    amount: attempt.amount,
    currency: attempt.currency,
  };
}

function readWebhookPayment(parsed: unknown): { id: string; orderId: string } | null {
  if (!isRecord(parsed) || !isRecord(parsed.payload) || !isRecord(parsed.payload.payment)) return null;
  const entity = parsed.payload.payment.entity;
  if (!isRecord(entity) || typeof entity.id !== "string" || typeof entity.order_id !== "string") return null;
  return { id: entity.id, orderId: entity.order_id };
}

function basicAuth(keyId: string, keySecret: string): string {
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`;
}

function hmacSha256Hex(secret: string, message: string | Buffer): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

function safeEqualHex(expected: string, received: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function isLocalGateway(value: string): boolean {
  try {
    const url = new URL(value);
    const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    return local && (url.protocol === "http:" || url.protocol === "https:");
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const entry = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (entry.endsWith("/demo/merchant.ts") || entry.endsWith("/demo/merchant.js")) {
  const modeFlag = readFlag("--mode");
  const portFlag = readFlag("--port");
  if (modeFlag !== "buggy" && modeFlag !== "fixed") {
    process.stderr.write("Usage: merchant --mode buggy|fixed [--port 3100]\n");
    process.exit(2);
  }
  const port = portFlag === undefined ? 3100 : Number(portFlag);
  if (!Number.isInteger(port) || port <= 0) {
    process.stderr.write("--port must be a positive integer\n");
    process.exit(2);
  }
  startMerchant({ mode: modeFlag, port })
    .then((merchant) => {
      process.stdout.write(`shipcert demo merchant (${merchant.mode}) at ${merchant.url}\n`);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${errorMessage(err)}\n`);
      process.exit(1);
    });
}

function readFlag(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}
