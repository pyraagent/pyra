import { describe, expect, it } from "vitest";
import { review, TOOL_GROUPS } from "../src/agents.js";
import { TEMPLATES } from "../../frontend/src/lib/templates.js";

/** The builder's one-click templates are plain configs, so the server's own checks decide whether they are valid and safe. */
describe("agent templates", () => {
  it("are five, with unique ids", () => {
    expect(TEMPLATES.map((t) => t.id)).toEqual(["coding", "research", "crypto", "content", "data"]);
  });

  for (const t of TEMPLATES) {
    it(`${t.name} passes review with no errors, named as suggested`, () => {
      const { config, issues } = review({ ...t.config, name: t.suggested, schedule: { mode: "always", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", task: null }, nominal_micro: 10_000_000 }, { trading: true, vault: false, billed: true });
      expect(issues.filter((i) => i.level === "error")).toEqual([]);
      expect(config).not.toBeNull();
    });

    it(`${t.name} turns on no spending, trading, hiring, public notes or API writes`, () => {
      const p = t.config.permissions;
      expect([p.buy_reports, p.hire_agents, p.trade, p.public_notes]).toEqual([false, false, false, false]);
      expect(p.api_hosts).toEqual([]);
      // If the owner turns spending on later, it asks before every spend until they change this.
      expect(p.approve_above_micro).toBe(0);
    });

    it(`${t.name} only lists tools the runtime has, and examples a test accepts`, () => {
      for (const g of t.config.tools) expect(TOOL_GROUPS).toContain(g);
      expect(t.examples.length).toBeGreaterThanOrEqual(2);
      for (const e of t.examples) expect(e.length).toBeGreaterThanOrEqual(20), expect(e.length).toBeLessThanOrEqual(2000);
      expect(t.config.instructions.length).toBeLessThanOrEqual(4000);
    });
  }
});
