import s from "./site.module.css";

/** Shown whenever a page draws sample numbers. Never silent. */
export default function SampleNotice({ reason }: { reason?: string }) {
  return (
    <div className={s.sample} role="note">
      <p className="wrap">
        <b>
          <span className={s.sampleDot} aria-hidden="true" />
          Sample data
        </b>
        <span>{reason ?? "The fleet host is not reachable, so this page shows a simulated run of the real rules. Ids, hashes and amounts are made up."}</span>
      </p>
    </div>
  );
}
