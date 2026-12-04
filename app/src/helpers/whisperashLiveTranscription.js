const WebSocket = require("ws");
const { buildGeminiLiveUrl } = require("./geminiLiveStreaming");
const { convertBufferToWav, getPcm16Mono16kWavData, isPcm16Mono16kWav } = require("./ffmpegUtils");
const { computePcm16Rms } = require("../utils/audioUtils");

const MODEL = "gemini-4-live";
const PCM_BYTES_PER_SECOND = 32000;
const TARGET_PART_BYTES = 9 * PCM_BYTES_PER_SECOND;
const CUT_STEP = 800; // Sample the audio level every 25 ms.
const CUT_SEARCH = PCM_BYTES_PER_SECOND;
const MIN_AUDIBLE_RMS = 0.001;
const PARALLEL_PARTS = 3;
const PART_TIMEOUT_MS = 12000;
const FINAL_SETTLE_MS = 450;

function hasAudibleWindow(pcm) {
  const windowBytes = PCM_BYTES_PER_SECOND / 10;
  for (let offset = 0; offset < pcm.length; offset += windowBytes) {
    if (computePcm16Rms(pcm.subarray(offset, offset + windowBytes)) >= MIN_AUDIBLE_RMS) return true;
  }
  return false;
}

function splitPcm(pcm) {
  const parts = [];
  for (let start = 0; start < pcm.length;) {
    const target = start + TARGET_PART_BYTES;
    let end = pcm.length;
    if (pcm.length - target > 2 * PCM_BYTES_PER_SECOND) {
      end = target;
      let quietest = Infinity;
      // Find a pause near the target so a word can stay on one side of the cut.
      for (let cut = target - CUT_SEARCH; cut <= target + CUT_SEARCH; cut += CUT_STEP) {
        const level = computePcm16Rms(pcm.subarray(cut - CUT_STEP, cut + CUT_STEP));
        if (level < quietest) {
          quietest = level;
          end = cut;
        }
      }
    }
    const part = pcm.subarray(start, end);
    // Skip effectively silent parts, including long pauses at the end.
    if (hasAudibleWindow(part)) parts.push(part);
    start = end;
  }
  return parts;
}

function connectLive(key) {
  const url = buildGeminiLiveUrl({ mode: "byok", token: "" }).split("?")[0];
  return new WebSocket(url, {
    headers: { "x-goog-api-key": key },
    handshakeTimeout: PART_TIMEOUT_MS,
  });
}

function transcribePart(pcm, { key, signal, connect }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const socket = connect(key);
    const finals = [];
    let settled = false;
    let sentEnd = false;
    let settleTimer;
    const deadline = setTimeout(
      () => finish(new Error("Gemini 4 Live did not finish transcribing part of the recording.")),
      PART_TIMEOUT_MS,
    );

    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(settleTimer);
      signal.removeEventListener("abort", abort);
      socket.terminate();
      if (error) reject(error);
      else resolve(finals.join(" "));
    }

    const abort = () => finish(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const send = (message) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify(message), (error) => {
        if (error) finish(new Error("Couldn't send audio to Gemini 4 Live."));
      });
    };
    socket.on("open", () => send({
      setup: {
        model: `models/${MODEL}`,
        generationConfig: { responseModalities: ["AUDIO"] },
        inputAudioTranscription: {},
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        systemInstruction: { parts: [{ text: "Listen to the dictation. Stay silent." }] },
      },
    }));
    socket.on("message", (data) => {
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (message.setupComplete && !sentEnd) {
        send({ realtimeInput: { activityStart: {} } });
        send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcm.toString("base64") } } });
        sentEnd = true;
        send({ realtimeInput: { activityEnd: {} } });
      }
      const text = message.serverContent?.inputTranscription?.text?.trim();
      if (sentEnd && text) {
        finals.push(text);
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => finish(), FINAL_SETTLE_MS);
      }
    });
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      finish(new Error(`Gemini 4 Live rejected the connection (HTTP ${response.statusCode}).`));
    });
    socket.on("error", () => finish(new Error("Couldn't connect to Gemini 4 Live.")));
    socket.on("close", () => finish(new Error("Gemini 4 Live disconnected before the transcript was ready.")));
  });
}

async function transcribeWithGemini4Live(audio, { key, connect = connectLive } = {}) {
  const wav = isPcm16Mono16kWav(audio) ? audio : await convertBufferToWav(audio);
  const parts = splitPcm(getPcm16Mono16kWavData(wav));
  if (!parts.length) throw new Error("No speech was detected in the recording.");
  const results = new Array(parts.length);
  const controller = new AbortController();
  let next = 0;
  async function worker() {
    while (next < parts.length && !controller.signal.aborted) {
      const index = next++;
      try {
        results[index] = await transcribePart(parts[index], { key, signal: controller.signal, connect });
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(parts.length, PARALLEL_PARTS) }, worker));
  return { rawText: results.join(" "), model: MODEL };
}

module.exports = { transcribeWithGemini4Live };
