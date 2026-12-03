import Link from "next/link";
import Mark from "./Mark";
import s from "./site.module.css";

export default function SiteNav({ overlay = false, current }: { overlay?: boolean; current?: "fleet" | "verify" }) {
  return (
    <header className={`${s.nav} ${overlay ? s.navOverlay : s.navBar} enter`}>
      <div className={`wrap ${s.navIn}`}>
        <Link href="/" aria-label="Going Concern, home">
          <Mark />
        </Link>
        <nav aria-label="Main" className={s.links}>
          <Link href="/#how">How it works</Link>
          <Link href="/fleet" aria-current={current === "fleet" ? "page" : undefined}>
            The fleet
          </Link>
          <Link href="/verify" aria-current={current === "verify" ? "page" : undefined}>
            Verify
          </Link>
        </nav>
        <Link className="btn btn-ghost btn-small" href="/fleet">
          Open the fleet
        </Link>
      </div>
    </header>
  );
}
