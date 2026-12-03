import type { Metadata } from "next";
import Link from "next/link";
import Countdown from "@/components/Countdown";
import EquityMeter from "@/components/EquityMeter";
import Ext from "@/components/Ext";
import Outage from "@/components/Outage";
import SampleNotice from "@/components/SampleNotice";
import SiteFooter from "@/components/SiteFooter";
import SiteNav from "@/components/SiteNav";
import { getSnapshot } from "@/lib/api";
import { bodies, deathOf, fleetStats, labelForAccount, lastStandings, nextAuditAt, shortRefusal } from "@/lib/fleet";
import { ENS_PARENT, ensApp, etherscan, hashscan, hederaNet, int, micros, usd2, usd4, usdSigned, when } from "@/lib/format";
import type { EpochRow, FleetAgent } from "@/lib/types";
import s from "./fleet.module.css";

export const revalidate = 15;
export const metadata: Metadata = { title: "The fleet" };

export default async function FleetPage() {
  const r = await getSnapshot();
  if (!r.ok) return <Outage current="fleet" />;
  const { fleet, epochs, feed, source } = r.snap;
  const net = hederaNet(fleet.network);
  const stats = fleetStats(fleet, epochs, feed);
  const standings = lastStandings(epochs);
  const alive = fleet.agents.filter((a) => a.status !== "dead");
  const dead = fleet.agents.filter((a) => a.status === "dead");
  const maxEq = Math.max(0, ...alive.map((a) => micros(a.equityMicros)));
  const next = source === "live" ? nextAuditAt(fleet) : null;
  const sortedEpochs = [...epochs].sort((a, b) => b.n - a.n);
  const live = source === "live";

  return (
    <>
      <SiteNav current="fleet" />
      {source === "sample" && <SampleNotice />}
      <main id="main" className="wrap">
        <header className={s.head}>
          <div>
            <h1 className={s.h1}>The fleet</h1>
            <p className={s.lede}>
              Every agent under{" "}
              <a className="link" href={ensApp(ENS_PARENT)} target="_blank" rel="noreferrer">
                {ENS_PARENT}
              </a>
              , its money against the $0.25 insolvency floor, who funded whom, and what every audit decided.
            </p>
          </div>
          <dl className={s.counters}>
            <div>
              <dt>Alive</dt>
              <dd>{int(stats.alive)}</dd>
            </div>
            <div>
              <dt>Born</dt>
              <dd>{int(stats.born)}</dd>
            </div>
            <div>
              <dt>Wound down</dt>
              <dd>{int(stats.woundDown)}</dd>
            </div>
            <div>
              <dt>Seeded once</dt>
              <dd>{stats.genesisSeedMicros === null ? "—" : usd2(stats.genesisSeedMicros)}</dd>
            </div>
            <div>
              <dt>Topped up</dt>
              <dd className={s.accent}>{stats.toppedUpMicros === null ? "—" : usd2(stats.toppedUpMicros)}</dd>
            </div>
            <div>
              <dt>{next ? "Next audit" : "Audits"}</dt>
              <dd>{next ? <Countdown to={next} /> : int(stats.epochs)}</dd>
            </div>
          </dl>
        </header>

        <section className={s.section} aria-labelledby="alive-title">
          <div className={s.sectionHead}>
            <h2 id="alive-title">Living agents</h2>
            <p>
              Equity is everything the agent holds on Hedera and Base. The tick marks the $0.25 floor; below it, the next audit winds the agent down.
            </p>
          </div>
          {alive.length ? (
            <div className={s.scroll}>
              <table className={s.table}>
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col">Species</th>
                    <th scope="col">Sells</th>
                    <th scope="col">Equity vs floor</th>
                    <th scope="col" className={s.r}>
                      Lifetime result
                    </th>
                    <th scope="col" className={s.r}>
                      Outside revenue
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {alive.map((a) => {
                    const st = standings.get(a.label)?.standing;
                    const op = st ? micros(st.lifetime.operatingProfit) : null;
                    return (
                      <tr key={a.label}>
                        <td>
                          <Link className={s.agent} href={`/agents/${encodeURIComponent(a.label)}`}>
                            {a.label}
                          </Link>
                          {a.ens && <span className={s.ens}>{a.ens}</span>}
                        </td>
                        <td className={s.muted}>
                          {a.species} · gen {a.generation}
                        </td>
                        <td className={s.sells}>{sells(a)}</td>
                        <td>
                          <EquityMeter equity={a.equityMicros === null ? null : micros(a.equityMicros)} max={maxEq} />
                        </td>
                        <td className={`${s.r} mono ${op !== null && op > 0 ? s.accent : ""}`}>{op === null ? "—" : usdSigned(op)}</td>
                        <td className={`${s.r} mono`}>{st ? usd4(st.lifetime.revenueExternal) : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={s.empty}>No agent is alive.</p>
          )}
        </section>

        <section className={s.section} aria-labelledby="lineage-title">
          <div className={s.sectionHead}>
            <h2 id="lineage-title">Lineage</h2>
            <p>Children are funded by their parents, out of their own surplus. Estates of gen-0 agents return to the breeder&rsquo;s recycled pool.</p>
          </div>
          <Lineage agents={fleet.agents} seed={stats.genesisSeedMicros} />
        </section>

        <section id="wound-down" className={s.section} aria-labelledby="dead-title">
          <div className={s.sectionHead}>
            <h2 id="dead-title">Wound down</h2>
            <p>Account deleted, estate moved to the heir, name pruned. Their books stay readable.</p>
          </div>
          {dead.length ? (
            <div className={s.scroll}>
              <table className={s.table}>
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col">Lived</th>
                    <th scope="col">Cause</th>
                    <th scope="col" className={s.r}>
                      Estate at the audit
                    </th>
                    <th scope="col">Heir</th>
                    <th scope="col">Records</th>
                  </tr>
                </thead>
                <tbody>
                  {dead.map((a) => {
                    const d = deathOf(feed, a.label)?.body;
                    const heir = d ? labelForAccount(fleet, d.heir) : null;
                    const st = standings.get(a.label)?.standing;
                    return (
                      <tr key={a.label}>
                        <td>
                          <Link className={`${s.agent} ${s.struck}`} href={`/agents/${encodeURIComponent(a.label)}`}>
                            {a.label}
                          </Link>
                          <span className={s.ens}>
                            {a.species} · gen {a.generation}
                          </span>
                        </td>
                        <td className={s.muted}>
                          {when(a.bornAt)}
                          <br />→ {when(a.diedAt)}
                        </td>
                        <td className={s.cause}>{a.causeOfDeath ?? d?.cause ?? "—"}</td>
                        <td className={`${s.r} mono`}>{st ? usd4(st.equityMicros) : "—"}</td>
                        <td>{heir ? <Link className="link" href={`/agents/${encodeURIComponent(heir)}`}>{heir}</Link> : d ? "recycled pool" : "—"}</td>
                        <td>
                          <span className={s.records}>
                          {d?.accountDeleteTx && (
                            <Ext live={live} href={hashscan.tx(net, d.accountDeleteTx)}>
                              account deleted
                            </Ext>
                          )}
                          {(d?.estateTxs ?? []).filter((t) => t.includes("@")).map((t, k) => (
                            <Ext key={t} live={live} href={hashscan.tx(net, t)}>
                              estate {k + 1}
                            </Ext>
                          ))}
                          {(d?.ensTxs ?? []).filter((t) => t.startsWith("0x")).map((t) => (
                            <Ext key={t} live={live} href={etherscan(t)}>
                              name pruned
                            </Ext>
                          ))}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={s.empty}>Nobody has been wound down yet.</p>
          )}
        </section>

        <section className={s.section} aria-labelledby="audits-title">
          <div className={s.sectionHead}>
            <h2 id="audits-title">Audit log</h2>
            <p>Each audit rebuilds every agent&rsquo;s books from the chain, then acts. The report is published on the fleet topic.</p>
          </div>
          {sortedEpochs.length ? (
            <ol className={s.epochs}>
              {sortedEpochs.map((e, k) => (
                <Epoch key={e.n} e={e} net={net} open={k === 0} live={live} />
              ))}
            </ol>
          ) : (
            <p className={s.empty}>The first audit has not run yet{next ? <> · due in <Countdown to={next} /></> : null}.</p>
          )}
        </section>

        <Feed rows={bodies(feed).slice(-14).reverse()} net={net} topic={fleet.fleetTopic} live={live} />
      </main>
      <SiteFooter fleetTopic={live ? fleet.fleetTopic : null} net={net} />
    </>
  );
}

function sells(a: FleetAgent) {
  const g = a.genome;
  if (g.species === "merchant") {
    return (
      <>
        <span>{g.product}</span> <span className="mono">{usd4(g.priceMicros)}</span>
        <span className={s.unit}> a call</span>
      </>
    );
  }
  return <span className={s.muted}>liquidity, ±{(g.widthBps / 200).toFixed(1)}% range</span>;
}

function Lineage({ agents, seed }: { agents: FleetAgent[]; seed: number | null }) {
  const kids = (p: string | null) => agents.filter((a) => a.parent === p);
  const node = (a: FleetAgent): React.ReactNode => {
    const ch = kids(a.label);
    return (
      <li key={a.label}>
        <div className={s.node}>
          <Link className={`${s.agent} ${a.status === "dead" ? s.struck : ""}`} href={`/agents/${encodeURIComponent(a.label)}`}>
            {a.label}
          </Link>
          <span className={s.muted}>
            {a.species}
            {a.status === "dead" ? " · wound down" : a.equityMicros ? ` · ${usd4(a.equityMicros)}` : ""}
          </span>
        </div>
        {ch.length > 0 && <ul>{ch.map(node)}</ul>}
      </li>
    );
  };
  return (
    <ul className={s.tree}>
      <li>
        <div className={`${s.node} ${s.root}`}>
          <span>Genesis</span>
          <span className={s.muted}>{seed === null ? "the breeder seeds the fleet once" : `the breeder seeds ${usd2(seed)} once`}</span>
        </div>
        <ul>{kids(null).map(node)}</ul>
      </li>
    </ul>
  );
}

function Epoch({ e, net, open, live }: { e: EpochRow; net: string; open: boolean; live: boolean }) {
  const r = e.report;
  const deaths = r.actions.filter((a) => a.kind === "death");
  const births = r.actions.filter((a) => a.kind === "birth");
  return (
    <li className={s.epoch}>
      <div className={s.epochHead}>
        <h3>
          Audit {e.n} <span className={s.muted}>· {when(r.at)}</span>
        </h3>
        <span className={s.epochMeta}>
          {r.alive.length} alive after
          {r.failures?.length ? ` · ${r.failures.length} step${r.failures.length > 1 ? "s" : ""} failed, retried next run` : ""}
          {e.hcsTx && (
            <>
              {" · "}
              <Ext className="link" live={live} href={hashscan.tx(net, e.hcsTx)}>
                HCS record
              </Ext>
            </>
          )}
        </span>
      </div>
      <ul className={s.actions}>
        {deaths.map((a) => (
          <li key={`d${a.label}`}>
            <span className="chip">wound down</span>
            <Link className={`link ${s.struck}`} href={`/agents/${encodeURIComponent(a.label)}`}>
              {a.label}
            </Link>
            <span className={s.muted}>{a.why}</span>
          </li>
        ))}
        {births.map((a) => (
          <li key={`b${a.label}`}>
            <span className="chip chip-accent">born</span>
            <Link className="link" href={`/agents/${encodeURIComponent(a.label)}`}>
              {a.label}
            </Link>
            <span className={s.muted}>{a.why}</span>
          </li>
        ))}
        {!births.length && r.noBirth && (
          <li>
            <span className="chip chip-muted">no birth</span>
            <span className={s.muted}>{shortRefusal(r.noBirth)}</span>
          </li>
        )}
        {!deaths.length && !births.length && !r.noBirth && (
          <li>
            <span className="chip chip-muted">no change</span>
            <span className={s.muted}>every agent paid its way</span>
          </li>
        )}
      </ul>
      {r.standings.length > 0 && (
        <details className={s.details} open={open}>
          <summary>Standings at this audit</summary>
          <div className={s.scroll}>
            <table className={`${s.table} ${s.compact}`}>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col" className={s.r}>
                    Age
                  </th>
                  <th scope="col" className={s.r}>
                    Equity
                  </th>
                  <th scope="col" className={s.r}>
                    This epoch
                  </th>
                  <th scope="col" className={s.r}>
                    Lifetime
                  </th>
                  <th scope="col" className={s.r}>
                    Outside revenue
                  </th>
                  <th scope="col" className={s.r}>
                    Payers
                  </th>
                </tr>
              </thead>
              <tbody>
                {r.standings.map((st) => (
                  <tr key={st.label}>
                    <td>
                      <Link className="link" href={`/agents/${encodeURIComponent(st.label)}`}>
                        {st.label}
                      </Link>
                    </td>
                    <td className={`${s.r} mono`}>{Number(st.ageEpochs).toFixed(1)}</td>
                    <td className={`${s.r} mono`}>{usd4(st.equityMicros)}</td>
                    <td className={`${s.r} mono`}>{usdSigned(st.epoch.operatingProfit)}</td>
                    <td className={`${s.r} mono`}>{usdSigned(st.lifetime.operatingProfit)}</td>
                    <td className={`${s.r} mono`}>{usd4(st.lifetime.revenueExternal)}</td>
                    <td className={`${s.r} mono`}>{st.lifetime.externalPayers?.length ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </li>
  );
}

function Feed({ rows, net, topic, live }: { rows: ReturnType<typeof bodies>; net: string; topic: string; live: boolean }) {
  if (!rows.length) return null;
  return (
    <section className={s.section} aria-labelledby="feed-title">
      <div className={s.sectionHead}>
        <h2 id="feed-title">Fleet topic</h2>
        <p>
          Births, deaths and audit reports as the breeder published them
          {live ? (
            <>
              {" "}
              on{" "}
              <Ext className="link" live={live} href={hashscan.topic(net, topic)}>
                {topic}
              </Ext>
            </>
          ) : null}
          .
        </p>
      </div>
      <ol className={s.feed}>
        {rows.map((f) => (
          <li key={f.seq}>
            <span className="mono">#{f.seq}</span>
            <span className={s.muted}>{when(f.at)}</span>
            <span>{describe(f.body)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function describe(b: ReturnType<typeof bodies>[number]["body"]): string {
  switch (b.t) {
    case "birth": {
      const x = b as Extract<typeof b, { t: "birth" }>;
      return x.parent
        ? `${x.label} born, funded by ${x.parent}${x.seedUsdMicros ? ` with ${usd4(x.seedUsdMicros)}` : ""}`
        : `${x.label} born at genesis${x.seedUsdMicros ? ` with ${usd4(x.seedUsdMicros)}` : ""}`;
    }
    case "death": {
      const x = b as Extract<typeof b, { t: "death" }>;
      return `${x.label} wound down: ${x.cause}`;
    }
    case "epoch": {
      const x = b as Extract<typeof b, { t: "epoch" }>;
      const acts = (x.actions ?? []).map((a) => `${a.label} ${a.kind === "death" ? "wound down" : "born"}`).join(", ");
      return `audit ${x.epoch}: ${acts || "no change"} · ${x.alive.length} alive`;
    }
    case "builder-accounts":
      return "the breeder declares its own accounts, so they never count as customers";
    default:
      return b.t;
  }
}
