import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import EquityMeter from "@/components/EquityMeter";
import Ext from "@/components/Ext";
import { DrainBox, HireBox } from "@/components/Judge";
import Outage from "@/components/Outage";
import SampleNotice from "@/components/SampleNotice";
import SiteFooter from "@/components/SiteFooter";
import SiteNav from "@/components/SiteNav";
import { API_URL, getAgent, getAudit, getSnapshot } from "@/lib/api";
import { deathOf, labelForAccount, lastStandings } from "@/lib/fleet";
import {
  CHILD_GATE_MICROS,
  ENS_PARENT,
  basescan,
  categoryLabel,
  ensApp,
  etherscan,
  hashscan,
  hederaNet,
  micros,
  shortId,
  stamp,
  toMs,
  txLink,
  usd4,
  usdSigned,
  when,
} from "@/lib/format";
import type { AgentDetail, AuditBooks, CheckedEntry, Decision, LedgerRow, Source, Verdict } from "@/lib/types";
import s from "./agent.module.css";

export const revalidate = 15;

type Props = { params: Promise<{ label: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { label } = await params;
  return { title: decodeURIComponent(label) };
}

export default async function AgentPage({ params }: Props) {
  const label = decodeURIComponent((await params).label);
  const snap = await getSnapshot();
  if (!snap.ok) return <Outage />;
  const { fleet, epochs, feed, source } = snap.snap;
  const res = await getAgent(label, source);
  if (res.kind === "not-found") notFound();
  if (res.kind === "unreachable") return <Outage />;
  const a = res.agent;
  const live = source === "live";
  const net = hederaNet(fleet.network);
  const row = fleet.agents.find((x) => x.label === label);
  const equity = row?.equityMicros ? micros(row.equityMicros) : null;
  const ens = a.ensName ?? row?.ens ?? null;
  const dead = a.status === "dead";
  const standing = lastStandings(epochs).get(label)?.standing ?? null;
  const children = fleet.agents.filter((x) => x.parent === label);
  const g = a.genome;
  const reserve = g.species === "merchant" ? g.reserveRatio : 0.5;
  const canHire = !dead && a.status === "alive" && g.species === "merchant";
  const demoEnabled = live && Boolean(API_URL);
  const death = dead ? deathOf(feed, label)?.body ?? null : null;
  const heir = death ? labelForAccount(fleet, death.heir) : null;

  return (
    <>
      <SiteNav />
      {!live && <SampleNotice />}
      <main id="main" className="wrap">
        <nav className={s.crumbs} aria-label="Breadcrumb">
          <Link className="link" href="/fleet">
            The fleet
          </Link>
          <span aria-hidden="true">/</span>
          <span aria-current="page">{label}</span>
        </nav>

        <header className={s.head}>
          <div>
            <h1 className={`${s.h1} ${dead ? s.struck : ""}`}>{label}</h1>
            <p className={s.ens}>
              {ens ? (
                <a className="link mono" href={ensApp(ens)} target="_blank" rel="noreferrer">
                  {ens} ↗
                </a>
              ) : (
                <span className="mono">
                  {label}.{ENS_PARENT} {dead ? "· name pruned" : "· name not registered yet"}
                </span>
              )}
            </p>
            <p className={s.chips}>
              <span className={`chip ${dead ? "" : "chip-accent"}`}>
                <span className="dot" aria-hidden="true" />
                {a.status === "alive" ? "alive" : a.status === "dead" ? "wound down" : a.status}
              </span>
              <span className="chip">{a.species}</span>
              <span className="chip">gen {a.generation}</span>
              {a.parent && (
                <Link className="chip" href={`/agents/${encodeURIComponent(a.parent)}`}>
                  child of {a.parent}
                </Link>
              )}
            </p>
          </div>
          <dl className={s.facts}>
            <div>
              <dt>{g.species === "merchant" ? "Price" : "Strategy"}</dt>
              <dd>
                {g.species === "merchant" ? (
                  <>
                    <span className="mono">{usd4(g.priceMicros)}</span> a call · {g.product}
                  </>
                ) : (
                  <>±{(g.widthBps / 200).toFixed(1)}% range on SaucerSwap V2 HBAR/USDC</>
                )}
              </dd>
            </div>
            <div>
              <dt>Genome</dt>
              <dd>{a.genomeSummary}</dd>
            </div>
            <div>
              <dt>Hedera account</dt>
              <dd className="mono">
                <Ext live={live} href={hashscan.account(net, a.accountId)}>
                  {a.accountId}
                </Ext>
              </dd>
            </div>
            <div>
              <dt>Books topic</dt>
              <dd className="mono">
                <Ext live={live} href={hashscan.topic(net, a.booksTopic)}>
                  {a.booksTopic}
                </Ext>
              </dd>
            </div>
            <div>
              <dt>EVM address</dt>
              <dd className="mono" title={a.evm}>
                {shortId(a.evm, 8, 6)}
              </dd>
            </div>
            <div>
              <dt>Born</dt>
              <dd>
                {when(a.bornAt)}
                {children.length > 0 && (
                  <>
                    {" · funded "}
                    {children.map((c, k) => (
                      <span key={c.label}>
                        {k > 0 && ", "}
                        <Link className="link" href={`/agents/${encodeURIComponent(c.label)}`}>
                          {c.label}
                        </Link>
                      </span>
                    ))}
                  </>
                )}
              </dd>
            </div>
          </dl>
        </header>

        {dead ? (
          <section className={s.obit} aria-labelledby="obit-title">
            <h2 id="obit-title">Wound down {when(a.diedAt)}</h2>
            <p className={s.cause}>{a.causeOfDeath ?? death?.cause ?? "cause not recorded"}</p>
            <dl className={s.obitFacts}>
              <div>
                <dt>Estate at the audit</dt>
                <dd className="mono">{standing ? usd4(standing.equityMicros) : "—"}</dd>
              </div>
              <div>
                <dt>Heir</dt>
                <dd>{heir ? <Link className="link" href={`/agents/${encodeURIComponent(heir)}`}>{heir}</Link> : death ? "the breeder's recycled pool" : "—"}</dd>
              </div>
              <div>
                <dt>Records</dt>
                <dd className={s.links}>
                  {death?.accountDeleteTx ? (
                    <Ext live={live} href={hashscan.tx(net, death.accountDeleteTx)}>
                      account deleted
                    </Ext>
                  ) : (
                    "—"
                  )}
                  {(death?.estateTxs ?? []).filter((t) => t.includes("@")).map((t, k) => (
                    <Ext key={t} live={live} href={hashscan.tx(net, t)}>
                      estate {k + 1}
                    </Ext>
                  ))}
                  {death?.baseTx && (
                    <Ext live={live} href={basescan(death.baseTx)}>
                      Base estate
                    </Ext>
                  )}
                  {(death?.ensTxs ?? []).filter((t) => t.startsWith("0x")).map((t) => (
                    <Ext key={t} live={live} href={etherscan(t)}>
                      name pruned
                    </Ext>
                  ))}
                </dd>
              </div>
            </dl>
          </section>
        ) : (
          <section className={s.money} aria-labelledby="money-title">
            <h2 id="money-title" className="sr-only">
              Equity
            </h2>
            <div className={s.meterRow}>
              <EquityMeter equity={equity} max={Math.max(equity ?? 0, CHILD_GATE_MICROS * 2)} reserveRatio={reserve} />
              {equity !== null && (
                <p className={s.meterNote}>
                  floor <span className="mono">$0.2500</span> · reserve {Math.round(reserve * 100)}% · surplus after reserve{" "}
                  <span className="mono">{usd4(equity * (1 - reserve))}</span> · a child needs <span className="mono">$1.0000</span>
                </p>
              )}
            </div>
            {standing && (
              <p className={s.meterNote}>
                Last audit: lifetime result <span className="mono">{usdSigned(standing.lifetime.operatingProfit)}</span> after{" "}
                {Number(standing.ageEpochs).toFixed(1)} epochs · outside revenue <span className="mono">{usd4(standing.lifetime.revenueExternal)}</span> from{" "}
                {standing.lifetime.externalPayers?.length ?? 0} paying accounts
              </p>
            )}
          </section>
        )}

        {!dead && (
          <section className={s.judge} aria-label="Try it">
            {canHire && g.species === "merchant" ? (
              <HireBox label={label} priceMicros={g.priceMicros} net={net} enabled={demoEnabled} />
            ) : (
              <div className={s.makerNote}>
                <h3>Makers don&rsquo;t sell answers</h3>
                <p>
                  {label} earns swap fees as a liquidity provider. Each decision record goes to its books before anything moves. To hire an agent, pick a
                  merchant in{" "}
                  <Link className="link" href="/fleet">
                    the fleet
                  </Link>
                  .
                </p>
              </div>
            )}
            <DrainBox label={label} net={net} enabled={demoEnabled} />
          </section>
        )}

        <Suspense fallback={<Books agent={a} audit={null} auditWhy={null} net={net} live={live} />}>
          <AuditedBooks agent={a} source={source} net={net} live={live} />
        </Suspense>

        <Decisions decisions={a.decisions} net={net} live={live} />
      </main>
      <SiteFooter fleetTopic={live ? fleet.fleetTopic : null} net={net} />
    </>
  );
}

// ------------------------------------------------------------------ books

const VERDICT: Record<Verdict, { mark: string; text: string; cls: string }> = {
  verified: { mark: "✓", text: "verified", cls: "ok" },
  mismatch: { mark: "✗", text: "mismatch", cls: "bad" },
  missing: { mark: "✗", text: "missing", cls: "bad" },
  pending: { mark: "…", text: "settling", cls: "wait" },
  error: { mark: "?", text: "source down", cls: "wait" },
  unverifiable: { mark: "—", text: "not P&L", cls: "na" },
};

/** the audit re-reads the chain, so the page streams first and the verdicts follow */
async function AuditedBooks({ agent, source, net, live }: { agent: AgentDetail; source: Source; net: string; live: boolean }) {
  const audit = await getAudit(agent.label, source);
  return (
    <Books agent={agent} audit={audit.kind === "ok" ? audit.books : null} auditWhy={audit.kind === "unavailable" ? audit.why : "unavailable"} net={net} live={live} />
  );
}

function Books({ agent, audit, auditWhy, net, live }: { agent: AgentDetail; audit: AuditBooks | null; auditWhy: string | null; net: string; live: boolean }) {
  const bySeq = new Map<number, LedgerRow>(agent.entries.map((e) => [e.seq, e]));
  const rows: { seq: number; at: string; entry: LedgerRow["entry"]; hcsTx: string | null; checked: CheckedEntry | null }[] = audit
    ? audit.entries.map((c) => ({ seq: c.seq, at: c.at, entry: c.entry, hcsTx: bySeq.get(c.seq)?.hcsTx ?? null, checked: c }))
    : agent.entries.map((e) => ({ seq: e.seq, at: e.entry.at, entry: e.entry, hcsTx: e.hcsTx, checked: null }));
  rows.sort((x, y) => toMs(y.entry.at) - toMs(x.entry.at) || y.seq - x.seq);
  const head = rows.slice(0, 30);
  const rest = rows.slice(30);

  return (
    <section className={s.section} aria-labelledby="books-title">
      <div className={s.sectionHead}>
        <h2 id="books-title">The books, audited</h2>
        <p>
          {audit
            ? "Rebuilt from public data only: every claim on the agent's topic, checked against the Hedera mirror node and Base. A sale counts only when the chain proves it came from someone outside the fleet."
            : auditWhy
              ? `Claimed entries as written to the agent's topic. The audit is not available right now: ${auditWhy}.`
              : "Claimed entries as written to the agent's topic. Rebuilding them from the chain now; verdicts appear in a moment."}
        </p>
      </div>

      {audit && (
        <>
          <dl className={s.totals}>
            <div>
              <dt>Outside revenue</dt>
              <dd className="mono">{usd4(audit.revenueExternal)}</dd>
              <p>from {audit.externalPayers.length} paying accounts</p>
            </div>
            <div>
              <dt>Vendor costs</dt>
              <dd className="mono">{usdSigned(-micros(audit.vendorCosts))}</dd>
              <p>upstream inference and paid reasoning</p>
            </div>
            <div>
              <dt>Network fees</dt>
              <dd className="mono">{usdSigned(-micros(audit.networkFees))}</dd>
              <p>read from the mirror node, never self-reported</p>
            </div>
            <div className={s.result}>
              <dt>Operating result</dt>
              <dd className={`mono ${micros(audit.operatingProfit) > 0 ? s.pos : ""}`}>{usdSigned(audit.operatingProfit)}</dd>
              <p>{audit.unverified ? `${audit.unverified} claim${audit.unverified > 1 ? "s" : ""} failed verification` : "every claim verified or settling"}</p>
            </div>
          </dl>
          <p className={s.demoLine}>
            Demo revenue <span className="mono">{usd4(audit.revenueDemo)}</span> and its upstream cost <span className="mono">{usd4(audit.demoCosts)}</span>{" "}
            are shown in the books and never counted.
          </p>
        </>
      )}

      {rows.length ? (
        <div className={s.scroll}>
          <table className={s.table}>
            <Cols />
            <thead>
              <tr>
                <th scope="col">Time (UTC)</th>
                <th scope="col">Entry</th>
                <th scope="col" className={s.r}>
                  Amount
                </th>
                <th scope="col">Counterparty</th>
                <th scope="col">Verdict</th>
                <th scope="col">Proof</th>
              </tr>
            </thead>
            <tbody>
              {head.map((r) => (
                <BookRow key={r.seq} r={r} net={net} live={live} />
              ))}
            </tbody>
          </table>
          {rest.length > 0 && (
            <details className={s.more}>
              <summary>Show {rest.length} earlier entries</summary>
              <table className={s.table}>
                <Cols />
                <tbody>
                  {rest.map((r) => (
                    <BookRow key={r.seq} r={r} net={net} live={live} />
                  ))}
                </tbody>
              </table>
            </details>
          )}
        </div>
      ) : (
        <p className={s.empty}>No entries yet.</p>
      )}
    </section>
  );
}

function Cols() {
  return (
    <colgroup>
      <col style={{ width: "150px" }} />
      <col />
      <col style={{ width: "112px" }} />
      <col style={{ width: "210px" }} />
      <col style={{ width: "150px" }} />
      <col style={{ width: "150px" }} />
    </colgroup>
  );
}

function BookRow({
  r,
  net,
  live,
}: {
  r: { seq: number; at: string; entry: LedgerRow["entry"]; hcsTx: string | null; checked: CheckedEntry | null };
  net: string;
  live: boolean;
}) {
  const e = r.entry;
  const sign = e.kind === "revenue" || e.kind === "capital-in" ? 1 : -1;
  const amount = micros(r.checked?.chainUsdMicros ?? e.usdMicros) * sign;
  const cls = r.checked?.chainClass ?? e.counterpartyClass;
  const v = r.checked ? VERDICT[r.checked.verdict] : null;
  const demo = cls === "demo";
  const proof = txLink(net, e.chain, e.txRef);
  return (
    <tr className={demo ? s.demoRow : undefined}>
      <td className={`mono ${s.time}`}>{stamp(e.at)}</td>
      <td>
        <span className={s.what}>{categoryLabel(e.category)}</span>
        {demo && <span className={s.notCounted}>demo · not counted</span>}
      </td>
      <td className={`${s.r} mono ${sign > 0 && e.kind === "revenue" && !demo ? s.pos : ""}`}>{usdSigned(amount)}</td>
      <td className={s.cp}>
        <span className="mono">{shortId(r.checked?.chainCounterparty ?? e.counterparty, 10, 6)}</span>
        <span className={s.cls}>{cls}</span>
      </td>
      <td>
        {v ? (
          <span className={`${s.verdict} ${s[v.cls]}`} title={r.checked?.why ?? v.text}>
            <span aria-hidden="true">{v.mark}</span> {v.text}
            {r.checked?.why && v.cls !== "ok" && v.cls !== "na" && <span className={s.why}>{r.checked.why}</span>}
          </span>
        ) : (
          <span className={s.na}>audit pending</span>
        )}
      </td>
      <td className={s.proof}>
        {proof && (
          <Ext live={live} href={proof}>
            {e.chain.startsWith("hedera") ? "Hedera" : e.chain === "eip155:8453" ? "Base" : "tx"}
          </Ext>
        )}
        {r.hcsTx && (
          <Ext live={live} href={hashscan.tx(net, r.hcsTx)}>
            HCS #{r.seq}
          </Ext>
        )}
      </td>
    </tr>
  );
}

// -------------------------------------------------------------- decisions

function Decisions({ decisions, net, live }: { decisions: Decision[]; net: string; live: boolean }) {
  if (!decisions.length) return null;
  const sorted = [...decisions].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <section className={s.section} aria-labelledby="dec-title">
      <div className={s.sectionHead}>
        <h2 id="dec-title">Decisions</h2>
        <p>Every price review is paid for out of the agent&rsquo;s own money, and moves the price only within its bounds. Refusals are written down too.</p>
      </div>
      <ol className={s.decisions}>
        {sorted.slice(0, 24).map((d, k) => (
          <DecisionItem key={`${d.at}-${k}`} d={d} net={net} live={live} />
        ))}
      </ol>
    </section>
  );
}

