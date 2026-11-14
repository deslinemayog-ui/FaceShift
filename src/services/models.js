/**
 * AI Models (Decart Realtime + Google Flow / Gemini Veo Video Animator) & Live 2x Pricing Service
 *
 * FaceShift charges 2x the underlying API base rate (MARKUP_MULTIPLIER = 2)
 * when using FaceShift Credits, or $0 / R0 when users provide their own API key.
 */

export const DEFAULT_MODEL_ID = "lucy-2.6";
export const DEFAULT_GOOGLE_MODEL_ID = "gemini-2.5-flash-image";
export const MARKUP_MULTIPLIER = 2;

export const DECART_MODELS = [
  {
    id: "lucy-2.6",
    provider: "decart",
    name: "Lucy 2.6 (Latest Flagship)",
    sdkModelName: "lucy-2.6",
    category: "Realtime Video & Face Editing",
    supportsFast: true,
    requiresImage: false,
    resolutions: ["720p", "1080p"],
    baseUsdPerSec: { standard: 0.02, fast: 0.04 },
    defaultPrompt: "Substitute the character in the video with the person in the reference image.",
  },
  {
    id: "lucy-2.5",
    provider: "decart",
    name: "Lucy 2.5",
    sdkModelName: "lucy-2.5",
    category: "Realtime Video & Face Editing",
    supportsFast: true,
    requiresImage: false,
    resolutions: ["720p", "1080p"],
    baseUsdPerSec: { standard: 0.02, fast: 0.04 },
    defaultPrompt: "Substitute the character in the video with the person in the reference image.",
  },
  {
    id: "lucy-2.1",
    provider: "decart",
    name: "Lucy 2.1",
    sdkModelName: "lucy-2.1",
    category: "Realtime Video Editing",
    supportsFast: false,
    requiresImage: false,
    resolutions: ["720p"],
    baseUsdPerSec: { standard: 0.02, fast: 0.02 },
    defaultPrompt: "Substitute the character in the video with the person in the reference image.",
  },
  {
    id: "lucy-vton-3.6",
    provider: "decart",
    name: "Lucy VTON 3.6 (Virtual Try-On)",
    sdkModelName: "lucy-vton-3.6",
    category: "Realtime Virtual Try-On",
    supportsFast: true,
    requiresImage: true,
    resolutions: ["720p", "1080p"],
    baseUsdPerSec: { standard: 0.02, fast: 0.04 },
    defaultPrompt: "Put the outfit and styling from the reference image onto the person in the video.",
  },
  {
    id: "lucy-vton-3.5",
    provider: "decart",
    name: "Lucy VTON 3.5 (Virtual Try-On)",
    sdkModelName: "lucy-vton-3.5",
    category: "Realtime Virtual Try-On",
    supportsFast: true,
    requiresImage: true,
    resolutions: ["720p"],
    baseUsdPerSec: { standard: 0.02, fast: 0.04 },
    defaultPrompt: "Put the outfit from the reference image onto the person in the video.",
  },
  {
    id: "lucy-restyle-2",
    provider: "decart",
    name: "Lucy Restyle 2 (Style Transfer)",
    sdkModelName: "lucy-restyle-2",
    category: "Realtime Style Transfer",
    supportsFast: false,
    requiresImage: false,
    resolutions: ["720p"],
    baseUsdPerSec: { standard: 0.01, fast: 0.01 },
    defaultPrompt: "Transform the video into a cinematic stylized aesthetic.",
  },
  {
    id: "lucy-latest",
    provider: "decart",
    name: "Lucy Latest (Auto-Update Alias)",
    sdkModelName: "lucy-latest",
    category: "Realtime Video Editing",
    supportsFast: true,
    requiresImage: false,
    resolutions: ["720p", "1080p"],
    baseUsdPerSec: { standard: 0.02, fast: 0.04 },
    defaultPrompt: "Substitute the character in the video with the person in the reference image.",
  },
];

