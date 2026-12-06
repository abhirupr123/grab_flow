import { errorMessage, isRecord } from "../text.js";

export type LlmMessage = {
  system: string;
  user: string;
};

export type LlmClient = {
  readonly provider: string;
  complete(input: LlmMessage): Promise<string>;
};

export function llmFromName(name: string): LlmClient {
  if (name === "openai" || name === "openai-compatible") return openAiClient();
  if (name === "bedrock") return bedrockClient();
  throw new Error("provider must be openai or bedrock. shipcert does not store provider credentials.");
}

export function openAiClient(env: NodeJS.ProcessEnv = process.env): LlmClient {
  const apiKey = env.SHIPCERT_LLM_API_KEY ?? env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "Set SHIPCERT_LLM_API_KEY or OPENAI_API_KEY in the environment. shipcert does not store provider credentials.",
    );
  }
  const base = (env.SHIPCERT_LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/u, "");
  const model = env.SHIPCERT_LLM_MODEL ?? "gpt-4o-mini";
  return {
    provider: "openai",
    async complete({ system, user }) {
      const response = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`LLM request failed (${response.status}): ${text.slice(0, 500)}`);
      }
      let json: unknown;
      try {
        json = JSON.parse(text) as unknown;
      } catch (err) {
        throw new Error(`LLM response was not JSON: ${errorMessage(err)}`);
      }
      if (!isRecord(json) || !Array.isArray(json.choices) || !isRecord(json.choices[0])) {
        throw new Error("LLM response had no choices");
      }
      const message = json.choices[0].message;
      if (!isRecord(message) || typeof message.content !== "string") {
        throw new Error("LLM response had no text content");
      }
      return message.content;
    },
  };
}

export function bedrockClient(env: NodeJS.ProcessEnv = process.env): LlmClient {
  const modelId = env.SHIPCERT_BEDROCK_MODEL_ID;
  if (!modelId) {
    throw new Error(
      "Set SHIPCERT_BEDROCK_MODEL_ID. AWS credentials come from the default provider chain (environment, profile, or role), not from this repository.",
    );
  }
  const region = env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-east-1";
  const anthropicVersion = env.SHIPCERT_BEDROCK_ANTHROPIC_VERSION ?? "bedrock-2023-05-31";
  return {
    provider: "bedrock",
    async complete({ system, user }) {
      const { BedrockRuntimeClient, InvokeModelCommand } = await import("@aws-sdk/client-bedrock-runtime");
      const client = new BedrockRuntimeClient({ region });
      const response = await client.send(
        new InvokeModelCommand({
          modelId,
          contentType: "application/json",
          accept: "application/json",
          body: new TextEncoder().encode(
            JSON.stringify({
              anthropic_version: anthropicVersion,
              max_tokens: 4096,
              temperature: 0,
              system,
              messages: [{ role: "user", content: [{ type: "text", text: user }] }],
            }),
          ),
        }),
      );
      if (!response.body) throw new Error("Bedrock response had an empty body");
      const decoded = new TextDecoder().decode(response.body);
      const json = JSON.parse(decoded) as unknown;
      if (!isRecord(json) || !Array.isArray(json.content) || !isRecord(json.content[0])) {
        throw new Error("Bedrock response had no content");
      }
      const text = json.content[0].text;
      if (typeof text !== "string") throw new Error("Bedrock response content was not text");
      return text;
    },
  };
}
