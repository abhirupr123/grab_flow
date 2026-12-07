Recorded model response for the Stripe go-live checklist. This file is a fixture. The test feeds it to compileChecklist and does not call a model.

```yaml
# Hand-written from Stripe's public docs. This file is the reviewed contract.
# `shipcert compile` can draft one of these from a checklist; it is not the source of this file.
#
# credentials are simulator fixtures. They are not a Stripe account.
# The runner never calls documentedBaseUrl. Merchant traffic goes to the local simulator.
#
# What this simulator actually implements:
# - POST /v1/payment_intents as application/x-www-form-urlencoded, HTTP Basic with the
#   secret key as the username and an empty password (curl -u sk_test_…:)
# - Idempotency-Key replay of that create, including a dropped first response
# - GET /v1/payment_intents/:id
# - a manual-capture status machine: create → requires_payment_method,
#   authorize → requires_capture, capture → succeeded
# - webhooks whose Stripe-Signature is t=<unix>,v1=HMAC_SHA256(secret, `${t}.${rawBody}`)
# It does not confirm a PaymentMethod, run 3D Secure, or accept POST .../capture on the
# gateway port. Capture is a control-port step, same as the Razorpay contract.

apiVersion: shipcert.dev/v1
kind: IntegrationContract
metadata:
  id: stripe.payment-intents
  provider: stripe
  version: "2024-06-20"
  title: Stripe PaymentIntents go-live
  summary: >
    Five go-live rules for Stripe PaymentIntents: a distinct Idempotency-Key per
    attempt, replaying that key when create times out, not treating redirect_status
    as capture, verifying Stripe-Signature, and ignoring a duplicate or late event.

docs:
  - title: Idempotent requests
    url: https://docs.stripe.com/api/idempotent_requests
  - title: Create a PaymentIntent
    url: https://docs.stripe.com/api/payment_intents/create
  - title: Retrieve a PaymentIntent
    url: https://docs.stripe.com/api/payment_intents/retrieve
  - title: Payment status updates
    url: https://docs.stripe.com/payments/payment-intents/verifying-status
  - title: Checking payment status
    url: https://docs.stripe.com/payments/payment-methods/transitioning
  - title: Receive Stripe events
    url: https://docs.stripe.com/webhooks
  - title: Manage webhook endpoints
    url: https://docs.stripe.com/webhooks/signature

credentials:
  # Stripe's secret key is the HTTP Basic username. The password is empty.
  # keySecret is unused: this contract has no separate payment HMAC.
  keyId: sk_test_shipcert
  keySecret: sk_test_shipcert_unused
  webhookSecret: whsec_shipcert_test

defaults:
  amount: 2000
  currency: usd
  method: card

gateway:
  documentedBaseUrl: https://api.stripe.com
  body: form
  resource: payment-intent
  auth:
    type: http-basic
    username: keyId
    password: empty
    failureStatus: 401
  idempotency:
    in: header
    name: Idempotency-Key
    mode: replay
    required: true
  signatures:
    webhook:
      algorithm: hmac-sha256
      encoding: hex
      template: "{{timestamp}}.{{raw_body}}"
      secret: webhookSecret
      signatureHeader: Stripe-Signature
      headerTemplate: "t={{timestamp}},v1={{signature}}"
  callback:
    orderId: payment_intent
    paymentId: payment_intent_client_secret
    claimField: redirect_status
    claimValue: succeeded
  routes:
    createOrder:
      method: POST
      path: /v1/payment_intents
    fetchOrder:
      method: GET
      path: /v1/payment_intents/{{payment_intent_id}}
    fetchPayment:
      method: GET
      path: /v1/payment_intents/{{payment_intent_id}}
  fields:
    amount: amount
    currency: currency
    notes: metadata
  ids:
    order: pi_
    payment: pi_
    event: evt_
  limits:
    # Stripe idempotency keys are at most 255 characters.
    receiptMaxLength: 255
    minAmount: 50
  status:
    orderCreated: requires_payment_method
    orderAttempted: requires_capture
    orderPaid: succeeded
    paymentAuthorized: requires_capture
    paymentCaptured: succeeded
  events:
    payment_intent.succeeded:
      paymentStatus: succeeded
      captured: true
    payment_intent.amount_capturable_updated:
      paymentStatus: requires_capture
      captured: false
    payment_intent.payment_failed:
      paymentStatus: requires_payment_method
      captured: false
  templates:
    order:
      id: "{{order_id}}"
      object: payment_intent
      amount: "{{amount}}"
      currency: "{{currency}}"
      status: "{{order_status}}"
      capture_method: manual
      client_secret: "{{order_id}}_secret_test"
      metadata: "{{notes}}"
    payment:
      id: "{{payment_id}}"
      object: payment_intent
      amount: "{{amount}}"
      currency: "{{currency}}"
      status: "{{payment_status}}"
      capture_method: manual
    webhook:
      id: "{{event_id}}"
      object: event
      type: "{{event}}"
      created: "{{created_at}}"
      data:
        object: "{{order}}"

merchantProbe:
  checkout: /shipcert/checkout
  callback: /shipcert/callback
  webhook: /shipcert/webhook
  attempt: /shipcert/attempts/{{attemptId}}
  reset: /shipcert/reset

rules:
  - id: intent.idempotency-key
    title: Each purchase attempt uses its own Idempotency-Key
    description: >
      Stripe saves the first POST for an Idempotency-Key and returns that response
      on retry. Two checkouts that reuse one key would be one PaymentIntent. Each
      attempt sends a new key.
    severity: high
    docs:
      - https://docs.stripe.com/api/idempotent_requests
      - https://docs.stripe.com/api/payment_intents/create
    scenario:
      fault: none
      steps:
        - op: checkout
        - op: checkout
        - op: expect
          orderCount: 2
          distinctReceipts: 2
          reportedOrdersExist: true

  - id: intent.timeout-idempotent
    title: A timed-out create is retried with the same Idempotency-Key
    description: >
      The first POST is stored and the response is dropped. The retry sends the
      same Idempotency-Key and the same parameters, so the simulator returns the
      original PaymentIntent instead of creating a second one.
    severity: critical
    docs:
      - https://docs.stripe.com/api/idempotent_requests
    scenario:
      fault: timeout-once
      steps:
        - op: arm
          fault: timeout-once
        - op: checkout
        - op: expect
          status: pending
          fulfillmentCount: 0
          orderCount: 1
          distinctReceipts: 1
          retriedSameKey: true
          gatewayOrderIdMatches: true
          reportedOrdersExist: true

  - id: intent.reconcile-redirect
    title: redirect_status is not a captured payment
    description: >
      The return URL carries redirect_status=succeeded while the PaymentIntent is
      still requires_capture. Fulfillment waits until a server-side retrieve shows
      succeeded.
    severity: critical
    docs:
      - https://docs.stripe.com/payments/payment-intents/verifying-status
      - https://docs.stripe.com/api/payment_intents/retrieve
      - https://docs.stripe.com/payments/payment-methods/transitioning
    scenario:
      fault: delay-capture
      steps:
        - op: checkout
        - op: authorize
          method: card
        - op: callback
        - op: expect
          status: pending
          fulfillmentCount: 0
          reconciled: true
        - op: capture
        - op: wait
          untilStatus: paid
          timeoutMs: 3000
        - op: expect
          status: paid
          fulfillmentCount: 1

  - id: webhook.signature
    title: Stripe-Signature is checked before any side effect
    description: >
      v1 is HMAC-SHA256 of the timestamp, a dot, and the raw body, using the
      endpoint secret. A bad signature is a non-2xx and does not fulfill. A good
      payment_intent.succeeded fulfills once.
    severity: critical
    docs:
      - https://docs.stripe.com/webhooks
      - https://docs.stripe.com/webhooks/signature
    scenario:
      fault: bad-signature
      steps:
        - op: checkout
        - op: authorize
        - op: capture
        - op: webhook
          event: payment_intent.succeeded
          signature: invalid
        - op: expect
          status: pending
          fulfillmentCount: 0
          lastWebhookClass: 4
        - op: webhook
          event: payment_intent.succeeded
          signature: valid
        - op: expect
          status: paid
          fulfillmentCount: 1
          lastWebhookClass: 2

  - id: webhook.idempotent-order
    title: A duplicate or late event does not fulfill twice or unwind a success
    description: >
      Stripe can deliver the same event more than once, and snapshot events are
      not a guaranteed order. The merchant records the event id, fulfills only on
      payment_intent.succeeded, and does not move a succeeded attempt backwards
      when a late amount_capturable_updated arrives.
    severity: critical
    docs:
      - https://docs.stripe.com/webhooks
      - https://docs.stripe.com/webhooks/signature
    scenario:
      fault: duplicate-and-out-of-order
      steps:
        - op: checkout
        - op: authorize
        - op: capture
        - op: webhook
          event: payment_intent.succeeded
          signature: valid
        - op: webhook
          event: payment_intent.succeeded
          duplicate: true
        - op: webhook
          event: payment_intent.amount_capturable_updated
          signature: valid
        - op: expect
          status: paid
          fulfillmentCount: 1
```
