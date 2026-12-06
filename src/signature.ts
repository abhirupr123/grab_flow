import { createHmac, timingSafeEqual } from "node:crypto";
import type { Contract } from "./contract/schema.js";

export type SecretRef = Contract["gateway"]["signatures"]["payment"]["secret"];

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
  const message = `${renderPair(spec.template, orderId, paymentId)}`;
  return hmacSha256Hex(resolveSecret(contract, spec.secret), message);
}

function renderPair(template: string, orderId: string, paymentId: string): string {
  return template
    .replaceAll("{{order_id}}", orderId)
    .replaceAll("{{payment_id}}", paymentId);
}

export function signWebhook(contract: Contract, rawBody: Buffer | string): string {
  const spec = contract.gateway.signatures.webhook;
  if (spec.template !== "{{raw_body}}") {
    throw new Error(
      `This simulator signs webhooks as HMAC(raw body). The contract template is ${spec.template}.`,
    );
  }
  return hmacSha256Hex(resolveSecret(contract, spec.secret), rawBody);
}
