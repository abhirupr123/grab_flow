import { parseContract, ContractError } from "../contract/load.js";
import type { Contract } from "../contract/schema.js";
import { errorMessage } from "../text.js";
import type { LlmClient } from "./llm.js";
import { buildCompilePrompt } from "./prompt.js";

export class CompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompileError";
  }
}

export function extractYaml(text: string): string {
  const fence = /```(?:ya?ml)?\s*([\s\S]*?)```/u.exec(text);
  return (fence?.[1] ?? text).trim();
}

export async function compileChecklist(
  checklist: string,
  llm: LlmClient,
): Promise<{ yaml: string; contract: Contract }> {
  if (checklist.length > 100_000) throw new CompileError("checklist is larger than 100kb");
  const prompt = buildCompilePrompt(checklist);
  let user = prompt.user;
  let draft = "";
  let lastError = "the model returned no draft";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    draft = await llm.complete({ system: prompt.system, user });
    const yaml = extractYaml(draft);
    try {
      const contract = parseContract(yaml, "compiler draft");
      const missing = [
        ...new Set(contract.rules.flatMap((rule) => rule.docs.filter((url) => !checklist.includes(url)))),
      ];
      if (missing.length > 0) {
        throw new ContractError(`Rule docs not present in the checklist:\n${missing.join("\n")}`);
      }
      return { yaml, contract };
    } catch (err) {
      lastError = errorMessage(err);
      user = `${prompt.user}\nThe previous draft was rejected:\n${lastError}\n\nDraft:\n${draft}\n\nReturn a corrected contract as YAML only.\n`;
    }
  }
  throw new CompileError(lastError);
}
