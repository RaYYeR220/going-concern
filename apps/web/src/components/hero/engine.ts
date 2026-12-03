/**
 * The Cents field: every $0.001 an agent holds is one dot.
 * Sales fly in from outside the frame, costs drain out through the floor (to Base),
 * and each audit winds agents down into their heir and lets a parent fund a child.
 *
 * Dots are drawn on the device-pixel grid (integer positions, integer sizes), so they
 * stay sharp on every screen. Held dots never jitter: only money that moves, moves.
 */
import type { HeroCluster, HeroEvent, HeroModel, HeroWindow } from "@/lib/hero";

const GA = Math.PI * (3 - Math.sqrt(5));
const MAX = 60_000;
const MICROS_PER_DOT = 1000;
const POOL = "__pool";

const COLORS = {
  ink: "rgba(26, 25, 21, 0.78)",
  inkDim: "rgba(26, 25, 21, 0.22)",
  inkHi: "#1a1915",
  pool: "rgba(26, 25, 21, 0.34)",
  accent: "#23885a",
  accentMid: "rgba(35, 136, 90, 0.55)",
  demo: "rgba(35, 136, 90, 0.38)",
  cost: "#a19d92",
  fade: "rgba(26, 25, 21, 0.3)",
  ring: "26, 25, 21",
  ringAccent: "35, 136, 90",
};

// easing
const EZ_OUT = 0; // arrivals: quick start, long gentle landing
const EZ_IN = 1; // drains: slow start, accelerating away
const EZ_INOUT = 2; // transfers between agents
const ease = (k: number, u: number) => {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  if (k === EZ_OUT) return 1 - Math.pow(1 - u, 4);
  if (k === EZ_IN) return u * u * u;
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
};

// dot states
const FREE = 0, HELD = 1, MOVE = 2, LEAVE = 3, FADE_OUT = 4, PULSE = 5, FADE_IN = 6;
// dot kinds
const K_HELD = 0, K_SALE = 1, K_DEMO = 2, K_TRANSFER = 3;

interface Cl {
  id: number;
  spec: HeroCluster;
  label: string;
  kind: "merchant" | "maker" | "pool" | "ghost";
  members: number[];
  cx: number;
  cy: number;
  /** radius reserved by the layout (its largest size in the replay) */
  slotR: number;
  present: boolean;
  alive: boolean;
  equity: number;
  ringAt: number;
  ringR: number;
  scanAt: number;
  /** phase of the cloud's wobble */
  ph: number;
  resIn: number;
  resOut: number;
  hit: HTMLAnchorElement | null;
}

interface Step {
  at: number;
  run: () => void;
}

export interface EngineDom {
  hero: HTMLElement;
  canvas: HTMLCanvasElement;
  overlay: HTMLElement;
  caption: HTMLElement;
  text: HTMLElement;
}

export interface EngineOptions extends EngineDom {
  model: HeroModel;
  reduced: boolean;
  navigate: (href: string) => void;
}

export class CentsEngine {
  private o: EngineOptions;
  private m: HeroModel;
  private ctx: CanvasRenderingContext2D;

  // dot store
  private X = new Float32Array(MAX);
  private Y = new Float32Array(MAX);
  private SX = new Float32Array(MAX);
  private SY = new Float32Array(MAX);
  private TX = new Float32Array(MAX);
  private TY = new Float32Array(MAX);
  private PX = new Float32Array(MAX);
  private PY = new Float32Array(MAX);
  private T0 = new Float64Array(MAX);
  private TD = new Float64Array(MAX);
  private FR = new Float64Array(MAX);
  private JA = new Float32Array(MAX);
  private JR = new Float32Array(MAX);
  private ST = new Uint8Array(MAX);
  private KD = new Uint8Array(MAX);
  private EZ = new Uint8Array(MAX);
  private CL = new Int16Array(MAX);
  private IX = new Int32Array(MAX);
  private free: number[] = [];
  private hi = 0;

  // geometry
  private W = 0;
  private H = 0;
  private dpr = 1;
  private S = 2;
  private dotPx = 2;
  private mobile = false;
  private ex = { l: 0, r: 0, t: 0, b: 0 };
  private top = 0;
  private floor = 0;

  // replay
  private clusters: Cl[] = [];
  private by = new Map<string, Cl>();
  private steps: Step[] = [];
  private loopLen = 0;
  private simT = 0;
  private next = 0;
  private now = 0;
  private last = 0;
  private fade = 1;
  private fadeDir = 0;
  private raf = 0;
  private visible = true;
  private instant = false;
  private hover: Cl | null = null;
  private ghost: { x: number; y: number; r: number; from: number; until: number } | null = null;
  private win = { label: "", sales: 0, inM: 0, outM: 0, demo: 0 };

  // overlay elements
  private tagHover: HTMLDivElement;
  private tagEvent: HTMLDivElement;
  private tagEventFor: Cl | null = null;
  private tagEventUntil = 0;
  private saleTag: HTMLDivElement;
  private sale: { i: number; until: number } | null = null;

  private ro: ResizeObserver | null = null;
  private io: IntersectionObserver | null = null;
  private onVis = () => this.setVisible(!document.hidden);

