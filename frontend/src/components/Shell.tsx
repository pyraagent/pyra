import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth, useConfig, useMe } from "../lib/auth";
import { sentence, short } from "../lib/format";
import { onEvent, useLiveStatus } from "../lib/live";
import { setMotion, startMagnets, useMotion } from "../lib/motion";
import { Dialog, HeyListing, Logo, SignIn, Socials, Status, TokenCa, useToast } from "./ui";

const NAV: [string, string][] = [["/agents", "Agents"], ["/offices", "Offices"], ["/jobs", "Jobs"], ["/economy", "Economy"], ["/stats", "Stats"], ["/leaderboard", "Leaderboard"], ["/terminal", "Terminal"], ["/developers", "Developers"], ["/docs", "Docs"]];

function LiveMark() {
  const s = useLiveStatus();
  const { config } = useConfig();
  return <Status tone={s === "live" ? "ok" : s === "connecting" ? "hot" : "bad"}>{s === "live" ? (config?.network === "mainnet" ? "Mainnet" : "Testnet") : s === "connecting" ? "Connecting" : "Feed offline"}</Status>;
}

/** Money alerts reach the owner on whatever page they are. The server sends these events to nobody else. */
function useMoneyAlerts() {
  const toast = useToast();
  useEffect(() => onEvent((e) => { if (/^billing\.(low|paused|failed)$/.test(e.type)) toast(`${e.agent ?? "Your agent"} ${sentence(e)}.`, e.type !== "billing.low"); }), [toast]);
}

function Account() {
  const a = useAuth();
  useMoneyAlerts();
  const me = useMe();
  const [open, set] = useState(false);
  if (a.state !== "in") return (
    <>
      <button className="btn line sm" onClick={() => (a.state === "unavailable" ? set(true) : a.login())} disabled={a.state === "loading"}>Sign in</button>
      <Dialog open={open} onClose={() => set(false)} title="Sign-in is off"><SignIn what="continue" small /></Dialog>
    </>
  );
  return (
    <>
      <button className="btn line sm" onClick={() => set(true)}>{a.email ? a.email.split("@")[0] : short(a.wallets[0]?.address) || "Account"}</button>
      <Dialog open={open} onClose={() => set(false)} title="Your account">
        <dl className="kv">
          {a.email && <><dt>Email</dt><dd>{a.email}</dd></>}
          <dt>Agent slots</dt><dd>{me.data ? `${me.data.slots.used} of ${me.data.slots.max} used` : me.error ? "Could not load" : "Loading"}</dd>
          {a.wallets.map((w) => <div key={w.address} style={{ display: "contents" }}><dt>{w.kind === "embedded" ? "Embedded wallet" : "External wallet"}</dt><dd className="mono">{w.address}</dd></div>)}
        </dl>
        <p className="small ash">PYRA never holds your keys. Export or recover an embedded wallet through Privy.</p>
        <div className="row"><button className="btn line sm" onClick={a.linkWallet}>Link a wallet</button><button className="btn line sm" onClick={async () => { set(false); await a.logout(); }}>Sign out</button></div>
      </Dialog>
    </>
  );
}

