import type { Contract, ExpectStep } from "../contract/schema.js";
import { newId } from "../ids.js";
import type { Assertion, Report, RuleResult } from "../report/format.js";
import { startSimulator, type GatewaySnapshot, type Simulator, type TranscriptEntry } from "../simulator/server.js";
import { errorMessage, isRecord } from "../text.js";
import { VERSION } from "../version.js";

export class MerchantUnreachable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MerchantUnreachable";
  }
}

type LiveAttempt = {
  id: string;
  receipt: string;
  orderId: string;
  paymentId?: string;
};

type MerchantView = {
  status: string;
  gatewayOrderId: string | null;
  fulfillmentCount: number;
};

type WebhookDelivery = {
  raw: string;
  headers: Record<string, string>;
};

export async function runContract(options: {
  contract: Contract;
  merchantUrl: string;
}): Promise<Report> {
  const merchantUrl = options.merchantUrl.replace(/\/$/u, "");
  const simulator = await startSimulator(options.contract);
  const startedAt = new Date();
  try {
    const rules: RuleResult[] = [];
    for (const rule of options.contract.rules) {
      rules.push(await runRule(options.contract, merchantUrl, simulator, rule));
    }
    const finishedAt = new Date();
    const failed = rules.filter((rule) => rule.status === "fail").length;
    return {
      tool: "shipcert",
      version: VERSION,
      contractId: options.contract.metadata.id,
      provider: options.contract.metadata.provider,
      title: options.contract.metadata.title,
      merchantUrl,
      gatewayUrl: simulator.gatewayUrl,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      verdict: failed === 0 ? "pass" : "fail",
      passed: rules.length - failed,
      failed,
      rules,
    };
  } finally {
    await simulator.close();
  }
}

