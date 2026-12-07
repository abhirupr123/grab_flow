import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type { Contract } from "../contract/schema.js";
import { closeServer, listen } from "../http.js";
import { newId } from "../ids.js";
import { safeEqualText, signPayment, signWebhook, tamperHex } from "../signature.js";
import { renderTemplate } from "../template.js";
import { errorMessage, isRecord } from "../text.js";

export type TranscriptEntry = {
  at: string;
  method: string;
  path: string;
  status: number;
  receipt?: string;
  uniqueReceipt?: boolean;
  orderId?: string;
  paymentId?: string;
  timedOut?: boolean;
};

export type GatewaySnapshot = {
  orders: Array<{
    id: string;
    receipt: string;
    status: string;
    amount: number;
    currency: string;
  }>;
  payments: Array<{
    id: string;
    orderId: string;
    status: string;
    captured: boolean;
  }>;
  transcript: TranscriptEntry[];
};

export type Simulator = {
  gatewayUrl: string;
  controlUrl: string;
  close: () => Promise<void>;
};

type Order = {
  id: string;
  amount: number;
  currency: string;
  receipt: string;
  notes: Record<string, unknown>;
  status: string;
  attempts: number;
  amountPaid: number;
  createdAt: number;
};

type Payment = {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  status: string;
  method: string;
  captured: boolean;
  createdAt: number;
};

type Store = {
  orders: Map<string, Order>;
  ordersByReceipt: Map<string, string>;
  payments: Map<string, Payment>;
  paymentByOrder: Map<string, string>;
  transcript: TranscriptEntry[];
  timeoutOnce: boolean;
};

export async function startSimulator(
  contract: Contract,
  options: { gatewayPort?: number } = {},
): Promise<Simulator> {
  const store = createStore();
  const gateway = express();
  const control = express();
  gateway.disable("x-powered-by");
  control.disable("x-powered-by");
  mountGateway(gateway, contract, store);
  mountControl(control, contract, store);

  const gatewayListen = await listen(gateway, "127.0.0.1", options.gatewayPort ?? 0);
  const controlListen = await listen(control);
  return {
    gatewayUrl: `http://127.0.0.1:${gatewayListen.port}`,
    controlUrl: `http://127.0.0.1:${controlListen.port}`,
    async close() {
      await Promise.all([closeServer(gatewayListen.server), closeServer(controlListen.server)]);
    },
  };
}

function createStore(): Store {
  return {
    orders: new Map(),
    ordersByReceipt: new Map(),
    payments: new Map(),
    paymentByOrder: new Map(),
    transcript: [],
    timeoutOnce: false,
  };
}

function resetStore(store: Store): void {
  store.orders.clear();
  store.ordersByReceipt.clear();
  store.payments.clear();
  store.paymentByOrder.clear();
  store.transcript.length = 0;
  store.timeoutOnce = false;
}

function snapshot(store: Store): GatewaySnapshot {
  return {
    orders: [...store.orders.values()].map((order) => ({
      id: order.id,
      receipt: order.receipt,
      status: order.status,
      amount: order.amount,
      currency: order.currency,
    })),
    payments: [...store.payments.values()].map((payment) => ({
      id: payment.id,
      orderId: payment.orderId,
      status: payment.status,
      captured: payment.captured,
    })),
    transcript: store.transcript.map((entry) => ({ ...entry })),
  };
}

function record(store: Store, entry: Omit<TranscriptEntry, "at">): void {
  store.transcript.push({ at: new Date().toISOString(), ...entry });
}

function mountGateway(app: Express, contract: Contract, store: Store): void {
  app.use(express.json({ limit: "1mb" }));
  app.use((req, res) => {
    if (
      req.method === contract.gateway.routes.createOrder.method &&
      req.path === contract.gateway.routes.createOrder.path
    ) {
      createOrder(req, res, contract, store);
      return;
    }
    const paymentMatch = matchPath(contract.gateway.routes.fetchPayment.path, req.path);
    if (req.method === contract.gateway.routes.fetchPayment.method && paymentMatch) {
      fetchPayment(req, res, contract, store, soleParam(paymentMatch));
      return;
    }
    const orderMatch = matchPath(contract.gateway.routes.fetchOrder.path, req.path);
    if (req.method === contract.gateway.routes.fetchOrder.method && orderMatch) {
      fetchOrder(req, res, contract, store, soleParam(orderMatch));
      return;
    }
    sendError(res, 404, "The requested URL was not found.");
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SyntaxError) {
      sendError(res, 400, "The request body is malformed JSON.");
      return;
    }
    sendError(res, 500, errorMessage(err));
  });
}

