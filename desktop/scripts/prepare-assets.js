const fs = require("fs");
const path = require("path");
const https = require("https");
const { execFileSync } = require("child_process");

const DESKTOP_ROOT = path.resolve(__dirname, "..");
const NODE_MODULES = path.join(DESKTOP_ROOT, "node_modules");
const VENDOR_PDFJS = path.join(DESKTOP_ROOT, "src", "vendor", "pdfjs");
const VENDOR_VOSK = path.join(DESKTOP_ROOT, "src", "vendor", "vosk");
const MODELS_DIR = path.join(DESKTOP_ROOT, "resources", "models");

const MODEL_NAME = "vosk-model-small-en-us-0.15";
const MODEL_TAR_GZ = path.join(MODELS_DIR, `${MODEL_NAME}.tar.gz`);
const MODEL_URLS = [
  `https://ccoreilly.github.io/vosk-browser/models/${MODEL_NAME}.tar.gz`,
  `https://alphacephei.com/vosk/models/${MODEL_NAME}.zip`
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyVendorFiles() {
  ensureDir(VENDOR_PDFJS);
  ensureDir(VENDOR_VOSK);

  const pdfSrc = path.join(NODE_MODULES, "pdfjs-dist", "build");
  fs.copyFileSync(
    path.join(pdfSrc, "pdf.min.js"),
    path.join(VENDOR_PDFJS, "pdf.min.js")
  );
  fs.copyFileSync(
    path.join(pdfSrc, "pdf.worker.min.js"),
    path.join(VENDOR_PDFJS, "pdf.worker.min.js")
  );

  const voskSrc = path.join(NODE_MODULES, "vosk-browser", "dist", "vosk.js");
  fs.copyFileSync(voskSrc, path.join(VENDOR_VOSK, "vosk.js"));

  console.log("[prepare-assets] Copied local pdf.js and vosk-browser into src/vendor/");
}

function downloadFile(url, destPath, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) {
      reject(new Error(`Too many redirects for ${url}`));
      return;
    }

    const req = https.get(url, (res) => {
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
          if (pct >= lastPct + 10 || pct === 100) {
            lastPct = pct;
            process.stdout.write(`\r[prepare-assets] Downloading model... ${pct}%`);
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
    });

    req.on("error", (err) => reject(err));
  });
}

async function ensureSpeechModel() {
  ensureDir(MODELS_DIR);

  if (fs.existsSync(MODEL_TAR_GZ) && fs.statSync(MODEL_TAR_GZ).size > 20 * 1024 * 1024) {
    const sizeMb = (fs.statSync(MODEL_TAR_GZ).size / (1024 * 1024)).toFixed(1);
    console.log(`[prepare-assets] Offline speech model ready (${sizeMb} MB): ${MODEL_NAME}.tar.gz`);
    return;
  }

  // Try direct pre-packed tar.gz first
  const tmpTar = `${MODEL_TAR_GZ}.tmp`;
  try {
    console.log(`[prepare-assets] Fetching offline speech model: ${MODEL_URLS[0]}`);
    await downloadFile(MODEL_URLS[0], tmpTar);
    if (fs.statSync(tmpTar).size > 20 * 1024 * 1024) {
      fs.renameSync(tmpTar, MODEL_TAR_GZ);
      const sizeMb = (fs.statSync(MODEL_TAR_GZ).size / (1024 * 1024)).toFixed(1);
      console.log(`[prepare-assets] Offline speech model saved (${sizeMb} MB).`);
      return;
    }
    fs.unlinkSync(tmpTar);
  } catch (err) {
    if (fs.existsSync(tmpTar)) fs.unlinkSync(tmpTar);
    console.warn(`[prepare-assets] Primary mirror failed (${err.message}), trying Alphacephei zip...`);
  }

  // Fallback: download official Alphacephei zip and convert to tar.gz using built-in tar
  const tmpZip = path.join(MODELS_DIR, `${MODEL_NAME}.zip`);
  const extractDir = path.join(MODELS_DIR, "_extract_tmp");
  try {
    console.log(`[prepare-assets] Fetching official Vosk zip: ${MODEL_URLS[1]}`);
    await downloadFile(MODEL_URLS[1], tmpZip);

    fs.rmSync(extractDir, { recursive: true, force: true });
    ensureDir(extractDir);

    if (process.platform === "win32") {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Expand-Archive -Path "${tmpZip}" -DestinationPath "${extractDir}" -Force`
        ],
        { stdio: "inherit" }
      );
    } else {
      execFileSync("unzip", ["-q", tmpZip, "-d", extractDir], { stdio: "inherit" });
    }

    console.log("[prepare-assets] Repacking model into .tar.gz for offline WASM engine...");
    execFileSync("tar", ["-czf", tmpTar, "-C", extractDir, MODEL_NAME], {
      stdio: "inherit"
    });

    fs.renameSync(tmpTar, MODEL_TAR_GZ);
    const sizeMb = (fs.statSync(MODEL_TAR_GZ).size / (1024 * 1024)).toFixed(1);
    console.log(`[prepare-assets] Offline speech model repacked (${sizeMb} MB).`);
  } finally {
    fs.rmSync(tmpZip, { force: true });
    fs.rmSync(extractDir, { recursive: true, force: true });
    if (fs.existsSync(tmpTar)) fs.rmSync(tmpTar, { force: true });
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