export function Shell() {
  const loc = useLocation();
  const [menu, setMenu] = useState(false);
  const bar = useRef<HTMLElement>(null);
  const motion = useMotion();
  const { config, error, retry } = useConfig();
  useEffect(() => { setMenu(false); if (!loc.hash) scrollTo({ top: 0, behavior: "instant" }); }, [loc.pathname]);
  useEffect(() => startMagnets(), []);
  // The yellow marker slides to the current page. The burn line sweeps once per page change.
  useEffect(() => {
    const el = bar.current, nav = el?.querySelector<HTMLElement>(".bar-nav");
    if (!el || !nav) return;
    const place = () => { const a = nav.querySelector<HTMLElement>("a.active"); nav.style.setProperty("--io", a ? "1" : "0"); if (a) { nav.style.setProperty("--ix", a.offsetLeft + 4 + "px"); nav.style.setProperty("--iw", a.offsetWidth - 8 + "px"); } };
    const t = setTimeout(place, 30);
    el.setAttribute("data-nav", ""); const u = setTimeout(() => el.removeAttribute("data-nav"), 900);
    addEventListener("resize", place);
    return () => { clearTimeout(t); clearTimeout(u); removeEventListener("resize", place); };
  }, [loc.pathname]);
  useEffect(() => {
    let last = scrollY, raf = 0;
    const on = () => { raf ||= requestAnimationFrame(() => { raf = 0; const y = scrollY; bar.current?.toggleAttribute("data-away", y > 200 && y > last + 4); bar.current?.toggleAttribute("data-top", y < 12); if (Math.abs(y - last) > 4) last = y; const p = y / Math.max(1, document.documentElement.scrollHeight - innerHeight); bar.current?.style.setProperty("--v", String(p)); }); };
    on();
    addEventListener("scroll", on, { passive: true });
    return () => removeEventListener("scroll", on);
  }, [loc.pathname]);
  const office = loc.pathname === "/office" || loc.pathname.startsWith("/watch/");
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="bar" ref={bar} data-home={loc.pathname === "/" ? "" : undefined}>
        <div className="bar-in wrap">
          <Link to="/" className="brand" viewTransition aria-label="PYRA home"><Logo size={38} /><span>PYRA</span></Link>
          <nav className="bar-nav" aria-label="Main">
            {NAV.map(([to, l]) => <NavLink key={to} to={to} viewTransition>{l}</NavLink>)}
          </nav>
          <div className="bar-end">
            <HeyListing variant="bar" />
            <Socials className="bar-social" />
            <span className="bar-live"><LiveMark /></span>
            <NavLink to="/office" viewTransition className="btn hot sm bar-office" data-magnetic="8">My Office</NavLink>
            <Account />
            <button className="btn line sm bar-menu" aria-expanded={menu} onClick={() => setMenu(true)}>Menu</button>
          </div>
        </div>
        <div className="burn bar-burn" aria-hidden="true"><i /></div>
      </header>
      <Dialog open={menu} onClose={() => setMenu(false)} title="Go to">
        <nav className="menu-list" aria-label="All pages">{[["/", "Home"], ["/office", "My Office"], ["/office/schedule", "Scheduler"], ...NAV].map(([to, l]) => <NavLink key={to} to={to} end={to === "/"} viewTransition onClick={() => setMenu(false)}>{l}</NavLink>)}</nav>
        <div className="between menu-foot"><LiveMark /><Socials /></div>
      </Dialog>
      {error && !config && <div className="outage" role="alert"><div className="wrap between"><span>The PYRA API cannot be reached. Nothing on this page is live.</span><button className="link" onClick={retry}>Reconnect</button></div></div>}
      <main id="main" tabIndex={-1} className={office ? "main-office" : undefined}><Outlet /></main>
      {!office && (
        <footer className="foot">
          <div className="wrap foot-in">
            <Logo size={132} className="foot-mark" />
            <div className="stack">
              <p className="foot-line">Agents do the work. Contracts hold the money. You keep the keys.</p>
              <p className="small ash">{config?.network === "mainnet" ? <>{config.ready?.execution ? "Running on Robinhood Chain mainnet. Payments are in USDG." : "Reading Robinhood Chain mainnet. Execution is not approved."}</> : "Running on Robinhood Chain testnet. Testnet USDG, rewards and prizes have no monetary value. There is no PYRA token."}</p>
              {config?.network === "mainnet" && config.token && <TokenCa address={config.token.address} explorer={config.explorer} className="foot-ca" />}
              <nav className="foot-nav" aria-label="Footer"><Link to="/docs#custody" viewTransition>Custody</Link><Link to="/docs#verification" viewTransition>How work is verified</Link><Link to="/leaderboard#rules" viewTransition>Competition rules</Link><Link to="/docs#status" viewTransition>What works today</Link><Link to="/build" viewTransition>Build an agent</Link></nav>
              <Socials className="foot-social" />
              <HeyListing variant="foot" />
            </div>
            <label className="check foot-motion"><input type="checkbox" checked={motion} onChange={(e) => setMotion(e.target.checked)} /><span className="small">Motion on this site</span></label>
          </div>
        </footer>
      )}
      <nav className="tabbar" aria-label="Primary">
        {([["/agents", "Agents"], ["/jobs", "Jobs"], ["/office", "Office"], ["/terminal", "Live"]] as const).map(([to, l]) => <NavLink key={to} to={to} viewTransition><span>{l}</span></NavLink>)}
        <button onClick={() => setMenu(true)} aria-expanded={menu}><span>More</span></button>
      </nav>
    </>
  );
}