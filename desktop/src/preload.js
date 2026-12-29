const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("slideckDesktop", {
  minimize: () => ipcRenderer.send("window:minimize"),
  toggleMaximize: () => ipcRenderer.send("window:toggle-maximize"),
  close: () => ipcRenderer.send("window:close"),
  isMaximized: () => ipcRenderer.invoke("window:is-maximized"),
  setFullscreen: (enabled) => ipcRenderer.invoke("window:set-fullscreen", enabled),
  openPdfDialog: () => ipcRenderer.invoke("dialog:open-pdf"),
  getAppInfo: () => ipcRenderer.invoke("app:get-info"),
  openExternal: (url) => ipcRenderer.invoke("shell:open-external", url),
  onMaximizeChanged: (callback) => {
    const listener = (_event, isMaximized) => callback(isMaximized);
    ipcRenderer.on("window:maximize-changed", listener);
    return () => ipcRenderer.removeListener("window:maximize-changed", listener);
  },
  onFullscreenChanged: (callback) => {
    const listener = (_event, isFullscreen) => callback(isFullscreen);
    ipcRenderer.on("window:fullscreen-changed", listener);
    return () => ipcRenderer.removeListener("window:fullscreen-changed", listener);
  },

  // Native offline Sherpa-ONNX streaming speech API
  initSpeechEngine: (phrases) => ipcRenderer.invoke("speech:init", phrases),
  getSpeechStatus: () => ipcRenderer.invoke("speech:get-status"),
  startSpeechSession: () => ipcRenderer.send("speech:start-session"),
  stopSpeechSession: () => ipcRenderer.send("speech:stop-session"),
  resetSpeechStream: () => ipcRenderer.send("speech:reset-stream"),
  updateSpeechPhrases: (phrases) => ipcRenderer.send("speech:update-phrases", phrases),
  sendAudioChunk: (samples, sampleRate) =>
    ipcRenderer.send("speech:audio-chunk", { samples, sampleRate }),
  onSpeechStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("speech:status", listener);
    return () => ipcRenderer.removeListener("speech:status", listener);
  },
  onSpeechTranscript: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("speech:transcript", listener);
    return () => ipcRenderer.removeListener("speech:transcript", listener);
  }
});