function mountControl(app: Express, contract: Contract, store: Store): void {
  app.use(express.json({ limit: "1mb" }));

  app.post("/reset", (_req, res) => {
    resetStore(store);
    res.status(204).end();
  });

  app.post("/faults", (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    if (typeof body.timeoutOnce !== "boolean") {
      res.status(400).json({ error: "timeoutOnce must be a boolean" });
      return;
    }
    store.timeoutOnce = body.timeoutOnce;
    res.json({ timeoutOnce: store.timeoutOnce });
  });

  app.post("/authorize", (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    const orderId = body.orderId;
    const method = typeof body.method === "string" && body.method.length > 0 ? body.method : "upi";
    if (typeof orderId !== "string") {
      res.status(400).json({ error: "orderId is required" });
      return;
    }
    const order = store.orders.get(orderId);
    if (!order) {
      res.status(404).json({ error: "order not found" });
      return;
    }
    const existingId = store.paymentByOrder.get(order.id);
    if (existingId) {
      const existing = store.payments.get(existingId);
      if (existing) {
        res.json({ paymentId: existing.id, status: existing.status });
        return;
      }
    }
    const payment: Payment = {
      id: newId(contract.gateway.ids.payment),
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      status: contract.gateway.status.paymentAuthorized,
      method,
      captured: false,
      createdAt: unixNow(),
    };
    store.payments.set(payment.id, payment);
    store.paymentByOrder.set(order.id, payment.id);
    order.status = contract.gateway.status.orderAttempted;
    order.attempts += 1;
    res.json({ paymentId: payment.id, status: payment.status });
  });

  app.post("/capture", (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    if (typeof body.orderId !== "string") {
      res.status(400).json({ error: "orderId is required" });
      return;
    }
    const order = store.orders.get(body.orderId);
    const paymentId = order ? store.paymentByOrder.get(order.id) : undefined;
    const payment = paymentId ? store.payments.get(paymentId) : undefined;
    if (!order || !payment) {
      res.status(409).json({ error: "order has no payment to capture" });
      return;
    }
    payment.status = contract.gateway.status.paymentCaptured;
    payment.captured = true;
    order.status = contract.gateway.status.orderPaid;
    order.amountPaid = order.amount;
    res.json({ paymentId: payment.id, status: payment.status, orderStatus: order.status });
  });

  app.post("/callback-payload", (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    if (typeof body.orderId !== "string") {
      res.status(400).json({ error: "orderId is required" });
      return;
    }
    const order = store.orders.get(body.orderId);
    const paymentId = order ? store.paymentByOrder.get(order.id) : undefined;
    const payment = paymentId ? store.payments.get(paymentId) : undefined;
    if (!order || !payment) {
      res.status(409).json({ error: "order has no payment to sign" });
      return;
    }
    let signature = signPayment(contract, order.id, payment.id);
    if (body.tamper === true) signature = tamperHex(signature);
    const fields = contract.gateway.callback;
    res.json({
      [fields.orderId]: order.id,
      [fields.paymentId]: payment.id,
      [fields.signature]: signature,
    });
  });

  app.post("/webhook-payload", (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    const orderId = body.orderId;
    const event = body.event;
    if (typeof orderId !== "string" || typeof event !== "string") {
      res.status(400).json({ error: "orderId and event are required" });
      return;
    }
    const order = store.orders.get(orderId);
    const paymentId = order ? store.paymentByOrder.get(order.id) : undefined;
    const payment = paymentId ? store.payments.get(paymentId) : undefined;
    if (!order || !payment) {
      res.status(409).json({ error: "order has no payment to notify" });
      return;
    }
    const overlay = contract.gateway.events[event];
    const view = renderPayment(contract, payment, {
      status: overlay?.paymentStatus ?? payment.status,
      captured: overlay?.captured ?? payment.captured,
    });
    const rendered = renderTemplate(contract.gateway.templates.webhook, {
      event,
      created_at: unixNow(),
      payment: view,
    });
    const raw = JSON.stringify(rendered);
    let signature = signWebhook(contract, raw);
    if (body.tamper === true) signature = tamperHex(signature);
    const headers = contract.gateway.signatures.webhook;
    res.json({
      body: raw,
      headers: {
        [headers.signatureHeader]: signature,
        [headers.eventIdHeader]: newId(contract.gateway.ids.event),
      },
    });
  });

  app.get("/state", (_req, res) => {
    res.json(snapshot(store));
  });
}

