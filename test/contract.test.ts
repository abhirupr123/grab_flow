import assert from "node:assert/strict";
import { test } from "node:test";
import { ContractError, loadContract, parseContract } from "../src/contract/load.js";

const contract = loadContract("contracts/razorpay.payments.yaml");

test("the Razorpay contract loads the six go-live rules", () => {
  assert.equal(contract.metadata.id, "razorpay.payments");
  assert.deepEqual(
    contract.rules.map((rule) => rule.id),
    [
      "receipt.unique",
      "order.timeout-idempotent",
      "callback.signature",
      "payment.reconcile-pending",
      "webhook.signature",
      "webhook.idempotent-order",
    ],
  );
  for (const rule of contract.rules) {
    assert.ok(rule.docs.length > 0);
    for (const doc of rule.docs) assert.ok(doc.startsWith("https://razorpay.com/docs/"));
  }
});

test("the contract records Razorpay's signature and route shapes", () => {
  assert.equal(contract.gateway.signatures.payment.template, "{{order_id}}|{{payment_id}}");
  assert.equal(contract.gateway.signatures.payment.secret, "keySecret");
  assert.equal(contract.gateway.signatures.webhook.template, "{{raw_body}}");
  assert.equal(contract.gateway.signatures.webhook.secret, "webhookSecret");
  assert.equal(contract.gateway.signatures.webhook.signatureHeader, "X-Razorpay-Signature");
  assert.equal(contract.gateway.signatures.webhook.eventIdHeader, "x-razorpay-event-id");
  assert.equal(contract.gateway.routes.createOrder.path, "/v1/orders");
  assert.equal(contract.gateway.routes.fetchPayment.path, "/v1/payments/{{payment_id}}");
  assert.equal(contract.gateway.fields.uniqueReceipt, "unique_receipt");
  assert.equal(contract.gateway.status.paymentAuthorized, "authorized");
  assert.equal(contract.gateway.status.paymentCaptured, "captured");
  assert.equal(contract.merchantProbe.checkout, "/shipcert/checkout");
  assert.equal(contract.credentials.keyId, "rzp_test_shipcert");
});

test("a contract with the wrong apiVersion is rejected", () => {
  assert.throws(() => parseContract("apiVersion: shipcert.dev/v2\nkind: IntegrationContract\n"), ContractError);
});
