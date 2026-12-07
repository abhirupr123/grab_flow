import { createHmac, timingSafeEqual } from "node:crypto";
import express, { type Request, type Response } from "express";
import { closeServer, listen } from "../http.js";
import { errorMessage, isRecord } from "../text.js";

/**
 * Reference merchant for the Stripe PaymentIntents contract.
 *
 * mode "fixed" follows the go-live rules.
 * mode "buggy" is the same integration with three planted bugs:
 *
 * 1. trust-redirect (intent.reconcile-redirect)
 *    redirect_status=succeeded fulfils without retrieving the PaymentIntent.
 *    requires_capture is not succeeded.
 * 2. skip-webhook-signature (webhook.signature)
 *    Webhooks are applied with no check of Stripe-Signature, and the handler
 *    answers 200.
 * 3. webhook-not-idempotent (webhook.idempotent-order)
 *    Every payment_intent.succeeded fulfils again, and a late
 *    payment_intent.amount_capturable_updated moves a paid attempt back to pending.
 */
export const STRIPE_PLANTED_BUGS = [
  "intent.reconcile-redirect",
  "webhook.signature",
  "webhook.idempotent-order",
] as const;

export type StripeMerchantMode = "buggy" | "fixed";

export type StripeMerchant = {
  url: string;
  mode: StripeMerchantMode;
  close: () => Promise<void>;
};

type Attempt = {
  attemptId: string;
  receipt: string;
  amount: number;
  currency: string;
  gatewayBaseUrl: string;
  keyId: string;
  gatewayOrderId: string;
  status: "pending" | "paid" | "failed";
  fulfillmentCount: number;
};

const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

class GatewayHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GatewayHttpError";
    this.status = status;
  }
}