async function runRule(
  contract: Contract,
  merchantUrl: string,
  simulator: Simulator,
  rule: Contract["rules"][number],
): Promise<RuleResult> {
  const started = Date.now();
  const assertions: Assertion[] = [];
  const evidence: string[] = [];
  let transcript: TranscriptEntry[] = [];
  let stopped = false;
  const attempts: LiveAttempt[] = [];
  let current: LiveAttempt | undefined;
  let lastWebhook: WebhookDelivery | undefined;
  let lastWebhookStatus: number | undefined;

  const finish = (status: "pass" | "fail"): RuleResult => ({
    id: rule.id,
    title: rule.title,
    description: rule.description,
    severity: rule.severity,
    docs: [...rule.docs],
    fault: rule.scenario.fault,
    status,
    durationMs: Date.now() - started,
    assertions,
    evidence,
    transcript,
  });

  try {
    await resetBoth(contract, merchantUrl, simulator);
    for (const step of rule.scenario.steps) {
      if (stopped) break;
      if (step.op === "arm") {
        const armed = await postJson(`${simulator.controlUrl}/faults`, { timeoutOnce: true });
        if (armed.status !== 200) throw new Error(`could not arm timeout-once (${armed.status})`);
      } else if (step.op === "checkout") {
        const attemptId = newId("att_");
        const created = await postJson(`${merchantUrl}${contract.merchantProbe.checkout}`, {
          attemptId,
          amount: step.amount ?? contract.defaults.amount,
          currency: step.currency ?? contract.defaults.currency,
          gatewayBaseUrl: simulator.gatewayUrl,
          keyId: contract.credentials.keyId,
          keySecret: contract.credentials.keySecret,
          webhookSecret: contract.credentials.webhookSecret,
        });
        if (created.status !== 200) {
          throw new Error(`checkout returned ${created.status}: ${JSON.stringify(created.json)}`);
        }
        current = parseCheckout(created.json, attemptId);
        attempts.push(current);
      } else if (step.op === "authorize") {
        if (!current) throw new Error("authorize before checkout");
        const authorized = await postJson(`${simulator.controlUrl}/authorize`, {
          orderId: current.orderId,
          method: step.method ?? contract.defaults.method,
        });
        if (authorized.status !== 200 || !isRecord(authorized.json) || typeof authorized.json.paymentId !== "string") {
          throw new Error(`authorize failed (${authorized.status})`);
        }
        current.paymentId = authorized.json.paymentId;
      } else if (step.op === "capture") {
        if (!current) throw new Error("capture before checkout");
        const captured = await postJson(`${simulator.controlUrl}/capture`, { orderId: current.orderId });
        if (captured.status !== 200) throw new Error(`capture failed (${captured.status})`);
      } else if (step.op === "callback") {
        if (!current) throw new Error("callback before checkout");
        const payload = await postJson(`${simulator.controlUrl}/callback-payload`, {
          orderId: current.orderId,
          tamper: step.signature === "invalid",
        });
        if (payload.status !== 200 || !isRecord(payload.json)) {
          throw new Error(`callback payload failed (${payload.status})`);
        }
        await postJson(`${merchantUrl}${contract.merchantProbe.callback}`, payload.json);
      } else if (step.op === "webhook") {
        if (!current) throw new Error("webhook before checkout");
        const delivery = step.duplicate
          ? lastWebhook
          : await buildWebhook(simulator.controlUrl, current.orderId, step.event, step.signature === "invalid");
        if (!delivery) throw new Error("duplicate webhook requested before any webhook");
        if (!step.duplicate) lastWebhook = delivery;
        const response = await fetch(`${merchantUrl}${contract.merchantProbe.webhook}`, {
          method: "POST",
          headers: delivery.headers,
          body: delivery.raw,
        });
        lastWebhookStatus = response.status;
        await response.arrayBuffer();
      } else if (step.op === "wait") {
        const view = await waitForStatus(contract, merchantUrl, current, step.untilStatus, step.timeoutMs ?? 3000);
        const ok = view?.status === step.untilStatus;
        assertions.push({
          name: "wait",
          ok,
          expected: step.untilStatus,
          actual: view?.status ?? null,
        });
        if (!ok) {
          evidence.push(`wait: expected status ${JSON.stringify(step.untilStatus)}, got ${JSON.stringify(view?.status ?? null)}`);
          transcript = (await readState(simulator)).transcript;
          addTranscript(evidence, transcript);
          stopped = true;
        }
      } else if (step.op === "expect") {
        const state = await readState(simulator);
        transcript = state.transcript;
        const view = current ? await readAttempt(contract, merchantUrl, current.id) : null;
        const checks = evaluateExpect(step, {
          view,
          state,
          attempts,
          paymentId: current?.paymentId,
          orderId: current?.orderId,
          createPath: contract.gateway.routes.createOrder.path,
          idempotencyMode: contract.gateway.idempotency.mode,
          lastWebhookStatus,
        });
        assertions.push(...checks);
        if (checks.some((check) => !check.ok)) {
          for (const check of checks.filter((item) => !item.ok)) {
            evidence.push(
              `${check.name}: expected ${JSON.stringify(check.expected)}, got ${JSON.stringify(check.actual)}`,
            );
          }
          addTranscript(evidence, transcript);
          stopped = true;
        }
      }
    }
  } catch (err) {
    if (isUnreachable(err)) {
      throw new MerchantUnreachable(
        `Merchant at ${merchantUrl} is not accepting connections. Start it before shipcert verify. ${errorMessage(err)}`,
      );
    }
    assertions.push({
      name: "step",
      ok: false,
      expected: "step to complete",
      actual: errorMessage(err),
    });
    evidence.push(errorMessage(err));
    try {
      transcript = (await readState(simulator)).transcript;
      addTranscript(evidence, transcript);
    } catch {
      // The simulator snapshot is optional once the step itself has failed.
    }
    return finish("fail");
  }

  const failed = assertions.length === 0 || assertions.some((check) => !check.ok);
  return finish(failed ? "fail" : "pass");
}

