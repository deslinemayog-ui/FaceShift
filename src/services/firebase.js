import { initializeApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithCredential,
  signOut,
  updateProfile,
  sendPasswordResetEmail,
  onAuthStateChanged,
} from "firebase/auth";
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  onSnapshot,
} from "firebase/firestore";

// User-provided Firebase configuration for FaceShift
export const firebaseConfig = {
  apiKey: "AIzaSyDxxXEy04PkdOAZkTrX9iH4noMGgUZQLCo",
  authDomain: "faceshift-42730.firebaseapp.com",
  projectId: "faceshift-42730",
  storageBucket: "faceshift-42730.firebasestorage.app",
  messagingSenderId: "999823374403",
  appId: "1:999823374403:web:639908f0b3d1baaed43cf6",
};

// Initialize Firebase
export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export const STARTER_CREDITS_ZAR = 100; // R100 starter balance for new accounts
export const MONTHLY_SUBSCRIPTION_ZAR = 2000; // R2,000 / month Pro Subscription

export function hasActiveSubscription(wallet) {
  if (!wallet) return false;
  return wallet.subscribed === true || wallet.subscribed === "true";
}

const LOCAL_WALLET_PREFIX = "faceshift_wallet_v2_";

function getLocalWallet(uid) {
  try {
    const raw = localStorage.getItem(`${LOCAL_WALLET_PREFIX}${uid}`);
    if (raw) return JSON.parse(raw);
  } catch {}
  return null;
}

function saveLocalWallet(uid, data) {
  try {
    localStorage.setItem(`${LOCAL_WALLET_PREFIX}${uid}`, JSON.stringify(data));
  } catch {}
}

/**
 * Ensure user profile & credit wallet document exists in Firestore (with local mirror fallback).
 */
export async function ensureUserProfile(user, extraName = "") {
  if (!user?.uid) return null;

  const existingLocal = getLocalWallet(user.uid);
  const defaultProfile = {
    uid: user.uid,
    email: user.email || "",
    displayName: extraName || user.displayName || user.email?.split("@")[0] || "Creator",
    photoURL: user.photoURL || "",
    subscribed: existingLocal?.subscribed === true,
    creditsZar: existingLocal?.creditsZar ?? STARTER_CREDITS_ZAR,
    totalMinutesUsed: existingLocal?.totalMinutesUsed ?? 0,
    preferredModelId: existingLocal?.preferredModelId ?? "lucy-2.6",
    modelConfig: existingLocal?.modelConfig ?? {
      speed: "standard",
      resolution: "720p",
      mirror: "auto",
      enhance: true,
      codec: "auto",
    },
    billingMode: existingLocal?.billingMode ?? "credits", // "credits" | "byok"
    customApiKey: existingLocal?.customApiKey ?? "",
    transactions: existingLocal?.transactions ?? [
      {
        id: `welcome_${Date.now()}`,
        type: "bonus",
        title: "Starter Credits",
        amountZar: STARTER_CREDITS_ZAR,
        timestamp: new Date().toISOString(),
      },
    ],
    createdAt: existingLocal?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  try {
    const userRef = doc(db, "users", user.uid);
    let snap;
    try {
      snap = await getDocFromServer(userRef);
    } catch {
      snap = await getDoc(userRef);
    }
    if (!snap.exists()) {
      await setDoc(userRef, defaultProfile);
      saveLocalWallet(user.uid, defaultProfile);
      return defaultProfile;
    } else {
      const remoteData = snap.data();
      const hasExplicitSubscribed =
        typeof remoteData.subscribed === "boolean" || remoteData.subscribed === "true" || remoteData.subscribed === "false";
      const subscribedVal =
        remoteData.subscribed === true || remoteData.subscribed === "true";
      if (!hasExplicitSubscribed) {
        try {
          await setDoc(userRef, { subscribed: false }, { merge: true });
        } catch {}
      }
      const merged = {
        ...defaultProfile,
        ...remoteData,
        subscribed: subscribedVal,
        displayName: extraName || remoteData.displayName || user.displayName || defaultProfile.displayName,
      };
      saveLocalWallet(user.uid, merged);
      return merged;
    }
  } catch (err) {
    console.warn("[FaceShift] Firestore sync fallback to local wallet:", err.message);
    saveLocalWallet(user.uid, defaultProfile);
    return defaultProfile;
  }
}

/**
 * Subscribe to user profile & credits in real time.
 */
export function subscribeToUserProfile(uid, onUpdate) {
  if (!uid) return () => {};

  const local = getLocalWallet(uid);
  if (local) onUpdate(local);

  try {
    const userRef = doc(db, "users", uid);
    const unsub = onSnapshot(
      userRef,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data();
          const normalized = {
            ...data,
            subscribed: data.subscribed === true || data.subscribed === "true",
          };
          saveLocalWallet(uid, normalized);
          onUpdate(normalized);
        }
      },
      () => {
        const fallback = getLocalWallet(uid);
        if (fallback) onUpdate(fallback);
      }
    );
    return unsub;
  } catch {
    return () => {};
  }
}

/**
 * Update user profile fields (writes only `patch` to Firestore so remote fields like `subscribed` are never overwritten by stale local cache)
 */
export async function updateUserWallet(uid, patch) {
  if (!uid) return null;
  const current = getLocalWallet(uid) || { uid, creditsZar: 0, transactions: [] };
  const updatedAt = new Date().toISOString();
  const updated = {
    ...current,
    ...patch,
    updatedAt,
  };
  saveLocalWallet(uid, updated);

  try {
    const userRef = doc(db, "users", uid);
    await setDoc(userRef, { ...patch, updatedAt }, { merge: true });
  } catch {}
  return updated;
}

