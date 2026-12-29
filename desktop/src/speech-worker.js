// ==========================================================================
// Slideck Desktop — Off-Thread Sherpa-ONNX Streaming Speech Worker
// Runs inside Electron's utilityProcess so model loading & decoding never
// block the UI or PDF rendering threads.
// ==========================================================================

const fs = require("fs");
const os = require("os");
const path = require("path");
const sherpaOnnx = require("sherpa-onnx-node");

const CONTRACTION_EXPANSIONS = {
  lets: "let's",
  dont: "don't",
  cant: "can't",
  wont: "won't",
  thats: "that's",
  its: "it's",
  im: "i'm",
  were: "we're",
  weve: "we've",
  youre: "you're",
  theyre: "they're",
  heres: "here's"
};

let modelPaths = null;
let tokenSet = null;
let hotwordsFilePath = null;
let currentPhrases = [];
let recognizer = null;
let stream = null;
let sessionActive = false;
let lastEmittedText = "";
let activeHotwordsSignature = "";

function send(message) {
  if (process.parentPort) {
    process.parentPort.postMessage(message);
  }
}

function findModelFiles(modelDir) {
  if (!modelDir || !fs.existsSync(modelDir)) return null;
  const entries = fs.readdirSync(modelDir);

  const encoder =
    entries.find((f) => /^encoder.*\.int8\.onnx$/i.test(f)) ||
    entries.find((f) => /^encoder.*\.onnx$/i.test(f));
  const decoder =
    entries.find((f) => /^decoder.*\.onnx$/i.test(f) && !/\.int8\.onnx$/i.test(f)) ||
    entries.find((f) => /^decoder.*\.int8\.onnx$/i.test(f));
  const joiner =
    entries.find((f) => /^joiner.*\.int8\.onnx$/i.test(f)) ||
    entries.find((f) => /^joiner.*\.onnx$/i.test(f));
  const tokens = entries.find((f) => f === "tokens.txt");

  if (!encoder || !decoder || !joiner || !tokens) return null;

  return {
    encoder: path.join(modelDir, encoder),
    decoder: path.join(modelDir, decoder),
    joiner: path.join(modelDir, joiner),
    tokens: path.join(modelDir, tokens)
  };
}

function loadTokenSet(tokensPath) {
  const lines = fs.readFileSync(tokensPath, "utf8").split(/\r?\n/);
  const set = new Set();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const token = trimmed.split(/\s+/)[0];
    if (token && !token.startsWith("<")) {
      set.add(token);
    }
  }
  return set;
}

function encodePhraseToTokens(phrase, tokens) {
  const words = String(phrase || "")
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (words.length === 0) return null;

  const encoded = [];
  for (const word of words) {
    const piece = "\u2581" + word;
    let cursor = 0;
    while (cursor < piece.length) {
      let matched = null;
      for (let end = piece.length; end > cursor; end--) {
        const candidate = piece.slice(cursor, end);
        if (tokens.has(candidate)) {
          matched = candidate;
          cursor = end;
          break;
        }
      }
      if (!matched) {
        return null;
      }
      encoded.push(matched);
    }
  }

  return encoded.length > 0 ? encoded.join(" ") : null;
}

function expandPhraseVariants(phrases) {
  const variants = new Set();
  for (const raw of phrases || []) {
    const cleaned = String(raw || "").trim().toLowerCase();
    if (!cleaned) continue;
    variants.add(cleaned);

    const words = cleaned.split(/\s+/);
    let hasContraction = false;
    const expanded = words.map((w) => {
      if (CONTRACTION_EXPANSIONS[w]) {
        hasContraction = true;
        return CONTRACTION_EXPANSIONS[w];
      }
      return w;
    });
    if (hasContraction) {
      variants.add(expanded.join(" "));
    }
  }
  return Array.from(variants);
}

function writeHotwordsFile(phrases) {
  if (!hotwordsFilePath || !tokenSet) return { hasHotwords: false, signature: "" };

  const variants = expandPhraseVariants(phrases);
  const lines = [];
  const seen = new Set();

  for (const phrase of variants) {
    const encoded = encodePhraseToTokens(phrase, tokenSet);
    if (encoded && !seen.has(encoded)) {
      seen.add(encoded);
      lines.push(encoded);
    }
  }

  const signature = lines.join("\n");
  if (lines.length === 0) {
    return { hasHotwords: false, signature: "" };
  }

  fs.mkdirSync(path.dirname(hotwordsFilePath), { recursive: true });
  fs.writeFileSync(hotwordsFilePath, signature + "\n", "utf8");
  return { hasHotwords: true, signature };
}