function evaluateExpect(
  step: ExpectStep,
  input: {
    view: MerchantView | null;
    state: GatewaySnapshot;
    attempts: LiveAttempt[];
    paymentId?: string;
    orderId?: string;
    createPath: string;
    idempotencyMode: "flag" | "replay";
    lastWebhookStatus?: number;
  },
): Assertion[] {
  const checks: Assertion[] = [];
  if (step.status !== undefined) {
    checks.push({
      name: "status",
      ok: input.view?.status === step.status,
      expected: step.status,
      actual: input.view?.status ?? null,
    });
  }
  if (step.fulfillmentCount !== undefined) {
    checks.push({
      name: "fulfillmentCount",
      ok: input.view?.fulfillmentCount === step.fulfillmentCount,
      expected: step.fulfillmentCount,
      actual: input.view?.fulfillmentCount ?? null,
    });
  }
  if (step.orderCount !== undefined) {
    checks.push({
      name: "orderCount",
      ok: input.state.orders.length === step.orderCount,
      expected: step.orderCount,
      actual: input.state.orders.length,
    });
  }
  if (step.distinctReceipts !== undefined) {
    const actual = new Set(input.state.orders.map((order) => order.receipt)).size;
    checks.push({
      name: "distinctReceipts",
      ok: actual === step.distinctReceipts,
      expected: step.distinctReceipts,
      actual,
    });
  }
  if (step.reconciled !== undefined) {
    const actual = input.state.transcript.some((entry) => {
      if (entry.method !== "GET" || entry.status < 200 || entry.status >= 300) return false;
      if (input.paymentId && entry.paymentId === input.paymentId) return true;
      return Boolean(input.orderId && entry.orderId === input.orderId && entry.paymentId === undefined);
    });
    checks.push({
      name: "reconciled",
      ok: actual === step.reconciled,
      expected: step.reconciled,
      actual,
    });
  }
  if (step.retriedSameReceipt !== undefined || step.retriedSameKey !== undefined) {
    const creates = input.state.transcript.filter(
      (entry) => entry.method === "POST" && entry.path === input.createPath,
    );
    const keys = new Set(creates.map((entry) => entry.idempotencyKey ?? entry.receipt));
    const sameKey =
      creates.length >= 2 &&
      creates[0]?.timedOut === true &&
      input.state.orders.length === 1 &&
      keys.size === 1 &&
      [...keys][0] !== undefined &&
      (input.idempotencyMode === "replay" || creates.every((entry) => entry.uniqueReceipt === true));
    if (step.retriedSameReceipt !== undefined) {
      checks.push({
        name: "retriedSameReceipt",
        ok: sameKey === step.retriedSameReceipt,
        expected: step.retriedSameReceipt,
        actual: sameKey,
      });
    }
    if (step.retriedSameKey !== undefined) {
      checks.push({
        name: "retriedSameKey",
        ok: sameKey === step.retriedSameKey,
        expected: step.retriedSameKey,
        actual: sameKey,
      });
    }
  }
  if (step.gatewayOrderIdMatches !== undefined) {
    const only = input.state.orders.length === 1 ? input.state.orders[0] : undefined;
    const actual = Boolean(only && input.view?.gatewayOrderId === only.id);
    checks.push({
      name: "gatewayOrderIdMatches",
      ok: actual === step.gatewayOrderIdMatches,
      expected: step.gatewayOrderIdMatches,
      actual,
    });
  }
  if (step.reportedOrdersExist !== undefined) {
    const ids = new Set(input.state.orders.map((order) => order.id));
    const actual =
      input.attempts.length > 0 && input.attempts.every((attempt) => ids.has(attempt.orderId));
    checks.push({
      name: "reportedOrdersExist",
      ok: actual === step.reportedOrdersExist,
      expected: step.reportedOrdersExist,
      actual,
    });
  }
  if (step.lastWebhookStatus !== undefined) {
    checks.push({
      name: "lastWebhookStatus",
      ok: input.lastWebhookStatus === step.lastWebhookStatus,
      expected: step.lastWebhookStatus,
      actual: input.lastWebhookStatus ?? null,
    });
  }
  if (step.lastWebhookClass !== undefined) {
    const actual =
      input.lastWebhookStatus === undefined ? null : Math.floor(input.lastWebhookStatus / 100);
    checks.push({
      name: "lastWebhookClass",
      ok: actual === step.lastWebhookClass,
      expected: step.lastWebhookClass,
      actual,
    });
  }
  return checks;
}

