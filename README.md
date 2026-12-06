# Shipcert

Payment integrations often pass a manual UAT script and still fail in production: a retry creates a second order, a browser redirect is treated as capture, or a replayed webhook ships the order twice. Shipcert turns a provider's public API notes and go-live checklist into a small **integration contract**, runs a merchant against a gateway simulator that misbehaves on purpose, and writes a pass/fail report with the request transcript attached.

This repository is one slice of that idea, built around Razorpay's public Orders, Checkout, and webhook docs. The contract format is not Razorpay-specific. The simulator is: it implements the order, payment, and webhook shape described in the contract, not the rest of a provider's API.

```mermaid
sequenceDiagram
  participant CLI as shipcert verify
  participant M as Merchant probe
  participant G as Gateway simulator
  CLI->>G: Boot from the contract
  CLI->>M: POST /shipcert/checkout
  M->>G: POST /v1/orders
  Note over G: Drop the response, hold capture,<br/>or sign a webhook badly
  CLI->>M: Callback or webhook
  M->>G: GET /v1/payments/:id
  CLI->>M: GET /shipcert/attempts/:id
  CLI->>CLI: Pass or fail, with the transcript
```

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

`npm test` runs the rule engine, the simulator, the reference merchant, the checklist compiler, and a stdio MCP client. `demo:red` and `demo:green` run the same contract against the demo merchant.

Reports are written to `shipcert-report/buggy/` and `shipcert-report/fixed/` as `report.json`, `report.md`, and `report.html`.

## Demo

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

The credentials in the contract (`rzp_test_shipcert` and the two `shipcert_test_*` secrets) are simulator fixtures. They are not a Razorpay account. The runner never calls `https://api.razorpay.com`. The demo merchant also refuses a gateway URL that is not on `127.0.0.1` or `localhost`.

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

`src/contract/schema.ts` is the schema. `contracts/razorpay.payments.yaml` is the worked example. Contracts are YAML. A JSON document also loads, because JSON is valid YAML.

Top-level fields:

| Field | Meaning |
| --- | --- |
| `apiVersion` | `shipcert.dev/v1` |
| `kind` | `IntegrationContract` |
| `metadata` | `id`, `provider`, `version`, `title`, `summary` |
| `docs` | Bibliography. Each item has `title` and `url`. |
| `credentials` | Simulator key id, key secret, and webhook secret. |
| `defaults` | `amount` (subunits), `currency`, `method` used when a step omits them. |
| `gateway` | Routes, field names, id prefixes, status vocabulary, signature templates, response templates, and the event map. |
| `merchantProbe` | Paths the runner calls on the merchant. |
| `rules` | Id, title, description, severity, doc URLs, and a scenario. |

`gateway.signatures.payment.template` is the HMAC message. For Razorpay that is `{{order_id}}|{{payment_id}}` with the key secret. `gateway.signatures.webhook.template` is `{{raw_body}}`, signed with the webhook secret. A placeholder that is the entire scalar keeps its JSON type (`{{amount}}` stays a number).

`gateway.events` tells the simulator what a named webhook claims, which can disagree with the payment's current state. That is how a late `payment.authorized` is delivered after capture.

Scenario steps:

| `op` | Effect |
| --- | --- |
| `checkout` | `POST` the merchant probe. Optional `amount`, `currency`. |
| `arm` | `fault: timeout-once` drops the next new order-create response. |
| `authorize` | Creates a payment in `authorized`. Optional `method`. |
| `capture` | Moves that payment to `captured` and the order to `paid`. |
| `callback` | `signature: valid` or `invalid`. Posted to the merchant as the checkout handler body. |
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
| `retriedSameReceipt` | The first create timed out, every create used the same receipt with `unique_receipt: true`, and one order exists. |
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

`POST /shipcert/callback` is Razorpay's checkout handler body: `razorpay_order_id`, `razorpay_payment_id`, `razorpay_signature`. There is no attempt id. Correlate with the order id you stored.

`POST /shipcert/webhook` is the raw body plus `X-Razorpay-Signature` and `x-razorpay-event-id`. Signature verification has to use those bytes, not a re-serialized object.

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

That split stops the demo merchant from marking its own payment captured by calling a test route on the same host it uses for `/v1/orders`. It is still a harness for an integration you can read. It is not a sandbox you point an untrusted merchant at: the merchant is given the key secret so it can compute the same HMACs the docs describe.

The simulator's public surface for this contract is:

- `POST /v1/orders` with HTTP Basic auth
- `GET /v1/orders/:id`
- `GET /v1/payments/:id`
- webhook payloads shaped like Razorpay's `payment.authorized`, `payment.captured`, and `payment.failed` events

