import Anthropic from "@anthropic-ai/sdk";
import { env } from "./config.js";

type Msg = Anthropic.Beta.Messages.BetaMessageParam;
type Block = Anthropic.Beta.Messages.BetaContentBlock;
export type LlmTool = Anthropic.Beta.Messages.BetaToolUnion;
export type LlmMessage = Msg;

export interface LlmTurn {
  content: Block[];
  stop: string | null;
  costMicro: number;
  inputTokens: number;
  outputTokens: number;
  /** What the provider metered. Absent only for scripted models in tests. */
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; searches: number };
  id?: string;
  model?: string;
}

export interface Llm {
  turn(r: { system: string; tools: LlmTool[]; messages: LlmMessage[]; signal?: AbortSignal; model?: string; maxTokens?: number }): Promise<LlmTurn>;
  review(r: { system: string; prompt: string; schema: Record<string, unknown>; maxTokens?: number }): Promise<{ json: unknown; costMicro: number }>;
}

/** Thrown for failures worth retrying later. Anything else fails the run. */
export class RetryableLlmError extends Error {}

// Micro-dollars per token: input, output, cache read, cache write.
export const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-opus-5": [5, 25, 0.5, 6.25],
  "claude-opus-4-8": [5, 25, 0.5, 6.25],
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
  "claude-haiku-5-5": [0.5, 2.5, 0.05, 0.625],
};
// An unlisted model is costed at the dearest known rate so a budget can only end early, never late.
const DEAREST: [number, number, number, number] = [10, 50, 1, 12.5];
const SEARCH_MICRO = 10_000;

function cost(model: string, u: Anthropic.Beta.Messages.BetaUsage): number {
  const p = PRICES[model] ?? DEAREST;
  return Math.ceil(
    u.input_tokens * p[0] + u.output_tokens * p[1] + (u.cache_read_input_tokens ?? 0) * p[2] + (u.cache_creation_input_tokens ?? 0) * p[3] +
      (u.server_tool_use?.web_search_requests ?? 0) * SEARCH_MICRO,
  );
}

class AnthropicLlm implements Llm {
  /** Under a ceiling a call is made once, by one model at one price. A hidden retry or a substitute could cost what nobody counted. */
  private strict = env.AI_TOTAL_CAP_MICRO !== undefined;
  private client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: this.strict ? 0 : 2 });
  private more = this.strict ? {} : { betas: ["server-side-fallback-2026-07-01"] as any, fallbacks: "default" as any };

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) {
        throw new RetryableLlmError(e.message);
      }
      throw e;
    }
  }

  async turn({ system, tools, messages, signal, model, maxTokens }: Parameters<Llm["turn"]>[0]): Promise<LlmTurn> {
    const r = await this.guard(() =>
      this.client.beta.messages.create(
        {
          model: model ?? env.PYRA_MODEL,
          max_tokens: maxTokens ?? 16000,
          system,
          tools,
          messages,
          thinking: { type: "adaptive" },
          output_config: { effort: env.PYRA_EFFORT },
          cache_control: { type: "ephemeral" },
          ...this.more,
        },
        { signal },
      ),
    );
    return { content: r.content, stop: r.stop_reason, costMicro: cost(r.model, r.usage), inputTokens: r.usage.input_tokens + (r.usage.cache_read_input_tokens ?? 0), outputTokens: r.usage.output_tokens, id: r.id, model: r.model, usage: { input: r.usage.input_tokens, output: r.usage.output_tokens, cacheRead: r.usage.cache_read_input_tokens ?? 0, cacheWrite: r.usage.cache_creation_input_tokens ?? 0, searches: r.usage.server_tool_use?.web_search_requests ?? 0 } };
  }

  async review({ system, prompt, schema, maxTokens }: Parameters<Llm["review"]>[0]) {
    const r = await this.guard(() =>
      this.client.beta.messages.create({
        model: env.PYRA_REVIEW_MODEL,
        max_tokens: maxTokens ?? 8000,
        system,
        messages: [{ role: "user", content: prompt }],
        thinking: { type: "adaptive" },
        output_config: { effort: "high", format: { type: "json_schema", schema } },
        ...this.more,
      }),
    );
    if (r.stop_reason !== "end_turn") throw new Error(`reviewer stopped early: ${r.stop_reason}`);
    const text = r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    return { json: JSON.parse(text) as unknown, costMicro: cost(r.model, r.usage) };
  }
}

export const llmConfigured = () => !!env.ANTHROPIC_API_KEY;
export const createLlm = (): Llm | null => (llmConfigured() ? new AnthropicLlm() : null);
