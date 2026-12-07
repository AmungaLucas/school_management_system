"use client";

/**
 * CSV import panel (audit Ch.5 §5.4): file picker or paste, dry-run preview,
 * then commit. The route answers JSON so the panel renders per-row errors.
 */
import { useState } from "react";

interface ImportResult {
  totalRows: number;
  created: number;
  guardiansLinked: number;
  skipped: number;
  dryRun: boolean;
  errors: Array<{ line: number; field?: string; message: string; admissionNumber?: string }>;
}

export function LearnerImportPanel({ classGroups }: { classGroups: Array<{ id: string; name: string }> }) {
  const [csv, setCsv] = useState("");
  const [classGroupId, setClassGroupId] = useState("");
  const [result, setResult] = useState<ImportResult | null>(null);
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");

  async function run(dryRun: boolean) {
    setState("busy");
    try {
      const res = await fetch("/api/learners/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csv, dryRun, classGroupId }),
      });
      const body = await res.json();
      if (!res.ok) {
        setState("error");
        setMessage(body?.error?.message ?? "Import failed");
        setResult(null);
        return;
      }
      setResult(body as ImportResult);
      setState("done");
      setMessage("");
    } catch {
      setState("error");
      setMessage("Network error - try again.");
    }
  }

  return (
    <div>
      <div className="card">
        <h2>CSV content</h2>
        <p className="hint">
          Header row required. Columns: admissionNumber, firstName, middleName, lastName, gender, dateOfBirth,
          guardianFirstName, guardianLastName, guardianPhone, guardianRelationship. Only firstName and lastName are
          mandatory; admission numbers are generated when omitted.
        </p>
        <input
          type="file" accept=".csv,text/csv"
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (file) setCsv(await file.text());
          }}
        />
        <textarea
          rows={10} value={csv} onChange={(e) => setCsv(e.target.value)}
          placeholder={"admissionNumber,firstName,middleName,lastName,gender,dateOfBirth,guardianFirstName,guardianLastName,guardianPhone\n,Ada,,Ochieng,F,2017-03-12,Grace,Ochieng,0711222333"}
        />
        <div className="page-actions">
          <button className="btn" onClick={() => run(true)} disabled={state === "busy" || !csv.trim()}>Dry run</button>
          <button className="btn btn-primary" onClick={() => run(false)} disabled={state === "busy" || !csv.trim()}>
            {state === "busy" ? "Working…" : "Import learners"}
          </button>
        </div>
        {state === "error" ? <p className="badge badge-red">{message}</p> : null}
      </div>
      {result ? (
        <div className="card">
          <h2>{result.dryRun ? "Dry-run preview (nothing written)" : "Import result"}</h2>
          <p>
            {result.totalRows} rows · {result.created} {result.dryRun ? "valid" : "created"} · {result.skipped} skipped ·{" "}
            {result.guardiansLinked} guardian links
          </p>
          {result.errors.length > 0 ? (
            <table>
              <thead>
                <tr><th>Line</th><th>Field</th><th>Problem</th></tr>
              </thead>
              <tbody>
                {result.errors.map((e, i) => (
                  <tr key={i}><td>{e.line}</td><td>{e.field ?? "-"}</td><td>{e.message}</td></tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="hint">No row problems.</p>
          )}
        </div>
      ) : null}
    </div>
  );
}
