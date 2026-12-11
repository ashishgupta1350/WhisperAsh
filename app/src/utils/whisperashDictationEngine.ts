// WhisperAsh dictation engine: "gemini" (default) or "groq" (Fast).
//
// Gemini: speech-to-text with gemini-transcribe-1 (your dictionary as custom vocabulary), then the
// cleanup prompt on Gemini 3.5 Flash-Lite. Needs your own Gemini key; in account mode, or with no
// Gemini key, dictation runs on Groq. If a Gemini call fails (busy, quota, network), that step
// falls back to Groq, so a dictation is never lost to a Gemini outage.
// Fast (groq): Groq Whisper large v3 + the Groq cleanup model, as before (about 1 s).
//
// Stored in localStorage and synced with the phone (SYNCED_SETTING_KEYS).

export type DictationEngine = "gemini" | "groq";

export const DICTATION_ENGINE_KEY = "whisperashDictationEngine";
export const GEMINI_TRANSCRIBE_MODEL = "gemini-transcribe-1";
export const GEMINI_CLEANUP_MODEL = "gemini-3.5-flash-lite";

export function getDictationEngine(): DictationEngine {
  try {
    return localStorage.getItem(DICTATION_ENGINE_KEY) === "groq" ? "groq" : "gemini";
  } catch {
    return "gemini";
  }
}

export function setDictationEngine(engine: DictationEngine): void {
  try {
    localStorage.setItem(DICTATION_ENGINE_KEY, engine);
    window.dispatchEvent(new CustomEvent("whisperash-setting-changed", { detail: { key: DICTATION_ENGINE_KEY } }));
  } catch {
    /* storage unavailable */
  }
}