export async function startStripeMerchant(options: {
  mode: StripeMerchantMode;
  port?: number;
  host?: string;
  pollMs?: number;
  maxPolls?: number;
}): Promise<StripeMerchant> {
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
    res.json({ ok: true, mode: options.mode, provider: "stripe" });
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
    if (typeof attemptId !== "string" || !/^[A-Za-z0-9_-]+$/u.test(attemptId) || attemptId.length > 255) {
      res.status(400).json({ error: "attemptId must be 1-255 characters of letters, numbers, _ or -" });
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
    if (typeof keyId !== "string" || typeof body.webhookSecret !== "string") {
      res.status(400).json({ error: "keyId and webhookSecret are required" });
      return;
    }

    webhookSecret = body.webhookSecret;
    const base = gatewayBaseUrl.replace(/\/$/u, "");
    try {
      const intent = await createIntent(base, keyId, attemptId, amount, currency);
      const attempt: Attempt = {
        attemptId,
        receipt: attemptId,
        amount,
        currency,
        gatewayBaseUrl: base,
        keyId,
        gatewayOrderId: intent.id,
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
    const intentId = body.payment_intent;
    if (typeof intentId !== "string") {
      res.status(400).json({ error: "missing payment_intent" });
      return;
    }
    const attempt = findByOrder(intentId);
    if (!attempt) {
      res.status(404).json({ error: "unknown payment intent" });
      return;
    }

    if (bugs && body.redirect_status === "succeeded") {
      // BUG trust-redirect: the return URL is treated as capture.
      fulfil(attempt);
      res.json({ ok: true, status: attempt.status });
      return;
    }

    try {
      const intent = await fetchIntent(attempt);
      if (intent.status === "succeeded") fulfil(attempt);
      else void pollUntilSucceeded(generation, attempt.attemptId);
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
    const received = req.get("stripe-signature") ?? "";

    if (!bugs) {
      if (!verifyStripeSignature(raw, received, webhookSecret)) {
        res.status(400).json({ error: "invalid webhook signature" });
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
    const event = readEvent(parsed);
    if (!event) {
      res.status(400).json({ error: "webhook event was missing id, type, or data.object" });
      return;
    }

    if (bugs) {
      // BUG skip-webhook-signature: the signature was not checked.
      // BUG webhook-not-idempotent: succeeded always fulfils, and a late
      // amount_capturable_updated overwrites a paid attempt.
      const attempt = findByOrder(event.objectId);
      if (attempt && event.type === "payment_intent.succeeded") {
        attempt.status = "paid";
        attempt.fulfillmentCount += 1;
      } else if (attempt && event.type === "payment_intent.amount_capturable_updated") {
        attempt.status = "pending";
      }
      res.status(200).json({ ok: true });
      return;
    }

    if (seenEvents.has(event.id)) {
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }
    seenEvents.add(event.id);
    if (event.type === "payment_intent.succeeded" && event.status === "succeeded") {
      const attempt = findByOrder(event.objectId);
      if (attempt) fulfil(attempt);
    }
    res.status(200).json({ ok: true });
  }

  async function pollUntilSucceeded(gen: number, attemptId: string): Promise<void> {
    for (let i = 0; i < maxPolls; i += 1) {
      if (gen !== generation) return;
      const attempt = attempts.get(attemptId);
      if (!attempt || attempt.status === "paid") return;
      try {
        const intent = await fetchIntent(attempt);
        if (gen !== generation) return;
        if (intent.status === "succeeded") {
          fulfil(attempt);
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

async function createIntent(
  gatewayBaseUrl: string,
  keyId: string,
  idempotencyKey: string,
  amount: number,
  currency: string,
): Promise<{ id: string }> {
  try {
    return await postIntent(gatewayBaseUrl, keyId, idempotencyKey, amount, currency);
  } catch (err) {
    if (err instanceof GatewayHttpError) throw err;
    return postIntent(gatewayBaseUrl, keyId, idempotencyKey, amount, currency);
  }
}

async function postIntent(
  gatewayBaseUrl: string,
  keyId: string,
  idempotencyKey: string,
  amount: number,
  currency: string,
): Promise<{ id: string }> {
  const body = new URLSearchParams();
  body.set("amount", String(amount));
  body.set("currency", currency);
  body.set("capture_method", "manual");
  body.set("metadata[shipcert_attempt]", idempotencyKey);
  const response = await fetch(`${gatewayBaseUrl}/v1/payment_intents`, {
    method: "POST",
    headers: {
      authorization: basicAuth(keyId, ""),
      "content-type": "application/x-www-form-urlencoded",
      "idempotency-key": idempotencyKey,
    },
    body,
    signal: AbortSignal.timeout(2000),
  });
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      isRecord(json) && isRecord(json.error) && typeof json.error.message === "string"
        ? json.error.message
        : `gateway status ${response.status}`;
    throw new GatewayHttpError(message, response.status);
  }
  if (!isRecord(json) || typeof json.id !== "string" || !json.id.startsWith("pi_")) {
    throw new Error("payment intent response was missing id");
  }
  return { id: json.id };
}

async function fetchIntent(attempt: Attempt): Promise<{ id: string; status: string }> {
  const response = await fetch(
    `${attempt.gatewayBaseUrl}/v1/payment_intents/${encodeURIComponent(attempt.gatewayOrderId)}`,
    {
      headers: { authorization: basicAuth(attempt.keyId, "") },
      signal: AbortSignal.timeout(2000),
    },
  );
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok || !isRecord(json)) {
    throw new GatewayHttpError(`payment intent fetch failed (${response.status})`, response.status);
  }
  if (typeof json.id !== "string" || typeof json.status !== "string") {
    throw new Error("payment intent was missing id or status");
  }
  return { id: json.id, status: json.status };
}

function fulfil(attempt: Attempt): void {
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
    gatewayPaymentId: attempt.gatewayOrderId,
    fulfillmentCount: attempt.fulfillmentCount,
    amount: attempt.amount,
    currency: attempt.currency,
  };
}

function readEvent(parsed: unknown): { id: string; type: string; objectId: string; status: string } | null {
  if (!isRecord(parsed) || typeof parsed.id !== "string" || typeof parsed.type !== "string") return null;
  if (!isRecord(parsed.data) || !isRecord(parsed.data.object)) return null;
  const object = parsed.data.object;
  if (typeof object.id !== "string" || typeof object.status !== "string") return null;
  return { id: parsed.id, type: parsed.type, objectId: object.id, status: object.status };
}

function verifyStripeSignature(raw: Buffer, header: string, secret: string, nowMs = Date.now()): boolean {
  let timestamp = "";
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === "t") timestamp = value;
    else if (key === "v1") signatures.push(value);
  }
  if (!/^\d+$/u.test(timestamp) || signatures.length === 0) return false;
  const age = Math.abs(nowMs / 1000 - Number(timestamp));
  if (age > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = hmacSha256Hex(secret, `${timestamp}.${raw.toString("utf8")}`);
  return signatures.some((value) => safeEqualHex(expected, value));
}

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function hmacSha256Hex(secret: string, message: string): string {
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
if (entry.endsWith("/demo/stripe-merchant.ts") || entry.endsWith("/demo/stripe-merchant.js")) {
  const modeFlag = readFlag("--mode");
  const portFlag = readFlag("--port");
  if (modeFlag !== "buggy" && modeFlag !== "fixed") {
    process.stderr.write("Usage: stripe-merchant --mode buggy|fixed [--port 3101]\n");
    process.exit(2);
  }
  const port = portFlag === undefined ? 3101 : Number(portFlag);
  if (!Number.isInteger(port) || port <= 0) {
    process.stderr.write("--port must be a positive integer\n");
    process.exit(2);
  }
  startStripeMerchant({ mode: modeFlag, port })
    .then((merchant) => {
      process.stdout.write(`shipcert stripe demo merchant (${merchant.mode}) at ${merchant.url}\n`);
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
