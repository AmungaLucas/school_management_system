"use client";

/**
 * Invite-acceptance form (audit Ch.5 §5.1 P0): consumes the single-use
 * invitation token from the email link, sets the password, activates the
 * membership. The token is pre-filled from the ?token= query parameter.
 */
import { useState } from "react";

export function InviteAcceptForm({ initialToken }: { initialToken: string }) {
  const [token, setToken] = useState(initialToken);
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [message, setMessage] = useState("");

  if (state === "done") {
    return (
      <div className="card auth-card">
        <h1>Welcome aboard</h1>
        <p className="page-sub">{message || "Your account is active. Sign in with your email and the password you just set."}</p>
        <a className="btn btn-primary" href="/signin">Go to sign-in</a>
      </div>
    );
  }

  return (
    <form
      className="card auth-card"
      onSubmit={async (e) => {
        e.preventDefault();
        setState("busy");
        try {
          const res = await fetch("/api/identity/invitations/accept", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token, fullName: fullName || undefined, password }),
          });
          const body = await res.json();
          if (!res.ok) {
            setState("error");
            setMessage(body?.error?.message ?? "The invitation could not be accepted.");
            return;
          }
          setMessage(`Account ready for ${body?.user?.email ?? "your email"}.`);
          setState("done");
        } catch {
          setState("error");
          setMessage("Network error - try again.");
        }
      }}
    >
      <h1>Accept your invitation</h1>
      <p className="page-sub">Paste the invitation token from your email, choose a password, and you are in.</p>
      {state === "error" ? <p className="badge badge-red">{message}</p> : null}
      <label className="field-label" htmlFor="token">Invitation token</label>
      <input id="token" name="token" required value={token} onChange={(e) => setToken(e.target.value)} placeholder="e.g. 4f9c…（from your email link）" />
      <label className="field-label" htmlFor="fullName">Your full name</label>
      <input id="fullName" name="fullName" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Jane Wanjiru" />
      <label className="field-label" htmlFor="password">Choose a password</label>
      <input id="password" name="password" type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="At least 8 characters" />
      <button className="btn btn-primary" type="submit" disabled={state === "busy"}>
        {state === "busy" ? "Activating…" : "Activate account"}
      </button>
    </form>
  );
}
