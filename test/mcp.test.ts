import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { encodeFrame, handleMcpMessage, McpFramer } from "../src/mcp/server.js";

test("initialize, tools/list, and list_rules speak MCP over stdio", async () => {
  const child = spawn("node", ["--import", "tsx", "src/mcp/server.ts"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const framer = new McpFramer();
  const incoming: unknown[] = [];
  child.stdout?.on("data", (chunk: Buffer) => {
    incoming.push(...framer.push(chunk));
  });
  const stderr: Buffer[] = [];
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr.push(chunk);
  });

  const send = async (message: unknown): Promise<Record<string, unknown>> => {
    const before = incoming.length;
    child.stdin?.write(encodeFrame(message));
    const deadline = Date.now() + 10_000;
    while (incoming.length === before) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for MCP. stderr=${Buffer.concat(stderr).toString("utf8")}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const next = incoming[before];
    assert.ok(next && typeof next === "object");
    return next as Record<string, unknown>;
  };

  try {
    const initialized = await send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "shipcert-test", version: "0" },
      },
    });
    assert.equal(initialized.id, 1);
    const initResult = initialized.result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(initResult.protocolVersion, "2024-11-05");
    assert.equal(initResult.serverInfo.name, "shipcert");

    child.stdin?.write(
      encodeFrame({ jsonrpc: "2.0", method: "notifications/initialized" }),
    );

    const listed = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (listed.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
    assert.deepEqual(tools, ["list_rules", "verify", "compile_checklist"]);

    const called = await send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_rules", arguments: { contract: "contracts/razorpay.payments.yaml" } },
    });
    const toolResult = called.result as { isError: boolean; content: Array<{ text: string }> };
    assert.equal(toolResult.isError, false);
    assert.match(toolResult.content[0]?.text ?? "", /payment\.reconcile-pending/);
    assert.match(toolResult.content[0]?.text ?? "", /https:\/\/razorpay.com\/docs\//);
  } finally {
    child.stdin?.end();
    child.kill();
    await once(child, "exit");
  }
});

test("an unknown MCP method is a JSON-RPC error", async () => {
  const response = (await handleMcpMessage({
    jsonrpc: "2.0",
    id: 9,
    method: "resources/list",
  })) as { error: { code: number } };
  assert.equal(response.error.code, -32601);
});
