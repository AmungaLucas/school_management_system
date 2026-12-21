"use client";

/**
 * Branded sign-in form (audit Ch.5 §5.1): posts the Credentials provider via
 * Auth.js and lands the user back in the app. Error handling uses the
 * ?error=1 redirect the provider performs on bad credentials.
 */
import { useState } from "react";
import { signIn } from "next-auth/react";

export function SignInForm({ error }: { error?: boolean }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="card auth-card"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        // redirect:false - with redirect:true Auth.js v5 bounces back to the
        // CURRENT page (/signin) after a successful login, leaving the user
        // on an authenticated-but-empty sign-in screen. Handle the result
        // explicitly instead.
        const res = await signIn("credentials", { email, password, redirect: false });
        if (res?.error) {
          window.location.assign("/signin?error=1");
          return;
        }
        // Role-aware landing: platform admins -> tenant console, guardians ->
        // parent portal, staff -> module map. (There is no /dashboard route.)
        try {
          const s = await fetch("/api/auth/session", { cache: "no-store" }).then((r) => r.json());
          const u = (s?.user ?? {}) as { isPlatformAdmin?: boolean; isParent?: boolean };
          if (u.isPlatformAdmin) window.location.assign("/platform/tenants");
          else if (u.isParent) window.location.assign("/parent");
          else window.location.assign("/");
        } catch {
          window.location.assign("/");
        }
      }}
    >
      <h1>Sign in to SchoolManSys</h1>
      <p className="page-sub">Use your school email. New staff use the link from their invitation.</p>
      {error ? <p className="badge badge-red">Sign-in failed - check your email and password.</p> : null}
      <label className="field-label" htmlFor="email">Email</label>
      <input
        id="email" name="email" type="email" required autoComplete="email"
        value={email} onChange={(e) => setEmail(e.target.value)}
        placeholder="you@school.ac.ke"
      />
      <label className="field-label" htmlFor="password">Password</label>
      <input
        id="password" name="password" type="password" required autoComplete="current-password"
        value={password} onChange={(e) => setPassword(e.target.value)}
        placeholder="Your password"
      />
      <button className="btn btn-primary" type="submit" disabled={busy}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
      <p className="hint">Lost your password? An administrator can issue a reset link from the Team screen.</p>
    </form>
  );
}
