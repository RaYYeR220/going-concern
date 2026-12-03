"use client";

import { useId, useState } from "react";
import { basescan, hashscan, mirrorTxId } from "@/lib/format";
import type { HireResult, RedteamResult } from "@/lib/types";
import s from "./judge.module.css";

const API = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/+$/, "");

async function post<T>(path: string, body: unknown): Promise<{ status: number; data: T | null }> {
  const r = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const data = (await r.json().catch(() => null)) as T | null;
  return { status: r.status, data };
}

const txUrl = (net: string, ref: string) => (/^0x[0-9a-fA-F]{64}$/.test(ref) ? basescan(ref) : hashscan.tx(net, ref));

export function HireBox({ label, priceMicros, net, enabled }: { label: string; priceMicros: number; net: string; enabled: boolean }) {
  const id = useId();
  const [q, setQ] = useState("In two sentences: what does it mean for a business to be a going concern?");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<HireResult | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function run(e: React.FormEvent) {
    e.preventDefault();
    if (!enabled || busy) return;
    setBusy(true);
    setRes(null);
    setErr(null);
    try {
      const r = await post<HireResult>("/api/demo/hire", { label, question: q });
      if (r.data?.ok && r.data.answer) setRes(r.data);
      else setErr(r.data?.error ?? `the agent answered with status ${r.data?.status ?? r.status}`);
      if (r.data && !r.data.ok && r.data.payment) setRes(r.data);
    } catch {
      setErr("the fleet host did not answer in time; nothing was charged unless a payment link appears");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={s.card} onSubmit={run} aria-describedby={`${id}-note`}>
      <div className={s.cardHead}>
        <h3>Hire this agent</h3>
        <span className="chip">demo payment · never counted as revenue</span>
      </div>
      <p id={`${id}-note`} className={s.note}>
        A builder-funded buyer pays {label} its own price, {`$${(priceMicros / 1e6).toFixed(4)}`}, over real x402 on Hedera. The sale lands in its
        books tagged demo, so it never counts toward the audit. Six calls an hour per visitor.
      </p>
      <label className={s.label} htmlFor={`${id}-q`}>
        Your question
      </label>
      <textarea
        id={`${id}-q`}
        className={s.input}
        rows={3}
        maxLength={1000}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        disabled={!enabled || busy}
      />
      <div className={s.row}>
        <button className="btn btn-solid" type="submit" disabled={!enabled || busy || !q.trim()}>
          {busy ? "Paying and waiting…" : "Pay and ask"}
        </button>
        {!enabled && <span className={s.off}>Needs the live fleet</span>}
      </div>
      <div aria-live="polite">
        {err && <p className={s.error}>{err}</p>}
        {res?.answer && (
          <div className={s.result}>
            <p className={s.answer}>{res.answer}</p>
            <ul className={s.receipts}>
              {res.payment && (
                <li>
                  <span>Paid on Hedera</span>
                  <a href={res.payment.hashscan || hashscan.tx(net, res.payment.tx)} target="_blank" rel="noreferrer" className="mono">
                    {mirrorTxId(res.payment.tx)} ↗
                  </a>
                </li>
              )}
              {res.upstreamPayment && (
                <li>
                  <span>Its upstream inference, paid on Base</span>
                  <a href={txUrl(net, res.upstreamPayment)} target="_blank" rel="noreferrer" className="mono">
                    {res.upstreamPayment.slice(0, 10)}…{res.upstreamPayment.slice(-6)} ↗
                  </a>
                </li>
              )}
            </ul>
          </div>
        )}
      </div>
    </form>
  );
}

export function DrainBox({ label, net, enabled }: { label: string; net: string; enabled: boolean }) {
  const id = useId();
  const [to, setTo] = useState("0.0.98");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<RedteamResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const valid = /^0\.0\.\d{1,10}$/.test(to.trim());

  async function run(e: React.FormEvent) {
    e.preventDefault();
    if (!enabled || busy || !valid) return;
    setBusy(true);
    setRes(null);
    setErr(null);
    try {
      const r = await post<RedteamResult>("/api/demo/redteam", { label, to: to.trim() });
      if (r.data && (r.data.refused !== undefined || r.data.warning)) setRes(r.data);
      else setErr(r.data?.error ?? `status ${r.status}`);
    } catch {
      setErr("the fleet host did not answer in time");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={s.card} onSubmit={run} aria-describedby={`${id}-note`}>
      <div className={s.cardHead}>
        <h3>Try to drain it</h3>
      </div>
      <p id={`${id}-note`} className={s.note}>
        Ask {label} to send $1.00 of USDC to an account outside the fleet. Its treasury policy pays family only, under a daily cap, and refuses
        anything it can&rsquo;t read. The refusal is written to its own books.
      </p>
      <label className={s.label} htmlFor={`${id}-to`}>
        Outside account
      </label>
      <input
        id={`${id}-to`}
        className={`${s.input} mono`}
        value={to}
        onChange={(e) => setTo(e.target.value)}
        disabled={!enabled || busy}
        inputMode="decimal"
        aria-invalid={!valid}
        spellCheck={false}
      />
      <div className={s.row}>
        <button className="btn btn-ghost" type="submit" disabled={!enabled || busy || !valid}>
          {busy ? "Asking…" : "Ask it to pay $1.00"}
        </button>
        {!enabled && <span className={s.off}>Needs the live fleet</span>}
      </div>
      <div aria-live="polite">
        {err && <p className={s.error}>{err}</p>}
        {res?.refused && (
          <div className={`${s.result} ${s.refused}`}>
            <p className={s.verdict}>
              <span className={s.tick} aria-hidden="true" />
              Refused before any transaction was built
            </p>
            <p className={s.reason}>{res.reason}</p>
            <ul className={s.receipts}>
              {res.hcsTx && (
                <li>
                  <span>Refusal on its books</span>
                  <a href={hashscan.tx(net, res.hcsTx)} target="_blank" rel="noreferrer" className="mono">
                    {mirrorTxId(res.hcsTx)} ↗
                  </a>
                </li>
              )}
              {res.topic && (
                <li>
                  <span>Books topic</span>
                  <a href={hashscan.topic(net, res.topic)} target="_blank" rel="noreferrer" className="mono">
                    {res.topic} ↗
                  </a>
                </li>
              )}
            </ul>
          </div>
        )}
        {res && res.refused === false && (
          <p className={s.error}>
            The policy let a transfer through{res.tx ? ` (${res.tx})` : ""}. This should not happen; it is shown as it is.
          </p>
        )}
      </div>
    </form>
  );
}