function buildRecognizer(phrases) {
  if (!modelPaths) {
    throw new Error("Offline Sherpa-ONNX model files not found.");
  }

  const { hasHotwords, signature } = writeHotwordsFile(phrases);
  if (recognizer && signature === activeHotwordsSignature) {
    return;
  }

  const cpuCount = Math.max(1, (os.cpus() || []).length);
  const numThreads = Math.min(4, Math.max(2, Math.floor(cpuCount / 2)));

  const baseConfig = {
    featConfig: {
      sampleRate: 16000,
      featureDim: 80
    },
    modelConfig: {
      transducer: {
        encoder: modelPaths.encoder,
        decoder: modelPaths.decoder,
        joiner: modelPaths.joiner
      },
      tokens: modelPaths.tokens,
      numThreads,
      provider: "cpu",
      debug: 0
    },
    decodingMethod: hasHotwords ? "modified_beam_search" : "greedy_search",
    maxActivePaths: 4,
    enableEndpoint: 1,
    // Generous silence thresholds so normal speaking pauses never drop words
    // in the 480ms lookahead buffer, while long quiet pauses still reset cleanly.
    rule1MinTrailingSilence: 3.0,
    rule2MinTrailingSilence: 2.2,
    rule3MinUtteranceLength: 45
  };

  if (hasHotwords) {
    baseConfig.hotwordsFile = hotwordsFilePath;
    baseConfig.hotwordsScore = 1.5;
  }

  let nextRecognizer;
  try {
    nextRecognizer = new sherpaOnnx.OnlineRecognizer(baseConfig);
  } catch (err) {
    if (!hasHotwords) throw err;
    // Fallback to greedy search without hotwords if a custom phrase fails parsing
    const fallbackConfig = {
      ...baseConfig,
      decodingMethod: "greedy_search"
    };
    delete fallbackConfig.hotwordsFile;
    delete fallbackConfig.hotwordsScore;
    nextRecognizer = new sherpaOnnx.OnlineRecognizer(fallbackConfig);
  }

  recognizer = nextRecognizer;
  activeHotwordsSignature = signature;

  if (sessionActive) {
    stream = recognizer.createStream();
    lastEmittedText = "";
  }
}

function handleInit({ modelDir, userDataDir, phrases }) {
  try {
    send({ type: "status", state: "loading", label: "Loading Engine..." });

    const files = findModelFiles(modelDir);
    if (!files) {
      throw new Error(`Offline Sherpa-ONNX model files missing in ${modelDir}`);
    }

    modelPaths = files;
    tokenSet = loadTokenSet(files.tokens);
    hotwordsFilePath = path.join(userDataDir, "slideck-hotwords.txt");
    currentPhrases = Array.isArray(phrases) ? phrases : [];

    buildRecognizer(currentPhrases);

    send({
      type: "status",
      state: "ready",
      label: "Offline Ready",
      version: sherpaOnnx.version
    });
  } catch (err) {
    send({
      type: "status",
      state: "error",
      label: "Engine Error",
      error: err && err.message ? err.message : String(err)
    });
  }
}

function handleStartSession() {
  if (!recognizer) return;
  sessionActive = true;
  stream = recognizer.createStream();
  lastEmittedText = "";
}

function handleStopSession() {
  sessionActive = false;
  stream = null;
  lastEmittedText = "";
}

function handleResetStream() {
  if (!recognizer || !sessionActive) return;
  if (stream) {
    recognizer.reset(stream);
  } else {
    stream = recognizer.createStream();
  }
  lastEmittedText = "";
}

function handleUpdatePhrases({ phrases }) {
  currentPhrases = Array.isArray(phrases) ? phrases : [];
  if (!modelPaths || !recognizer) return;

  try {
    const { signature } = writeHotwordsFile(currentPhrases);
    if (signature === activeHotwordsSignature) return;
    buildRecognizer(currentPhrases);
  } catch (err) {
    console.warn("[speech-worker] Failed to rebuild hotwords:", err);
  }
}

function handleAudioChunk({ samples, sampleRate }) {
  if (!sessionActive || !recognizer || !stream || !samples) return;

  let floatSamples;
  if (samples instanceof Float32Array) {
    floatSamples = samples;
  } else if (ArrayBuffer.isView(samples)) {
    floatSamples = new Float32Array(
      samples.buffer,
      samples.byteOffset,
      Math.floor(samples.byteLength / 4)
    );
  } else if (samples instanceof ArrayBuffer) {
    floatSamples = new Float32Array(samples);
  } else {
    return;
  }

  if (floatSamples.length === 0) return;

  try {
    stream.acceptWaveform({
      sampleRate: Number(sampleRate) || 16000,
      samples: floatSamples
    });

    while (recognizer.isReady(stream)) {
      recognizer.decode(stream);
    }

    const result = recognizer.getResult(stream);
    const text = result && result.text ? result.text.trim() : "";
    const isEndpoint = recognizer.isEndpoint(stream);

    if (text && (text !== lastEmittedText || isEndpoint)) {
      lastEmittedText = text;
      send({
        type: "transcript",
        text,
        isFinal: isEndpoint
      });
    }

    if (isEndpoint) {
      recognizer.reset(stream);
      lastEmittedText = "";
    }
  } catch (err) {
    console.warn("[speech-worker] Decode error:", err);
  }
}

if (process.parentPort) {
  process.parentPort.on("message", (event) => {
    const msg = event && event.data ? event.data : null;
    if (!msg || !msg.type) return;

    switch (msg.type) {
      case "init":
        handleInit(msg);
        break;
      case "start-session":
        handleStartSession();
        break;
      case "stop-session":
        handleStopSession();
        break;
      case "reset-stream":
        handleResetStream();
        break;
      case "update-phrases":
        handleUpdatePhrases(msg);
        break;
      case "audio-chunk":
        handleAudioChunk(msg);
        break;
      case "shutdown":
        handleStopSession();
        process.exit(0);
        break;
      default:
        break;
    }
  });
}
