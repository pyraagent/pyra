import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { PRICES, RetryableLlmError, type Llm } from "./llm.js";

/**
 * A ceiling on what every model call together may ever cost, including the ones still running.
 * The worst a call can cost is written down before it is made and replaced by what it did cost afterwards. A call whose
 * outcome was never learned, because it failed or the process died, stays counted at its worst.
 */
export class AiCap {
  private open = new Map<string, number>();
  private spent = 0;
  private n = 0;
  constructor(private file: string, readonly cap: number) {
    if (!existsSync(file)) return;
    for (const l of readFileSync(file, "utf8").split("\n")) {
      let r: { id: string; hold?: number; cost?: number };
      try { r = JSON.parse(l); } catch { continue; }
      if (r.hold !== undefined) this.open.set(r.id, r.hold);
      else if (r.cost !== undefined) { this.open.delete(r.id); this.spent += r.cost; }
    }
    // Nothing from an earlier process can still be running, and nobody knows what it cost.
    for (const v of this.open.values()) this.spent += v;
    this.open.clear();
  }
  private write(o: object) { const f = openSync(this.file, "a"); try { writeSync(f, JSON.stringify(o) + "\n"); fsyncSync(f); } finally { closeSync(f); } }
  held() { let s = 0; for (const v of this.open.values()) s += v; return s; }
  total() { return this.spent + this.held(); }
  /** Waits while another call might leave room. Refuses when nothing running could. */
  async hold(worst: number): Promise<string> {
    while (this.total() + worst > this.cap) {
      if (!this.open.size) throw new RetryableLlmError(`the AI cost ceiling of $${(this.cap / 1e6).toFixed(2)} does not leave room for this call`);
      await new Promise((r) => setTimeout(r, 250));
    }
    const id = `${process.pid}-${Date.now()}-${++this.n}`;
    this.write({ id, hold: worst, at: new Date().toISOString() });
    this.open.set(id, worst);
    return id;
  }
  settle(id: string, cost: number) { this.write({ id, cost }); this.open.delete(id); this.spent += cost; }
  /** The call ended without an answer. What it cost is unknown, so its worst stays counted. */
  lose(id: string) { const v = this.open.get(id) ?? 0; this.write({ id, cost: v, lost: true }); this.open.delete(id); this.spent += v; }
}

export const TURN_TOKENS = 4_000, REVIEW_TOKENS = 4_000, OVERHEAD = 3_000;
/** One token is never less than one byte of text, so the bytes are a bound and not an estimate. Dearest input price, whole output allowance. */
export function worstOf(model: string, text: string, maxTokens: number, searches = 0): number {
  const p = PRICES[model];
  if (!p) throw new Error(`no published price for ${model}, so its cost cannot be bounded`);
  return Math.ceil((Buffer.byteLength(text, "utf8") + OVERHEAD) * Math.max(p[0], p[3]) + maxTokens * p[1] + searches * 10_000);
}

/** No search under a ceiling: what a search reads back cannot be bounded beforehand. */
export function capped(inner: Llm, cap: AiCap, models: { turn: string; review: string }): Llm {
  const run = async <T extends { costMicro: number }>(worst: number, fn: () => Promise<T>): Promise<T> => {
    const id = await cap.hold(worst);
    let r: T;
    try { r = await fn(); } catch (e) { cap.lose(id); throw e; }
    cap.settle(id, r.costMicro);
    if (r.costMicro > worst) console.error(`[ai cap] a call cost ${r.costMicro}, more than its bound of ${worst}`);
    return r;
  };
  return {
    turn: async (r) => {
      const model = r.model ?? models.turn, maxTokens = Math.min(r.maxTokens ?? TURN_TOKENS, TURN_TOKENS), tools = r.tools.filter((t: any) => !/^web_search/.test(t.type ?? ""));
      return run(worstOf(model, r.system + JSON.stringify(tools) + JSON.stringify(r.messages), maxTokens), () => inner.turn({ ...r, tools, model, maxTokens }));
    },
    review: async (r) => run(worstOf(models.review, r.system + r.prompt + JSON.stringify(r.schema), REVIEW_TOKENS), () => inner.review({ ...r, maxTokens: REVIEW_TOKENS })),
  };
}
