const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  protocol,
  session,
  shell,
  Menu,
  utilityProcess
} = require("electron");
const path = require("path");
const fs = require("fs");

const MODEL_DIRNAME =
  "sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-480ms-int8";

// Register app:// as a secure, standard origin so getUserMedia, Web Workers,
// AudioWorklet, localStorage, and fetch() all work identically in dev & .exe.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm"
};

function getModelsDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "models");
  }
  return path.join(__dirname, "..", "resources", "models");
}

function getModelDirPath() {
  return path.join(getModelsDir(), MODEL_DIRNAME);
}

function isModelAvailable() {
  const dir = getModelDirPath();
  if (!fs.existsSync(dir)) return false;
  const entries = fs.readdirSync(dir);
  const hasEncoder = entries.some((f) => /^encoder.*\.onnx$/i.test(f));
  const hasDecoder = entries.some((f) => /^decoder.*\.onnx$/i.test(f));
  const hasJoiner = entries.some((f) => /^joiner.*\.onnx$/i.test(f));
  const hasTokens = entries.includes("tokens.txt");
  return hasEncoder && hasDecoder && hasJoiner && hasTokens;
}

function createResponseFromFile(filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return new Response("Not Found", { status: 404 });
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const stat = fs.statSync(filePath);
  const stream = fs.createReadStream(filePath);

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(stat.size),
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-cache"
    }
  });
}

function registerAppProtocol() {
  const srcRoot = path.resolve(__dirname);

  protocol.handle("app", (request) => {
    try {
      const url = new URL(request.url);
      let reqPath = decodeURIComponent(url.pathname);
      if (!reqPath || reqPath === "/") {
        reqPath = "/index.html";
      }

      const relativePath = reqPath.replace(/^\/+/, "");
      const resolved = path.resolve(srcRoot, relativePath);
      if (!resolved.startsWith(srcRoot + path.sep) && resolved !== srcRoot) {
        return new Response("Forbidden", { status: 403 });
      }
      return createResponseFromFile(resolved);
    } catch (err) {
      console.error("Protocol handler error:", err);
      return new Response("Internal Server Error", { status: 500 });
    }
  });
}

let mainWindow = null;
let speechWorker = null;
let speechInitSent = false;
let speechStatus = {
  state: "loading",
  label: "Loading Engine...",
  error: "",
  version: ""
};

function broadcastSpeechStatus(status) {
  speechStatus = {
    state: status.state || "loading",
    label: status.label || "Loading Engine...",
    error: status.error || "",
    version: status.version || speechStatus.version || ""
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("speech:status", speechStatus);
  }
}

function ensureSpeechWorker() {
  if (speechWorker) return speechWorker;

  const workerPath = path.join(__dirname, "speech-worker.js");
  const child = utilityProcess.fork(workerPath, [], {
    serviceName: "SlideckSpeechEngine",
    stdio: "pipe"
  });

  if (child.stderr) {
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) console.warn("[speech-worker]", text);
    });
  }

  child.on("message", (msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === "status") {
      broadcastSpeechStatus(msg);
    } else if (msg.type === "transcript") {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("speech:transcript", {
          text: msg.text || "",
          isFinal: Boolean(msg.isFinal)
        });
      }
    }
  });

  child.on("exit", (code) => {
    if (speechWorker === child) {
      speechWorker = null;
      speechInitSent = false;
    }
    if (code && code !== 0) {
      broadcastSpeechStatus({
        state: "error",
        label: "Engine Error",
        error: `Speech engine exited unexpectedly (code ${code}).`
      });
    }
  });

  speechWorker = child;
  return child;
}

function shutdownSpeechWorker() {
  if (!speechWorker) return;
  const child = speechWorker;
  speechWorker = null;
  speechInitSent = false;
  try {
    child.postMessage({ type: "shutdown" });
  } catch (_) {}
  setTimeout(() => {
    try {
      child.kill();
    } catch (_) {}
  }, 400);
}

function createMainWindow() {
  const iconPath = path.join(__dirname, "..", "build", "icon.png");

  mainWindow = new BrowserWindow({
    width: 1240,
    height: 780,
    minWidth: 940,
    minHeight: 620,
    frame: false,
    backgroundColor: "#eef4fb",
    show: false,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  Menu.setApplicationMenu(null);

  mainWindow.once("ready-to-show", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });

  mainWindow.on("maximize", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("window:maximize-changed", true);
    }
  });

  mainWindow.on("unmaximize", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("window:maximize-changed", false);
    }
  });

  mainWindow.on("enter-full-screen", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("window:fullscreen-changed", true);
    }
  });

  mainWindow.on("leave-full-screen", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("window:fullscreen-changed", false);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.loadURL("app://slideck/index.html");
}

