const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  protocol,
  session,
  shell,
  Menu
} = require("electron");
const path = require("path");
const fs = require("fs");

const MODEL_FILENAME = "vosk-model-small-en-us-0.15.tar.gz";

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
  ".wasm": "application/wasm",
  ".gz": "application/gzip",
  ".tar": "application/x-tar"
};

function getModelsDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "models");
  }
  return path.join(__dirname, "..", "resources", "models");
}

function getModelFilePath() {
  return path.join(getModelsDir(), MODEL_FILENAME);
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
  const modelsRoot = path.resolve(getModelsDir());

  protocol.handle("app", (request) => {
    try {
      const url = new URL(request.url);
      let reqPath = decodeURIComponent(url.pathname);
      if (!reqPath || reqPath === "/") {
        reqPath = "/index.html";
      }

      if (reqPath.startsWith("/models/")) {
        const relativeModelPath = reqPath.slice("/models/".length);
        const resolved = path.resolve(modelsRoot, relativeModelPath);
        if (!resolved.startsWith(modelsRoot + path.sep) && resolved !== modelsRoot) {
          return new Response("Forbidden", { status: 403 });
        }
        return createResponseFromFile(resolved);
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
    const modelPath = getModelFilePath();
    return {
      version: app.getVersion(),
      isPackaged: app.isPackaged,
      modelFileName: MODEL_FILENAME,
      modelUrl: `app://slideck/models/${MODEL_FILENAME}`,
      modelAvailable: fs.existsSync(modelPath)
    };
  });

  ipcMain.handle("shell:open-external", (_event, url) => {
    if (typeof url === "string" && url.startsWith("https://")) {
      return shell.openExternal(url);
    }
    return null;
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

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
