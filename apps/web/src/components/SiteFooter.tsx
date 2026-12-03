import Link from "next/link";
import { ENS_PARENT, ensApp, hashscan } from "@/lib/format";
import Mark from "./Mark";
import s from "./site.module.css";

export const REPO_URL = process.env.NEXT_PUBLIC_REPO_URL || "https://github.com/RaYYeR220/going-concern";

export default function SiteFooter({ fleetTopic, net }: { fleetTopic: string | null; net: string }) {
  return (
    <footer className={s.footer}>
      <div className={`wrap ${s.footIn}`}>
        <div className={s.footBrand}>
          <Mark />
          <p>Seeded once. Never topped up.</p>
        </div>
        <ul className={s.footLinks}>
          <li>
            <Link href="/fleet">The fleet</Link>
          </li>
          <li>
            <Link href="/verify">Verify it yourself</Link>
          </li>
          <li>
            {fleetTopic ? (
              <a href={hashscan.topic(net, fleetTopic)} target="_blank" rel="noreferrer">
                Fleet topic on HashScan <span aria-hidden="true">↗</span>
              </a>
            ) : (
              <span className={s.off}>Fleet topic on HashScan (live fleet only)</span>
            )}
          </li>
          <li>
            <a href={ensApp(ENS_PARENT)} target="_blank" rel="noreferrer">
              {ENS_PARENT} on ENS <span aria-hidden="true">↗</span>
            </a>
          </li>
          <li>
            <a href={REPO_URL} target="_blank" rel="noreferrer">
              Source on GitHub <span aria-hidden="true">↗</span>
            </a>
          </li>
        </ul>
      </div>
    </footer>
  );
}