function createOrder(req: Request, res: Response, contract: Contract, store: Store): void {
  if (!authorized(req, contract)) {
    record(store, { method: "POST", path: req.path, status: contract.gateway.auth.failureStatus });
    sendError(res, contract.gateway.auth.failureStatus, "Authentication failed.");
    return;
  }
  if (!isRecord(req.body)) {
    sendError(res, 400, "The request body is malformed JSON.");
    return;
  }

  const fields = contract.gateway.fields;
  const limits = contract.gateway.limits;
  const currency = req.body[fields.currency];
  if (typeof currency !== "string" || !/^[A-Za-z]{3}$/u.test(currency)) {
    sendError(res, 400, "currency: validation_failure: BAD_REQUEST_INVALID_CURRENCY.", fields.currency);
    return;
  }
  const amount = req.body[fields.amount];
  if (typeof amount !== "number" || !Number.isInteger(amount)) {
    sendError(res, 400, "The amount must be an integer.", fields.amount);
    return;
  }
  if (amount < limits.minAmount) {
    const description =
      currency.toUpperCase() === "INR"
        ? "The amount must be at least INR 1.00."
        : `The amount must be at least ${limits.minAmount} subunits.`;
    sendError(res, 400, description, fields.amount);
    return;
  }
  const receipt = req.body[fields.receipt];
  if (typeof receipt !== "string" || receipt.length === 0) {
    sendError(res, 400, `The field ${fields.receipt} is required.`, fields.receipt);
    return;
  }
  if (receipt.length > limits.receiptMaxLength) {
    sendError(
      res,
      400,
      `${fields.receipt}: the length must be no more than ${limits.receiptMaxLength}.`,
      fields.receipt,
    );
    return;
  }
  if (!/^[\x21-\x7E]+$/u.test(receipt)) {
    sendError(
      res,
      400,
      "The receipt: validation_failure: BAD_REQUEST_ENCODING_VALIDATION_FAILED.",
      fields.receipt,
    );
    return;
  }
  const uniqueRaw = req.body[fields.uniqueReceipt];
  if (uniqueRaw !== undefined && typeof uniqueRaw !== "boolean") {
    sendError(res, 400, `${fields.uniqueReceipt} must be a boolean.`, fields.uniqueReceipt);
    return;
  }
  const uniqueReceipt = uniqueRaw === true;
  const notesResult = readNotes(req.body[fields.notes]);
  if (typeof notesResult === "string") {
    sendError(res, 400, notesResult, fields.notes);
    return;
  }

  const existingId = store.ordersByReceipt.get(receipt);
  if (existingId) {
    const existing = store.orders.get(existingId);
    if (!existing) {
      sendError(res, 500, "Stored order was missing.");
      return;
    }
    if (!uniqueReceipt) {
      record(store, {
        method: "POST",
        path: req.path,
        status: 400,
        receipt,
        uniqueReceipt: false,
        orderId: existing.id,
      });
      sendError(res, 400, "Duplicate request. This request has already been processed.", fields.receipt);
      return;
    }
    record(store, {
      method: "POST",
      path: req.path,
      status: 200,
      receipt,
      uniqueReceipt: true,
      orderId: existing.id,
    });
    res.json(renderOrder(contract, existing));
    return;
  }

  const order: Order = {
    id: newId(contract.gateway.ids.order),
    amount,
    currency: currency.toUpperCase(),
    receipt,
    notes: notesResult,
    status: contract.gateway.status.orderCreated,
    attempts: 0,
    amountPaid: 0,
    createdAt: unixNow(),
  };
  store.orders.set(order.id, order);
  store.ordersByReceipt.set(receipt, order.id);

  if (store.timeoutOnce) {
    store.timeoutOnce = false;
    record(store, {
      method: "POST",
      path: req.path,
      status: 0,
      receipt,
      uniqueReceipt,
      orderId: order.id,
      timedOut: true,
    });
    req.socket.destroy();
    return;
  }

  record(store, {
    method: "POST",
    path: req.path,
    status: 200,
    receipt,
    uniqueReceipt,
    orderId: order.id,
  });
  res.json(renderOrder(contract, order));
}

