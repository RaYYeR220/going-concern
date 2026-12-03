"use client";

import { useEffect, useState } from "react";
import { countdown } from "@/lib/format";

/** time left until an ISO moment, ticking each second */
export default function Countdown({ to, className }: { to: string; className?: string }) {
  const target = Date.parse(to);
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setLeft(target - Date.now());
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [target]);
  return (
    <time className={className} dateTime={to} suppressHydrationWarning>
      {left === null ? "--:--:--" : countdown(left)}
    </time>
  );
}
