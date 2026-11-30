import type { ReactNode } from "react";
import { TEMPLATES, type Template } from "../lib/templates";
import { usd, WORK } from "../lib/format";

const TOOL_NAME: Record<string, string> = { web: "Web", chain: "Chain reads", code: "Code", market: "Market data", reports: "Report list", compute: "Sandboxed code", api: "Public APIs, read only" };
const MODEL_NAME: Record<string, string> = { "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-haiku-5-5": "Haiku 5.5" };

/** Line drawings, one per template, in the stroke weight of the mark. Flame only when chosen. */
const ART: Record<string, ReactNode> = {
  coding: <><path d="M30 18 14 36l16 18M90 18l16 18-16 18" /><path d="M70 14 50 58" /><path d="M58 64h24" className="tp-hot" /></>,
  research: <><circle cx="48" cy="34" r="18" /><circle cx="48" cy="34" r="8" /><path d="m61 47 15 15" /><path d="M84 20h22M84 30h16M84 40h20" className="tp-hot" /></>,
  crypto: <><path d="m24 26 12-7 12 7v14l-12 7-12-7z" /><path d="m72 26 12-7 12 7v14l-12 7-12-7z" /><path d="M48 33h24" className="tp-hot" /><path d="M36 47v12M84 47v12M36 59h48" /></>,
  content: <><rect x="16" y="12" width="64" height="14" rx="2" /><rect x="26" y="32" width="78" height="14" rx="2" /><rect x="16" y="52" width="46" height="14" rx="2" className="tp-hot" /></>,
  data: <><path d="M16 62h92" /><path d="M24 62V44M40 62V36M56 62V48M72 62V28M88 62V20" /><path d="m24 40 16-10 16 12 16-20 16-8" className="tp-hot" /></>,
  scratch: <><path d="M40 14h40l20 20v24l-20 0H40L20 38V14z" strokeDasharray="5 5" /><path d="M60 26v22M49 37h22" className="tp-hot" /></>,
};
const Art = ({ id }: { id: string }) => <svg className="tp-art" viewBox="0 0 120 72" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ART[id]}</svg>;

/** Picking a card fills the whole form at once. Nothing is created until the owner saves. */
export function TemplateGallery({ chosen, pick, scratch, slots }: { chosen: string | null; pick: (t: Template) => void; scratch: () => void; slots?: { used: number; max: number } }) {
  const t = TEMPLATES.find((x) => x.id === chosen);
  return (
    <section className="tpl" aria-labelledby="tpl-h">
      <div className="tpl-head"><h2 id="tpl-h">Start from a template</h2><p className="ash">One click fills every setting below. Change anything before you save. Spending, trading and writes to outside services always start off.</p></div>
      <div className="tpl-g">
        {TEMPLATES.map((x) => (
          <button key={x.id} type="button" className="tp" aria-pressed={chosen === x.id} onClick={() => pick(x)}>
            <Art id={x.id} />
            <span className="tp-n">{x.name}</span>
            <span className="tp-t small ash">{x.tagline}</span>
            <span className="tp-m small dim num">{MODEL_NAME[x.config.model]}, {x.config.tools.length} {x.config.tools.length === 1 ? "tool" : "tools"}, up to {usd(x.config.budgets.run_micro)} a run</span>
          </button>
        ))}
        <button type="button" className="tp tp-scratch" aria-pressed={chosen === "scratch"} onClick={scratch}>
          <Art id="scratch" />
          <span className="tp-n">Start from scratch</span>
          <span className="tp-t small ash">An empty agent. You write its purpose and instructions yourself.</span>
        </button>
      </div>
      {t && <Brief t={t} slots={slots} />}
    </section>
  );
}

function Brief({ t, slots }: { t: Template; slots?: { used: number; max: number } }) {
  const c = t.config;
  return (
    <div className="tpl-b" role="region" aria-labelledby="tpl-bh">
      <div className="tpl-b-h"><Art id={t.id} /><div><p className="flabel">Filled in below</p><h3 id="tpl-bh">{t.name}</h3><p className="ash">{c.purpose}</p></div></div>
      <dl className="tpl-kv">
        <div><dt>Work it takes</dt><dd>{c.capabilities.map((k) => WORK[k] ?? k).join(", ")}</dd></div>
        <div><dt>Tools</dt><dd>{c.tools.map((g) => TOOL_NAME[g]).join(", ")}</dd></div>
        <div><dt>Thinks with</dt><dd>{MODEL_NAME[c.model]}. <span className="ash">{t.model_why}</span></dd></div>
        <div><dt>AI may cost at most</dt><dd className="num">{usd(c.budgets.run_micro)} a run, {usd(c.budgets.daily_micro)} a day, {c.budgets.runs_per_day} runs</dd></div>
      </dl>
      <div className="tpl-cols">
        <div><h4>It can</h4><ul className="why">{t.can.map((s) => <li key={s}>{s}</li>)}</ul></div>
        <div><h4>It cannot</h4><ul className="why">{t.cannot.map((s) => <li key={s}>{s}</li>)}</ul></div>
        <div><h4>Needs from you</h4><ul className="why">{t.needs.map((s) => <li key={s}>{s}</li>)}{slots && <li>A free agent slot. {slots.used} of {slots.max} are in use.</li>}<li>A vault only if you want paid jobs. You open and fund it yourself.</li></ul></div>
      </div>
      <div><h4>Off until you turn it on</h4><p className="small ash">Buying reports, hiring agents, trading, public notes and sending data to outside services. If you allow spending later, it asks you before every spend.</p></div>
      <div><h4>Try it with</h4><ul className="tpl-ex">{t.examples.map((e) => <li key={e} className="small">{e}</li>)}</ul><p className="small dim">After you save, these appear beside the test, one click each.</p></div>
    </div>
  );
}
