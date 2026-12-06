import { z } from "zod";

const docLink = z
  .object({
    title: z.string().min(1),
    url: z.string().url(),
  })
  .strict();

const hmacSignature = z
  .object({
    algorithm: z.literal("hmac-sha256"),
    encoding: z.literal("hex"),
    template: z.string().min(1),
    secret: z.enum(["keySecret", "webhookSecret"]),
  })
  .strict();

const route = z
  .object({
    method: z.enum(["GET", "POST"]),
    path: z.string().startsWith("/"),
  })
  .strict();

const checkoutStep = z
  .object({
    op: z.literal("checkout"),
    amount: z.number().int().positive().optional(),
    currency: z.string().length(3).optional(),
  })
  .strict();

const armStep = z
  .object({
    op: z.literal("arm"),
    fault: z.literal("timeout-once"),
  })
  .strict();

const authorizeStep = z
  .object({
    op: z.literal("authorize"),
    method: z.string().min(1).optional(),
  })
  .strict();

const captureStep = z
  .object({
    op: z.literal("capture"),
  })
  .strict();

const callbackStep = z
  .object({
    op: z.literal("callback"),
    signature: z.enum(["valid", "invalid"]),
  })
  .strict();

const webhookStep = z
  .object({
    op: z.literal("webhook"),
    event: z.string().min(1),
    signature: z.enum(["valid", "invalid"]).optional(),
    duplicate: z.boolean().optional(),
  })
  .strict();

const waitStep = z
  .object({
    op: z.literal("wait"),
    untilStatus: z.enum(["pending", "paid", "failed"]),
    timeoutMs: z.number().int().positive().optional(),
  })
  .strict();

const expectStep = z
  .object({
    op: z.literal("expect"),
    status: z.enum(["pending", "paid", "failed"]).optional(),
    fulfillmentCount: z.number().int().nonnegative().optional(),
    orderCount: z.number().int().nonnegative().optional(),
    distinctReceipts: z.number().int().positive().optional(),
    reconciled: z.boolean().optional(),
    retriedSameReceipt: z.boolean().optional(),
    gatewayOrderIdMatches: z.boolean().optional(),
    reportedOrdersExist: z.boolean().optional(),
    lastWebhookStatus: z.number().int().optional(),
    lastWebhookClass: z.union([z.literal(2), z.literal(4), z.literal(5)]).optional(),
  })
  .strict();

export const stepSchema = z.discriminatedUnion("op", [
  checkoutStep,
  armStep,
  authorizeStep,
  captureStep,
  callbackStep,
  webhookStep,
  waitStep,
  expectStep,
]);

const ASSERTION_FIELDS = [
  "status",
  "fulfillmentCount",
  "orderCount",
  "distinctReceipts",
  "reconciled",
  "retriedSameReceipt",
  "gatewayOrderIdMatches",
  "reportedOrdersExist",
  "lastWebhookStatus",
  "lastWebhookClass",
] as const;

const scenarioSchema = z
  .object({
    fault: z.string().min(1),
    steps: z.array(stepSchema).min(1),
  })
  .strict()
  .superRefine((scenario, ctx) => {
    if (!scenario.steps.some((step) => step.op === "expect")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["steps"],
        message: "scenario needs at least one expect step",
      });
    }
    scenario.steps.forEach((step, index) => {
      if (step.op === "expect") {
        const hasAssertion = ASSERTION_FIELDS.some((field) => step[field] !== undefined);
        if (!hasAssertion) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["steps", index],
            message: "expect needs at least one assertion",
          });
        }
      }
      if (step.op === "webhook" && step.duplicate !== true && step.signature === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["steps", index, "signature"],
          message: "signature is required unless duplicate is true",
        });
      }
    });
  });

const ruleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(\.[a-z0-9-]+)+$/u),
    title: z.string().min(1),
    description: z.string().min(1),
    severity: z.enum(["critical", "high", "medium"]),
    docs: z.array(z.string().url()).min(1),
    scenario: scenarioSchema,
  })
  .strict();

export const contractSchema = z
  .object({
    apiVersion: z.literal("shipcert.dev/v1"),
    kind: z.literal("IntegrationContract"),
    metadata: z
      .object({
        id: z.string().regex(/^[a-z0-9]+(\.[a-z0-9-]+)+$/u),
        provider: z.string().regex(/^[a-z0-9][a-z0-9-]*$/u),
        version: z.string().min(1),
        title: z.string().min(1),
        summary: z.string().min(1),
      })
      .strict(),
    docs: z.array(docLink).min(1),
    credentials: z
      .object({
        keyId: z.string().min(1),
        keySecret: z.string().min(1),
        webhookSecret: z.string().min(1),
      })
      .strict(),
    defaults: z
      .object({
        amount: z.number().int().positive(),
        currency: z.string().length(3),
        method: z.string().min(1),
      })
      .strict(),
    gateway: z
      .object({
        documentedBaseUrl: z.string().url(),
        auth: z
          .object({
            type: z.literal("http-basic"),
            failureStatus: z.number().int().min(400).max(599),
          })
          .strict(),
        signatures: z
          .object({
            payment: hmacSignature,
            webhook: hmacSignature
              .extend({
                signatureHeader: z.string().min(1),
                eventIdHeader: z.string().min(1),
              })
              .strict(),
          })
          .strict(),
        callback: z
          .object({
            orderId: z.string().min(1),
            paymentId: z.string().min(1),
            signature: z.string().min(1),
          })
          .strict(),
        routes: z
          .object({
            createOrder: route,
            fetchOrder: route,
            fetchPayment: route,
          })
          .strict(),
        fields: z
          .object({
            receipt: z.string().min(1),
            uniqueReceipt: z.string().min(1),
            amount: z.string().min(1),
            currency: z.string().min(1),
            notes: z.string().min(1),
          })
          .strict(),
        ids: z
          .object({
            order: z.string().min(1),
            payment: z.string().min(1),
            event: z.string().min(1),
          })
          .strict(),
        limits: z
          .object({
            receiptMaxLength: z.number().int().positive(),
            minAmount: z.number().int().positive(),
          })
          .strict(),
        status: z
          .object({
            orderCreated: z.string().min(1),
            orderAttempted: z.string().min(1),
            orderPaid: z.string().min(1),
            paymentAuthorized: z.string().min(1),
            paymentCaptured: z.string().min(1),
          })
          .strict(),
        events: z.record(
          z.string(),
          z
            .object({
              paymentStatus: z.string().min(1),
              captured: z.boolean(),
            })
            .strict(),
        ),
        templates: z
          .object({
            order: z.unknown(),
            payment: z.unknown(),
            webhook: z.unknown(),
          })
          .strict(),
      })
      .strict(),
    merchantProbe: z
      .object({
        checkout: z.string().startsWith("/"),
        callback: z.string().startsWith("/"),
        webhook: z.string().startsWith("/"),
        attempt: z.string().startsWith("/"),
        reset: z.string().startsWith("/"),
      })
      .strict(),
    rules: z.array(ruleSchema).min(1),
  })
  .strict();

export type Contract = z.infer<typeof contractSchema>;
export type Step = Contract["rules"][number]["scenario"]["steps"][number];
export type ExpectStep = Extract<Step, { op: "expect" }>;
export type Rule = Contract["rules"][number];
