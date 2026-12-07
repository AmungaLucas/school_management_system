"use client";

/**
 * Notification send form (audit Ch.5 §5.2): pick a template, fill its
 * placeholders, send to one number or fan out to a learner's guardians
 * (opt-outs honoured server-side).
 */
import { useState } from "react";

const TEMPLATES = [
  { id: "fee_reminder", label: "Fee reminder", params: ["learnerName", "balance", "termName", "dueHint"] },
  { id: "absence_alert", label: "Absence alert", params: ["learnerName", "date", "schoolName"] },
  { id: "payment_received", label: "Payment received", params: ["amount", "payerName", "receiptNumber", "learnerName", "balance", "schoolName"] },
  { id: "term_notice", label: "Term notice", params: ["termName", "startDate", "schoolName"] },
];

export function NotificationSendForm() {
  const [template, setTemplate] = useState("fee_reminder");
  const [mode, setMode] = useState<"guardians" | "single">("guardians");
  const [learnerId, setLearnerId] = useState("");
  const [phone, setPhone] = useState("");
  const [params, setParams] = useState<Record<string, string>>({});
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");

  const tpl = TEMPLATES.find((t) => t.id === template)!;

  async function send() {
    setState("busy");
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          template,
          fanOutToGuardians: mode === "guardians",
          learnerId: learnerId || undefined,
          recipientPhone: mode === "single" ? phone : undefined,
          params,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        setState("error");
        setMessage(body?.error?.message ?? "Send failed");
        return;
      }
      setState("done");
      const sentCount = mode === "guardians" ? body?.sent?.length ?? 0 : 1;
      const optedOut = mode === "guardians" ? body?.optedOut ?? 0 : 0;
      setMessage(mode === "guardians" ? `${sentCount} sent, ${optedOut} opted out.` : `Status: ${body?.status}`);
    } catch {
      setState("error");
      setMessage("Network error - try again.");
    }
  }

  return (
    <div>
      <label className="field-label" htmlFor="tpl">Template</label>
      <select id="tpl" value={template} onChange={(e) => { setTemplate(e.target.value); setParams({}); }}>
        {TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
      </select>
      <label className="field-label" htmlFor="mode">Send to</label>
      <select id="mode" value={mode} onChange={(e) => setMode(e.target.value as "guardians" | "single")}>
        <option value="guardians">Guardians of a learner (opt-outs honoured)</option>
        <option value="single">One phone number</option>
      </select>
      {mode === "guardians" ? (
        <>
          <label className="field-label" htmlFor="learner">Learner ID</label>
          <input id="learner" value={learnerId} onChange={(e) => setLearnerId(e.target.value)} placeholder="cuid of the learner" />
        </>
      ) : (
        <>
          <label className="field-label" htmlFor="phone">Phone (07.. / 2547..)</label>
          <input id="phone" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="0711222333" />
        </>
      )}
      <p className="field-label">Template fields</p>
      {tpl.params.map((p) => (
        <div key={p}>
          <label className="field-label" htmlFor={`p-${p}`}>{p}</label>
          <input
            id={`p-${p}`} value={params[p] ?? ""}
            onChange={(e) => setParams((prev) => ({ ...prev, [p]: e.target.value }))}
            placeholder={p}
          />
        </div>
      ))}
      <div className="page-actions">
        <button className="btn btn-primary" onClick={send} disabled={state === "busy" || (mode === "guardians" ? !learnerId : !phone)}>
          {state === "busy" ? "Sending…" : "Send SMS"}
        </button>
      </div>
      {state === "error" || state === "done" ? (
        <p className={state === "error" ? "badge badge-red" : "badge badge-green"}>{message}</p>
      ) : null}
    </div>
  );
}
