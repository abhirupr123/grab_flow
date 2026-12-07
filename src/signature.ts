import { createHmac, timingSafeEqual } from "node:crypto";
import type { Contract } from "./contract/schema.js";

export type SecretRef = "keySecret" | "webhookSecret";

export function hmacSha256Hex(secret: string, message: string | Buffer): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

export function safeEqualText(expected: string, received: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function tamperHex(signature: string): string {
  if (signature.length === 0) return "00";
  const last = signature[signature.length - 1] === "0" ? "1" : "0";
  return signature.slice(0, -1) + last;
}

export function resolveSecret(contract: Contract, ref: SecretRef): string {
  return contract.credentials[ref];
}

export function signPayment(
  contract: Contract,
  orderId: string,
  paymentId: string,
): string {
  const spec = contract.gateway.signatures.payment;
  if (!spec) throw new Error("this contract has no payment signature");
  const message = `${renderPair(spec.template, orderId, paymentId)}`;
  return hmacSha256Hex(resolveSecret(contract, spec.secret), message);
}

function renderPair(template: string, orderId: string, paymentId: string): string {
  return template
    .replaceAll("{{order_id}}", orderId)
    .replaceAll("{{payment_id}}", paymentId);
}

export function webhookSignature(
  contract: Contract,
  rawBody: Buffer | string,
  timestamp: number,
): string {
  const spec = contract.gateway.signatures.webhook;
  const secret = resolveSecret(contract, spec.secret);
  if (spec.template === "{{raw_body}}") return hmacSha256Hex(secret, rawBody);
  const raw = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
  const message = spec.template
    .replaceAll("{{timestamp}}", String(timestamp))
    .replaceAll("{{raw_body}}", raw);
  return hmacSha256Hex(secret, message);
}

export function formatWebhookHeader(contract: Contract, signature: string, timestamp: number): string {
  const template = contract.gateway.signatures.webhook.headerTemplate ?? "{{signature}}";
  return template
    .replaceAll("{{signature}}", signature)
    .replaceAll("{{timestamp}}", String(timestamp));
}
