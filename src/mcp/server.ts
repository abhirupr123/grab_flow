import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { compileChecklist } from "../compiler/compile.js";
import { llmFromName } from "../compiler/llm.js";
import { loadContract } from "../contract/load.js";
import { runContract } from "../runner/run.js";
import { formatMarkdown } from "../report/format.js";
import { errorMessage, isRecord } from "../text.js";
import { VERSION } from "../version.js";

const SUPPORTED_PROTOCOLS = new Set(["2024-11-05", "2025-03-26"]);

type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const TOOLS: Tool[] = [
  {
    name: "list_rules",
    description:
      "List the rules in a Shipcert contract, including the documentation URL each rule is checked against.",
    inputSchema: {
      type: "object",
      properties: {
        contract: { type: "string", description: "Path to the contract YAML." },
      },
      required: ["contract"],
      additionalProperties: false,
    },
  },
  {
    name: "verify",
    description:
      "Run a Shipcert contract against a merchant probe that is already running. Starts a local gateway simulator and returns the pass/fail report. The merchant receives the simulator URL on checkout.",
    inputSchema: {
      type: "object",
      properties: {
        contract: { type: "string", description: "Path to the contract YAML." },
        merchantUrl: { type: "string", description: "Base URL of the merchant probe, for example http://127.0.0.1:3100." },
      },
      required: ["contract", "merchantUrl"],
      additionalProperties: false,
    },
  },
  {
    name: "compile_checklist",
    description:
      "Draft a Shipcert contract from a checklist file using an LLM. Set SHIPCERT_LLM to openai or bedrock. Credentials are read from the environment, never from the repository. Every cited doc URL must already appear in the checklist.",
    inputSchema: {
      type: "object",
      properties: {
        checklist: { type: "string", description: "Path to the checklist markdown." },
        provider: { type: "string", enum: ["openai", "bedrock"], description: "LLM provider." },
      },
      required: ["checklist", "provider"],
      additionalProperties: false,
    },
  },
];

export class McpFramer {
  private buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    while (this.buffer.length > 0) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = this.buffer.subarray(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/iu.exec(header);
      if (!match?.[1]) throw new Error("MCP frame is missing Content-Length");
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) break;
      const body = this.buffer.subarray(start, start + length).toString("utf8");
      this.buffer = this.buffer.subarray(start + length);
      messages.push(JSON.parse(body) as unknown);
    }
    return messages;
  }
}

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8"), body]);
}

export async function handleMcpMessage(message: unknown, cwd = process.cwd()): Promise<unknown | null> {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    const id = isRecord(message) ? message.id : null;
    return rpcError(id ?? null, -32600, "invalid request");
  }
  if (message.id === undefined) return null;
  try {
    const result = await dispatch(message.method, message.params, cwd);
    return { jsonrpc: "2.0", id: message.id, result };
  } catch (err) {
    return rpcError(message.id, rpcCode(err), errorMessage(err));
  }
}

export function serveMcp(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  cwd = process.cwd(),
): Promise<void> {
  const framer = new McpFramer();
  return new Promise((resolve, reject) => {
    input.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      void (async () => {
        const messages = framer.push(bytes);
        for (const item of messages) {
          const response = await handleMcpMessage(item, cwd);
          if (response !== null) output.write(encodeFrame(response));
        }
      })().catch((err: unknown) => {
        process.stderr.write(`${errorMessage(err)}\n`);
      });
    });
    input.on("end", () => resolve());
    input.on("error", reject);
  });
}

async function dispatch(method: string, params: unknown, cwd: string): Promise<unknown> {
  if (method === "initialize") return initialize(params);
  if (method === "ping") return {};
  if (method === "tools/list") return { tools: TOOLS };
  if (method === "tools/call") return callTool(params, cwd);
  throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
}

function initialize(params: unknown): unknown {
  const requested =
    isRecord(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
  return {
    protocolVersion: SUPPORTED_PROTOCOLS.has(requested) ? requested : "2024-11-05",
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "shipcert", version: VERSION },
  };
}

async function callTool(params: unknown, cwd: string): Promise<unknown> {
  if (!isRecord(params) || typeof params.name !== "string") {
    return toolError("tools/call requires a tool name");
  }
  const args = isRecord(params.arguments) ? params.arguments : {};
  try {
    if (params.name === "list_rules") return toolText(listRules(cwd, args.contract));
    if (params.name === "verify") return toolText(await verify(cwd, args.contract, args.merchantUrl));
    if (params.name === "compile_checklist") return toolText(await compile(cwd, args.checklist, args.provider));
    return toolError(`unknown tool ${params.name}`);
  } catch (err) {
    return toolError(errorMessage(err));
  }
}

function listRules(cwd: string, contractPath: unknown): string {
  if (typeof contractPath !== "string") throw new Error("contract path is required");
  const contract = loadContract(resolve(cwd, contractPath));
  const lines = [`${contract.metadata.id}  ${contract.metadata.title}`, ""];
  for (const rule of contract.rules) {
    lines.push(`${rule.id}  [${rule.severity}]`);
    lines.push(rule.title);
    for (const doc of rule.docs) lines.push(doc);
    lines.push("");
  }
  return lines.join("\n");
}

async function verify(cwd: string, contractPath: unknown, merchantUrl: unknown): Promise<string> {
  if (typeof contractPath !== "string") throw new Error("contract path is required");
  if (typeof merchantUrl !== "string") throw new Error("merchantUrl is required");
  const contract = loadContract(resolve(cwd, contractPath));
  const report = await runContract({ contract, merchantUrl });
  return formatMarkdown(report);
}

async function compile(cwd: string, checklistPath: unknown, provider: unknown): Promise<string> {
  if (typeof checklistPath !== "string") throw new Error("checklist path is required");
  if (provider !== "openai" && provider !== "bedrock") {
    throw new Error("provider must be openai or bedrock. Set the provider's credentials in the environment.");
  }
  const checklist = readFileSync(resolve(cwd, checklistPath), "utf8");
  const drafted = await compileChecklist(checklist, llmFromName(provider));
  return drafted.yaml;
}

function toolText(text: string): unknown {
  return { content: [{ type: "text", text }], isError: false };
}

function toolError(text: string): unknown {
  return { content: [{ type: "text", text }], isError: true };
}

function rpcError(id: unknown, code: number, message: string): unknown {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function rpcCode(err: unknown): number {
  if (isRecord(err) && typeof err.code === "number") return err.code;
  return -32603;
}

const entry = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (entry.endsWith("/mcp/server.ts") || entry.endsWith("/mcp/server.js")) {
  process.stderr.write("shipcert mcp listening on stdio\n");
  serveMcp().catch((err: unknown) => {
    process.stderr.write(`${errorMessage(err)}\n`);
    process.exit(1);
  });
}