  constructor(o: EngineOptions) {
    this.o = o;
    this.m = o.model;
    const ctx = o.canvas.getContext("2d", { alpha: true });
    if (!ctx) throw new Error("canvas unavailable");
    this.ctx = ctx;
    for (let i = MAX - 1; i >= 0; i--) this.free.push(i);

    const mk = (cls: string) => {
      const d = document.createElement("div");
      d.className = cls;
      d.setAttribute("aria-hidden", "true");
      o.overlay.appendChild(d);
      return d;
    };
    this.tagHover = mk("cf-tag");
    this.tagEvent = mk("cf-tag cf-tag-event");
    this.saleTag = mk("cf-sale");

    // clusters: every agent that appears in the replay, plus the recycled pool and the empty slots of refused births
    for (const spec of this.m.clusters) this.addCluster(spec, spec.kind);
    for (const w of this.m.windows) {
      const nb = w.audit?.noBirth;
      if (nb && !this.by.has(`__ghost:${nb.who}`)) {
        this.addCluster({ label: `__ghost:${nb.who}`, kind: "merchant", generation: 1, parent: nb.who, startMicros: null, maxMicros: 900_000 }, "ghost");
      }
    }
    this.buildSchedule();
    this.layout();
    this.reset(true);

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(o.hero);
    this.io = new IntersectionObserver((es) => es.forEach((e) => this.setVisible(e.isIntersecting && !document.hidden)), { threshold: 0.02 });
    this.io.observe(o.hero);
    document.addEventListener("visibilitychange", this.onVis);

    if (o.reduced) {
      this.runAllInstantly();
    } else {
      this.last = performance.now();
      this.raf = requestAnimationFrame(this.frame);
    }
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.ro?.disconnect();
    this.io?.disconnect();
    document.removeEventListener("visibilitychange", this.onVis);
    this.o.overlay.replaceChildren();
  }

  // ---------------------------------------------------------------- clusters

  private addCluster(spec: HeroCluster, kind: Cl["kind"]) {
    const c: Cl = {
      id: this.clusters.length,
      spec,
      label: spec.label,
      kind,
      members: [],
      cx: 0,
      cy: 0,
      slotR: 0,
      present: false,
      alive: true,
      equity: 0,
      ringAt: -1,
      ringR: 0,
      scanAt: -1,
      ph: (hash(spec.label) % 628) / 100,
      resIn: 0,
      resOut: 0,
      hit: null,
    };
    this.clusters.push(c);
    this.by.set(spec.label, c);
  }

  private radius(c: Cl, n = c.members.length) {
    if (c.kind === "pool") return this.S * Math.sqrt(Math.max(n, 1) + 0.5) + this.S * 1.2;
    return this.S * Math.sqrt(Math.max(n, 1) + 0.5) + this.S * 1.2;
  }

  /** a sunflower spiral, loosened: a slow wobble per cloud and a few strays, so the rim reads as a cloud, not a disc */
  private target(c: Cl, k: number, i: number) {
    const S = this.S;
    const a = k * GA;
    const wob = 1 + 0.07 * Math.sin(2 * a + c.ph) + 0.045 * Math.sin(3 * a + c.ph * 1.7);
    const r = S * Math.sqrt(k + 0.5) * wob + this.JR[i]! * S;
    const j = S * 0.55;
    this.TX[i] = c.cx + Math.cos(a) * r + Math.cos(this.JA[i]!) * j;
    this.TY[i] = c.cy + Math.sin(a) * r * 0.96 + Math.sin(this.JA[i]!) * j;
  }

  private alloc(): number {
    const i = this.free.pop();
    if (i === undefined) return -1;
    if (i >= this.hi) this.hi = i + 1;
    this.JA[i] = Math.random() * Math.PI * 2;
    // mostly tight, a few strays that soften the rim
    const g = (Math.random() + Math.random() + Math.random() - 1.5) * 0.9;
    this.JR[i] = Math.random() < 0.07 ? g * 4.2 : g;
    this.FR[i] = 0;
    this.KD[i] = K_HELD;
    this.EZ[i] = EZ_INOUT;
    return i;
  }

  private release(i: number) {
    this.ST[i] = FREE;
    this.free.push(i);
  }

  private join(c: Cl, i: number) {
    this.CL[i] = c.id;
    this.IX[i] = c.members.length;
    c.members.push(i);
    this.target(c, this.IX[i]!, i);
  }

  private tween(i: number, ms: number, delay = 0) {
    this.SX[i] = this.X[i]!;
    this.SY[i] = this.Y[i]!;
    this.T0[i] = this.now + delay;
    this.TD[i] = Math.max(1, ms);
    if (this.instant) this.settle(i);
  }

  /** finish a dot's motion right away (reduced motion, resets) */
  private settle(i: number) {
    const s = this.ST[i];
    if (s === LEAVE || s === FADE_OUT) return this.release(i);
    this.X[i] = this.TX[i]!;
    this.Y[i] = this.TY[i]!;
    this.ST[i] = HELD;
    this.FR[i] = 0;
    this.KD[i] = K_HELD;
  }

  /** take n dots off a cluster's rim; the hole is filled by its outermost dot */
  private takeSome(c: Cl, n: number): number[] {
    const out: number[] = [];
    for (let q = 0; q < n && c.members.length; q++) {
      const len = c.members.length;
      const lo = Math.floor(len * 0.72);
      let j = len - 1;
      for (let t = 0; t < 4; t++) {
        const cand = lo + Math.floor(Math.random() * (len - lo));
        const d = c.members[cand]!;
        if (this.ST[d] === HELD && this.FR[d]! < this.now) {
          j = cand;
          break;
        }
      }
      const i = c.members[j]!;
      const lastI = c.members.pop()!;
      if (lastI !== i) {
        c.members[j] = lastI;
        this.IX[lastI] = j;
        this.target(c, j, lastI);
        if (this.ST[lastI] === HELD) {
          this.ST[lastI] = MOVE;
          this.EZ[lastI] = EZ_INOUT;
          this.tween(lastI, 700);
        } else if (this.ST[lastI] === MOVE) {
          this.tween(lastI, Math.max(400, this.T0[lastI]! + this.TD[lastI]! - this.now));
        }
      }
      out.push(i);
    }
    return out;
  }

