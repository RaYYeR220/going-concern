"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, type ReactNode } from "react";
import type { HeroModel } from "@/lib/hero";
import { CentsEngine } from "./engine";
import s from "./hero.module.css";

export default function CentsField({ model, badge, children }: { model: HeroModel; badge?: string | null; children: ReactNode }) {
  const hero = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const caption = useRef<HTMLParagraphElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const router = useRouter();

  useEffect(() => {
    if (!hero.current || !canvas.current || !overlay.current || !caption.current || !text.current) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let engine: CentsEngine | null = null;
    try {
      engine = new CentsEngine({
        model,
        reduced,
        hero: hero.current,
        canvas: canvas.current,
        overlay: overlay.current,
        caption: caption.current,
        text: text.current,
        navigate: (href) => router.push(href),
      });
    } catch {
      return;
    }
    let alive = true;
    document.fonts?.ready.then(() => alive && engine?.relayout());
    return () => {
      alive = false;
      engine?.destroy();
    };
  }, [model, router]);

  const agents = model.clusters.filter((c) => c.kind !== "pool").length;
  return (
    <section ref={hero} className={s.hero} aria-labelledby="hero-title">
      <canvas
        ref={canvas}
        className={s.canvas}
        role="img"
        aria-label={`Every tenth of a cent the fleet holds, drawn as one dot, clustered per agent (${agents} agents in this replay). Sales arrive from outside, costs drain out to Base, and each audit winds agents down into their heir or funds a child.`}
      />
      <div ref={text} className={s.copy}>
        {children}
      </div>
      <div ref={overlay} className={s.overlay} />
      <div className={s.bar}>
        <p ref={caption} className={s.caption} aria-live="off">
          <strong>{model.source === "sample" ? "Sample run" : "Replay"}</strong>
        </p>
        <div className={s.right}>
          {badge && (
            <p className={s.badge} title={badge}>
              <span aria-hidden="true" />
              Sample data
              <span className="sr-only">: {badge}</span>
            </p>
          )}
          <ul className={s.legend} aria-label="Legend">
          <li>
            <i className={s.kHeld} aria-hidden="true" />
            $0.001 held
          </li>
          <li>
            <i className={s.kIn} aria-hidden="true" />
            sale in
          </li>
          <li>
            <i className={s.kOut} aria-hidden="true" />
            cost out to Base
          </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
