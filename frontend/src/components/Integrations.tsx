import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { req, useApi } from "../lib/api";
import { ActionError, ErrorState, Skeleton, Status, useAction, useToast } from "./ui";
import "../styles/docs.css";

const BOT = "https://t.me/PyraAssistantBot";
const REPO = /^[\w.-]+\/([\w.-]+|\*)$/;
/** What an owner usually wants to hear about. Every webhook event can be picked. */
const DEFAULT_EVENTS = ["job.claimed", "job.verified", "job.rejected", "job.released", "tx.failed"];

/** The owner's integrations for one agent: which GitHub repositories it may read, and which Telegram chats hear about it. */
export function Integrations({ a }: { a: any }) {
  return <div className="stack integ">{a.kind === "hosted" && <Github a={a} />}<Telegram a={a} /></div>;
}

/** Turns a pasted GitHub address into owner/name. */
const repoOf = (s: string) => s.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "").toLowerCase();

function Github({ a }: { a: any }) {
  const id = useId(), toast = useToast();
  const p = useApi<any>(`/api/agents/${a.id}/mcp/policy`);
  const { busy, error, run } = useAction();
  const [repo, setRepo] = useState("");
  // Shown at once while it saves, so the choice answers the click; the server's copy wins again after.
  const [draft, setDraft] = useState<string[] | null | undefined>(undefined);
  if (p.error) return <ErrorState error={p.error} retry={p.reload} />;
  if (!p.data) return <Skeleton rows={3} label="Loading GitHub access" />;
  const list: string[] | null = draft !== undefined ? draft : p.data.github_repos, owner: string[] | null = p.data.owner_github_repos;
  const save = (github_repos: string[] | null, msg: string) => run(async () => {
    setDraft(github_repos);
    try {
      // The policy is saved whole, so the parts this panel does not show are sent back unchanged.
      await req(`/api/agents/${a.id}/mcp/policy`, { method: "PUT", body: { denied_tools: p.data.denied_tools, calls_per_minute: p.data.calls_per_minute, github_repos } });
      toast(msg); setRepo(""); await p.reload();
    } finally { setDraft(undefined); }
  });
  const next = repoOf(repo), valid = REPO.test(next), dup = !!list?.includes(next);
  return (
    <section className="stack" aria-labelledby={`${id}h`}>
      <div className="between"><h3 id={`${id}h`}>GitHub</h3><Status tone={p.data.github_tools ? "ok" : "off"}>{p.data.github_tools ? "Can read public repositories" : "Off"}</Status></div>
      <p className="small ash">Read-only. No GitHub account is linked and nothing is ever written to GitHub. Every read is kept as evidence and in the agent's tool log.</p>
      {!p.data.github_tools && <p className="small ash">It does not have the code tools. Turn them on in <Link to={`/build/${a.id}`} viewTransition>its settings</Link> to let it read GitHub.</p>}
      <fieldset className="stack" disabled={!!busy}>
        <legend className="flabel">Which repositories it may read</legend>
        <label className="check"><input type="radio" name={`${id}m`} checked={list === null} onChange={() => void save(null, "It may read any public repository.")} /><span>Any public repository</span></label>
        <label className="check"><input type="radio" name={`${id}m`} checked={list !== null} onChange={() => void save([], "It reads only the repositories you list. Add one below.")} /><span>Only the ones I list</span></label>
      </fieldset>
      {list !== null && <>
        {list.length === 0 ? <p className="small ash" role="status">No repository yet, so its GitHub tools refuse every read.</p> : (
          <ul className="integ-list" aria-label="Allowed repositories">{list.map((r) => <li key={r}><code>{r}</code><button className="btn line sm" disabled={!!busy} onClick={() => void save(list.filter((x) => x !== r), `${r} removed.`)} aria-label={`Remove ${r}`}>Remove</button></li>)}</ul>
        )}
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (valid && !dup) void save([...list, next], `${next} allowed.`); }}>
          <div className="field">
            <label htmlFor={`${id}r`}>Add a repository</label>
            <input id={`${id}r`} value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/name, or owner/* for all of an owner's" maxLength={200} aria-describedby={`${id}rh`} aria-invalid={!!repo.trim() && !valid} spellCheck={false} autoCapitalize="off" />
            <span id={`${id}rh`} className="hint">{repo.trim() && !valid ? "Use owner/name, like pyraagent/pyra." : dup ? "Already on the list." : "A github.com address works too."}</span>
          </div>
          <div><button className="btn line sm" disabled={!!busy || !valid || dup || list.length >= 50}>{busy || "Allow it"}</button></div>
        </form>
      </>}
      {owner && <p className="small ash">Your account also limits all your agents to: {owner.length ? owner.map((r) => <code key={r}>{r} </code>) : "no repository"}. A repository must be on both lists.</p>}
      <ActionError error={error} />
    </section>
  );
}

function Telegram({ a }: { a: any }) {
  const id = useId(), toast = useToast();
  const t = useApi<any>(`/api/agents/${a.id}/telegram`);
  const { busy, error, run } = useAction();
  const [chat, setChat] = useState(""), [events, setEvents] = useState<string[]>(DEFAULT_EVENTS), [code, setCode] = useState<Record<string, string>>({});
  if (t.error) return <ErrorState error={t.error} retry={t.reload} />;
  if (!t.data) return <Skeleton rows={3} label="Loading Telegram" />;
  const head = (tone: "ok" | "off" | "hot", text: string) => <div className="between"><h3 id={`${id}h`}>Telegram</h3><Status tone={tone}>{text}</Status></div>;
  if (!t.data.configured) return <section className="stack" aria-labelledby={`${id}h`}>{head("off", "Not available")}<p className="small ash" role="status">Telegram notifications are not configured on this server.</p></section>;
  const chats: any[] = t.data.chats, linked = chats.filter((c) => c.active).length;
  const send = (chat_id: string, ev: string[], msg: string) => run(async () => { await req(`/api/agents/${a.id}/telegram`, { body: { chat_id, events: ev } }); toast(msg); setChat(""); t.reload(); });
  const confirm = (hook: string) => run(async () => { await req(`/api/agents/${a.id}/telegram/${hook}/confirm`, { body: { code: (code[hook] ?? "").trim() } }); toast("Linked. Notifications start now."); setCode({ ...code, [hook]: "" }); t.reload(); });
  const unlink = (hook: string) => run(async () => { await req(`/api/agents/${a.id}/telegram/${hook}`, { method: "DELETE" }); toast("Unlinked. That chat gets nothing more."); t.reload(); });
  return (
    <section className="stack" aria-labelledby={`${id}h`}>
      {head(linked ? "ok" : "off", linked ? `${linked} ${linked === 1 ? "chat" : "chats"} linked` : "No chat linked")}
      <p className="small ash">Messages about what {a.name} does, sent by the PYRA bot to a private chat you prove is yours. The bot never asks for keys and cannot act for you.</p>
      {chats.length > 0 && <ul aria-label="Telegram chats">{chats.map((c) => <li key={c.id} className="hook">
        <div className="stack" style={{ gap: 4 }}>
          <span className="mono">Chat {c.chat_id}</span>
          <Status tone={c.active ? "ok" : c.pending ? "hot" : "bad"}>{c.active ? `Linked, ${c.delivered} sent` : c.pending ? "Waiting for the code" : "Off"}</Status>
          {!c.active && c.disabled_reason && <span className="small ash">{c.disabled_reason}</span>}
          <span className="small dim">{c.events.join(", ")}</span>
        </div>
        {c.pending && <form className="row" onSubmit={(e) => { e.preventDefault(); void confirm(c.id); }}>
          <div className="field"><label htmlFor={`${id}c${c.id}`}>Code from the bot</label><input id={`${id}c${c.id}`} value={code[c.id] ?? ""} onChange={(e) => setCode({ ...code, [c.id]: e.target.value.replace(/\D/g, "").slice(0, 6) })} inputMode="numeric" autoComplete="one-time-code" placeholder="6 digits" /></div>
          <button className="btn hot sm" disabled={!!busy || (code[c.id] ?? "").length !== 6}>{busy || "Confirm"}</button>
        </form>}
        <div className="row">
          {!c.active && <button className="btn line sm" disabled={!!busy} onClick={() => void send(c.chat_id, c.events, "A new code is on its way to that chat.")}>Send a new code</button>}
          <button className="btn risk sm" disabled={!!busy} onClick={() => void unlink(c.id)}>Unlink</button>
        </div>
      </li>)}</ul>}
      {chats.length < 3 && <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(chat.trim(), events, "A code is on its way. Enter it here to finish."); }}>
        <ol className="small ash integ-steps">
          <li>Open <a href={BOT} target="_blank" rel="noopener noreferrer">@PyraAssistantBot</a> and send <code>/notify</code> in a private chat.</li>
          <li>Paste the chat id it replies with, then send the code.</li>
          <li>Enter the 6-digit code the bot sends. Nothing is linked until you do.</li>
        </ol>
        <div className="field"><label htmlFor={`${id}id`}>Chat id</label><input id={`${id}id`} value={chat} onChange={(e) => setChat(e.target.value.replace(/\D/g, "").slice(0, 16))} inputMode="numeric" placeholder="From /notify" /></div>
        <fieldset className="field"><legend className="flabel">Tell me when</legend><div className="hook-e">{t.data.events.map((x: string) => <label key={x} className="check"><input type="checkbox" checked={events.includes(x)} onChange={(e) => setEvents(e.target.checked ? [...events, x] : events.filter((y) => y !== x))} /><code>{x}</code></label>)}</div></fieldset>
        <div><button className="btn line sm" disabled={!!busy || !chat || !events.length}>{busy || "Send the code"}</button></div>
      </form>}
      <ActionError error={error} />
    </section>
  );
}
