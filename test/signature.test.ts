import assert from "node:assert/strict";
import { test } from "node:test";
import { hmacSha256Hex, safeEqualText, tamperHex } from "../src/signature.js";

test("hmac-sha256 hex matches a known vector", () => {
  const digest = hmacSha256Hex(
    "shipcert_test_key_secret",
    "order_RB58MiP5SPFYyM|pay_29QQoUBi66xm2f",
  );
  assert.equal(digest, "3d124d68f5c25e05f8f2cf9f2c818beb4fee8df6b816575c4b8fe9b457e62023");
});

test("webhook body hmac matches a known vector", () => {
  const digest = hmacSha256Hex(
    "shipcert_test_webhook_secret",
    '{"entity":"event","event":"payment.captured"}',
  );
  assert.equal(digest, "c567b1859311681e3e32c1b05dc6e7dc0e52bdfde66fc0f84fa1242a3933862c");
});

test("signature compare rejects a different length without throwing", () => {
  assert.equal(safeEqualText("abcd", "abc"), false);
  assert.equal(safeEqualText("abcd", "abcd"), true);
});

test("tamper flips the signature", () => {
  const original = "3d124d68";
  const tampered = tamperHex(original);
  assert.notEqual(tampered, original);
  assert.equal(tampered.length, original.length);
});
