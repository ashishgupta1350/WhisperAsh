const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { transcribeWithGemini4Live } = require("../../src/helpers/whisperashLiveTranscription");

function syntheticWav(seconds) {
  const audio = Buffer.alloc(44 + seconds * 32000);
  audio.write("RIFF");
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  audio.fill(18, 44);
  return audio;
}

function fakeLive(responseForPart) {
  const sockets = [];
  return {
    sockets,
    connect() {
      const part = sockets.length;
      const socket = new EventEmitter();
      sockets.push(socket);
      socket.readyState = 1;
      socket.messages = [];
      socket.emitJson = (message) => socket.emit("message", Buffer.from(JSON.stringify(message)));
      socket.send = (data) => {
        const message = JSON.parse(data);
        socket.messages.push(message);
        if (message.setup) queueMicrotask(() => socket.emitJson({ setupComplete: {} }));
        if (message.realtimeInput?.activityEnd) responseForPart(part, socket);
      };
      socket.terminate = () => { socket.terminated = true; };
      queueMicrotask(() => socket.emit("open"));
      return socket;
    },
  };
}

test("Gemini 4 Live returns the final text for each part in recording order", async () => {
  const fake = fakeLive((part, socket) => {
    socket.emitJson({ serverContent: { interimInputTranscription: { text: "partial" } } });
    setTimeout(() => socket.emitJson({
      serverContent: { inputTranscription: { text: `Section ${part + 1}.` } },
    }), (2 - part) * 10);
  });
  const result = await transcribeWithGemini4Live(syntheticWav(24), fake);
  assert.deepEqual(result, {
    model: "gemini-4-live",
    rawText: "Section 1. Section 2. Section 3.",
  });
  let audioBytes = 0;
  for (const socket of fake.sockets) {
    const [setup, start, audio, end] = socket.messages;
    assert.equal(setup.setup.model, "models/gemini-4-live");
    assert.deepEqual(start, { realtimeInput: { activityStart: {} } });
    assert.deepEqual(end, { realtimeInput: { activityEnd: {} } });
    assert.equal(audio.realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
    audioBytes += Buffer.from(audio.realtimeInput.audio.data, "base64").length;
    assert.equal(socket.terminated, true);
  }
  assert.equal(audioBytes, 24 * 32000);
});

test("a disconnected part fails the retry instead of returning a partial transcript", async () => {
  const fake = fakeLive((part, socket) => {
    if (part === 1) {
      queueMicrotask(() => socket.emit("close"));
    } else {
      socket.emitJson({ serverContent: { inputTranscription: { text: "Some valid text." } } });
    }
  });
  await assert.rejects(transcribeWithGemini4Live(syntheticWav(18), fake), /disconnected/);
  assert.ok(fake.sockets.every((socket) => socket.terminated));
});
