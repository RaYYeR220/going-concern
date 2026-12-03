import { FLOOR_MICROS, usd4 } from "@/lib/format";
import s from "./meter.module.css";

/** equity on a linear rail, with the $0.25 insolvency floor marked */
export default function EquityMeter({ equity, max, reserveRatio }: { equity: number | null; max: number; reserveRatio?: number }) {
  if (equity === null) return <span className={s.none}>not measured yet</span>;
  const span = Math.max(max, FLOOR_MICROS * 4);
  const pct = (v: number) => `${Math.max(0, Math.min(100, (v / span) * 100))}%`;
  const below = equity < FLOOR_MICROS;
  return (
    <span className={s.meter} title={`Equity ${usd4(equity)} · insolvency floor ${usd4(FLOOR_MICROS)}`}>
      <span className={s.rail} aria-hidden="true">
        <span className={`${s.fill} ${below ? s.below : ""}`} style={{ width: pct(equity) }} />
        {reserveRatio !== undefined && <span className={s.reserve} style={{ left: pct(equity * reserveRatio) }} />}
        <span className={s.floor} style={{ left: pct(FLOOR_MICROS) }} />
      </span>
      <span className={`${s.value} mono`}>{usd4(equity)}</span>
      <span className="sr-only">{below ? "below" : "above"} the $0.2500 insolvency floor</span>
    </span>
  );
}