Amounts are subunits. For INR, the minimum is 100 (₹1.00). Receipts are required, ASCII, and at most 40 characters, because the rules need a receipt to observe. Razorpay's create-order page marks `receipt` optional; this simulator requires it.

## CLI

```bash
npx tsx src/cli.ts rules --contract contracts/razorpay.payments.yaml

npx tsx src/cli.ts verify \
  --contract contracts/razorpay.payments.yaml \
  --merchant http://127.0.0.1:3100 \
  --report-dir shipcert-report/manual

npx tsx src/cli.ts verify --contract contracts/razorpay.payments.yaml \
  --merchant http://127.0.0.1:3100 --json

npx tsx src/cli.ts simulate --contract contracts/razorpay.payments.yaml --port 4000

npx tsx src/cli.ts compile \
  --checklist examples/razorpay-go-live-checklist.md \
  --dry-run
```

`simulate` prints the gateway URL and the control URL. Control is not given to the merchant.

After `npm run build`, the same commands work with `node dist/cli.js`.

## Checklist compiler

`src/compiler/llm.ts` is the model client. Two providers:

- `openai` (or any OpenAI-compatible chat endpoint): `SHIPCERT_LLM_API_KEY` or `OPENAI_API_KEY`, optional `SHIPCERT_LLM_BASE_URL` and `SHIPCERT_LLM_MODEL` (default `gpt-4o-mini`).
- `bedrock`: `SHIPCERT_BEDROCK_MODEL_ID`, optional `AWS_REGION` and `SHIPCERT_BEDROCK_ANTHROPIC_VERSION`. The AWS SDK uses its default credential chain. This repo does not contain access keys, session tokens, or model ids.

```bash
npx tsx src/cli.ts compile \
  --checklist examples/razorpay-go-live-checklist.md \
  --provider openai \
  --out /tmp/draft.yaml
```

The compiler asks for YAML, parses it with the same schema as `shipcert verify`, and retries once with the parser error. It rejects a draft that cites a doc URL the checklist does not already contain. `contracts/razorpay.payments.yaml` was written by hand from those pages. Treat compiler output as a draft.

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

`.github/actions/shipcert` runs `node dist/cli.js verify`. Build first (`npm ci && npm run build`), and have the merchant listening before the action. `verify` exits 1 when a rule fails, which fails the step. `.github/workflows/ci.yml` starts the fixed demo merchant with `setsid` so it survives the step boundary, waits for `GET /health`, then uses the action:

```yaml
- uses: ./.github/actions/shipcert
  with:
    contract: contracts/razorpay.payments.yaml
    merchant-url: http://127.0.0.1:3100
```

The action writes `passed` and `failed` step outputs and a report under `shipcert-report/ci/` unless `report-dir` is set.

## Tests

```bash
npm test
npm run build
```

`npm test` is Node's test runner via `tsx`. It does not need a network call to Razorpay or to a model provider.

## Layout

```
contracts/razorpay.payments.yaml          Reviewed Razorpay contract
examples/razorpay-go-live-checklist.md    Prose the compiler can draft from
src/cli.ts                                shipcert rules | verify | simulate | compile | mcp
src/contract/                             YAML schema and loader
src/simulator/server.ts                   Gateway port and control port
src/runner/run.ts                         Scenario interpreter
src/report/format.ts                      Terminal, Markdown, HTML, JSON
src/compiler/                             Checklist to contract, pluggable model client
src/mcp/server.ts                         stdio MCP server
src/demo/merchant.ts                      Reference merchant, fixed and buggy
src/demo/run.ts                           demo:red and demo:green
test/                                     Simulator, runner, compiler, MCP, CLI
.github/actions/shipcert/action.yml
.github/workflows/ci.yml
```

## Roadmap

- A second contract in the same format, for another provider's public docs.
- Refund retries using Razorpay's `X-Refund-Idempotency` header. The orders timeout rule covers the idempotent retry this slice actually runs.
- `order.paid` as well as `payment.captured`, and partial captures.
- Publishing the GitHub Action independently of this repo.

## Origin

Shipcert replaces [GrabFlow](https://github.com/abhirupr123/grab_flow), a GrabHack 2025 project. GrabFlow was a chat UI and a GrabPay / GrabLoans mock that asked Claude, through AWS Bedrock, to generate integration code and npm wrappers. The useful piece to keep was the idea of a local gateway you can aim a merchant at. The Grab-specific mocks, the generated wrappers, the React chat UI, and the hard-coded cloud credentials are gone.

## License

MIT. See [LICENSE](LICENSE).