  /** take everything, rim first */
  private takeAll(c: Cl): number[] {
    const out = c.members.slice().reverse();
    c.members.length = 0;
    return out;
  }

  // ------------------------------------------------------------------ layout

  /** re-measure after the copy changes size (fonts loading) */
  relayout() {
    this.resize(true);
  }

  private resize(force = false) {
    const r = this.o.hero.getBoundingClientRect();
    if (!force && Math.abs(r.width - this.W) < 1 && Math.abs(r.height - this.H) < 1) return;
    this.layout();
    for (const c of this.clusters) c.members.forEach((i, k) => {
      this.target(c, k, i);
      if (this.ST[i] === HELD) {
        this.X[i] = this.TX[i]!;
        this.Y[i] = this.TY[i]!;
      }
    });
    this.placeHits();
    if (this.o.reduced) this.draw();
  }

  private layout() {
    const hr = this.o.hero.getBoundingClientRect();
    const tr = this.o.text.getBoundingClientRect();
    this.W = Math.max(320, hr.width);
    this.H = Math.max(320, hr.height);
    this.dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    this.o.canvas.width = Math.round(this.W * this.dpr);
    this.o.canvas.height = Math.round(this.H * this.dpr);
    this.mobile = this.W < 760;

    const tl = tr.left - hr.left, trr = tr.right - hr.left, tb = tr.bottom - hr.top;
    const gap = this.mobile ? 18 : 36;
    this.ex = this.mobile ? { l: -1, r: this.W + 1, t: -1, b: tb + gap * 0.5 } : { l: tl - gap, r: trr + gap, t: -1, b: tb + gap };
    this.top = this.mobile ? tb + 20 : 84;
    this.floor = this.H - (this.mobile ? 104 : 60);

    const placeable = this.clusters;
    const dots = placeable.reduce((s, c) => s + Math.max(60, c.spec.maxMicros / MICROS_PER_DOT), 0);
    const side = this.mobile ? 16 : 32;
    const area = Math.max(1, (this.W - side * 2) * (this.floor - this.top) - (this.mobile ? 0 : (this.ex.r - this.ex.l) * Math.max(0, this.ex.b - this.top)));
    let S = Math.sqrt((0.36 * area) / (Math.PI * Math.max(1, dots)));
    S = Math.min(this.mobile ? 1.7 : 2.6, Math.max(this.mobile ? 0.85 : 1.25, S));
    for (let k = 0; k < 12; k++) {
      if (this.pack(S, side)) break;
      S *= 0.92;
      if (k === 11) this.pack(S, side, true);
    }
    this.S = S;
    const css = S * 0.7;
    this.dotPx = Math.max(this.dpr < 1.5 ? (S >= 1.4 ? 2 : 1) : 2, Math.round(css * this.dpr));
  }

  /** greedy circle packing around the copy; children land next to their parents */
  private pack(S: number, side: number, force = false): boolean {
    const g = Math.max(6, Math.round(Math.min(this.W, this.H) / 110));
    const placed: Cl[] = [];
    const mass: [number, number] = [0, 0];
    const roots = this.clusters.filter((c) => !c.spec.parent || !this.by.has(c.spec.parent));
    const kids = this.clusters.filter((c) => !roots.includes(c));
    roots.sort((a, b) => (a.kind === "pool" ? 1 : 0) - (b.kind === "pool" ? 1 : 0) || b.spec.maxMicros - a.spec.maxMicros);
    const order = [...roots, ...kids];
    const pad = this.mobile ? 12 : 26;
    const { l, r: er, t, b } = this.ex;
    for (const c of order) {
      const R = S * Math.sqrt(Math.max(60, c.spec.maxMicros / MICROS_PER_DOT) + 0.5) + S * 2.4;
      const parent = c.spec.parent ? this.by.get(c.spec.parent) : undefined;
      let best: { x: number; y: number; s: number } | null = null;
      for (let y = this.top + R; y <= this.floor - R; y += g) {
        for (let x = side + R; x <= this.W - side - R; x += g) {
          // keep clear of the copy (and of the column above it, so drains never cross it)
          const nx = Math.max(l, Math.min(x, er)), ny = Math.max(t, Math.min(y, b));
          if ((x - nx) ** 2 + (y - ny) ** 2 < (R + 4) ** 2) continue;
          let clear = Infinity;
          for (const p of placed) clear = Math.min(clear, Math.hypot(x - p.cx, y - p.cy) - R - p.slotR);
          if (clear < pad) continue;
          const edge = Math.min(x - side - R, this.W - side - R - x, y - this.top - R, this.floor - R - y);
          let s: number;
          if (parent && placed.includes(parent)) s = -Math.hypot(x - parent.cx, y - parent.cy) + 0.15 * Math.min(clear, 80);
          else if (c.kind === "pool") s = 0.6 * y + Math.min(clear, 120);
          else s = Math.min(clear, 170) + 0.25 * Math.min(edge, 90) - 0.2 * Math.hypot(x - this.W / 2, (y - this.H / 2) * 1.4) - 0.004 * (x < this.W / 2 ? mass[0] : mass[1]);
          if (!best || s > best.s) best = { x, y, s };
        }
      }
      if (!best) {
        if (!force) return false;
        best = { x: this.mobile ? this.W / 2 : side + R, y: Math.min(this.floor - R, this.top + R), s: 0 };
      }
      c.cx = best.x;
      c.cy = best.y;
      c.slotR = R;
      placed.push(c);
      if (c.kind !== "ghost") {
        if (c.cx < this.W / 2) mass[0] += R * R;
        else mass[1] += R * R;
      }
    }
    return true;
  }

