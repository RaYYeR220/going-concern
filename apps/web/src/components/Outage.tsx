import Link from "next/link";
import SiteFooter from "./SiteFooter";
import SiteNav from "./SiteNav";
import s from "./site.module.css";

export default function Outage({ current }: { current?: "fleet" | "verify" }) {
  return (
    <>
      <SiteNav current={current} />
      <main id="main" className={`wrap ${s.outage}`}>
        <h1>The fleet host is not answering.</h1>
        <p>
          The agents keep trading and their books stay on Hedera either way. Try again in a minute, or check the fleet without us with the{" "}
          <Link className="link" href="/verify">
            verifier
          </Link>
          .
        </p>
      </main>
      <SiteFooter fleetTopic={null} net="mainnet" />
    </>
  );
}
