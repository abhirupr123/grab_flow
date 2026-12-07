# Stripe PaymentIntents go-live checklist

Notes taken from Stripe's public docs. A compiler may draft `contracts/stripe.payment-intents.yaml` from this file. Every URL below has to appear in the draft, unchanged.

## Create

- Create a PaymentIntent with `POST /v1/payment_intents`. Amount is an integer in the smallest currency unit. Send the body as form fields.
  https://docs.stripe.com/api/payment_intents/create
- Authenticate with HTTP Basic: the secret key is the username and the password is empty (`-u sk_test_…:`).
- Send an `Idempotency-Key` on that POST. Stripe saves the first response for the key, including after a connection error, and returns it on retry. Keys are at most 255 characters. A new key creates a new PaymentIntent.
  https://docs.stripe.com/api/idempotent_requests

## Do not trust the redirect

- After the customer returns, the URL can carry `payment_intent`, `payment_intent_client_secret`, and `redirect_status`. `redirect_status=succeeded` is not permission to ship.
- Retrieve the PaymentIntent and read `status`. `succeeded` means you can fulfill. `requires_capture` is a manual-capture hold, not a completed payment. `processing` is still pending.
  https://docs.stripe.com/api/payment_intents/retrieve
  https://docs.stripe.com/payments/payment-intents/verifying-status
- Always confirm the status on the server. Do not rely only on the customer reaching `return_url`.
  https://docs.stripe.com/payments/payment-methods/transitioning

## Webhooks

- Read the raw body. `Stripe-Signature` is `t=<unix seconds>,v1=<hex>`. `v1` is HMAC-SHA256 of `` `${timestamp}.${rawBody}` `` with the endpoint signing secret. Compare with a constant-time check. Reject timestamps outside a few minutes. A failed check must not return 2xx and must not fulfill.
  https://docs.stripe.com/webhooks
  https://docs.stripe.com/webhooks/signature
- The event id is `id` on the event object (`evt_…`), not a header. Log ids you have processed. A second delivery of the same id is a 200 and a no-op.
- Do not depend on delivery order. A late `payment_intent.amount_capturable_updated` must not undo `payment_intent.succeeded`. Fulfill from `payment_intent.succeeded`, or from a retrieve that still says `succeeded`.