  // ---------------------------------------------------------------- schedule

  private buildSchedule() {
    const steps: Step[] = [];
    let t = 0;
    steps.push({ at: 0, run: () => this.intro() });
    t += this.m.intro.kind === "genesis" ? 2600 : 1800;
    for (const w of this.m.windows) {
      const dur = Math.max(7000, Math.min(11_000, w.events.length * 150));
      const t0 = t;
      steps.push({ at: t0, run: () => this.openWindow(w) });
      for (const e of w.events) steps.push({ at: t0 + 300 + e.f * (dur - 600), run: () => this.onEvent(e) });
      t += dur;
      if (w.audit) {
        const a = w.audit;
        steps.push({ at: t, run: () => this.auditStart(w) });
        let k = t + 1700;
        for (const d of a.deaths) {
          steps.push({ at: k, run: () => this.death(d.label, d.heir, d.cause, a.epoch) });
          k += 3400;
        }
        for (const b of a.births) {
          steps.push({ at: k, run: () => this.birth(b.label, b.parent, b.seed, a.epoch) });
          k += 3200;
        }
        if (a.noBirth) {
          const nb = a.noBirth;
          steps.push({ at: k, run: () => this.refused(nb.who, nb.text, a.epoch) });
          k += 3800;
        }
        if (!a.deaths.length && !a.births.length && !a.noBirth) {
          steps.push({ at: k, run: () => this.caption(`Audit ${a.epoch}`, "everyone pays their way; nothing changes") });
          k += 2200;
        }
        t = k + 400;
      } else if (w.end) {
        const end = w.end;
        steps.push({ at: t, run: () => this.settleTo(end) });
        t += 1800;
      }
    }
    this.steps = steps.sort((a, b) => a.at - b.at);
    this.loopLen = t + 2800;
  }

  private reset(first: boolean) {
    for (let i = 0; i < this.hi; i++) if (this.ST[i]) this.release(i);
    this.free.sort((a, b) => b - a);
    this.hi = 0;
    for (const c of this.clusters) {
      c.members.length = 0;
      c.present = c.spec.startMicros !== null && c.kind !== "ghost";
      c.alive = true;
      c.equity = c.spec.startMicros ?? 0;
      c.ringAt = -1;
      c.scanAt = -1;
      c.resIn = 0;
      c.resOut = 0;
    }
    this.ghost = null;
    this.sale = null;
    this.hover = null;
    this.tagEventFor = null;
    this.tagEvent.classList.remove("on");
    this.tagHover.classList.remove("on");
    this.saleTag.classList.remove("on");
    this.simT = 0;
    this.next = 0;
    if (!first) this.placeHits();
  }

  private runAllInstantly() {
    this.instant = true;
    this.now = performance.now();
    for (const s of this.steps) s.run();
    for (let i = 0; i < this.hi; i++) if (this.ST[i]) this.settle(i);
    for (const c of this.clusters) c.ringAt = -1;
    this.ghost = null;
    this.tagEvent.classList.remove("on");
    this.saleTag.classList.remove("on");
    this.finalCaption();
    this.placeHits();
    this.draw();
  }

  // ------------------------------------------------------------------ beats

  private intro() {
    const genesis = this.m.intro.kind === "genesis";
    for (const c of this.clusters) {
      if (!c.present) continue;
      const n = Math.round(c.equity / MICROS_PER_DOT);
      const r0 = this.radius(c, n);
      for (let k = 0; k < n; k++) {
        const i = this.alloc();
        if (i < 0) break;
        this.join(c, i);
        if (genesis) {
          const a = Math.random() * Math.PI * 2, d = r0 * (1.4 + Math.random() * 1.1);
          this.X[i] = c.cx + Math.cos(a) * d;
          this.Y[i] = c.cy + Math.sin(a) * d;
          this.ST[i] = MOVE;
          this.EZ[i] = EZ_OUT;
          this.tween(i, 1500 + Math.random() * 500, Math.random() * 450);
        } else {
          this.X[i] = this.TX[i]!;
          this.Y[i] = this.TY[i]!;
          this.ST[i] = FADE_IN;
          this.tween(i, 900, Math.random() * 300);
        }
      }
    }
    this.placeHits();
    const n = this.clusters.filter((c) => c.present).length;
    if (genesis) this.caption(`Genesis · ${clock(this.m.intro.at)} UTC`, `${n} agents seeded once with ${usd2(this.m.intro.totalMicros)}`);
    else this.caption(`${clock(this.m.intro.at)} UTC`, `${n} agents holding ${usd4(this.m.intro.totalMicros)}`);
  }

  private openWindow(w: HeroWindow) {
    const range = `${clock(w.since)}–${clock(w.until)} UTC`;
    this.win = { label: w.epoch ? `Epoch ${w.epoch} · ${range}` : `Since ${clock(w.since)} UTC`, sales: 0, inM: 0, outM: 0, demo: 0 };
    this.windowCaption();
  }

