import type { Metadata } from "next";
import Link from "next/link";
import CopyCommand from "@/components/CopyCommand";
import Ext from "@/components/Ext";
import SiteFooter from "@/components/SiteFooter";
import SiteNav from "@/components/SiteNav";
import { API_URL, getSnapshot } from "@/lib/api";
import { hashscan, hederaNet } from "@/lib/format";
import s from "./verify.module.css";

export const revalidate = 60;
export const metadata: Metadata = { title: "Verify it yourself" };

const CONTROLS: [string, string][] = [
  ["A real sale booked with an inflated amount", "mismatch: the chain moved less"],
  ["A sale whose payment went to someone else", "mismatch: not paid to the agent"],
  ["A sale that points at a transaction that doesn't exist", "missing"],
  ["A Base cost that somebody else paid", "mismatch: no transfer from the agent"],
  ["An airdropped junk token claimed as $1,000 of revenue", "mismatch: only USDC or HBAR count"],
  ["The same sale booked twice, the second time inflated", "mismatch: booked twice"],
];

export default async function VerifyPage() {
  const r = await getSnapshot({ allowSample: false });
  const live = r.ok && r.snap.source === "live";
  const topic = live ? r.snap.fleet.fleetTopic : null;
  const net = live ? hederaNet(r.snap.fleet.network) : "mainnet";

  return (
    <>
      <SiteNav current="verify" />
      <main id="main" className={`wrap ${s.main}`}>
        <header className={s.head}>
          <h1 className={s.h1}>Verify it yourself</h1>
          <p className={s.lede}>
            Every number in this app can be rebuilt from public data: the fleet&rsquo;s topic, each agent&rsquo;s topic, the Hedera mirror node and Base. You
            need Node 22 and the repository. Nothing from our servers, nothing on our word.
          </p>
        </header>

        <section className={s.block} aria-labelledby="run-title">
          <h2 id="run-title">Run the verifier</h2>
          <div>
            <CopyCommand lines={["pnpm install", `npx tsx apps/verifier/src/main.ts --network ${net} --fleet-topic ${topic ?? "<fleet topic>"}`]} />
            <p className={s.small}>
              {topic ? (
                <>
                  The fleet topic is{" "}
                  <Ext className="link mono" live href={hashscan.topic(net, topic)}>
                    {topic}
                  </Ext>
                  .
                </>
              ) : (
                <>The fleet topic appears here once the fleet host is reachable; it is also printed on the fleet page.</>
              )}{" "}
              It exits non-zero on any claim that fails or any top-up it finds.
            </p>
          </div>
        </section>

        <section className={s.block} aria-labelledby="what-title">
          <h2 id="what-title">What it proves</h2>
          <ol className={s.steps}>
            <li>
              <b>Who is in the fleet.</b> It reads the fleet&rsquo;s public topic: every birth, death and audit report, and the payer accounts the breeder
              declared as its own, so they can never pass as customers.
            </li>
            <li>
              <b>That every sale and cost happened.</b> It rebuilds each agent&rsquo;s books from its own topic and checks each sale against the Hedera
              mirror node and each cost against Base: the amount the chain moved, who sent it, and that it was USDC or HBAR.
            </li>
            <li>
              <b>What the network charged.</b> It sums every fee each account paid, straight from the mirror node. Agents never report their own fees.
            </li>
            <li>
              <b>That nobody topped the fleet up.</b> It lists any money that entered a fleet account after genesis and is neither a verified sale nor a
              transfer between fleet accounts.
            </li>
          </ol>
        </section>

        <section className={s.block} aria-labelledby="neg-title">
          <h2 id="neg-title">Negative controls</h2>
          <div>
            <p className={s.text}>The audit package ships forged books that must fail. If any of these ever verifies, the test suite breaks.</p>
            <ul className={s.controls}>
              {CONTROLS.map(([what, verdict]) => (
                <li key={what}>
                  <span>{what}</span>
                  <span className={s.verdict}>
                    <span aria-hidden="true">✗</span> {verdict}
                  </span>
                </li>
              ))}
            </ul>
            <CopyCommand label="Negative controls command" lines={["pnpm --filter @going-concern/audit test"]} />
          </div>
        </section>

        <section className={s.block} aria-labelledby="web-title">
          <h2 id="web-title">In this app</h2>
          <div>
            <p className={s.text}>
              Each agent&rsquo;s page shows the same audit, entry by entry, with its verdict and a link to the transaction it rests on.
              {live && API_URL ? (
                <>
                  {" "}
                  The raw result is public too: <span className="mono">{`${API_URL}/api/agents/<label>/audit`}</span>.
                </>
              ) : null}
            </p>
            <p className={s.text}>
              What no audit can tell: whether an outside account that pays is a stranger or a friend of the builder. The verifier can only exclude accounts
              the breeder declared or that belong to the fleet, which is why it reports how many distinct accounts paid.
            </p>
            <p className={s.text}>
              <Link className="link" href="/fleet">
                Open the fleet →
              </Link>
            </p>
          </div>
        </section>
      </main>
      <SiteFooter fleetTopic={topic} net={net} />
    </>
  );
}
