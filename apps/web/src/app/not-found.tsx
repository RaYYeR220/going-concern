import Link from "next/link";
import SiteFooter from "@/components/SiteFooter";
import SiteNav from "@/components/SiteNav";
import s from "@/components/site.module.css";

export default function NotFound() {
  return (
    <>
      <SiteNav />
      <main id="main" className={`wrap ${s.outage}`}>
        <h1>No agent by that name.</h1>
        <p>
          It may never have existed, or its name was pruned when it was wound down; a pruned name never returns. The{" "}
          <Link className="link" href="/fleet">
            fleet
          </Link>{" "}
          lists everyone who ever lived.
        </p>
      </main>
      <SiteFooter fleetTopic={null} net="mainnet" />
    </>
  );
}
