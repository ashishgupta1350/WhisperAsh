const test = require("node:test");
const assert = require("node:assert/strict");
const WindowsKeyManager = require("../../src/helpers/windowsKeyManager");
const { loadAudioManager } = require("./harness/audioManager");

test("one Windows listener owns both precision chords and shares a standalone Right Alt binding", () => {
  const manager = new WindowsKeyManager();
  manager.isSupported = true;
  manager.resolveListenerBinary = () => "listener.exe";
  const starts = [];
  manager._startKey = (key, _file, args) => {
    starts.push(args);
    manager.listeners.set(key, { kill() {} });
  };
  manager.setKeys(["RightAlt", "RightControl"]);
  manager.setKeys(["RightAlt", "RightControl"]);
  assert.deepEqual(starts, [["RightControl"], ["--whisperash-shortcuts", "RightAlt"]]);

  const events = [];
  manager.on("whisperash-shortcut", (action) => events.push(action));
  manager.on("key-down", (key, details) => events.push([key, details.held]));
  manager.on("key-up", (key) => events.push([key, "up"]));
  const group = "--whisperash-shortcuts RightAlt";
  manager.handleOutputLine("RETRANSCRIBE", group, "RightAlt");
  manager.handleOutputLine("PRECISE_DICTATION", group, "RightAlt");
  manager.handleOutputLine("SOLO_TAP", group, "RightAlt");
  manager.handleOutputLine("SOLO_HOLD", group, "RightAlt");
  manager.handleOutputLine("KEY_UP", group, "RightAlt");
  assert.deepEqual(events, [
    "retry", "precise", ["RightAlt", false], ["RightAlt", "up"],
    ["RightAlt", true], ["RightAlt", "up"],
  ]);
});

async function loadDictation(t) {
  return loadAudioManager(t, {
    cachePrefix: "whisperash-precision-hotkeys-",
    settingsKey: "__preciseDictationSettings",
    settings: {
      dataRetentionEnabled: true,
      audioRetentionDays: 7,
      cloudTranscriptionProvider: "groq",
      cloudTranscriptionMode: "byok",
    },
    mockModules: {
      "/utils/whisperashRetranscribe": [
        "export const transcribePreciseRecording = (...args) => globalThis.__preciseDictationProvider(...args);",
        "export const requestPreciseTranscript = () => { throw new Error('unexpected direct retry'); };",
        "export const cleanupWhisperAshDictation = () => {};",
        "export const retranscribeDictationEntry = () => { throw new Error('unexpected history retry'); };",
      ].join("\n"),
    },
  });
}

test("precise dictation processes newly captured audio through Gemini and returns the cleaned text", async (t) => {
  const { createManager } = await loadDictation(t);
  const audio = new Blob(["exact mic bytes"], { type: "audio/webm" });
  const occurredAt = new Date().toISOString();
  globalThis.__preciseDictationProvider = async (clip, timestamp) => {
    assert.equal(clip, audio);
    assert.equal(timestamp, occurredAt);
    return { model: "gemini-3.6-flash", rawText: "raw", text: "Cleaned result.", cleanupError: null };
  };
  t.after(() => delete globalThis.__preciseDictationProvider);
  const results = [];
  const manager = createManager({
    isProcessing: true,
    processWithOpenAIAPI: () => assert.fail("the regular Groq route ran"),
    _reportWhisperAshTiming() {},
    onTranscriptionComplete: (result) => results.push(result),
  });
  await manager.processAudio(audio, { preciseDictation: true, analyticsOccurredAt: occurredAt });
  assert.equal(results.length, 1);
  assert.equal(results[0].text, "Cleaned result.");
  assert.equal(results[0].rawText, "raw");
  assert.equal(results[0].preciseDictation, true);
  assert.equal(manager.lastAudioMetadata.model, "gemini-3.6-flash");
  assert.equal(manager.isProcessing, false);
});

test("re-transcribe can recover the local clip even if the first model produced no history entry", async (t) => {
  const { createManager, window } = await loadDictation(t);
  const audio = new Blob(["last take"], { type: "audio/webm" });
  const occurredAt = new Date().toISOString();
  const kept = [];
  const delivered = [];
  const manager = createManager({
    lastWhisperAshRecording: { occurredAt, audio, id: null },
    saveTranscription: async (...args) => { kept.push(args); return true; },
  });
  window.whisperash = { retranscribeDictation: () => assert.fail("no saved row yet") };
  window.electronAPI.getTranscriptions = () => assert.fail("must not fetch unrelated older audio");
  globalThis.__preciseDictationProvider = async (clip) => {
    assert.equal(clip, audio);
    return { model: "gemini-3.6-flash", text: "Recovered.", rawText: "recovered" };
  };
  t.after(() => delete globalThis.__preciseDictationProvider);
  await manager.retryLatestWhisperAshDictation((result) => delivered.push(result.text));
  assert.deepEqual(kept, [["Recovered.", "recovered", { analyticsOccurredAt: occurredAt }]]);
  assert.deepEqual(delivered, ["Recovered."]);
  assert.equal(manager.isProcessing, false);
});
