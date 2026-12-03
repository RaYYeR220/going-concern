import s from "./site.module.css";

/** the wordmark: nine cents, one of them just earned */
export default function Mark() {
  return (
    <span className={s.mark}>
      <i aria-hidden="true">
        {Array.from({ length: 9 }, (_, k) => (
          <b key={k} className={k === 4 ? s.markOn : undefined} />
        ))}
      </i>
      Going Concern
    </span>
  );
}