function fetchPayment(
  req: Request,
  res: Response,
  contract: Contract,
  store: Store,
  paymentId: string | undefined,
): void {
  const path = req.path;
  if (!authorized(req, contract)) {
    record(store, { method: "GET", path, status: contract.gateway.auth.failureStatus, paymentId });
    sendError(res, contract.gateway.auth.failureStatus, "Authentication failed.");
    return;
  }
  const payment = paymentId ? store.payments.get(paymentId) : undefined;
  if (!payment) {
    record(store, { method: "GET", path, status: 400, paymentId });
    sendError(res, 400, "The id provided does not exist.");
    return;
  }
  record(store, {
    method: "GET",
    path,
    status: 200,
    paymentId: payment.id,
    orderId: payment.orderId,
  });
  res.json(renderPayment(contract, payment));
}

function fetchOrder(
  req: Request,
  res: Response,
  contract: Contract,
  store: Store,
  orderId: string | undefined,
): void {
  const path = req.path;
  if (!authorized(req, contract)) {
    record(store, { method: "GET", path, status: contract.gateway.auth.failureStatus, orderId });
    sendError(res, contract.gateway.auth.failureStatus, "Authentication failed.");
    return;
  }
  const order = orderId ? store.orders.get(orderId) : undefined;
  if (!order) {
    record(store, { method: "GET", path, status: 400, orderId });
    sendError(res, 400, "The id provided does not exist.");
    return;
  }
  record(store, { method: "GET", path, status: 200, orderId: order.id, receipt: order.receipt });
  res.json(renderOrder(contract, order));
}

function authorized(req: Request, contract: Contract): boolean {
  const header = req.header("authorization") ?? "";
  const token = Buffer.from(`${contract.credentials.keyId}:${contract.credentials.keySecret}`).toString("base64");
  return safeEqualText(`Basic ${token}`, header);
}

function renderOrder(contract: Contract, order: Order): unknown {
  return renderTemplate(contract.gateway.templates.order, {
    order_id: order.id,
    amount: order.amount,
    amount_paid: order.amountPaid,
    amount_due: order.amount - order.amountPaid,
    currency: order.currency,
    receipt: order.receipt,
    order_status: order.status,
    attempts: order.attempts,
    notes: order.notes,
    created_at: order.createdAt,
  });
}

function renderPayment(
  contract: Contract,
  payment: Payment,
  overlay?: { status: string; captured: boolean },
): unknown {
  return renderTemplate(contract.gateway.templates.payment, {
    payment_id: payment.id,
    amount: payment.amount,
    currency: payment.currency,
    payment_status: overlay?.status ?? payment.status,
    order_id: payment.orderId,
    method: payment.method,
    captured: overlay?.captured ?? payment.captured,
    created_at: payment.createdAt,
  });
}

function readNotes(value: unknown): Record<string, unknown> | string {
  if (value === undefined) return {};
  if (!isRecord(value)) return "notes must be an object.";
  if (Object.keys(value).length > 15) return "notes can have at most 15 keys.";
  return value;
}

function soleParam(params: Record<string, string>): string | undefined {
  const values = Object.values(params);
  return values.length === 1 ? values[0] : undefined;
}

function matchPath(template: string, path: string): Record<string, string> | null {
  const expected = template.split("/").filter(Boolean);
  const actual = path.split("/").filter(Boolean);
  if (expected.length !== actual.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < expected.length; i += 1) {
    const token = expected[i];
    const value = actual[i];
    if (!token || value === undefined) return null;
    const placeholder = /^\{\{([A-Za-z0-9_]+)\}\}$/u.exec(token);
    if (placeholder?.[1]) params[placeholder[1]] = decodeURIComponent(value);
    else if (token !== value) return null;
  }
  return params;
}

function sendError(res: Response, status: number, description: string, field?: string): void {
  res.status(status).json({
    error: {
      code: status >= 500 ? "SERVER_ERROR" : "BAD_REQUEST_ERROR",
      description,
      source: "business",
      step: "payment_initiation",
      reason: "input_validation_failed",
      metadata: {},
      ...(field ? { field } : {}),
    },
  });
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}
