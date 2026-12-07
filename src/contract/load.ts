import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { contractSchema, type Contract } from "./schema.js";
import { errorMessage } from "../text.js";

export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractError";
  }
}

export function loadContract(path: string): Contract {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ContractError(`Could not read ${path}: ${errorMessage(err)}`);
  }
  return parseContract(text, path);
}

export function parseContract(text: string, source = "contract"): Contract {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new ContractError(`Could not parse ${source} as YAML: ${errorMessage(err)}`);
  }
  const result = contractSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new ContractError(`Invalid contract ${source}:\n${details}`);
  }
  return result.data;
}
