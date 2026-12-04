// WhisperAsh "Re-transcribe (better model)" for a dictation history entry.
// Main transcribes the saved audio with Gemini; this cleans the
// result up exactly like a normal dictation (Groq openai/gpt-oss-120b, the dictation cleanup
// prompt and Hinglish rules) and saves it, keeping the previous text so it can be undone.
// Never the OpenWhispr cloud. Dependencies are injected so it is unit-tested
// (test/helpers/whisperashRetranscribe.test.js).

export const RETRANSCRIBE_CLEANUP_MODEL = "openai/gpt-oss-120b";
const UNDO_KEY = "whisperashRetranscribeUndo";

export interface RetranscribeEntry {
  id: number;
  text: string;
  raw_text: string | null;
  status?: string;
  error_message?: string | null;
  error_code?: string | null;
}

type DictationStatus = {
  status: "failed" | "discarded" | "completed";
  errorMessage?: string | null;
  errorCode?: string | null;
};

type PreciseResponse = Awaited<ReturnType<NonNullable<Window["whisperash"]>["retranscribeDictation"]>>;

export interface RetranscribeDeps {
  /** IPC: Gemini on the saved audio. */
  transcribe: (id: number) => Promise<PreciseResponse>;
  /** Normal dictation cleanup with the given model on Groq; throws on failure. */
  cleanup: (rawText: string, model: string) => Promise<string>;
  /** IPC: update-transcription-text. */
  save: (id: number, text: string, rawText: string | null, status?: DictationStatus) => Promise<{ success: boolean }>;
  shouldContinue?: () => boolean;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
}

export interface RetranscribeOutcome {
  text: string;
  rawText: string;
  model: string;
  /** Cleanup failed: the entry holds Gemini's transcript as is. */
  cleanupError: string | null;
}

type UndoMap = Record<string, { text: string; raw_text: string | null; previousStatus?: DictationStatus; at: number }>;

function readUndo(storage: RetranscribeDeps["storage"]): UndoMap {
  try {
    return JSON.parse(storage?.getItem(UNDO_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

function writeUndo(storage: RetranscribeDeps["storage"], map: UndoMap) {
  try {
    // Keep the 50 most recent.
    const entries = Object.entries(map)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, 50);
    storage?.setItem(UNDO_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    /* Undo is a convenience; the new text is saved either way */
  }
}

const hasText = (s: string | null | undefined) => !!s && s.trim().length > 0;

export async function cleanupWhisperAshDictation(rawText: string, model = RETRANSCRIBE_CLEANUP_MODEL) {
  const [{ default: ReasoningService }, { getSettings }, { getAgentName }] = await Promise.all([
    import("../services/ReasoningService"),
    import("../stores/settingsStore"),
    import("./agentName"),
  ]);
  const settings = getSettings();
  return ReasoningService.processText(rawText, model, getAgentName(), {
    provider: "groq",
    inferenceScope: "dictationCleanup",
    disableThinking: settings.cleanupDisableThinking,
    reasoningEffort: settings.cleanupReasoningEffort,
    requireCompleteOutput: true,
  });
}

export async function requestPreciseTranscript(
  audio: Blob,
  occurredAt: string,
  shouldContinue?: () => boolean
): Promise<PreciseResponse> {
  const bridge = window.whisperash;
  if (!bridge?.transcribePrecise) throw new Error("Precise dictation is unavailable.");
  const bytes = await audio.arrayBuffer();
  checkCurrent(shouldContinue);
  return bridge.transcribePrecise({ audio: bytes, mimeType: audio.type, occurredAt });
}

export async function transcribePreciseRecording(
  audio: Blob,
  occurredAt: string,
  shouldContinue?: () => boolean
): Promise<RetranscribeOutcome> {
  const result = await requestPreciseTranscript(audio, occurredAt, shouldContinue);
  return finishPreciseDictation(result, cleanupWhisperAshDictation, shouldContinue);
}

function checkCurrent(shouldContinue?: () => boolean) {
  if (shouldContinue && !shouldContinue()) throw new Error("Precise dictation was cancelled.");
}

async function finishPreciseDictation(
  res: PreciseResponse,
  cleanup: RetranscribeDeps["cleanup"],
  shouldContinue?: () => boolean
): Promise<RetranscribeOutcome> {
  checkCurrent(shouldContinue);
  if (!res.ok || !res.result) throw new Error(res.error || "Re-transcribe failed.");
  const rawText = res.result.rawText.trim();
  if (!hasText(rawText)) throw new Error("Gemini returned no text for this recording.");

  let text = rawText;
  let cleanupError: string | null = null;
  try {
    const cleaned = await cleanup(rawText, RETRANSCRIBE_CLEANUP_MODEL);
    if (hasText(cleaned)) text = cleaned.trim();
  } catch (err) {
    cleanupError = (err as Error)?.message || "Cleanup failed";
  }

  checkCurrent(shouldContinue);
  return { text, rawText, model: res.result.model, cleanupError };
}

export async function retranscribeDictationEntry(
  entry: RetranscribeEntry,
  deps: RetranscribeDeps
): Promise<RetranscribeOutcome> {
  const res = await deps.transcribe(entry.id);
  const result = await finishPreciseDictation(res, deps.cleanup, deps.shouldContinue);
  const previousStatus: DictationStatus | undefined =
    entry.status === "failed" || entry.status === "discarded"
      ? { status: entry.status, errorMessage: entry.error_message, errorCode: entry.error_code }
      : undefined;
  const saved = previousStatus
    ? await deps.save(entry.id, result.text, result.rawText, { status: "completed" })
    : await deps.save(entry.id, result.text, result.rawText);
  if (!saved.success) throw new Error("Couldn't save the new text.");

  const undo = readUndo(deps.storage);
  undo[String(entry.id)] = { text: entry.text, raw_text: entry.raw_text, previousStatus, at: Date.now() };
  writeUndo(deps.storage, undo);
  return result;
}

export function canUndoRetranscribe(id: number, storage: RetranscribeDeps["storage"]): boolean {
  return !!readUndo(storage)[String(id)];
}

export async function undoRetranscribe(
  id: number,
  deps: Pick<RetranscribeDeps, "save" | "storage">
): Promise<boolean> {
  const undo = readUndo(deps.storage);
  const previous = undo[String(id)];
  if (!previous) return false;
  const saved = previous.previousStatus
    ? await deps.save(id, previous.text, previous.raw_text, previous.previousStatus)
    : await deps.save(id, previous.text, previous.raw_text);
  if (!saved.success) return false;
  delete undo[String(id)];
  writeUndo(deps.storage, undo);
  return true;
}