  private windowCaption() {
    const w = this.win;
    const parts = [`${w.sales} ${w.sales === 1 ? "sale" : "sales"} +${usd4(w.inM)}`, `costs −${usd4(w.outM)}`];
    if (w.demo) parts.push(`${w.demo} demo, not counted`);
    this.caption(w.label, parts.join(" · "));
  }

  private onEvent(e: HeroEvent) {
    const c = this.by.get(e.agent);
    if (!c || !c.present || !c.alive) return;
    if (e.dir === "in") {
      c.equity += e.micros;
      c.resIn += e.micros / MICROS_PER_DOT;
      const n = Math.floor(c.resIn);
      c.resIn -= n;
      if (e.demo) this.win.demo++;
      else {
        this.win.sales++;
        this.win.inM += e.micros;
      }
      this.windowCaption();
      if (n <= 0) return;
      const p = this.entry(c, e.payer);
      let first = -1;
      for (let k = 0; k < n; k++) {
        const i = this.alloc();
        if (i < 0) break;
        if (first < 0) first = i;
        this.join(c, i);
        this.X[i] = p.x + (Math.random() - 0.5) * 6;
        this.Y[i] = p.y + (Math.random() - 0.5) * 6;
        this.ST[i] = MOVE;
        this.KD[i] = e.demo ? K_DEMO : K_SALE;
        this.EZ[i] = EZ_OUT;
        const dur = 1500 + Math.random() * 250;
        this.tween(i, dur, k * 60);
        this.FR[i] = this.now + k * 60 + dur + 2600;
      }
      if (first >= 0 && !this.instant && (!this.sale || this.now > this.sale.until)) {
        this.sale = { i: first, until: this.now + 1900 };
        this.saleTag.textContent = e.demo ? `+${usd4(e.micros)} demo` : `+${usd4(e.micros)} · ${shortAcct(e.payer)}`;
        this.saleTag.classList.toggle("demo", e.demo);
        this.saleTag.classList.add("on");
      }
    } else {
      c.equity -= e.micros;
      this.win.outM += e.micros;
      this.windowCaption();
      c.resOut += e.micros / MICROS_PER_DOT;
      const n = Math.floor(c.resOut);
      c.resOut -= n;
      const out = c.cx < this.W / 2 ? -1 : 1;
      for (const i of this.takeSome(c, n)) {
        this.ST[i] = LEAVE;
        this.KD[i] = K_HELD;
        this.EZ[i] = EZ_IN;
        this.TX[i] = this.X[i]! + out * (8 + Math.random() * 26);
        this.TY[i] = this.H + 6;
        this.tween(i, 1500 + Math.random() * 500, Math.random() * 140);
      }
    }
  }

  /** where a sale enters: the frame edge nearest its agent, never across the copy */
  private entry(c: Cl, payer: string) {
    const h = hash(payer);
    const off = ((h % 1000) / 1000 - 0.5) * Math.min(160, this.radius(c) * 2.2);
    if (this.mobile) {
      const left = c.cx < this.W / 2;
      return { x: left ? -6 : this.W + 6, y: Math.max(this.top, Math.min(this.floor, c.cy + off)) };
    }
    if (c.cy < this.H * 0.5) {
      const left = c.cx < this.W / 2;
      const lo = left ? 12 : this.ex.r + 8, hi = left ? this.ex.l - 8 : this.W - 12;
      return { x: Math.max(lo, Math.min(hi, c.cx + off)), y: -6 };
    }
    const left = c.cx < this.W / 2;
    return { x: left ? -6 : this.W + 6, y: Math.max(this.top, Math.min(this.floor, c.cy + off)) };
  }

  private auditStart(w: HeroWindow) {
    const a = w.audit!;
    this.caption(`Audit ${a.epoch} · ${clock(a.at)} UTC`, "every agent's books, rebuilt from the chain");
    let k = 0;
    for (const c of this.clusters) {
      if (!c.present || !c.alive || c.kind === "pool" || c.kind === "ghost") continue;
      c.scanAt = this.now + k * 140;
      k++;
      const eq = a.standings[c.label];
      if (eq !== undefined) this.reconcile(c, eq);
    }
  }

  /** the audit's equity includes what the replay does not draw (fees, LP value): settle on it quietly */
  private reconcile(c: Cl, eq: number) {
    c.equity = eq;
    const want = Math.max(0, Math.round(eq / MICROS_PER_DOT));
    const diff = want - c.members.length;
    if (diff > 0) {
      for (let k = 0; k < diff; k++) {
        const i = this.alloc();
        if (i < 0) break;
        this.join(c, i);
        this.X[i] = this.TX[i]!;
        this.Y[i] = this.TY[i]!;
        this.ST[i] = FADE_IN;
        this.tween(i, 1000, Math.random() * 400);
      }
    } else if (diff < 0) {
      for (const i of this.takeSome(c, -diff)) {
        this.ST[i] = FADE_OUT;
        this.tween(i, 1000, Math.random() * 400);
      }
    }
  }

  private settleTo(end: Record<string, number>) {
    for (const c of this.clusters) if (c.present && c.alive && end[c.label] !== undefined) this.reconcile(c, end[c.label]!);
    const when = this.m.nextAuditAt ? `next audit ${clock(this.m.nextAuditAt)} UTC` : "the next audit decides";
    this.caption(this.win.label, `${this.win.sales} sales +${usd4(this.win.inM)} · ${when}`);
  }

