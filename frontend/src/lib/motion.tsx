import { useEffect, useRef, useSyncExternalStore, type CSSProperties, type ReactNode, type RefObject } from "react";

const mq = matchMedia("(prefers-reduced-motion: reduce)");
let off = localStorage.getItem("pyra.motion") === "off";
const subs = new Set<() => void>();
const apply = () => { document.documentElement.dataset.motion = off ? "off" : "on"; subs.forEach((f) => f()); };
mq.addEventListener("change", () => subs.forEach((f) => f()));
apply();

export const motionOk = () => !off && !mq.matches;
export const setMotion = (on: boolean) => { off = !on; localStorage.setItem("pyra.motion", on ? "on" : "off"); apply(); };
export const useMotion = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, motionOk);

let io: IntersectionObserver | null = null;
const observer = () => (io ??= new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { e.target.classList.add("in"); io!.unobserve(e.target); } }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }));

/** Reveals once when it enters the viewport. */
export function Rv({ as: T = "div", className = "", kind = "rv", i = 0, style, children, ...p }: { as?: any; className?: string; kind?: "rv" | "wipe"; i?: number; style?: CSSProperties; children?: ReactNode; [k: string]: any }) {
  const r = useRef<HTMLElement>(null);
  useEffect(() => { const el = r.current; if (!el) return; observer().observe(el); return () => observer().unobserve(el); }, []);
  // The wipe clips an inner span. A clipped element reports no intersection, so it could never reveal itself.
  return <T ref={r} className={`${kind} ${className}`} style={{ ...style, "--i": i } as CSSProperties} {...p}>{kind === "wipe" ? <span>{children}</span> : children}</T>;
}

/** Calls back with 0..1 progress of an element through the viewport. One rAF per scroll. */
export function useScrollProgress(ref: RefObject<HTMLElement | null>, cb: (p: number) => void, o: { start?: number; end?: number } = {}) {
  const f = useRef(cb);
  f.current = cb;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0, visible = false;
    const run = () => {
      raf = 0;
      const r = el.getBoundingClientRect(), h = innerHeight;
      const a = h * (o.start ?? 1), b = h * (o.end ?? 0);
      f.current(Math.min(1, Math.max(0, (a - r.top) / (r.height + a - b))));
    };
    const ask = () => { if (visible && !raf) raf = requestAnimationFrame(run); };
    const v = new IntersectionObserver(([e]) => { visible = e.isIntersecting; ask(); }, { rootMargin: "20%" });
    v.observe(el);
    run();
    addEventListener("scroll", ask, { passive: true });
    addEventListener("resize", ask);
    return () => { v.disconnect(); cancelAnimationFrame(raf); removeEventListener("scroll", ask); removeEventListener("resize", ask); };
  }, [ref, o.start, o.end]);
}

/**
 * PYRA Agent Initialization. The sequence itself is CSS in index.html and starts on the first frame.
 * This only answers what is real: the API answered or not, and whether the agent runtime is live,
 * then fills the logo and opens onto the page. A first visit lingers about 0.65 s so the assembly reads;
 * a repeat visit leaves the moment the app is ready.
 */
