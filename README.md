# Shipcert

Payment integrations often pass a manual UAT script and still fail in production: a retry creates a second order, a browser redirect is treated as capture, or a replayed webhook ships the order twice. Shipcert turns a provider's public API notes and go-live checklist into a small **integration contract**, runs a merchant against a gateway simulator that misbehaves on purpose, and writes a pass/fail report with the request transcript attached.

Two contracts ship today, both taken from public docs: Razorpay Orders and Stripe PaymentIntents. The simulator does not encode either provider. It follows the contract: HTTP Basic auth, an idempotency key in a body field or a header, a raw-body or timestamp-prefixed webhook HMAC, and the routes and status words the contract names. It does not implement the rest of either API, and it never calls `api.razorpay.com` or `api.stripe.com`.

```mermaid
sequenceDiagram
  participant CLI as shipcert verify
  participant M as Merchant probe
  participant G as Gateway simulator
  CLI->>G: Boot from the contract
  CLI->>M: POST /shipcert/checkout
  M->>G: Create the order or PaymentIntent
  Note over G: Drop the response, hold capture,<br/>or sign a webhook badly
  CLI->>M: Callback or webhook
  M->>G: GET the payment or PaymentIntent
  CLI->>M: GET /shipcert/attempts/:id
  CLI->>CLI: Pass or fail, with the transcript
```

## Why this exists

Go-live reviews are usually a checklist and a happy-path payment. The failures that show up in production are the ones the checklist already named: a retry after a timeout creates a second charge, a browser return is treated as capture, a webhook is applied twice or out of order. Shipcert turns those notes into a contract a merchant can fail in a loop, with the request transcript attached to the report. The same runner executes both providers. That is the part worth interviewing against: the contract format and the simulator are not a Razorpay script with the names swapped.

## The problem

A go-live checklist is usually a document. Someone clicks through a happy path, the redirect says success, and the integration is called done. The failures that show up later are the ones the checklist was written to prevent:

- The create-order call times out after the gateway has already stored the order. The retry uses a new receipt and the customer can be charged twice.
- The browser comes back while the payment is only `authorized`. The merchant fulfills. The payment is never captured, or it fails, and the goods are already gone.
- A webhook is trusted because the JSON parses. The signature was never checked, or the same `x-razorpay-event-id` is applied twice.
- `payment.captured` arrives before `payment.authorized`. The second event overwrites a paid order.

Shipcert makes those cases executable. Each rule names the fault, the merchant behavior that survives it, and the doc URL the rule was taken from.

## Quick start

```bash
git clone https://github.com/abhirupr123/grab_flow.git
cd grab_flow
npm install
npm test
npm run demo:red
npm run demo:green
```

The checkout directory is still `grab_flow`. Shipcert is the project name.

`npm test` runs the rule engine, both simulators' contracts, both reference merchants, the checklist compiler (including a recorded model response that is then verified), and a stdio MCP client. `demo:red` and `demo:green` run the Razorpay contract. `demo:stripe:red` and `demo:stripe` run the Stripe contract.

Reports are written to `shipcert-report/buggy/` and `shipcert-report/fixed/` for Razorpay, and to `shipcert-report/stripe-buggy/` and `shipcert-report/stripe-fixed/` for Stripe. Each directory has `report.json`, `report.md`, and `report.html`.

## Demo

![demo:red, then demo:green](docs/demo.gif)

`npm run demo:red`, then `npm run demo:green`. The picture is generated from those two commands (`npm run demo:cast`). Ports, ids, and durations are normalized in the file so a rerun does not churn the diff. The same frames as a vector image are in [docs/demo.svg](docs/demo.svg). CI checks the SVG against a fresh run.

The demo merchant in `src/demo/merchant.ts` speaks a small probe (below) and Razorpay's order, payment, and webhook shapes. `mode=fixed` follows the contract. `mode=buggy` is the same code with three bugs, marked in the file:

| Bug | Rule | What the buggy merchant does |
| --- | --- | --- |
| `trust-redirect` | `payment.reconcile-pending` | Fulfills on a valid checkout callback without reading `payment.status`. `authorized` is treated as paid. |
| `skip-webhook-signature` | `webhook.signature` | Applies a webhook without checking `X-Razorpay-Signature`, and answers 200. |
| `webhook-not-idempotent` | `webhook.idempotent-order` | Fulfills on every `payment.captured`, and lets a late `payment.authorized` move a paid attempt back to `pending`. |

`npm run demo:red` prints a report with those three rules failed and the other three passed. The process exits 0 when that is exactly what happened. A buggy merchant that unexpectedly passes, or that fails an extra rule, exits 1.

`npm run demo:green` is the fixed merchant. Every rule passes, and the process exits 0 only then.

`shipcert verify` itself is stricter: it exits 1 if any rule fails. The demos are the expected-red / expected-green check. The CLI is the gate.

To watch it in two terminals:

```bash
npm run merchant:buggy
```

```bash
npx tsx src/cli.ts verify \
  --contract contracts/razorpay.payments.yaml \
  --merchant http://127.0.0.1:3100 \
  --report-dir shipcert-report/manual
```

That second command exits 1, because three rules fail. Switch the merchant to `npm run merchant:fixed` and run verify again to see it exit 0.

The credentials in both contracts are simulator fixtures (`rzp_test_shipcert`, `sk_test_shipcert`, `whsec_shipcert_test`, and the `shipcert_test_*` secrets). They are not provider accounts. The demo merchants refuse a gateway URL that is not on `127.0.0.1` or `localhost`.

## Provider support

| | Razorpay Orders | Stripe PaymentIntents |
| --- | --- | --- |
| Contract | `contracts/razorpay.payments.yaml` | `contracts/stripe.payment-intents.yaml` |
| Demo | `npm run demo:red`, `npm run demo:green` | `npm run demo:stripe:red`, `npm run demo:stripe` |
| Auth | HTTP Basic `key_id:key_secret` | HTTP Basic, secret key as the username and an empty password (`curl -u sk_test_…:`) |
| Create | `POST /v1/orders`, JSON | `POST /v1/payment_intents`, form body |
| Idempotency | Body field `receipt`. `unique_receipt: true` replays the order. The same receipt without the flag is 400 | Header `Idempotency-Key`. The same key returns the stored PaymentIntent |
| Fulfill when | Payment `status` is `captured` | PaymentIntent `status` is `succeeded` |
| Browser return | HMAC of `order_id\|payment_id` | `redirect_status=succeeded` is not proof. GET the PaymentIntent |
| Webhook | HMAC of the raw body, header `X-Razorpay-Signature`, event id in `x-razorpay-event-id` | HMAC of `` `${timestamp}.${rawBody}` ``, header `Stripe-Signature: t=…,v1=…`, event id in the JSON body |
| Rules | 6 | 5 |

The Stripe simulator is the manual-capture status machine from the docs (`requires_payment_method`, then `requires_capture`, then `succeeded`). It does not confirm a PaymentMethod, run 3D Secure, or serve `POST /v1/payment_intents/:id/capture` on the gateway port. Capture is a control-port step, as it is for Razorpay. `keySecret` on the Stripe contract is unused: there is no payment HMAC, and the API password is empty.

The Stripe demo merchant plants the same three classes of bug: trust the redirect, skip the webhook signature, and apply a duplicate or late event. `npm run demo:stripe:red` exits 0 only when those three rules fail and the other two pass. `npm run demo:stripe` exits 0 only when all five pass.

## What the six rules check

| Rule | Fault the simulator injects | Pass condition |
| --- | --- | --- |
| `receipt.unique` | none | Two checkouts create two orders with two receipts. |
| `order.timeout-idempotent` | the first `POST /v1/orders` is stored, then the socket is dropped | The retry sends the same receipt with `unique_receipt: true` and there is still one order. |
| `callback.signature` | a checkout callback with a bad HMAC, then a good one | Nothing is fulfilled for the bad signature. The good one fulfills once, after the payment is captured. |
| `payment.reconcile-pending` | capture is held; the redirect signature is valid | The merchant stays `pending` and has fetched the payment. After capture it becomes `paid` once. |
| `webhook.signature` | `payment.captured` with a bad `X-Razorpay-Signature`, then a good one | The bad delivery is non-2xx and does not fulfill. The good one fulfills once. |
| `webhook.idempotent-order` | the same captured event twice, then a late `payment.authorized` | `fulfillmentCount` stays 1 and the status stays `paid`. |

