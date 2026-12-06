import assert from "node:assert/strict";
import { test } from "node:test";
import { renderTemplate } from "../src/template.js";

test("a whole-value placeholder keeps its runtime type", () => {
  const rendered = renderTemplate(
    { amount: "{{amount}}", notes: "{{notes}}", label: "order {{order_id}}" },
    { amount: 50000, notes: { shipcert_attempt: "att_1" }, order_id: "order_1" },
  );
  assert.deepEqual(rendered, {
    amount: 50000,
    notes: { shipcert_attempt: "att_1" },
    label: "order order_1",
  });
});

test("an unknown placeholder fails loudly", () => {
  assert.throws(() => renderTemplate("{{missing}}", {}), /Unknown template variable/);
});