  private transfer(from: Cl, to: Cl, ids: number[], spread: number, travel: number) {
    ids.forEach((i, k) => {
      this.join(to, i);
      this.ST[i] = MOVE;
      this.KD[i] = K_TRANSFER;
      this.EZ[i] = EZ_INOUT;
      const delay = (k / Math.max(1, ids.length)) * spread;
      this.tween(i, travel + Math.random() * 300, delay);
      this.FR[i] = this.now + delay + travel + 1800;
    });
    void from;
  }

  private death(label: string, heirLabel: string, cause: string, epoch: number) {
    const c = this.by.get(label);
    if (!c || !c.present) return;
    const heir = this.by.get(heirLabel) ?? this.by.get(POOL);
    const estate = c.equity;
    c.alive = false;
    c.ringAt = this.now;
    c.ringR = this.radius(c);
    if (heir) {
      heir.present = true;
      heir.equity += estate;
      const ids = this.takeAll(c);
      this.transfer(c, heir, ids, 1900, 1500);
    }
    c.equity = 0;
    this.placeHits();
    const to = !heir || heir.kind === "pool" ? "the recycled pool" : heir.label;
    this.eventTag(c, label, "wound down", true);
    this.caption(`Audit ${epoch}`, `${label} wound down · ${shortCause(cause)} · estate ${usd4(estate)} → ${to}`);
  }

  private birth(label: string, parentLabel: string, seed: number, epoch: number) {
    const c = this.by.get(label), p = this.by.get(parentLabel);
    if (!c || !p) return;
    c.present = true;
    c.alive = true;
    c.equity = seed;
    p.equity -= seed;
    const n = Math.round(seed / MICROS_PER_DOT);
    const ids = p.members.splice(Math.max(0, p.members.length - n), n).reverse();
    this.transfer(p, c, ids, 1300, 1500);
    this.placeHits();
    this.eventTag(c, label, `funded by ${parentLabel}`, false);
    this.caption(`Audit ${epoch}`, `${parentLabel} funds a child · ${label} · seed ${usd4(seed)}`);
  }

  private refused(who: string, text: string, epoch: number) {
    const p = this.by.get(who), g = this.by.get(`__ghost:${who}`);
    if (!p || !p.present) return;
    const gx = g ? g.cx : (p.cx + this.W / 2) / 2, gy = g ? g.cy : p.cy;
    const ids = p.members.slice(-70);
    const sx = p.cx + (gx - p.cx) * 0.52, sy = p.cy + (gy - p.cy) * 0.52;
    ids.forEach((i, k) => {
      if (this.ST[i] !== HELD) return;
      this.ST[i] = PULSE;
      this.PX[i] = sx + (Math.random() - 0.5) * 18;
      this.PY[i] = sy + (Math.random() - 0.5) * 18;
      this.tween(i, 3000, k * 10);
    });
    if (!this.instant) this.ghost = { x: gx, y: gy, r: this.S * Math.sqrt(900) + this.S, from: this.now, until: this.now + 3600 };
    this.eventTag(p, who, `can't fund a child yet · ${text}`, false);
    this.caption(`Audit ${epoch}`, `${who} can't fund a child yet · ${text}`);
  }

  private finalCaption() {
    const last = [...this.m.windows].reverse().find((w) => w.audit);
    if (!last?.audit) return this.windowCaption();
    const a = last.audit;
    const bits: string[] = [];
    for (const d of a.deaths) bits.push(`${d.label} wound down`);
    for (const b of a.births) bits.push(`${b.parent} funded ${b.label}`);
    if (!bits.length && a.noBirth) bits.push(`${a.noBirth.who} can't fund a child yet`);
    this.caption(`Audit ${a.epoch} · ${clock(a.at)} UTC`, bits.join(" · ") || "everyone pays their way");
  }

  // ---------------------------------------------------------------- overlays

  private caption(strong: string, rest: string) {
    if (this.instant && !this.o.reduced) return;
    const b = document.createElement("strong");
    b.textContent = strong;
    this.o.caption.replaceChildren(b, document.createTextNode(rest ? ` · ${rest}` : ""));
  }

  private eventTag(c: Cl, name: string, note: string, struck: boolean) {
    if (this.instant) return;
    const n = document.createElement("b");
    n.textContent = name;
    if (struck) n.className = "struck";
    const s = document.createElement("span");
    s.textContent = note;
    this.tagEvent.replaceChildren(n, s);
    this.tagEventFor = c;
    this.tagEventUntil = this.now + 3200;
    this.tagEvent.classList.add("on");
  }

  private hoverTag(c: Cl | null) {
    this.hover = c;
    if (!c) {
      this.tagHover.classList.remove("on");
      if (this.o.reduced) this.draw();
      return;
    }
    const n = document.createElement("b");
    n.textContent = c.kind === "pool" ? "Recycled pool" : c.label;
    const s = document.createElement("span");
    const dots = c.members.length;
    s.textContent = `${dots.toLocaleString("en-US")} dots = $${(dots / 1000).toFixed(3)}`;
    const t = document.createElement("i");
    t.textContent = c.kind === "pool" ? "estates of wound-down gen-0 agents" : `${c.kind} · gen ${c.spec.generation}${c.spec.parent ? ` · child of ${c.spec.parent}` : ""}`;
    this.tagHover.replaceChildren(n, s, t);
    this.tagHover.classList.add("on");
    if (this.o.reduced) {
      this.positionTags();
      this.draw();
    }
  }

