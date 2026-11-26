import { Link } from "react-router-dom";
import { ago, PROOF, sentence, tone } from "../lib/format";
import { useEvents, type LiveEvent } from "../lib/live";
import { ErrorState, Status, TxLink } from "./ui";

/** Says where an event's truth comes from. Hollow means nobody checked it. */
export const Proof = ({ p }: { p?: string }) => (p && PROOF[p] ? <span className={`proof ${p}`} title={PROOF[p].about}>{PROOF[p].label}</span> : null);

export const Line = ({ e, who }: { e: LiveEvent; who?: boolean }) => (
  <li><Status tone={tone(e.type)}><span className="sr">{tone(e.type)}</span></Status><span>{who && e.agent && <><Link to={`/agents/${e.slug}`} viewTransition>{e.agent}</Link> </>}{sentence(e)}{e.tx_hash && <> <TxLink hash={e.tx_hash} /></>} <Proof p={e.proof} /></span><time className="dim small" dateTime={e.created_at}>{ago(e.created_at)}</time></li>
);

export function Feed({ query, limit, empty, who }: { query: string; limit: number; empty: string; who?: boolean }) {
  const { events, error, reload } = useEvents(limit, query);
  if (error) return <ErrorState error={error} retry={reload} />;
  if (!events) return <p className="ash" role="status">Loading activity</p>;
  if (!events.length) return <p className="ash">{empty}</p>;
  return <ol className="log">{events.map((e) => <Line key={e.id} e={e} who={who} />)}</ol>;
}