function registerIpcHandlers() {
  ipcMain.on("window:minimize", () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });

  ipcMain.on("window:toggle-maximize", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.on("window:close", () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });

  ipcMain.handle("window:is-maximized", () => {
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow.isMaximized() : false;
  });

  ipcMain.handle("window:set-fullscreen", (_event, enabled) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const target = Boolean(enabled);
    if (mainWindow.isFullScreen() !== target) {
      mainWindow.setFullScreen(target);
    }
    return mainWindow.isFullScreen();
  });

  ipcMain.handle("dialog:open-pdf", async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Open Presentation PDF",
      properties: ["openFile"],
      filters: [{ name: "PDF Presentations", extensions: ["pdf"] }]
    });

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return null;
    }

    const filePath = result.filePaths[0];
    const buffer = await fs.promises.readFile(filePath);
    return {
      fileName: path.basename(filePath),
      filePath,
      data: new Uint8Array(buffer)
    };
  });

  ipcMain.handle("app:get-info", () => {
    return {
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      engineName: "Sherpa-ONNX",
      modelName: MODEL_DIRNAME,
      modelAvailable: isModelAvailable()
    };
  });

  ipcMain.handle("shell:open-external", (_event, url) => {
    if (typeof url === "string" && url.startsWith("https://")) {
      return shell.openExternal(url);
    }
    return null;
  });

  // === Native Offline Sherpa-ONNX Speech IPC ===
  ipcMain.handle("speech:init", (_event, phrases) => {
    if (!isModelAvailable()) {
      broadcastSpeechStatus({
        state: "error",
        label: "Engine Error",
        error:
          "Offline Sherpa-ONNX speech model files were not found. Run npm run prepare-assets."
      });
      return speechStatus;
    }

    const worker = ensureSpeechWorker();
    const phraseList = Array.isArray(phrases) ? phrases : [];

    if (!speechInitSent) {
      speechInitSent = true;
      broadcastSpeechStatus({
        state: "loading",
        label: "Loading Engine...",
        error: ""
      });
      worker.postMessage({
        type: "init",
        modelDir: getModelDirPath(),
        userDataDir: app.getPath("userData"),
        phrases: phraseList
      });
    } else if (speechStatus.state === "ready") {
      worker.postMessage({
        type: "update-phrases",
        phrases: phraseList
      });
    }

    return speechStatus;
  });

  ipcMain.handle("speech:get-status", () => speechStatus);

  ipcMain.on("speech:start-session", () => {
    if (speechWorker) {
      speechWorker.postMessage({ type: "start-session" });
    }
  });

  ipcMain.on("speech:stop-session", () => {
    if (speechWorker) {
      speechWorker.postMessage({ type: "stop-session" });
    }
  });

  ipcMain.on("speech:reset-stream", () => {
    if (speechWorker) {
      speechWorker.postMessage({ type: "reset-stream" });
    }
  });

  ipcMain.on("speech:update-phrases", (_event, phrases) => {
    if (speechWorker && speechInitSent) {
      speechWorker.postMessage({
        type: "update-phrases",
        phrases: Array.isArray(phrases) ? phrases : []
      });
    }
  });

  ipcMain.on("speech:audio-chunk", (_event, payload) => {
    if (!speechWorker || !payload || !payload.samples) return;
    speechWorker.postMessage({
      type: "audio-chunk",
      samples: payload.samples,
      sampleRate: payload.sampleRate || 16000
    });
  });
}

app.whenReady().then(() => {
  // Automatically allow microphone permissions for Slideck's local app:// origin
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      const url = webContents.getURL() || "";
      if (url.startsWith("app://slideck/") && permission === "media") {
        callback(true);
        return;
      }
      callback(false);
    }
  );

  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin) => {
      if (
        (requestingOrigin === "app://slideck" ||
          (webContents && (webContents.getURL() || "").startsWith("app://slideck/"))) &&
        permission === "media"
      ) {
        return true;
      }
      return false;
    }
  );

  registerAppProtocol();
  registerIpcHandlers();
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("before-quit", () => {
  shutdownSpeechWorker();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