  /** one focusable link per visible cloud: hover or focus shows its label, click opens its books */
  private placeHits() {
    for (const c of this.clusters) {
      const show = c.present && c.alive && c.kind !== "ghost" && (c.kind !== "pool" || c.members.length > 0 || c.equity > 0);
      if (!show) {
        if (c.hit) {
          if (this.hover === c) this.hoverTag(null);
          c.hit.remove();
          c.hit = null;
        }
        continue;
      }
      if (!c.hit) {
        const a = document.createElement("a");
        a.className = "cf-hit";
        a.href = c.kind === "pool" ? "/fleet#wound-down" : `/agents/${encodeURIComponent(c.label)}`;
        a.setAttribute(
          "aria-label",
          c.kind === "pool" ? "Recycled pool: estates of wound-down agents. Open the fleet." : `${c.label}, ${c.kind}, generation ${c.spec.generation}. Open its books.`,
        );
        a.addEventListener("mouseenter", () => this.hoverTag(c));
        a.addEventListener("mouseleave", () => this.hover === c && this.hoverTag(null));
        a.addEventListener("focus", () => this.hoverTag(c));
        a.addEventListener("blur", () => this.hover === c && this.hoverTag(null));
        a.addEventListener("click", (ev) => {
          if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
          ev.preventDefault();
          this.o.navigate(a.getAttribute("href")!);
        });
        this.o.overlay.appendChild(a);
        c.hit = a;
      }
      const r = Math.max(18, this.radius(c));
      c.hit.style.transform = `translate(${c.cx - r}px, ${c.cy - r}px)`;
      c.hit.style.width = c.hit.style.height = `${r * 2}px`;
    }
  }

  private tagAt(el: HTMLElement, c: Cl, extra = 0) {
    const r = c.alive ? this.radius(c) : c.ringR;
    const w = el.offsetWidth / 2 + 12;
    const x = Math.max(w, Math.min(this.W - w, c.cx));
    let y = c.cy - r - 12 - extra;
    let below = false;
    if (y - el.offsetHeight < this.top - 40) {
      y = c.cy + r + 12;
      below = true;
    }
    el.style.transform = `translate(${x}px, ${y}px) translate(-50%, ${below ? "0" : "-100%"})`;
  }

  private positionTags() {
    if (this.hover) this.tagAt(this.tagHover, this.hover);
    if (this.tagEventFor) {
      if (this.now > this.tagEventUntil) {
        this.tagEvent.classList.remove("on");
        this.tagEventFor = null;
      } else this.tagAt(this.tagEvent, this.tagEventFor, this.hover === this.tagEventFor ? 56 : 0);
    }
    if (this.sale) {
      const i = this.sale.i;
      if (this.now > this.sale.until || this.ST[i] === FREE) {
        this.saleTag.classList.remove("on");
        this.sale = null;
      } else {
        const w = this.saleTag.offsetWidth;
        const right = this.X[i]! + 10 + w > this.W - 12;
        const x = right ? this.X[i]! - 10 - w : this.X[i]! + 10;
        const y = Math.max(this.top - 40 + this.saleTag.offsetHeight, this.Y[i]! - 8);
        this.saleTag.style.transform = `translate(${Math.max(8, x)}px, ${y}px) translate(0, -100%)`;
      }
    }
  }

  // ------------------------------------------------------------------ frame

