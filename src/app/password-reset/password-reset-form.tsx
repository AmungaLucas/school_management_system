"use client";

/**
 * Password-reset form (audit Ch.5 §5.1 P0): consumes the admin-issued token
 * on the public /password-reset page and sets the new scrypt credential.
 */
import { useState } from "react";

export function PasswordResetForm({ initialToken }: { initialToken: string }) {
  const [token, setToken] = useState(initialToken);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");

  if (state === "done") {
    return (
      <div className="card auth-card">
        <h1>Password updated</h1>
        <p className="page-sub">Your new password is active. Sign in with it now.</p>
        <a className="btn btn-primary" href="/signin">Go to sign-in</a>
      </div>
    );
  }

  return (
    <form
      className="card auth-card"
      onSubmit={async (e) => {
        e.preventDefault();
        if (password !== confirm) {
          setState("error");
          setMessage("The two passwords do not match.");
          return;
        }
        setState("busy");
        try {
          const res = await fetch("/api/identity/password-reset/accept", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token, password }),
          });
          const body = await res.json();
          if (!res.ok) {
            setState("error");
            setMessage(body?.error?.message ?? "The reset link is invalid or has expired.");
            return;
          }
          setState("done");
        } catch {
          setState("error");
          setMessage("Network error - try again.");
        }
      }}
    >
      <h1>Set a new password</h1>
      <p className="page-sub">Paste the reset token your administrator gave you and choose a new password.</p>
      {state === "error" ? <p className="badge badge-red">{message}</p> : null}
      <label className="field-label" htmlFor="token">Reset token</label>
      <input id="token" name="token" required value={token} onChange={(e) => setToken(e.target.value)} placeholder="From your administrator" />
      <label className="field-label" htmlFor="password">New password</label>
      <input id="password" name="password" type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="At least 8 characters" />
      <label className="field-label" htmlFor="confirm">Repeat new password</label>
      <input id="confirm" name="confirm" type="password" required minLength={8} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      <button className="btn btn-primary" type="submit" disabled={state === "busy"}>
        {state === "busy" ? "Saving…" : "Update password"}
      </button>
    </form>
  );
}
