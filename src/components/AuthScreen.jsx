import { useState } from "react";
import {
  loginWithEmail,
  registerWithEmail,
  loginWithGoogle,
  completeExternalGoogleBrowserAuth,
  resetUserPassword,
  STARTER_CREDITS_ZAR,
} from "../services/firebase";

export default function AuthScreen({ externalCallbackPort = null }) {
  const [mode, setMode] = useState("login"); // "login" | "register" | "reset"
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [infoMessage, setInfoMessage] = useState("");
  const [externalDone, setExternalDone] = useState(false);

  const formatFirebaseError = (err) => {
    const code = err?.code || "";
    if (code === "auth/invalid-credential" || code === "auth/wrong-password" || code === "auth/user-not-found") {
      return "Invalid email or password.";
    }
    if (code === "auth/email-already-in-use") {
      return "This email is already registered. Try signing in instead.";
    }
    if (code === "auth/weak-password") {
      return "Password should be at least 6 characters long.";
    }
    if (code === "auth/popup-closed-by-user") {
      return "Google sign-in window was closed.";
    }
    return err?.message || "Authentication failed. Please try again.";
  };

  // Handler when running inside the user's system browser for Google account selection
  const handleBrowserGooglePick = async () => {
    setError("");
    setLoading(true);
    try {
      await completeExternalGoogleBrowserAuth(externalCallbackPort);
      setExternalDone(true);
      setTimeout(() => {
        try { window.close(); } catch {}
      }, 1200);
    } catch (err) {
      setError(formatFirebaseError(err));
    } finally {
      setLoading(false);
    }
  };

  if (externalCallbackPort) {
    return (
      <div className="fs-auth-shell">
        <div className="fs-auth-ambient fs-orb-cyan" />
        <div className="fs-auth-ambient fs-orb-pink" />
        <div className="fs-auth-card" style={{ maxWidth: 420, width: "100%", zIndex: 1, textAlign: "center" }}>
          <img src="./icon.png" alt="FaceShift Logo" className="fs-card-logo" />
          {externalDone ? (
            <>
              <h2 style={{ marginBottom: 8 }}>Signed in to FaceShift! ✅</h2>
              <p style={{ color: "#94a3b8", fontSize: 13.5 }}>
                You can close this browser tab and return to the FaceShift app.
              </p>
            </>
          ) : (
            <>
              <h2 style={{ marginBottom: 8 }}>Sign in with Google</h2>
              <p style={{ color: "#94a3b8", fontSize: 13, marginBottom: 20 }}>
                Choose your Google account in this browser to sign in to the FaceShift desktop app.
              </p>
              {error && <div className="fs-auth-alert error" style={{ marginBottom: 14 }}>{error}</div>}
              <button
                type="button"
                className="fs-google-btn"
                onClick={handleBrowserGooglePick}
                disabled={loading}
              >
                <svg width="18" height="18" viewBox="0 0 24 24">
                  <path fill="#EA4335" d="M12 5c1.6 0 3 .6 4.1 1.7l3.1-3.1C17.3 1.8 14.8 1 12 1 7.4 1 3.5 3.6 1.6 7.4l3.7 2.8C6.2 7.2 8.9 5 12 5z" />
                  <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.6l3.7 2.9c2.2-2 3.7-5 3.7-8.7z" />
                  <path fill="#FBBC05" d="M5.3 14.8c-.2-.8-.4-1.6-.4-2.5s.2-1.7.4-2.5L1.6 7C.6 9 0 11.2 0 13.5s.6 4.5 1.6 6.5l3.7-2.9z" />
                  <path fill="#34A853" d="M12 24c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3.1 0-5.8-2.1-6.7-5l-3.7 2.8C3.5 21.4 7.4 24 12 24z" />
                </svg>
                <span>{loading ? "Opening Google Accounts…" : "Pick Google Account"}</span>
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setInfoMessage("");
    setLoading(true);

    try {
      if (mode === "register") {
        if (!name.trim()) {
          setError("Please enter your full name.");
          setLoading(false);
          return;
        }
        await registerWithEmail({ name, email, password });
      } else if (mode === "login") {
        await loginWithEmail({ email, password });
      } else if (mode === "reset") {
        if (!email.trim()) {
          setError("Enter your email address to receive a password reset link.");
          setLoading(false);
          return;
        }
        await resetUserPassword(email);
        setInfoMessage("Password reset email sent! Check your inbox.");
      }
    } catch (err) {
      setError(formatFirebaseError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    setError("");
    setInfoMessage("Opening your browser to choose your Google account…");
    setLoading(true);
    try {
      await loginWithGoogle();
    } catch (err) {
      setInfoMessage("");
      setError(formatFirebaseError(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fs-auth-shell">
      <div className="fs-auth-ambient fs-orb-cyan" />
      <div className="fs-auth-ambient fs-orb-pink" />
      <div className="fs-auth-dragbar" />

      <div className="fs-auth-card" style={{ maxWidth: 440, width: "100%", zIndex: 1 }}>
        <div className="fs-auth-card-header">
          <img src="./icon.png" alt="FaceShift Logo" className="fs-card-logo" />
          <h2>
            {mode === "login" && "Welcome to FaceShift"}
            {mode === "register" && "Create your FaceShift account"}
            {mode === "reset" && "Reset your password"}
          </h2>
          <p>
            {mode === "login" && "Sign in to access your virtual camera studio"}
            {mode === "register" && `Includes R${STARTER_CREDITS_ZAR}.00 starter credits`}
            {mode === "reset" && "Enter your email to receive a reset link"}
          </p>
        </div>

        {mode !== "reset" && (
          <div className="fs-auth-tabs">
            <button
              type="button"
              className={mode === "login" ? "active" : ""}
              onClick={() => { setMode("login"); setError(""); setInfoMessage(""); }}
            >
              Sign In
            </button>
            <button
              type="button"
              className={mode === "register" ? "active" : ""}
              onClick={() => { setMode("register"); setError(""); setInfoMessage(""); }}
            >
              Register
            </button>
          </div>
        )}

        {mode !== "reset" && (
          <>
            <button
              type="button"
              className="fs-google-btn"
              onClick={handleGoogleSignIn}
              disabled={loading}
            >
              <svg width="18" height="18" viewBox="0 0 24 24">
                <path
                  fill="#EA4335"
                  d="M12 5c1.6 0 3 .6 4.1 1.7l3.1-3.1C17.3 1.8 14.8 1 12 1 7.4 1 3.5 3.6 1.6 7.4l3.7 2.8C6.2 7.2 8.9 5 12 5z"
                />
                <path
                  fill="#4285F4"
                  d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.6l3.7 2.9c2.2-2 3.7-5 3.7-8.7z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.3 14.8c-.2-.8-.4-1.6-.4-2.5s.2-1.7.4-2.5L1.6 7C.6 9 0 11.2 0 13.5s.6 4.5 1.6 6.5l3.7-2.9z"
                />
                <path
                  fill="#34A853"
                  d="M12 24c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3.1 0-5.8-2.1-6.7-5l-3.7 2.8C3.5 21.4 7.4 24 12 24z"
                />
              </svg>
              <span>Continue with Google (Browser)</span>
            </button>

            <div className="fs-divider">
              <span>or with email</span>
            </div>
          </>
        )}

        <form onSubmit={handleSubmit} className="fs-auth-form">
          {mode === "register" && (
            <div className="fs-input-group">
              <label>Full Name</label>
              <input
                type="text"
                placeholder="Your name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
              />
            </div>
          )}

          <div className="fs-input-group">
            <label>Email</label>
            <input
              type="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </div>

          {mode !== "reset" && (
            <div className="fs-input-group">
              <div className="fs-label-row">
                <label>Password</label>
                {mode === "login" && (
                  <button
                    type="button"
                    className="fs-link-btn"
                    onClick={() => { setMode("reset"); setError(""); setInfoMessage(""); }}
                  >
                    Forgot password?
                  </button>
                )}
              </div>
              <input
                type="password"
                placeholder="••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={6}
              />
            </div>
          )}

          {error && <div className="fs-auth-alert error">{error}</div>}
          {infoMessage && <div className="fs-auth-alert success">{infoMessage}</div>}

          <button type="submit" className="fs-submit-btn" disabled={loading}>
            {loading
              ? "Please wait…"
              : mode === "login"
              ? "Sign In"
              : mode === "register"
              ? "Create Account"
              : "Send Reset Link"}
          </button>

          {mode === "reset" && (
            <button
              type="button"
              className="fs-back-btn"
              onClick={() => { setMode("login"); setError(""); setInfoMessage(""); }}
            >
              ← Back to Sign In
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