async function buildWebhook(
  controlUrl: string,
  orderId: string,
  event: string,
  tamper: boolean,
): Promise<WebhookDelivery> {
  const built = await postJson(`${controlUrl}/webhook-payload`, { orderId, event, tamper });
  if (built.status !== 200 || !isRecord(built.json) || typeof built.json.body !== "string" || !isRecord(built.json.headers)) {
    throw new Error(`webhook payload failed (${built.status})`);
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  for (const [key, value] of Object.entries(built.json.headers)) {
    if (typeof value !== "string") throw new Error(`webhook header ${key} was not a string`);
    headers[key] = value;
  }
  return { raw: built.json.body, headers };
}

async function waitForStatus(
  contract: Contract,
  merchantUrl: string,
  current: LiveAttempt | undefined,
  untilStatus: string,
  timeoutMs: number,
): Promise<MerchantView | null> {
  if (!current) return null;
  const deadline = Date.now() + timeoutMs;
  let view: MerchantView | null = null;
  while (Date.now() <= deadline) {
    view = await readAttempt(contract, merchantUrl, current.id);
    if (view?.status === untilStatus) return view;
    await sleep(50);
  }
  return view;
}

async function readAttempt(
  contract: Contract,
  merchantUrl: string,
  attemptId: string,
): Promise<MerchantView | null> {
  const path = contract.merchantProbe.attempt.replaceAll("{{attemptId}}", encodeURIComponent(attemptId));
  const response = await fetch(`${merchantUrl}${path}`);
  if (response.status === 404) return null;
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`reading the attempt returned ${response.status}`);
  if (!isRecord(json) || typeof json.status !== "string" || typeof json.fulfillmentCount !== "number") {
    throw new Error("attempt response is missing status or fulfillmentCount");
  }
  const gatewayOrderId = json.gatewayOrderId;
  return {
    status: json.status,
    fulfillmentCount: json.fulfillmentCount,
    gatewayOrderId: typeof gatewayOrderId === "string" ? gatewayOrderId : null,
  };
}

async function readState(simulator: Simulator): Promise<GatewaySnapshot> {
  const response = await fetch(`${simulator.controlUrl}/state`);
  const json: unknown = await response.json();
  if (!isRecord(json) || !Array.isArray(json.orders) || !Array.isArray(json.transcript)) {
    throw new Error("simulator state was not a snapshot");
  }
  return json as GatewaySnapshot;
}

async function resetBoth(contract: Contract, merchantUrl: string, simulator: Simulator): Promise<void> {
  const gateway = await fetch(`${simulator.controlUrl}/reset`, { method: "POST" });
  if (!gateway.ok && gateway.status !== 204) throw new Error(`simulator reset returned ${gateway.status}`);
  const merchant = await fetch(`${merchantUrl}${contract.merchantProbe.reset}`, { method: "POST" });
  if (!merchant.ok && merchant.status !== 204) {
    throw new Error(`merchant reset returned ${merchant.status}`);
  }
}

function parseCheckout(json: unknown, attemptId: string): LiveAttempt {
  if (!isRecord(json)) throw new Error("checkout response was not an object");
  if (json.attemptId !== attemptId) throw new Error("merchant returned a different attemptId");
  if (typeof json.receipt !== "string" || typeof json.gatewayOrderId !== "string") {
    throw new Error("checkout response is missing receipt or gatewayOrderId");
  }
  return { id: attemptId, receipt: json.receipt, orderId: json.gatewayOrderId };
}

async function postJson(url: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!text) return { status: response.status, json: null };
  try {
    return { status: response.status, json: JSON.parse(text) as unknown };
  } catch {
    return { status: response.status, json: text };
  }
}

function addTranscript(evidence: string[], transcript: TranscriptEntry[]): void {
  const tail = transcript.slice(-8).map(formatEntry);
  if (tail.length === 0) return;
  evidence.push("gateway:");
  for (const line of tail) evidence.push(`  ${line}`);
}

function formatEntry(entry: TranscriptEntry): string {
  const bits = [entry.method, entry.path, entry.timedOut ? "timeout" : String(entry.status)];
  if (entry.receipt) bits.push(`receipt=${entry.receipt}`);
  if (entry.uniqueReceipt) bits.push("unique_receipt");
  if (entry.orderId) bits.push(entry.orderId);
  if (entry.paymentId) bits.push(entry.paymentId);
  return bits.join(" ");
}

function isUnreachable(err: unknown): boolean {
  const code = errorCode(err);
  return code === "ECONNREFUSED" || code === "ENOTFOUND";
}

function errorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
