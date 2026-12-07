#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { compileChecklist } from "./compiler/compile.js";
import { llmFromName } from "./compiler/llm.js";
import { buildCompilePrompt } from "./compiler/prompt.js";
import { loadContract } from "./contract/load.js";
import { serveMcp } from "./mcp/server.js";
import { formatTerminal, writeReport } from "./report/format.js";
import { runContract } from "./runner/run.js";
import { startSimulator } from "./simulator/server.js";
import { errorMessage } from "./text.js";
import { VERSION } from "./version.js";

type Io = {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
};

const HELP = `shipcert ${VERSION}
Turn a payment provider's go-live checklist into a contract and run it.

Usage:
  shipcert rules   --contract <file>
  shipcert verify  --contract <file> --merchant <url> [--report-dir <dir>] [--json]
  shipcert simulate --contract <file> [--port <n>]
  shipcert compile --checklist <file> [--provider openai|bedrock] [--out <file>] [--dry-run]
  shipcert mcp

verify exits 1 when a rule fails and 0 when every rule passes.
The demo scripts (npm run demo:red / demo:green) are the other way around:
they exit 0 when the report matches the expected red or green result.

compile reads provider credentials from the environment (SHIPCERT_LLM_API_KEY
or OPENAI_API_KEY, or the AWS default chain plus SHIPCERT_BEDROCK_MODEL_ID).
Nothing in this repository is a live credential.
`;

export async function main(argv: string[], io: Io = defaultIo()): Promise<number> {
  try {
    const { command, flags } = parseArgs(argv);
    if (!command || command === "help" || flags.get("help") === true) {
      io.stdout(HELP);
      return 0;
    }
    if (command === "rules") return await rulesCommand(flags, io);
    if (command === "verify") return await verifyCommand(flags, io);
    if (command === "simulate") return await simulateCommand(flags, io);
    if (command === "compile") return await compileCommand(flags, io);
    if (command === "mcp") {
      io.stderr("shipcert mcp listening on stdio\n");
      await serveMcp();
      return 0;
    }
    io.stderr(`unknown command ${command}\n${HELP}`);
    return 2;
  } catch (err) {
    io.stderr(`${errorMessage(err)}\n`);
    return 2;
  }
}

async function rulesCommand(flags: Map<string, string | true>, io: Io): Promise<number> {
  const contract = loadContract(required(flags, "contract"));
  const lines = [`${contract.metadata.id}  ${contract.metadata.title}`, ""];
  for (const rule of contract.rules) {
    lines.push(`${rule.id}  [${rule.severity}]  fault: ${rule.scenario.fault}`);
    lines.push(`  ${rule.title}`);
    for (const doc of rule.docs) lines.push(`  ${doc}`);
    lines.push("");
  }
  io.stdout(`${lines.join("\n")}\n`);
  return 0;
}

async function verifyCommand(flags: Map<string, string | true>, io: Io): Promise<number> {
  const contract = loadContract(required(flags, "contract"));
  const merchant = required(flags, "merchant");
  const report = await runContract({ contract, merchantUrl: merchant });
  const reportDir = flags.get("report-dir");
  if (typeof reportDir === "string") writeReport(resolve(reportDir), report);
  if (flags.get("json") === true) io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  else {
    io.stdout(
      formatTerminal(report, { color: process.stdout.isTTY === true && !process.env.NO_COLOR }),
    );
  }
  const githubOutput = flags.get("github-output");
  if (typeof githubOutput === "string") {
    appendFileSync(githubOutput, `passed=${report.passed}\nfailed=${report.failed}\n`);
  }
  return report.failed === 0 ? 0 : 1;
}

async function simulateCommand(flags: Map<string, string | true>, io: Io): Promise<number> {
  const contract = loadContract(required(flags, "contract"));
  let gatewayPort = 0;
  if (flags.has("port")) {
    const requested = Number(flags.get("port"));
    if (!Number.isInteger(requested) || requested <= 0 || requested > 65535) {
      throw new Error("--port must be a TCP port between 1 and 65535");
    }
    gatewayPort = requested;
  }
  const simulator = await startSimulator(contract, { gatewayPort });
  io.stdout(`gateway  ${simulator.gatewayUrl}\n`);
  io.stdout(`control  ${simulator.controlUrl}\n`);
  io.stdout("The merchant is given the gateway URL only. Control is the fault injector.\n");
  await new Promise<void>((resolvePromise) => {
    const stop = () => resolvePromise();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await simulator.close();
  return 0;
}

async function compileCommand(flags: Map<string, string | true>, io: Io): Promise<number> {
  const checklistPath = required(flags, "checklist");
  const checklist = readFileSync(resolve(checklistPath), "utf8");
  if (flags.get("dry-run") === true) {
    if (flags.has("out")) throw new Error("--dry-run does not write a contract");
    const prompt = buildCompilePrompt(checklist);
    io.stdout(`SYSTEM\n${prompt.system}\n\nUSER\n${prompt.user}`);
    return 0;
  }
  const provider = flags.get("provider");
  if (typeof provider !== "string") {
    throw new Error("compile needs --provider openai or --provider bedrock, or pass --dry-run");
  }
  const drafted = await compileChecklist(checklist, llmFromName(provider));
  const out = flags.get("out");
  if (typeof out === "string") {
    writeFileSync(resolve(out), `${drafted.yaml.trim()}\n`);
    io.stderr(`wrote ${out}\n`);
  } else {
    io.stdout(`${drafted.yaml.trim()}\n`);
  }
  return 0;
}

function parseArgs(argv: string[]): { command: string | undefined; flags: Map<string, string | true> } {
  const [command, ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token?.startsWith("--")) throw new Error(`unexpected argument ${token ?? ""}`);
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) flags.set(key, true);
    else {
      flags.set(key, next);
      i += 1;
    }
  }
  return { command, flags };
}

function required(flags: Map<string, string | true>, name: string): string {
  const value = flags.get(name);
  if (typeof value !== "string" || value.length === 0) throw new Error(`--${name} is required`);
  return value;
}

function defaultIo(): Io {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

const entry = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (entry.endsWith("/cli.ts") || entry.endsWith("/cli.js")) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${errorMessage(err)}\n`);
      process.exit(2);
    });
}