export async function ignite(ready: Promise<any>): Promise<void> {
  const el = document.getElementById("ignite");
  if (!el) return;
  const done = () => { document.documentElement.classList.add("lit"); el.hidden = true; el.remove(); };
  const note = el.querySelector<HTMLElement>(".ig-note")!;
  const states = [...el.querySelectorAll<HTMLElement>("[data-state]")];
  const again = sessionStorage.getItem("pyra.lit") === "1";
  sessionStorage.setItem("pyra.lit", "1");
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // A throttled or hidden tab can stall animations, so no stage may outlast its own duration by much.
  const play = (node: Element, frames: Keyframe[], o: KeyframeAnimationOptions & { duration: number }) => Promise.race([node.animate(frames, { ...o, fill: "forwards" }).finished, wait(o.duration + 400)]);
  let skip!: () => void;
  const skipped = new Promise<void>((r) => { skip = r; });
  const onSkip = () => skip();
  addEventListener("pointerdown", onSkip, { once: true });
  addEventListener("keydown", onSkip, { once: true });
  const full = motionOk() && !again;
  const slow = setTimeout(() => { note.textContent = "Still waiting for the PYRA API"; }, 2200);
  const answer = ready.then((c) => ({ ok: true as const, c }), () => ({ ok: false as const, c: null }));
  const s = await Promise.race([
    Promise.all([Promise.race([answer, wait(4500).then(() => ({ ok: false as const, c: null }))]), wait(full ? 650 : 0)]).then(([a]) => a),
    skipped.then(() => ({ ok: false as const, c: null, skipped: true })),
  ]);
  clearTimeout(slow);
  removeEventListener("pointerdown", onSkip);
  removeEventListener("keydown", onSkip);
  // What the nodes say is what the API said. Online only when the worker and the model runtime are both live.
  const live = !!(s.ok && s.c?.ready?.worker && s.c?.ready?.runtime);
  el.dataset.agents = live ? "online" : "standby";
  states.forEach((x) => { x.textContent = !s.ok ? "offline" : live ? "online" : "standby"; });
  note.textContent = !s.ok ? "The PYRA API did not answer. Opening anyway." : `${s.c?.chainName ?? "Robinhood Chain"}${live ? ", agents online" : ", agents on standby"}`;
  if (!motionOk()) return done();
  const mark = el.querySelector<HTMLElement>(".ig-mark")!, fill = el.querySelector<HTMLElement>(".ig-fill")!, sheet = el.querySelector<HTMLElement>(".ig-sheet")!, net = el.querySelector<HTMLElement>(".ig-net")!, agents = el.querySelector<HTMLElement>(".ig-agents")!;
  if (!full) {
    document.documentElement.classList.add("lit");
    await play(el, [{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: "ease-out" });
    return done();
  }
  await wait(s.ok ? 180 : 0);
  await play(fill, [{ clipPath: "inset(100% -10% 0 -10%)" }, { clipPath: "inset(0 -10% 0 -10%)" }], { duration: 280, easing: "cubic-bezier(.65,0,.35,1)" });
  note.style.opacity = "0";
  void play(net, [{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: "ease-in" });
  void play(agents, [{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: "ease-in" });
  await play(mark, [{ transform: "scale(1)" }, { transform: "scale(.9)", offset: 0.28, easing: "cubic-bezier(.7,0,.84,0)" }, { transform: `scale(${Math.ceil(Math.hypot(innerWidth, innerHeight) / 9)})` }], { duration: 460 });
  sheet.style.visibility = "visible";
  mark.style.visibility = "hidden";
  el.style.background = "transparent";
  await wait(30);
  document.documentElement.classList.add("lit");
  await play(sheet, [{ transform: "translateY(0)" }, { transform: "translateY(-125vh)" }], { duration: 540, easing: "cubic-bezier(.76,0,.24,1)" });
  done();
}

/**
 * Splits text into words of characters for a character-level reveal. Words never break inside, and screen readers
 * read the plain text once. --c is the character's place in the whole run, so lines stagger as one sentence.
 */
export function Chars({ text, className = "", start = 0 }: { text: string; className?: string; start?: number }) {
  let n = start;
  return (
    <span className={`chars ${className}`} aria-label={text} role="text">
      {text.split(" ").map((w, i) => (
        <span className="w" aria-hidden="true" key={i}>{[...w].map((ch, j) => <span className="c" key={j} style={{ "--c": n++ } as CSSProperties}>{ch}</span>)}{i < text.split(" ").length - 1 && <span className="c sp"> </span>}</span>
      ))}
    </span>
  );
}

/**
 * Progress 0..1 of a tall section scrolling past a pinned child. Written to --p on the element and handed to cb,
 * without re-rendering React on every frame.
 */
export function usePin(ref: RefObject<HTMLElement | null>, cb?: (p: number) => void) {
  const f = useRef(cb);
  f.current = cb;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0;
    const run = () => {
      raf = 0;
      const r = el.getBoundingClientRect(), span = Math.max(1, r.height - innerHeight);
      const p = Math.min(1, Math.max(0, -r.top / span));
      el.style.setProperty("--p", p.toFixed(4));
      f.current?.(p);
    };
    const ask = () => { if (!raf) raf = requestAnimationFrame(run); };
    run();
    addEventListener("scroll", ask, { passive: true });
    addEventListener("resize", ask);
    return () => { cancelAnimationFrame(raf); removeEventListener("scroll", ask); removeEventListener("resize", ask); };
  }, [ref]);
}

/**
 * Magnetic pull for anything marked data-magnetic, on mouse and pen only, and only while motion is welcome.
 * The element leans toward the pointer within its own reach and settles back when it leaves.
 */
export function startMagnets(): () => void {
  if (!matchMedia("(pointer: fine)").matches) return () => {};
  let cur: HTMLElement | null = null, raf = 0, x = 0, y = 0;
  const reset = (el: HTMLElement) => { el.style.transform = ""; el.style.removeProperty("--mx"); el.style.removeProperty("--my"); };
  const move = (e: PointerEvent) => {
    const el = (e.target as Element | null)?.closest?.<HTMLElement>("[data-magnetic]") ?? null;
    if (cur && cur !== el) { reset(cur); cur = null; }
    if (!el || !motionOk()) return;
    cur = el; x = e.clientX; y = e.clientY;
    raf ||= requestAnimationFrame(() => {
      raf = 0;
      if (!cur) return;
      const r = cur.getBoundingClientRect(), dx = (x - (r.left + r.width / 2)) / r.width, dy = (y - (r.top + r.height / 2)) / r.height;
      const k = Number(cur.dataset.magnetic) || 10;
      cur.style.transform = `translate3d(${(dx * k).toFixed(2)}px, ${(dy * k * 0.8).toFixed(2)}px, 0)`;
      cur.style.setProperty("--mx", `${((dx + 0.5) * 100).toFixed(1)}%`);
      cur.style.setProperty("--my", `${((dy + 0.5) * 100).toFixed(1)}%`);
    });
  };
  const leave = () => { if (cur) reset(cur); cur = null; };
  addEventListener("pointermove", move, { passive: true });
  document.addEventListener("pointerleave", leave);
  return () => { removeEventListener("pointermove", move); document.removeEventListener("pointerleave", leave); };
}
