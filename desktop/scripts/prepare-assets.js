const fs = require("fs");
const path = require("path");
const https = require("https");
const { execFileSync } = require("child_process");

const DESKTOP_ROOT = path.resolve(__dirname, "..");
const NODE_MODULES = path.join(DESKTOP_ROOT, "node_modules");
const VENDOR_PDFJS = path.join(DESKTOP_ROOT, "src", "vendor", "pdfjs");
const LEGACY_VENDOR_VOSK = path.join(DESKTOP_ROOT, "src", "vendor", "vosk");
const MODELS_DIR = path.join(DESKTOP_ROOT, "resources", "models");

// Sherpa-ONNX streaming English Transducer (NVIDIA NeMo FastConformer 480ms int8,
// trained on multi-accent real-world English: Common Voice, VCTK, People's Speech,
// Switchboard, VoxPopuli, LibriSpeech, etc. — CC-BY-4.0)
const MODEL_NAME = "sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-480ms-int8";
const MODEL_DIR = path.join(MODELS_DIR, MODEL_NAME);
const MODEL_ARCHIVE = `${MODEL_NAME}.tar.bz2`;
const MODEL_URLS = [
  `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${MODEL_ARCHIVE}`
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyVendorFiles() {
  ensureDir(VENDOR_PDFJS);

  const pdfSrc = path.join(NODE_MODULES, "pdfjs-dist", "build");
  fs.copyFileSync(
    path.join(pdfSrc, "pdf.min.js"),
    path.join(VENDOR_PDFJS, "pdf.min.js")
  );
  fs.copyFileSync(
    path.join(pdfSrc, "pdf.worker.min.js"),
    path.join(VENDOR_PDFJS, "pdf.worker.min.js")
  );

  // Clean up legacy Vosk vendor folder if upgrading from an older checkout
  if (fs.existsSync(LEGACY_VENDOR_VOSK)) {
    fs.rmSync(LEGACY_VENDOR_VOSK, { recursive: true, force: true });
  }

  console.log("[prepare-assets] Copied local pdf.js into src/vendor/pdfjs/");
}

function downloadFile(url, destPath, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) {
      reject(new Error(`Too many redirects for ${url}`));
      return;
    }

    const req = https.get(
      url,
      { headers: { "User-Agent": "Slideck-Desktop-Asset-Fetcher/1.0" } },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          downloadFile(nextUrl, destPath, redirects + 1).then(resolve, reject);
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} while downloading ${url}`));
          return;
        }

        const total = Number(res.headers["content-length"] || 0);
        let received = 0;
        let lastPct = -1;

        const fileStream = fs.createWriteStream(destPath);
        res.on("data", (chunk) => {
          received += chunk.length;
          if (total > 0) {
            const pct = Math.floor((received / total) * 100);
            if (pct >= lastPct + 5 || pct === 100) {
              lastPct = pct;
              const recMb = (received / (1024 * 1024)).toFixed(1);
              const totMb = (total / (1024 * 1024)).toFixed(1);
              process.stdout.write(
                `\r[prepare-assets] Downloading Sherpa-ONNX model... ${pct}% (${recMb}/${totMb} MB)`
              );
            }
          }
        });

        res.pipe(fileStream);

        fileStream.on("finish", () => {
          fileStream.close(() => {
            if (total > 0) process.stdout.write("\n");
            resolve();
          });
        });

        fileStream.on("error", (err) => {
          fs.unlink(destPath, () => reject(err));
        });
      }
    );

    req.on("error", (err) => reject(err));
  });
}

function findModelFiles(dir) {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir);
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
  const encSize = fs.statSync(path.join(dir, encoder)).size;
  if (encSize < 10 * 1024 * 1024) return null;

  return { encoder, decoder, joiner, tokens };
}

function getDirSizeMb(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += getDirSizeMb(full) * 1024 * 1024;
    else total += fs.statSync(full).size;
  }
  return total / (1024 * 1024);
}

function cleanupLegacyVoskModels() {
  if (!fs.existsSync(MODELS_DIR)) return;
  for (const name of fs.readdirSync(MODELS_DIR)) {
    if (name.startsWith("vosk-")) {
      fs.rmSync(path.join(MODELS_DIR, name), { recursive: true, force: true });
      console.log(`[prepare-assets] Removed legacy Vosk model: ${name}`);
    }
  }
}

async function ensureSpeechModel() {
  ensureDir(MODELS_DIR);
  cleanupLegacyVoskModels();

  const existing = findModelFiles(MODEL_DIR);
  if (existing) {
    const sizeMb = getDirSizeMb(MODEL_DIR).toFixed(1);
    console.log(
      `[prepare-assets] Offline Sherpa-ONNX model ready (${sizeMb} MB): ${MODEL_NAME}`
    );
    return;
  }

  const tmpArchive = path.join(MODELS_DIR, `${MODEL_ARCHIVE}.tmp`);
  const extractDir = path.join(MODELS_DIR, "_extract_tmp");

  try {
    let downloaded = false;
    let lastErr = null;
    for (const url of MODEL_URLS) {
      try {
        console.log(`[prepare-assets] Fetching offline speech model: ${url}`);
        await downloadFile(url, tmpArchive);
        if (fs.statSync(tmpArchive).size > 20 * 1024 * 1024) {
          downloaded = true;
          break;
        }
      } catch (err) {
        lastErr = err;
        console.warn(`[prepare-assets] Mirror failed (${err.message})`);
      }
      if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive);
    }

    if (!downloaded) {
      throw lastErr || new Error("Failed to download Sherpa-ONNX speech model.");
    }

    fs.rmSync(extractDir, { recursive: true, force: true });
    ensureDir(extractDir);

    console.log("[prepare-assets] Extracting Sherpa-ONNX model archive...");
    execFileSync("tar", ["-xjf", tmpArchive, "-C", extractDir], {
      stdio: "inherit"
    });

    const extractedModelDir = path.join(extractDir, MODEL_NAME);
    if (!fs.existsSync(extractedModelDir)) {
      throw new Error(`Expected extracted folder ${MODEL_NAME} not found.`);
    }

    // Remove sample wavs not needed at runtime to keep the installer lean
    const testWavsDir = path.join(extractedModelDir, "test_wavs");
    if (fs.existsSync(testWavsDir)) {
      fs.rmSync(testWavsDir, { recursive: true, force: true });
    }

    if (!findModelFiles(extractedModelDir)) {
      throw new Error("Extracted Sherpa-ONNX model is missing required ONNX/tokens files.");
    }

    fs.rmSync(MODEL_DIR, { recursive: true, force: true });
    fs.renameSync(extractedModelDir, MODEL_DIR);

    const sizeMb = getDirSizeMb(MODEL_DIR).toFixed(1);
    console.log(
      `[prepare-assets] Offline Sherpa-ONNX model installed (${sizeMb} MB): ${MODEL_NAME}`
    );
  } finally {
    fs.rmSync(tmpArchive, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

async function main() {
  copyVendorFiles();
  await ensureSpeechModel();
}

main().catch((err) => {
  console.error("[prepare-assets] Failed:", err);
  process.exit(1);
});