  private setVisible(v: boolean) {
    if (v === this.visible || this.o.reduced) return;
    this.visible = v;
    if (v) {
      this.last = performance.now();
      if (!this.raf) this.raf = requestAnimationFrame(this.frame);
    } else {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  private frame = (t: number) => {
    const dt = Math.min(64, t - this.last);
    this.last = t;
    this.now = t;
    this.simT += dt;
    while (this.next < this.steps.length && this.steps[this.next]!.at <= this.simT) this.steps[this.next++]!.run();
    if (this.simT > this.loopLen && this.fadeDir === 0) this.fadeDir = -1;
    if (this.fadeDir) {
      this.fade += (this.fadeDir * dt) / 700;
      if (this.fade <= 0) {
        this.fade = 0;
        this.fadeDir = 1;
        this.reset(false);
      } else if (this.fade >= 1) {
        this.fade = 1;
        this.fadeDir = 0;
      }
    }
    this.draw();
    this.positionTags();
    if ((t | 0) % 4 === 0) this.placeHits();
    this.o.overlay.style.opacity = String(this.fade);
    this.raf = requestAnimationFrame(this.frame);
  };

  private draw() {
    const ctx = this.ctx, d = this.dpr, px = this.dotPx, off = px >> 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.o.canvas.width, this.o.canvas.height);
    ctx.globalAlpha = this.fade;

    const held = new Path2D(), dim = new Path2D(), hi = new Path2D(), pool = new Path2D(), poolHi = new Path2D();
    const fresh = new Path2D(), mid = new Path2D(), demo = new Path2D(), cost = new Path2D(), fading = new Path2D();
    const now = this.now, hov = this.hover;
    const X = this.X, Y = this.Y, ST = this.ST;

    for (let i = 0; i < this.hi; i++) {
      const s = ST[i];
      if (!s) continue;
      let x = X[i]!, y = Y[i]!;
      if (s !== HELD) {
        const u = (now - this.T0[i]!) / this.TD[i]!;
        if (s === MOVE || s === LEAVE) {
          if (u > 0) {
            const e = ease(this.EZ[i]!, u);
            x = X[i] = this.SX[i]! + (this.TX[i]! - this.SX[i]!) * e;
            y = Y[i] = this.SY[i]! + (this.TY[i]! - this.SY[i]!) * e;
          }
          if (u >= 1) {
            if (s === LEAVE) {
              this.release(i);
              continue;
            }
            ST[i] = HELD;
            X[i] = this.TX[i]!;
            Y[i] = this.TY[i]!;
          }
        } else if (s === PULSE) {
          const f = u <= 0 ? 0 : u < 0.4 ? ease(EZ_INOUT, u / 0.4) : u < 0.6 ? 1 : u < 1 ? 1 - ease(EZ_INOUT, (u - 0.6) / 0.4) : 0;
          x = this.TX[i]! + (this.PX[i]! - this.TX[i]!) * f;
          y = this.TY[i]! + (this.PY[i]! - this.TY[i]!) * f;
          if (u >= 1) {
            ST[i] = HELD;
            X[i] = this.TX[i]!;
            Y[i] = this.TY[i]!;
          }
        } else if (s === FADE_OUT || s === FADE_IN) {
          if (u >= 1) {
            if (s === FADE_OUT) {
              this.release(i);
              continue;
            }
            ST[i] = HELD;
          }
        }
      }
      const dx = Math.round(x * d) - off, dy = Math.round(y * d) - off;
      const c = this.clusters[this.CL[i]!]!;
      const moving = ST[i] === MOVE && now >= this.T0[i]!;
      const k = this.KD[i]!;
      if (ST[i] === LEAVE) cost.rect(dx, dy, px, px);
      else if (ST[i] === FADE_OUT || ST[i] === FADE_IN) fading.rect(dx, dy, px, px);
      else if (moving && k === K_DEMO) demo.rect(dx, dy, px, px);
      else if (moving && (k === K_SALE || k === K_TRANSFER)) fresh.rect(dx, dy, px, px);
      else if (ST[i] === PULSE) fresh.rect(dx, dy, px, px);
      else if (this.FR[i]! > now) {
        const left = this.FR[i]! - now;
        if (k === K_DEMO) demo.rect(dx, dy, px, px);
        else if (left > 1300) fresh.rect(dx, dy, px, px);
        else mid.rect(dx, dy, px, px);
      } else if (c.kind === "pool") (hov === c ? poolHi : pool).rect(dx, dy, px, px);
      else if (hov && hov !== c) dim.rect(dx, dy, px, px);
      else if (hov === c) hi.rect(dx, dy, px, px);
      else held.rect(dx, dy, px, px);
    }

    ctx.fillStyle = hov && hov.kind !== "pool" ? COLORS.inkDim : COLORS.pool;
    ctx.fill(pool);
    ctx.fillStyle = COLORS.inkHi;
    ctx.fill(poolHi);
    ctx.fillStyle = COLORS.ink;
    ctx.fill(held);
    ctx.fillStyle = COLORS.inkDim;
    ctx.fill(dim);
    ctx.fillStyle = COLORS.inkHi;
    ctx.fill(hi);
    ctx.fillStyle = COLORS.fade;
    ctx.fill(fading);
    ctx.fillStyle = COLORS.cost;
    ctx.fill(cost);
    ctx.fillStyle = COLORS.accentMid;
    ctx.fill(mid);
    ctx.fillStyle = COLORS.demo;
    ctx.fill(demo);
    ctx.fillStyle = COLORS.accent;
    ctx.fill(fresh);

    // hairline rings: the audit reading each agent, and the outline a wound-down agent leaves behind
    ctx.lineWidth = Math.max(1, Math.round(d * 0.75));
    for (const c of this.clusters) {
      if (c.scanAt >= 0) {
        const u = (now - c.scanAt) / 1300;
        if (u >= 0 && u <= 1) {
          const r = (this.radius(c) + 6 + u * 10) * d;
          ctx.strokeStyle = `rgba(${COLORS.ring}, ${0.32 * (1 - u)})`;
          ctx.beginPath();
          ctx.arc(Math.round(c.cx * d) + 0.5, Math.round(c.cy * d) + 0.5, r, 0, Math.PI * 2);
          ctx.stroke();
        } else if (u > 1) c.scanAt = -1;
      }
      if (c.ringAt >= 0) {
        const a = 1 - (now - c.ringAt) / 5200;
        if (a > 0) {
          ctx.strokeStyle = `rgba(${COLORS.ring}, ${0.3 * a})`;
          ctx.beginPath();
          ctx.arc(Math.round(c.cx * d) + 0.5, Math.round(c.cy * d) + 0.5, c.ringR * d, 0, Math.PI * 2);
          ctx.stroke();
        } else c.ringAt = -1;
      }
    }
    if (this.ghost && now < this.ghost.until) {
      const g = this.ghost;
      const a = Math.min(1, (now - g.from) / 500, (g.until - now) / 700);
      ctx.strokeStyle = `rgba(${COLORS.ringAccent}, ${0.75 * a})`;
      ctx.setLineDash([3 * d, 4 * d]);
      ctx.beginPath();
      ctx.arc(Math.round(g.x * d) + 0.5, Math.round(g.y * d) + 0.5, g.r * d, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
  }
}

// ------------------------------------------------------------------ helpers

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function usd4(m: number) {
  return `${m < 0 ? "-" : ""}$${(Math.abs(m) / 1e6).toFixed(4)}`;
}

function usd2(m: number) {
  return `$${(m / 1e6).toFixed(2)}`;
}

function clock(t: string) {
  const ms = /^\d{9,11}(\.\d+)?$/.test(t) ? Number(t) * 1000 : Date.parse(t);
  const d = new Date(ms);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

function shortAcct(a: string) {
  return a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

function shortCause(s: string) {
  return s.replace(/^not a going concern: lifetime operating result /, "lifetime ").replace(/^insolvent: equity /, "equity ");
}