export const GOOGLE_VIDEO_MODELS = [
  {
    id: "gemini-2.5-flash-image",
    provider: "google",
    name: "Gemini 2.5 Flash Animator (Fast Action Video)",
    category: "Google Gemini Animator",
    durations: [4, 6, 8],
    aspectRatios: ["16:9", "9:16"],
    baseUsdPerSec: 0.04,
    description: "Synthesizes multi-stage portrait action frames with Gemini 2.5 Flash and renders 30fps video.",
  },
  {
    id: "gemini-3.1-flash-image",
    provider: "google",
    name: "Gemini 3.1 Flash Animator (HD Motion & Poses)",
    category: "Google Gemini Animator",
    durations: [4, 6, 8],
    aspectRatios: ["16:9", "9:16"],
    baseUsdPerSec: 0.05,
    description: "High-detail Gemini 3.1 Flash portrait action synthesis for realistic gestures and head turns.",
  },
  {
    id: "gemini-3-pro-image",
    provider: "google",
    name: "Gemini 3 Pro Animator (Studio Realism)",
    category: "Google Gemini Animator",
    durations: [4, 6, 8],
    aspectRatios: ["16:9", "9:16"],
    baseUsdPerSec: 0.08,
    description: "Flagship Gemini 3 Pro portrait action synthesis with lifelike expressions and lighting.",
  },
  {
    id: "veo-2.0-generate-001",
    provider: "google",
    name: "Google Veo 2 (Image-to-Video + Auto-Fallback)",
    category: "Google Flow / Veo",
    durations: [5, 6, 8],
    aspectRatios: ["16:9", "9:16"],
    baseUsdPerSec: 0.35,
    description: "Uses Veo 2 when enabled on key, or automatically falls back to Gemini Action Animator.",
  },
];

export const GOOGLE_ANIMATION_PRESETS = [
  {
    id: "talk",
    label: "🗣️ Natural Talk",
    badge: "Popular",
    loopMode: "loop",
    prompt:
      "The person in the image speaks naturally and confidently to the webcam, with realistic lip movements, subtle head nods, natural eye blinking, and warm facial expressions, steady 16:9 webcam framing, realistic indoor lighting.",
  },
  {
    id: "talk_cough",
    label: "🤧 Talk & Cough",
    badge: "Action",
    loopMode: "once_to_idle",
    prompt:
      "The person in the image speaks naturally to the webcam for a moment, pauses to politely cough into their hand and clear their throat, then looks back into the camera lens with a slight apologetic smile and continues listening, realistic webcam video.",
  },
  {
    id: "kyc_liveness",
    label: "🪪 KYC / Liveness Pose",
    badge: "Verification",
    loopMode: "once_to_idle",
    prompt:
      "The person in the image looks directly into the camera lens, slowly turns their head slightly to the left, then slowly turns slightly to the right, returns to center, nods affirmatively, and blinks naturally under clear even lighting.",
  },
  {
    id: "idle_listen",
    label: "👂 Idle Listening Loop",
    badge: "Seamless Loop",
    loopMode: "loop",
    prompt:
      "The person in the image listens attentively on a video call, maintaining natural eye contact with the camera, calm breathing, natural blinking, and occasional subtle approving head nods, steady webcam framing.",
  },
  {
    id: "wave_greet",
    label: "👋 Wave & Greeting",
    badge: "Intro",
    loopMode: "once_to_idle",
    prompt:
      "The person in the image smiles warmly at the webcam, raises a hand to give a friendly natural wave hello, says a brief greeting, and settles into a calm attentive posture.",
  },
  {
    id: "sip_coffee",
    label: "☕ Sip Coffee",
    badge: "Natural",
    loopMode: "once_to_idle",
    prompt:
      "The person in the image casually raises a coffee mug to take a small sip while watching the screen, lowers the cup out of frame, and nods thoughtfully at the webcam.",
  },
  {
    id: "laugh_agree",
    label: "😄 Laugh & Agree",
    badge: "Reaction",
    loopMode: "once_to_idle",
    prompt:
      "The person in the image reacts with a genuine warm smile and light chuckle, nodding in agreement with what is being said on the video call, realistic webcam framing.",
  },
  {
    id: "thinking_notes",
    label: "🤔 Thinking & Notes",
    badge: "Meeting",
    loopMode: "loop",
    prompt:
      "The person in the image looks thoughtfully at the screen, glances down briefly as if writing a quick note on their desk, then looks back up into the webcam with an engaged expression.",
  },
  {
    id: "thumbs_up",
    label: "👍 Thumbs Up",
    badge: "Gesture",
    loopMode: "once_to_idle",
    prompt:
      "The person in the image smiles approvingly, gives a clear friendly thumbs-up gesture toward the webcam, nods, and returns to a calm listening posture.",
  },
  {
    id: "deep_focus",
    label: "🎧 Deep Focus / Work",
    badge: "Idle",
    loopMode: "loop",
    prompt:
      "The person in the image focuses intently on their monitor with subtle natural eye movement as if reading a document during a live call, natural blinking and micro-movements.",
  },
];