/**
 * Add top-up credits in Rands (ZAR)
 */
export async function topUpUserCredits(uid, amountZar, methodLabel = "Card Top-Up", bonusZar = 0) {
  const current = getLocalWallet(uid) || { uid, creditsZar: 0, transactions: [] };
  const totalAdded = Number(amountZar) + Number(bonusZar);
  const newBalance = Math.max(0, Number((current.creditsZar || 0) + totalAdded));
  const tx = {
    id: `topup_${Date.now()}`,
    type: "topup",
    title: bonusZar > 0 ? `${methodLabel} (+R${bonusZar} Bonus)` : methodLabel,
    amountZar: totalAdded,
    paidZar: Number(amountZar),
    timestamp: new Date().toISOString(),
  };
  const transactions = [tx, ...(current.transactions || [])].slice(0, 30);
  return updateUserWallet(uid, {
    creditsZar: newBalance,
    transactions,
  });
}

/**
 * Deduct usage credits based on active model's 2x API rate
 */
export async function deductUsageCredits(uid, amountZar, secondsDelta = 1) {
  const current = getLocalWallet(uid) || { uid, creditsZar: 0, totalMinutesUsed: 0 };
  const newBalance = Math.max(0, Number(((current.creditsZar || 0) - amountZar).toFixed(4)));
  const newMinutes = Number(((current.totalMinutesUsed || 0) + secondsDelta / 60).toFixed(4));
  return updateUserWallet(uid, {
    creditsZar: newBalance,
    totalMinutesUsed: newMinutes,
  });
}

/**
 * Fetch and subscribe to platform API keys from Firestore `secrets/{provider}` collection
 * ("decart" or "gemini")
 */
export async function fetchPlatformApiKey(provider = "decart") {
  try {
    const secretRef = doc(db, "secrets", provider);
    const snap = await getDoc(secretRef);
    if (snap.exists()) {
      const data = snap.data();
      return data?.apiKey || "";
    }
  } catch (err) {
    console.warn(`[FaceShift] Could not fetch secrets/${provider}:`, err.message);
  }
  return "";
}

/**
 * Fetch and live-subscribe to remote Deep-Live-Cam GPU tunnel URL from `config/gpu`.
 * Prevents hardcoding ephemeral trycloudflare URLs into distributed desktop builds.
 */
export async function fetchRemoteGpuUrl() {
  try {
    const configRef = doc(db, "config", "gpu");
    const snap = await getDoc(configRef);
    if (snap.exists()) {
      const data = snap.data();
      return data?.url || "";
    }
  } catch (err) {
    console.warn("[FaceShift] Could not fetch config/gpu:", err.message);
  }
  return "";
}

export function subscribeToRemoteGpuUrl(onUrlChange) {
  try {
    const configRef = doc(db, "config", "gpu");
    return onSnapshot(
      configRef,
      (snap) => {
        if (snap.exists()) {
          const u = snap.data()?.url;
          if (u && typeof onUrlChange === "function") {
            onUrlChange(u);
          }
        }
      },
      (err) => {
        console.warn("[FaceShift] config/gpu snapshot error:", err.message);
      }
    );
  } catch {
    return () => {};
  }
}

export function subscribeToPlatformApiKey(onKeyChange, provider = "decart") {
  try {
    const secretRef = doc(db, "secrets", provider);
    return onSnapshot(
      secretRef,
      (snap) => {
        if (snap.exists()) {
          onKeyChange(snap.data()?.apiKey || "");
        }
      },
      (err) => {
        console.warn(`[FaceShift] secrets/${provider} snapshot error:`, err.message);
      }
    );
  } catch {
    return () => {};
  }
}

// --- Auth Helpers ---

export async function registerWithEmail({ name, email, password }) {
  const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
  if (name?.trim()) {
    await updateProfile(cred.user, { displayName: name.trim() });
  }
  await ensureUserProfile(cred.user, name?.trim());
  return cred.user;
}

export async function loginWithEmail({ email, password }) {
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  await ensureUserProfile(cred.user);
  return cred.user;
}

export async function loginWithGoogle() {
  // In Electron: open the user's default system browser where their Google accounts are already logged in
  if (typeof window !== "undefined" && window.electronAPI?.loginWithGoogleExternal) {
    const tokens = await window.electronAPI.loginWithGoogleExternal();
    if (!tokens?.idToken && !tokens?.accessToken) {
      throw new Error("Did not receive Google credentials from browser.");
    }
    const credential = GoogleAuthProvider.credential(tokens.idToken || null, tokens.accessToken || null);
    const cred = await signInWithCredential(auth, credential);
    await ensureUserProfile(cred.user);
    return cred.user;
  }

  // Fallback when running directly in a web browser
  const cred = await signInWithPopup(auth, googleProvider);
  await ensureUserProfile(cred.user);
  return cred.user;
}

/**
 * Executed inside the user's system browser when opened via ?externalGoogleAuth=1&callbackPort=...
 */
export async function completeExternalGoogleBrowserAuth(callbackPort) {
  const result = await signInWithPopup(auth, googleProvider);
  const gCred = GoogleAuthProvider.credentialFromResult(result);
  const payload = {
    idToken: gCred?.idToken || null,
    accessToken: gCred?.accessToken || null,
  };
  await fetch(`http://127.0.0.1:${callbackPort}/auth-callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return result.user;
}

export async function resetUserPassword(email) {
  return sendPasswordResetEmail(auth, email.trim());
}

export async function logoutUser() {
  return signOut(auth);
}

export { onAuthStateChanged };