Doc URLs for each rule are in `contracts/razorpay.payments.yaml`. The two behaviors worth knowing, because the public pages describe both:

- [Create an Order](https://razorpay.com/docs/api/orders/create/) says `receipt` has to be unique. A repeat without an idempotent replay is `400 Duplicate request`.
- [Retries and idempotency](https://razorpay.com/docs/payments/payment-gateway/s2s-integration/test-s2s/best-practices/retries-and-idempotency/) scenario BP-07 says to create with `unique_receipt: true` and retry the same receipt so the original order comes back.

The simulator does that split. `unique_receipt: true` replays the stored order. The same receipt without the flag is a 400.

## Contract format

`src/contract/schema.ts` is the schema. `contracts/razorpay.payments.yaml` and `contracts/stripe.payment-intents.yaml` are the worked examples. Contracts are YAML. A JSON document also loads, because JSON is valid YAML.

Top-level fields:

| Field | Meaning |
| --- | --- |
| `apiVersion` | `shipcert.dev/v1` |
| `kind` | `IntegrationContract` |
| `metadata` | `id`, `provider`, `version`, `title`, `summary` |
| `docs` | Bibliography. Each item has `title` and `url`. |
| `credentials` | Simulator key id, key secret, and webhook secret. |
| `defaults` | `amount` (subunits), `currency`, `method` used when a step omits them. |
| `gateway` | Body encoding (`json` or `form`), resource shape (`order-and-payment` or `payment-intent`), auth, idempotency, routes, field names, id prefixes, status vocabulary, signature templates, response templates, and the event map. |
| `merchantProbe` | Paths the runner calls on the merchant. |
| `rules` | Id, title, description, severity, doc URLs, and a scenario. |

`gateway.auth` is HTTP Basic. `username` and `password` name a credential field, or `password: empty`. Razorpay uses `keyId` and `keySecret`. Stripe uses `keyId` and an empty password.

`gateway.idempotency` is either `in: body` with `mode: flag` (Razorpay: key `receipt`, flag `unique_receipt`) or `in: header` with `mode: replay` (Stripe: `Idempotency-Key`). `retriedSameKey` is the check that the timed-out create and its retry used one key and left one object. `retriedSameReceipt` is the same check, and on a flag-mode contract it also requires the flag on every create.

`gateway.signatures.payment` is optional. Razorpay's template is `{{order_id}}|{{payment_id}}` with the key secret. Stripe omits it. `gateway.signatures.webhook.template` is `{{raw_body}}` for Razorpay. For Stripe it is `{{timestamp}}.{{raw_body}}`, and `headerTemplate` is `t={{timestamp}},v1={{signature}}`. A placeholder that is the entire scalar keeps its JSON type (`{{amount}}` stays a number). `eventIdHeader` is omitted when the event id lives in the body.

`gateway.events` tells the simulator what a named webhook claims, which can disagree with the payment's current state. That is how a late `payment.authorized` is delivered after capture.

Scenario steps:

| `op` | Effect |
| --- | --- |
| `checkout` | `POST` the merchant probe. Optional `amount`, `currency`. |
| `arm` | `fault: timeout-once` drops the next new order-create response. |
| `authorize` | Moves the payment to the contract's authorized status. On a PaymentIntent that is the same object, moving to `requires_capture`. Optional `method`. |
| `capture` | Moves it to the contract's captured or succeeded status. |
| `callback` | Optional `signature: valid` or `invalid`. Posted to the merchant as the return body from the contract. |
| `webhook` | `event`, `signature`, and optional `duplicate: true` (resends the previous body and event id). |
| `wait` | Polls the merchant until `untilStatus` or `timeoutMs`. |
| `expect` | Assertions against merchant state and the gateway transcript. At least one is required. |

Assertions on `expect`:

| Field | Meaning |
| --- | --- |
| `status` | Merchant probe status: `pending`, `paid`, or `failed`. |
| `fulfillmentCount` | How many times the merchant fulfilled. |
| `orderCount` | Orders stored in the simulator during this scenario. |
| `distinctReceipts` | Distinct receipts on those orders. |
| `reconciled` | The merchant issued a successful `GET` for this payment or order before the assertion. |
| `retriedSameKey` | The first create timed out, every create reused one idempotency key, and one object exists. |
| `retriedSameReceipt` | Same check. On a flag-mode contract such as Razorpay, every create also has the replay flag set. |
| `gatewayOrderIdMatches` | The merchant's order id is the simulator's only order. |
| `reportedOrdersExist` | Every order id the merchant reported was actually created. |
| `lastWebhookStatus` | HTTP status of the last webhook delivery. |
| `lastWebhookClass` | `2`, `4`, or `5`. |

`scenario.fault` is a label copied into the report (`timeout-once`, `delay-capture`, `bad-signature`, `duplicate-and-out-of-order`, `none`). The steps are what the runner executes. `fault: timeout-once` still needs an `arm` step.

Unknown keys are rejected.

## Merchant probe

A merchant under test implements five routes. The demo merchant is the reference. The runner sends the simulator URL and the fixture credentials on checkout, so the merchant does not embed a gateway host.

`POST /shipcert/checkout`

```json
{
  "attemptId": "att_ab12",
  "amount": 50000,
  "currency": "INR",
  "gatewayBaseUrl": "http://127.0.0.1:9",
  "keyId": "rzp_test_shipcert",
  "keySecret": "shipcert_test_key_secret",
  "webhookSecret": "shipcert_test_webhook_secret"
}
```

`200` response:

```json
{
  "attemptId": "att_ab12",
  "receipt": "att_ab12",
  "gatewayOrderId": "order_…",
  "status": "pending"
}
```

`POST /shipcert/callback` is the return body from the contract. There is no attempt id. Correlate with the id you stored. Razorpay sends `razorpay_order_id`, `razorpay_payment_id`, and `razorpay_signature`. Stripe sends `payment_intent`, `payment_intent_client_secret`, and `redirect_status`.

`POST /shipcert/webhook` is the raw body plus the signature header from the contract. Razorpay also sends `x-razorpay-event-id`. Stripe's event id is the `id` field in the JSON. Signature verification has to use the raw bytes, not a re-serialized object. For Stripe the signed message is the timestamp, a dot, and those bytes.

`GET /shipcert/attempts/{{attemptId}}` returns `status` (`pending`, `paid`, or `failed`), `fulfillmentCount`, `gatewayOrderId`, `gatewayPaymentId`, `receipt`, `amount`, and `currency`. `pending` means not fulfilled. `paid` means fulfilled.

`POST /shipcert/reset` clears merchant state and returns `204`. The runner calls it before every rule.

The demo merchant also serves `GET /health` (`{"ok":true,"mode":"fixed"}`). That route is not part of the contract.

## Architecture

```mermaid
flowchart LR
  checklist[Checklist prose] --> compiler[Compiler]
  docs[Public API docs] --> contract[Contract YAML]
  compiler --> contract
  contract --> simulator[Gateway simulator]
  contract --> runner[Runner]
  runner --> simulator
  runner --> merchant[Merchant probe]
  merchant --> simulator
  runner --> report[JSON, Markdown, HTML]
```

The gateway and the fault injector are two HTTP servers, on two ports, in the verifier process, sharing one in-memory store. The merchant is told only the gateway URL. `POST /authorize` on that URL is a 404. Capture, dropped responses, and signature tampering are requested on the control port by the runner.

That split stops the demo merchant from marking its own payment captured by calling a test route on the same host it uses for the provider API. It is still a harness for an integration you can read. It is not a sandbox you point an untrusted merchant at: the merchant is given the credentials the contract uses so it can compute the same HMACs the docs describe. The Stripe contract's API password is empty; the webhook secret is still a fixture the merchant must hold.

Razorpay's gateway surface is `POST /v1/orders`, `GET /v1/orders/:id`, `GET /v1/payments/:id`, and webhooks for `payment.authorized`, `payment.captured`, and `payment.failed`. Amounts are subunits. For INR, the minimum is 100 (₹1.00). Receipts are required, ASCII, and at most 40 characters, because the rules need a receipt to observe. Razorpay's create-order page marks `receipt` optional; this simulator requires it when the contract's idempotency key is that field.

Stripe's gateway surface is `POST /v1/payment_intents` and `GET /v1/payment_intents/:id`, plus webhooks for `payment_intent.succeeded`, `payment_intent.amount_capturable_updated`, and `payment_intent.payment_failed`. The idempotency key is the `Idempotency-Key` header, up to 255 characters. The minimum amount in the contract is 50 subunits.

Error JSON from the simulator includes `error.description` and `error.message` set to the same text. Razorpay's clients read `description`. Stripe's read `message`. The rules assert HTTP status, not the rest of that object.

## CLI

```bash
npx tsx src/cli.ts rules --contract contracts/razorpay.payments.yaml

npx tsx src/cli.ts verify \
  --contract contracts/razorpay.payments.yaml \
  --merchant http://127.0.0.1:3100 \
  --report-dir shipcert-report/manual

npx tsx src/cli.ts verify --contract contracts/razorpay.payments.yaml \
  --merchant http://127.0.0.1:3100 --json

npx tsx src/cli.ts simulate --contract contracts/stripe.payment-intents.yaml --port 4000

npx tsx src/cli.ts compile \
  --checklist examples/stripe-go-live-checklist.md \
  --dry-run
```

`simulate` prints the gateway URL and the control URL. Control is not given to the merchant.

After `npm run build`, the same commands work with `node dist/cli.js` or the `shipcert` bin. The package is set up to publish (`bin`, `files`, `version` 0.2.0, `engines` Node 20+) and is not published. `prepack` builds `dist/` before `npm pack`. CI runs `npm pack --dry-run` and checks that the tarball contains `dist/cli.js`, the contracts, the README, and the license, and that it does not contain `src/`, `test/`, or `node_modules/`.

## Checklist compiler

`src/compiler/llm.ts` is the model client. Two providers:

- `openai` (or any OpenAI-compatible chat endpoint): `SHIPCERT_LLM_API_KEY` or `OPENAI_API_KEY`, optional `SHIPCERT_LLM_BASE_URL` and `SHIPCERT_LLM_MODEL` (default `gpt-4o-mini`).
- `bedrock`: `SHIPCERT_BEDROCK_MODEL_ID`, optional `AWS_REGION` and `SHIPCERT_BEDROCK_ANTHROPIC_VERSION`. The AWS SDK uses its default credential chain. This repo does not contain access keys, session tokens, or model ids.

```bash
# A real model. Nothing in CI does this. The key stays in the environment.
SHIPCERT_LLM_API_KEY=... npx tsx src/cli.ts compile \
  --checklist examples/stripe-go-live-checklist.md \
  --provider openai \
  --out /tmp/draft.yaml
```

`SHIPCERT_LLM_MODEL` overrides the OpenAI model (default `gpt-4o-mini`). Bedrock needs `SHIPCERT_BEDROCK_MODEL_ID` and the AWS default credential chain, not a key in this repo. Review the draft before pointing a merchant at it. The fixed Stripe merchant (`npm run merchant:stripe`, port 3101) passes the reviewed file `contracts/stripe.payment-intents.yaml`. A live draft is not that file.

The compiler asks for YAML, parses it with the same schema as `shipcert verify`, and retries once with the parser error. It rejects a draft that cites a doc URL the checklist does not already contain. Both contracts in `contracts/` were written by hand from those pages. Treat compiler output as a draft.

CI does not call a model. `test/compiler-e2e.test.ts` reads the recorded response in `test/fixtures/stripe-model-response.md`, runs `compileChecklist`, and then `verify` against the fixed Stripe merchant. That is the path from checklist to contract to a passing run, with no live credentials.

`--dry-run` prints the prompt and does not call a model.

## MCP server

`src/mcp/server.ts` is a stdio [Model Context Protocol](https://modelcontextprotocol.io) server: JSON-RPC 2.0, `Content-Length` framing, `initialize`, `tools/list`, and `tools/call`. It is not a REST label for the simulator.

```bash
npm run mcp
```

Tools:

| Tool | Arguments | Result |
| --- | --- | --- |
| `list_rules` | `contract` path | Rule ids, severities, and doc URLs |
| `verify` | `contract` path, `merchantUrl` | Markdown report. The merchant must already be running. |
| `compile_checklist` | `checklist` path, `provider` (`openai` or `bedrock`) | Draft YAML, or an error if credentials are not in the environment |

Point a coding agent at this process the same way you would any other stdio MCP server. The protocol messages are on stdout. Logs go to stderr.

## GitHub Action

[`action.yml`](action.yml) is a composite action at the repository root, which is the layout Marketplace listings use. It has `branding` (`shield` / `blue`), inputs `contract`, `merchant-url`, and `report-dir`, and outputs `passed` and `failed`. It is not listed on the Marketplace. This repo has not been published as an action, and there is no release tag for one.

From this repository, after the merchant is listening:

```yaml
- uses: actions/checkout@v4
- uses: actions/setup-node@v4
  with:
    node-version: 22
- run: npm ci
- run: npm run build
- uses: ./
  with:
    contract: contracts/razorpay.payments.yaml
    merchant-url: http://127.0.0.1:3100
```

`verify` exits 1 when a rule fails, which fails the step. The action writes `passed` and `failed` and a report under `shipcert-report/ci/` unless `report-dir` is set. If `dist/cli.js` is missing it runs `npm ci` and `npm run build` inside the action checkout, so a later `uses: abhirupr123/grab_flow@<tag>` can build the CLI from the tagged source. That tag does not exist yet. If the repository is renamed to `shipcert`, GitHub will redirect the old URL.

`.github/workflows/ci.yml` starts the fixed Razorpay demo merchant with `setsid` so it survives the step boundary, waits for `GET /health`, then uses the action.

## Tests

```bash
npm test
npm run build
```

`npm test` is Node's test runner via `tsx`. It does not call Razorpay, Stripe, or a model provider.

## Layout

```
action.yml                                Composite action (branding, inputs, outputs)
contracts/razorpay.payments.yaml          Reviewed Razorpay contract
contracts/stripe.payment-intents.yaml     Reviewed Stripe contract
examples/                                 Checklists the compiler can draft from
docs/demo.gif                             demo:red then demo:green
src/cli.ts                                shipcert rules | verify | simulate | compile | mcp
src/contract/                             YAML schema and loader
src/simulator/server.ts                   Gateway port and control port
src/runner/run.ts                         Scenario interpreter
src/report/format.ts                      Terminal, Markdown, HTML, JSON
src/compiler/                             Checklist to contract, pluggable model client
src/mcp/server.ts                         stdio MCP server
src/demo/merchant.ts                      Razorpay reference merchant, fixed and buggy
src/demo/stripe-merchant.ts               Stripe reference merchant, fixed and buggy
src/demo/run.ts                           demo:red, demo:green, demo:stripe
src/demo/cast.ts                          Regenerates docs/demo.svg and docs/demo.gif
test/fixtures/stripe-model-response.md    Recorded compiler response, no live model
test/                                     Simulator, runner, compiler, MCP, CLI
.github/workflows/ci.yml
```

## Roadmap

- Publishing the npm package and listing the action. The metadata for both is in the repo. Neither has been published.
- Refund retries. Razorpay's `X-Refund-Idempotency` header is the documented next case. The create-timeout rules are the idempotent retry this repo actually runs.
- `order.paid` as well as `payment.captured`, and partial captures.
- Stripe PaymentMethod confirmation and `POST /v1/payment_intents/:id/capture` on the gateway port. The contract models the status machine without those routes.

## Origin

Shipcert replaces [GrabFlow](https://github.com/abhirupr123/grab_flow), a GrabHack 2025 project. GrabFlow was a chat UI and a GrabPay / GrabLoans mock that asked Claude, through AWS Bedrock, to generate integration code and npm wrappers. The useful piece to keep was the idea of a local gateway you can aim a merchant at. The Grab-specific mocks, the generated wrappers, the React chat UI, and the hard-coded cloud credentials are gone.

## License

MIT. See [LICENSE](LICENSE).
