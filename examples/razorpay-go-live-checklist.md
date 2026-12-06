# Razorpay go-live checklist

Human checklist for standard checkout. `shipcert compile` may draft a contract from this file. The reviewed contract in `contracts/razorpay.payments.yaml` was written by hand from the same pages.

- Give every purchase attempt its own `receipt` (maximum 40 characters). A second attempt needs a second receipt.
  https://razorpay.com/docs/api/orders/create/

- If creating an order times out, retry with the same `receipt` and `unique_receipt: true`. Confirm there is still one order. The same receipt without that flag is a duplicate request, not an idempotent replay.
  https://razorpay.com/docs/payments/payment-gateway/s2s-integration/test-s2s/best-practices/retries-and-idempotency/
  https://razorpay.com/docs/api/error-handling/

- On the checkout callback, recompute HMAC-SHA256 of `order_id + "|" + payment_id` with the key secret, using the order id you stored. Reject a tampered `razorpay_signature`. Do not fulfill.
  https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/
  https://razorpay.com/docs/payments/payment-gateway/s2s-integration/test-s2s/best-practices/security/

- Do not fulfill because the browser returned. `authorized` is not captured. Fetch the payment and fulfill only when `status` is `captured` (or accept a verified `payment.captured` webhook).
  https://razorpay.com/docs/developer-tools/integrations/standard-checkout/
  https://razorpay.com/docs/api/payments/fetch-with-id/
  https://razorpay.com/docs/webhooks/best-practices/

- Verify `X-Razorpay-Signature` as HMAC-SHA256 of the raw webhook body with the webhook secret, before parsing JSON. Reject a bad signature with a non-2xx response and do not fulfill.
  https://razorpay.com/docs/webhooks/validate-test/
  https://razorpay.com/docs/payments/payment-gateway/s2s-integration/test-s2s/best-practices/security/

- Treat webhook delivery as at-least-once and unordered. Deduplicate with `x-razorpay-event-id`. A second `payment.captured` must not fulfill again. A late `payment.authorized` must not downgrade a payment you have already captured.
  https://razorpay.com/docs/webhooks/validate-test/
  https://razorpay.com/docs/webhooks/best-practices/
  https://razorpay.com/docs/webhooks/replay-events/

Related reading, not a separate rule:

- https://razorpay.com/docs/api/orders/fetch-with-id/
