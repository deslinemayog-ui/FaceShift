import { useState } from "react";
import { MONTHLY_SUBSCRIPTION_ZAR, hasActiveSubscription } from "../services/firebase";

const PHONE_NUMBER = "+27718996429";
const WHATSAPP_URL =
  "https://wa.me/27718996429?text=Hi%20FaceShift%2C%20I%20would%20like%20to%20subscribe%20to%20the%20FaceShift%20Pro%20Monthly%20Plan%20(R2%2C000%2Fmonth).";

export default function TopUpModal({ isOpen, onClose, user, wallet }) {
  const [copied, setCopied] = useState(false);

  if (!isOpen) return null;

  const isSubscribed = hasActiveSubscription(wallet);

  const handleCopyNumber = () => {
    try {
      navigator.clipboard.writeText(PHONE_NUMBER);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const handleOpenWhatsApp = () => {
    const msg = user?.email
      ? `https://wa.me/27718996429?text=${encodeURIComponent(
          `Hi FaceShift, I have sent R2,000 for my FaceShift Pro Monthly Subscription for my account (${user.email}). Please activate my subscription.`
        )}`
      : WHATSAPP_URL;

    if (typeof window !== "undefined" && window.electronAPI?.openExternal) {
      window.electronAPI.openExternal(msg);
    } else {
      window.open(msg, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <div className="fs-modal-backdrop" onClick={onClose}>
      <div className="fs-modal-card" style={{ maxWidth: 490 }} onClick={(e) => e.stopPropagation()}>
        <div className="fs-modal-header">
          <div className="fs-modal-title-row">
            <img src="./icon.png" alt="FaceShift" className="fs-modal-logo" />
            <div>
              <h3>FaceShift Pro Subscription</h3>
              <p>
                Status:{" "}
                <strong style={{ color: isSubscribed ? "#10b981" : "#fbbf24" }}>
                  {isSubscribed ? "Active Monthly Plan ✓" : "R 2,000 / month"}
                </strong>
              </p>
            </div>
          </div>
          <button type="button" className="fs-modal-close" onClick={onClose}>✕</button>
        </div>

        {/* Plan Price & Features Banner */}
        <div
          style={{
            padding: "16px 18px",
            borderRadius: "14px",
            background: "linear-gradient(135deg, rgba(16, 185, 129, 0.14), rgba(0, 229, 255, 0.12))",
            border: "1px solid rgba(16, 185, 129, 0.35)",
            marginBottom: "14px",
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 10 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: "#cbd5e1", textTransform: "uppercase", letterSpacing: "0.06em" }}>
              Monthly Studio Pass
            </span>
            <div>
              <span style={{ fontSize: 26, fontWeight: 800, color: "#fff" }}>
                R {MONTHLY_SUBSCRIPTION_ZAR.toLocaleString()}
              </span>
              <span style={{ fontSize: 12.5, color: "#94a3b8", fontWeight: 600 }}> / month</span>
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 12px", fontSize: 12, color: "#e2e8f0" }}>
            <div>✓ Unlimited Deep-Live-Cam GPU</div>
            <div>✓ FP16 30fps TensorCore Stream</div>
            <div>✓ Fine-Tuning & Mouth Mask</div>
            <div>✓ Decart AI (Bring Your Own Key)</div>
            <div>✓ Native macOS Virtual Camera</div>
            <div>✓ Priority Cloud GPU Access</div>
          </div>
        </div>

        <div
          style={{
            padding: "18px",
            borderRadius: "14px",
            background: "rgba(0, 229, 255, 0.06)",
            border: "1px solid rgba(0, 229, 255, 0.22)",
            textAlign: "center",
            marginBottom: "16px",
          }}
        >
          <p style={{ margin: "0 0 10px", fontSize: "13.5px", lineHeight: 1.5, color: "#e2e8f0" }}>
            To activate your <strong>R 2,000 / month</strong> subscription, send{" "}
            <strong>eWallet</strong>, <strong>CashSend</strong>, or <strong>Send-iMali</strong> to:
          </p>

          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "10px",
              padding: "9px 16px",
              borderRadius: "10px",
              background: "rgba(0, 0, 0, 0.45)",
              border: "1px solid rgba(255, 255, 255, 0.14)",
              marginBottom: "10px",
            }}
          >
            <span style={{ fontSize: "19px", fontWeight: 800, color: "#00e5ff", letterSpacing: "0.03em" }}>
              {PHONE_NUMBER}
            </span>
            <button
              type="button"
              onClick={handleCopyNumber}
              style={{
                background: "rgba(255, 255, 255, 0.1)",
                border: "none",
                color: "#fff",
                padding: "5px 10px",
                borderRadius: "6px",
                fontSize: "11.5px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {copied ? "Copied ✓" : "Copy"}
            </button>
          </div>

          <p style={{ margin: 0, fontSize: "12.5px", color: "#94a3b8", lineHeight: 1.45 }}>
            Once sent, message us on WhatsApp at <strong>{PHONE_NUMBER}</strong> with your account email (
            <strong>{user?.email}</strong>) to activate your monthly plan immediately.
          </p>
        </div>

        <button
          type="button"
          onClick={handleOpenWhatsApp}
          style={{
            width: "100%",
            padding: "13px 18px",
            borderRadius: "10px",
            border: "none",
            background: "linear-gradient(135deg, #22c55e, #10b981)",
            color: "#04130a",
            fontWeight: 800,
            fontSize: "14px",
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "8px",
          }}
        >
          <span>💬 Activate R2,000/mo Subscription on WhatsApp</span>
        </button>
      </div>
    </div>
  );
}