export const DEFAULT_PRICING_STATE = {
  markupMultiplier: MARKUP_MULTIPLIER,
  usdToZar: 18.5,
  source: "docs.platform.decart.ai",
  baseRatesUsdPerSec: {
    "lucy-2.6": { standard: 0.02, fast: 0.04 },
    "lucy-2.5": { standard: 0.02, fast: 0.04 },
    "lucy-2.1": { standard: 0.02, fast: 0.02 },
    "lucy-vton-3.6": { standard: 0.02, fast: 0.04 },
    "lucy-vton-3.5": { standard: 0.02, fast: 0.04 },
    "lucy-restyle-2": { standard: 0.01, fast: 0.01 },
    "lucy-latest": { standard: 0.02, fast: 0.04 },
  },
};

export function getModelById(modelId) {
  return DECART_MODELS.find((m) => m.id === modelId) || DECART_MODELS[0];
}

export function getGoogleModelById(modelId) {
  return GOOGLE_VIDEO_MODELS.find((m) => m.id === modelId) || GOOGLE_VIDEO_MODELS[0];
}

/**
 * Fetch live Decart base pricing & USD->ZAR exchange rate via Electron main or web fetch.
 */
export async function fetchLivePricing() {
  try {
    if (typeof window !== "undefined" && window.electronAPI?.fetchPricing) {
      const data = await window.electronAPI.fetchPricing();
      if (data?.baseRatesUsdPerSec) {
        return { ...DEFAULT_PRICING_STATE, ...data };
      }
    }
    const res = await fetch("https://open.er-api.com/v6/latest/USD");
    if (res.ok) {
      const fx = await res.json();
      if (fx?.rates?.ZAR) {
        return {
          ...DEFAULT_PRICING_STATE,
          usdToZar: Number(fx.rates.ZAR),
          source: "live-api",
        };
      }
    }
  } catch {}
  return DEFAULT_PRICING_STATE;
}

/**
 * Calculate Base API Rate and FaceShift 2x Rate for the chosen Decart model & speed tier.
 */
export function getModelPricing(modelId, speed = "standard", pricingState = DEFAULT_PRICING_STATE) {
  const model = getModelById(modelId);
  const effectiveSpeed = model.supportsFast && speed === "fast" ? "fast" : "standard";
  const rateTable = pricingState?.baseRatesUsdPerSec?.[model.id] || model.baseUsdPerSec;
  const baseUsdPerSec = Number(rateTable?.[effectiveSpeed] ?? 0.02);
  const multiplier = Number(pricingState?.markupMultiplier ?? MARKUP_MULTIPLIER);
  const usdToZar = Number(pricingState?.usdToZar ?? 18.5);

  const userUsdPerSec = Number((baseUsdPerSec * multiplier).toFixed(4));
  const userUsdPerMin = Number((userUsdPerSec * 60).toFixed(2));
  const userZarPerSec = Number((userUsdPerSec * usdToZar).toFixed(4));
  const userZarPerMin = Number((userUsdPerMin * usdToZar).toFixed(2));

  return {
    effectiveSpeed,
    multiplier,
    usdToZar,
    baseUsdPerSec,
    baseUsdPerMin: Number((baseUsdPerSec * 60).toFixed(2)),
    userUsdPerSec,
    userUsdPerMin,
    userZarPerSec,
    userZarPerMin,
  };
}

/**
 * Calculate Google Veo / Gemini video generation cost (Base API rate * 2)
 */
export function getGoogleVideoPricing(modelId, durationSeconds = 5, pricingState = DEFAULT_PRICING_STATE) {
  const model = getGoogleModelById(modelId);
  const baseUsdPerSec = Number(model.baseUsdPerSec ?? 0.35);
  const multiplier = Number(pricingState?.markupMultiplier ?? MARKUP_MULTIPLIER);
  const usdToZar = Number(pricingState?.usdToZar ?? 18.5);
  const dur = Number(durationSeconds || 5);

  const userUsdPerSec = Number((baseUsdPerSec * multiplier).toFixed(2));
  const clipUsd = Number((userUsdPerSec * dur).toFixed(2));
  const clipZar = Number((clipUsd * usdToZar).toFixed(2));

  return {
    durationSeconds: dur,
    baseUsdPerSec,
    userUsdPerSec,
    clipUsd,
    clipZar,
    usdToZar,
  };
}