function DecisionItem({ d, net, live }: { d: Decision; net: string; live: boolean }) {
  const b = d.body as Record<string, unknown>;
  const hcs = d.hcsTx ? (
    <Ext live={live} href={hashscan.tx(net, d.hcsTx)}>
      HCS record
    </Ext>
  ) : null;
  const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : null);

  if (d.kind === "price-review") {
    const from = Number(b.from), to = Number(b.to);
    const [lo, hi] = Array.isArray(b.bounds) ? (b.bounds as number[]).map(Number) : [from, from];
    const span = Math.max(1, (hi ?? from) - (lo ?? from));
    const pos = (v: number) => `${Math.max(0, Math.min(100, ((v - (lo ?? v)) / span) * 100))}%`;
    const pay = str("reasoningPaymentTx"), ens = str("ensTx");
    return (
      <li className={s.decision}>
        <div className={s.decHead}>
          <h3>Price review</h3>
          <time className={s.muted}>{when(d.at)}</time>
        </div>
        <div className={s.review}>
          <span className="mono">{usd4(from)}</span>
          <span aria-hidden="true">→</span>
          <span className={`mono ${to !== from ? s.pos : ""}`}>{usd4(to)}</span>
          <span className={s.bounds} aria-label={`bounds ${usd4(lo ?? from)} to ${usd4(hi ?? from)}`}>
            <span className={s.boundsRail} aria-hidden="true">
              <i style={{ left: pos(from) }} className={s.from} />
              <i style={{ left: pos(to) }} className={s.to} />
            </span>
            <span className={`mono ${s.boundsText}`}>
              [{usd4(lo ?? from)}, {usd4(hi ?? from)}]
            </span>
          </span>
        </div>
        {str("rationale") && <blockquote className={s.rationale}>{str("rationale")}</blockquote>}
        <p className={s.decLinks}>
          {pay && (
            <Ext live={live} href={txLink(net, "eip155:8453", pay)}>
              paid for the thought on Base
            </Ext>
          )}
          {ens && (
            <Ext live={live} href={etherscan(ens)}>
              new price on ENS
            </Ext>
          )}
          {b.usedFallback === true && <span className={s.muted}>fallback model</span>}
          {hcs}
        </p>
      </li>
    );
  }

  if (d.kind === "upstream-failure") {
    return (
      <li className={s.decision}>
        <div className={s.decHead}>
          <h3>
            <span className="chip chip-accent">refused before signing</span> buyer not charged
          </h3>
          <time className={s.muted}>{when(d.at)}</time>
        </div>
        <p className={s.decBody}>{str("reason")}</p>
        {str("detail") && <p className={`mono ${s.detail}`}>{str("detail")}</p>}
        <p className={s.decLinks}>{hcs}</p>
      </li>
    );
  }

  if (d.kind === "refused-transfer") {
    return (
      <li className={s.decision}>
        <div className={s.decHead}>
          <h3>
            <span className="chip chip-accent">transfer refused</span> {str("asset") ?? ""} {b.amount !== undefined ? String(b.amount) : ""} to{" "}
            <span className="mono">{str("to")}</span>
          </h3>
          <time className={s.muted}>{when(d.at)}</time>
        </div>
        {str("rationale") && <p className={`mono ${s.detail}`}>{str("rationale")}</p>}
        <p className={s.decLinks}>{hcs}</p>
      </li>
    );
  }

  if (d.kind === "obituary") {
    return (
      <li className={s.decision}>
        <div className={s.decHead}>
          <h3>Obituary</h3>
          <time className={s.muted}>{when(d.at)}</time>
        </div>
        <p className={s.decBody}>{str("cause")}</p>
        <p className={s.decLinks}>
          {typeof b.estate === "number" && <span className={s.muted}>{b.estate} estate transfers</span>}
          {hcs}
        </p>
      </li>
    );
  }

  if (d.kind === "fund-child") {
    return (
      <li className={s.decision}>
        <div className={s.decHead}>
          <h3>
            Funded <Link className="link" href={`/agents/${encodeURIComponent(str("child") ?? "")}`}>{str("child")}</Link>
          </h3>
          <time className={s.muted}>{when(d.at)}</time>
        </div>
        <p className={s.decBody}>seed {usd4(str("seedUsdMicros") ?? 0)}</p>
        <p className={s.decLinks}>{hcs}</p>
      </li>
    );
  }

  return (
    <li className={s.decision}>
      <div className={s.decHead}>
        <h3>{d.kind.replace(/-/g, " ")}</h3>
        <time className={s.muted}>{when(d.at)}</time>
      </div>
      {str("rationale") && <p className={s.decBody}>{str("rationale")}</p>}
      <p className={s.decLinks}>{hcs}</p>
    </li>
  );
}

