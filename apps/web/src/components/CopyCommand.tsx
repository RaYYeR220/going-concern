"use client";

import { useState } from "react";
import s from "./command.module.css";

export default function CopyCommand({ lines, label = "Verifier command" }: { lines: string[]; label?: string }) {
  const [done, setDone] = useState(false);
  const text = lines.join("\n");
  return (
    <div className={s.box}>
      <pre className={s.pre} aria-label={label}>
        {lines.map((l, k) => (
          <code key={k}>
            <span className={s.prompt} aria-hidden="true">
              $
            </span>
            {l}
          </code>
        ))}
      </pre>
      <button
        type="button"
        className={s.copy}
        onClick={() => {
          navigator.clipboard?.writeText(text).then(
            () => {
              setDone(true);
              setTimeout(() => setDone(false), 1600);
            },
            () => undefined,
          );
        }}
      >
        {done ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
