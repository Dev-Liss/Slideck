// ==========================================================================
// Slideck Desktop Studio — Native PDF & 100% Offline Voice Controller
// ==========================================================================

const DEFAULT_NEXT_PHRASES = ["next slide", "let's move on"];
const DEFAULT_PREV_PHRASES = ["previous slide", "go back"];
const PHRASES_STORAGE_KEY = "slideck_phrases_v1";
const MIC_STORAGE_KEY = "slideck_mic_device_v1";
const COOLDOWN_STORAGE_KEY = "slideck_cooldown_ms_v1";
const DEFAULT_COOLDOWN_MS = 2500;
const MIN_COOLDOWN_MS = 0;
const MAX_COOLDOWN_MS = 10000;
const COOLDOWN_STEP_MS = 500;
const HUD_IDLE_DELAY_MS = 3500;
const HUD_COOLDOWN_RING_CIRCUMFERENCE = 2 * Math.PI * 6;

// Configure local offline PDF.js worker
if (window.pdfjsLib) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdfjs/pdf.worker.min.js";
}

// === Spring Physics Helpers for 1:1 Presentation Swipe ===
const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
const prefersReducedMotion = () => reducedMotionQuery.matches;

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function projectMomentum(velocityPxPerSec, decelerationRate = 0.992) {
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

function rubberband(overshoot, dimension, constant = 0.45) {
  const safeDim = Math.max(1, dimension);
  return (overshoot * safeDim * constant) / (safeDim + constant * Math.abs(overshoot));
}

class Spring1D {
  constructor(initialValue = 0) {
    this.value = initialValue;
    this.target = initialValue;
    this.velocity = 0;
    this.rafId = null;
    this.lastTime = 0;
    this.onUpdate = null;
  }

  stop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  setImmediate(value, onUpdate = null) {
    this.stop();
    this.value = value;
    this.target = value;
    this.velocity = 0;
    if (onUpdate) onUpdate(value);
    else if (this.onUpdate) this.onUpdate(value);
  }

  animateTo(
    target,
    { dampingRatio = 1.0, response = 0.34, velocity = null, onUpdate = null } = {}
  ) {
    if (onUpdate) this.onUpdate = onUpdate;
    this.target = target;
    if (velocity !== null) this.velocity = velocity;

    if (prefersReducedMotion()) {
      this.setImmediate(target, this.onUpdate);
      return;
    }

    const safeResponse = Math.max(0.08, response);
    const stiffness = Math.pow((2 * Math.PI) / safeResponse, 2);
    const damping = (4 * Math.PI * dampingRatio) / safeResponse;

    this.stop();
    this.lastTime = performance.now();

    const step = (now) => {
      const rawDt = Math.min(0.05, Math.max(0.001, (now - this.lastTime) / 1000));
      this.lastTime = now;
      const subSteps = Math.max(1, Math.ceil(rawDt / 0.004));
      const dt = rawDt / subSteps;

      for (let i = 0; i < subSteps; i++) {
        const force = -stiffness * (this.value - this.target) - damping * this.velocity;
        this.velocity += force * dt;
        this.value += this.velocity * dt;
      }

      if (this.onUpdate) this.onUpdate(this.value);

      if (Math.abs(this.value - this.target) < 0.35 && Math.abs(this.velocity) < 1) {
        this.value = this.target;
        this.velocity = 0;
        this.rafId = null;
        if (this.onUpdate) this.onUpdate(this.value);
        return;
      }

      this.rafId = requestAnimationFrame(step);
    };

    this.rafId = requestAnimationFrame(step);
  }
}

function computeVelocity(samples) {
  if (!samples || samples.length < 2) return 0;
  const latest = samples[samples.length - 1];
  let oldest = samples[0];
  for (let i = samples.length - 2; i >= 0; i--) {
    if (latest.t - samples[i].t <= 95) oldest = samples[i];
    else break;
  }
  const dt = (latest.t - oldest.t) / 1000;
  if (dt < 0.004) return 0;
  return clamp((latest.v - oldest.v) / dt, -4500, 4500);
}

// === Phrase Normalization ===
function normalizePhrase(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[.,!?;:'"’]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizePhraseList(list) {
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const normalized = normalizePhrase(item);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

// === Application State ===
const state = {
  nextPhrases: sanitizePhraseList(DEFAULT_NEXT_PHRASES),
  prevPhrases: sanitizePhraseList(DEFAULT_PREV_PHRASES),
  editing: null,
  lastDeleted: null,

  pdfDoc: null,
  pdfFileName: "",
  currentPage: 1,
  totalPages: 0,
  deckLoadToken: 0,

  previewRendering: false,
  previewRenderTask: null,
  previewPendingPage: null,

  stageRendering: false,
  stageRenderTask: null,
  stagePendingPage: null,

  isPresenting: false,
  isVoiceTesting: false,
  cooldownMs: DEFAULT_COOLDOWN_MS,
  lastTriggerTime: 0,
  hudCooldownRafId: null,
  hudCooldownFlashTimer: null,
  hudIdleTimer: null,

  selectedMicId: "",
  speechState: "loading", // "loading" | "ready" | "error"
  speechError: "",
  phraseSyncTimer: null,

  // Active audio session (shared cleanly between Voice Test and Presentation)
  audioMode: null, // "test" | "present" | null
  mediaStream: null,
  audioContext: null,
  analyserNode: null,
  workletNode: null,
  processorNode: null,
  silentGainNode: null,
  meterRafId: null
};

// === DOM References ===
const els = {
  studioShell: document.getElementById("studio-shell"),
  titlebarDeckName: document.getElementById("titlebar-deck-name"),
  openShortcutsBtn: document.getElementById("open-shortcuts-btn"),
  winMinBtn: document.getElementById("win-min-btn"),
  winMaxBtn: document.getElementById("win-max-btn"),
  winCloseBtn: document.getElementById("win-close-btn"),

  deckToolbar: document.getElementById("deck-toolbar"),
  previewSlideCounter: document.getElementById("preview-slide-counter"),
  previewPrevBtn: document.getElementById("preview-prev-btn"),
  previewNextBtn: document.getElementById("preview-next-btn"),
  changePdfBtn: document.getElementById("change-pdf-btn"),
  closePdfBtn: document.getElementById("close-pdf-btn"),

  emptyStage: document.getElementById("empty-stage"),
  emptyDropCard: document.getElementById("empty-drop-card"),
  openPdfBtn: document.getElementById("open-pdf-btn"),
  deckErrorMsg: document.getElementById("deck-error-msg"),

  previewStage: document.getElementById("preview-stage"),
  previewCanvas: document.getElementById("preview-canvas"),
  filmstripBar: document.getElementById("filmstrip-bar"),
  filmstripTrack: document.getElementById("filmstrip-track"),

  engineStatusBadge: document.getElementById("engine-status-badge"),
  engineStatusText: document.getElementById("engine-status-text"),
  micSelect: document.getElementById("mic-select"),
  refreshMicsBtn: document.getElementById("refresh-mics-btn"),
  audioMeter: document.getElementById("audio-meter"),
  audioMeterFill: document.getElementById("audio-meter-fill"),
  voiceTestBtn: document.getElementById("voice-test-btn"),
  voiceTestLabel: document.getElementById("voice-test-label"),
  voiceTestReadout: document.getElementById("voice-test-readout"),

  triggersSub: document.getElementById("triggers-sub"),
  cooldownDecBtn: document.getElementById("cooldown-dec-btn"),
  cooldownIncBtn: document.getElementById("cooldown-inc-btn"),
  cooldownInput: document.getElementById("cooldown-input"),
  cooldownSlider: document.getElementById("cooldown-slider"),
  cooldownPresetBtns: Array.from(document.querySelectorAll(".cooldown-preset-btn")),

  nextInput: document.getElementById("next-input"),
  prevInput: document.getElementById("prev-input"),
  addNextBtn: document.getElementById("add-next-btn"),
  addPrevBtn: document.getElementById("add-prev-btn"),
  nextList: document.getElementById("next-list"),
  prevList: document.getElementById("prev-list"),
  resetPhrasesBtn: document.getElementById("reset-phrases-btn"),
  phraseFeedback: document.getElementById("phrase-feedback"),
  undoPhraseBtn: document.getElementById("undo-phrase-btn"),

  presentBtn: document.getElementById("present-btn"),
  presentHint: document.getElementById("present-hint"),

  globalDropOverlay: document.getElementById("global-drop-overlay"),
  shortcutsModal: document.getElementById("shortcuts-modal"),
  shortcutsBackdrop: document.getElementById("shortcuts-backdrop"),
  closeShortcutsBtn: document.getElementById("close-shortcuts-btn"),
  modalAppVersion: document.getElementById("modal-app-version"),

  presentationStage: document.getElementById("presentation-stage"),
  statusBar: document.getElementById("status-bar"),
  hudMicDot: document.getElementById("hud-mic-dot"),
  micStatus: document.getElementById("mic-status"),
  heardText: document.getElementById("heard-text"),
  hudCooldownWidget: document.getElementById("hud-cooldown-widget"),
  hudCooldownRing: document.getElementById("hud-cooldown-ring"),
  hudCooldownText: document.getElementById("hud-cooldown-text"),
  stagePrevBtn: document.getElementById("stage-prev-btn"),
  stageNextBtn: document.getElementById("stage-next-btn"),
  slideCounter: document.getElementById("slide-counter"),
  exitBtn: document.getElementById("exit-btn"),
  slideViewport: document.getElementById("slide-viewport"),
  slideCanvas: document.getElementById("slide-canvas")
};

// ==========================================================================
// Window Controls & Desktop Bridge
// ==========================================================================

const desktopApi = window.slideckDesktop;

if (desktopApi) {
  els.winMinBtn.addEventListener("click", () => desktopApi.minimize());
  els.winMaxBtn.addEventListener("click", () => desktopApi.toggleMaximize());
  els.winCloseBtn.addEventListener("click", () => desktopApi.close());

  desktopApi.onMaximizeChanged((isMaximized) => {
    els.winMaxBtn.title = isMaximized ? "Restore" : "Maximize";
    els.winMaxBtn.setAttribute("aria-label", isMaximized ? "Restore" : "Maximize");
  });

  desktopApi.onFullscreenChanged((isFullscreen) => {
    if (!isFullscreen && state.isPresenting) {
      exitPresentation({ skipFullscreenExit: true });
    }
  });
}

// ==========================================================================
// Voice Triggers Storage & Editor
// ==========================================================================

function loadPhrasesFromStorage() {
  try {
    const raw = localStorage.getItem(PHRASES_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.next)) {
      state.nextPhrases = sanitizePhraseList(parsed.next);
    }
    if (Array.isArray(parsed.prev)) {
      state.prevPhrases = sanitizePhraseList(parsed.prev);
    }
  } catch (err) {
    console.warn("Could not load saved phrases:", err);
  }
}

function getAllTriggerPhrases() {
  return [...state.nextPhrases, ...state.prevPhrases];
}

function scheduleHotwordsSync() {
  if (!desktopApi || typeof desktopApi.updateSpeechPhrases !== "function") return;
  if (state.phraseSyncTimer) clearTimeout(state.phraseSyncTimer);
  state.phraseSyncTimer = setTimeout(() => {
    state.phraseSyncTimer = null;
    desktopApi.updateSpeechPhrases(getAllTriggerPhrases());
  }, 600);
}

function savePhrasesToStorage() {
  try {
    localStorage.setItem(
      PHRASES_STORAGE_KEY,
      JSON.stringify({ next: state.nextPhrases, prev: state.prevPhrases })
    );
  } catch (err) {
    console.warn("Could not persist phrases:", err);
  }
  scheduleHotwordsSync();
}

let feedbackTimer = null;
function showPhraseFeedback(message, { isError = false, showUndo = false } = {}) {
  els.phraseFeedback.textContent = message;
  els.phraseFeedback.classList.toggle("is-error", isError);
  els.undoPhraseBtn.classList.toggle("hidden", !showUndo);

  if (feedbackTimer) clearTimeout(feedbackTimer);
  if (message) {
    feedbackTimer = setTimeout(() => {
      els.phraseFeedback.textContent = "";
      els.phraseFeedback.classList.remove("is-error");
      els.undoPhraseBtn.classList.add("hidden");
      state.lastDeleted = null;
    }, 5500);
  }
}

function addPhrase(type, rawValue) {
  const normalized = normalizePhrase(rawValue);
  if (!normalized) {
    showPhraseFeedback("Enter a non-empty trigger phrase.", { isError: true });
    return false;
  }

  const targetList = type === "next" ? state.nextPhrases : state.prevPhrases;
  const otherList = type === "next" ? state.prevPhrases : state.nextPhrases;

  if (targetList.includes(normalized)) {
    showPhraseFeedback(`"${normalized}" is already in this list.`, { isError: true });
    return false;
  }
  if (otherList.includes(normalized)) {
    const otherLabel = type === "next" ? "Previous" : "Next";
    showPhraseFeedback(`"${normalized}" is already used for ${otherLabel}.`, {
      isError: true
    });
    return false;
  }

  targetList.push(normalized);
  state.editing = null;
  state.lastDeleted = null;
  savePhrasesToStorage();
  renderPhraseLists();
  showPhraseFeedback(`Added "${normalized}".`);
  return true;
}

function commitEdit(type, index, rawValue) {
  const normalized = normalizePhrase(rawValue);
  if (!normalized) {
    showPhraseFeedback("Phrase cannot be empty.", { isError: true });
    return;
  }

  const targetList = type === "next" ? state.nextPhrases : state.prevPhrases;
  const otherList = type === "next" ? state.prevPhrases : state.nextPhrases;

  const dupInTarget = targetList.some((p, i) => i !== index && p === normalized);
  if (dupInTarget) {
    showPhraseFeedback(`"${normalized}" already exists in this list.`, { isError: true });
    return;
  }
  if (otherList.includes(normalized)) {
    showPhraseFeedback(`"${normalized}" is already used in the opposite list.`, {
      isError: true
    });
    return;
  }

  targetList[index] = normalized;
  state.editing = null;
  savePhrasesToStorage();
  renderPhraseLists();
  showPhraseFeedback(`Updated to "${normalized}".`);
}

function deletePhrase(type, index) {
  const targetList = type === "next" ? state.nextPhrases : state.prevPhrases;
  const [removed] = targetList.splice(index, 1);
  if (!removed) return;

  state.editing = null;
  state.lastDeleted = { type, index, phrase: removed };
  savePhrasesToStorage();
  renderPhraseLists();
  showPhraseFeedback(`Removed "${removed}".`, { showUndo: true });
}

function undoDeletePhrase() {
  if (!state.lastDeleted) return;
  const { type, index, phrase } = state.lastDeleted;
  const targetList = type === "next" ? state.nextPhrases : state.prevPhrases;
  if (!targetList.includes(phrase)) {
    targetList.splice(Math.min(index, targetList.length), 0, phrase);
  }
  state.lastDeleted = null;
  savePhrasesToStorage();
  renderPhraseLists();
  showPhraseFeedback(`Restored "${phrase}".`);
}

function resetDefaultPhrases() {
  state.nextPhrases = sanitizePhraseList(DEFAULT_NEXT_PHRASES);
  state.prevPhrases = sanitizePhraseList(DEFAULT_PREV_PHRASES);
  state.editing = null;
  state.lastDeleted = null;
  savePhrasesToStorage();
  renderPhraseLists();
  setCooldownMs(DEFAULT_COOLDOWN_MS);
  showPhraseFeedback(
    `Restored default phrases and ${formatCooldownLabel(DEFAULT_COOLDOWN_MS)} cooldown.`
  );
}

// ==========================================================================
// Trigger Cooldown Storage & Controls
// ==========================================================================

function normalizeCooldownMs(ms) {
  const num = Number(ms);
  if (!Number.isFinite(num)) return DEFAULT_COOLDOWN_MS;
  const clamped = clamp(num, MIN_COOLDOWN_MS, MAX_COOLDOWN_MS);
  return Math.round(clamped / 100) * 100;
}

function formatCooldownSecondsValue(ms) {
  const sec = ms / 1000;
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1);
}

function formatCooldownLabel(ms) {
  if (ms <= 0) return "Off";
  return `${formatCooldownSecondsValue(ms)}s`;
}

function loadCooldownFromStorage() {
  try {
    const raw = localStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (raw === null) return;
    state.cooldownMs = normalizeCooldownMs(Number(raw));
  } catch (err) {
    console.warn("Could not load saved cooldown:", err);
  }
}

function saveCooldownToStorage() {
  try {
    localStorage.setItem(COOLDOWN_STORAGE_KEY, String(state.cooldownMs));
  } catch (err) {
    console.warn("Could not persist cooldown:", err);
  }
}

function syncCooldownUi({ skipInput = false } = {}) {
  const ms = state.cooldownMs;
  const sec = ms / 1000;

  if (els.triggersSub) {
    els.triggersSub.textContent =
      ms <= 0
        ? "No cooldown · saved locally"
        : `${formatCooldownLabel(ms)} cooldown · saved locally`;
  }

  if (els.cooldownSlider) {
    els.cooldownSlider.value = String(sec);
    const sliderSec = Number(els.cooldownSlider.value);
    const maxSec = MAX_COOLDOWN_MS / 1000;
    const minSec = MIN_COOLDOWN_MS / 1000;
    const pct =
      maxSec > minSec ? ((sliderSec - minSec) / (maxSec - minSec)) * 100 : 0;
    els.cooldownSlider.style.setProperty("--slider-pct", `${pct.toFixed(1)}%`);
  }

  if (els.cooldownInput && !skipInput) {
    els.cooldownInput.value = formatCooldownSecondsValue(ms);
  }

  if (els.cooldownDecBtn) {
    els.cooldownDecBtn.disabled = ms <= MIN_COOLDOWN_MS;
  }
  if (els.cooldownIncBtn) {
    els.cooldownIncBtn.disabled = ms >= MAX_COOLDOWN_MS;
  }

  els.cooldownPresetBtns.forEach((btn) => {
    const presetMs = Math.round(Number(btn.dataset.cooldown) * 1000);
    const isActive = presetMs === ms;
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-pressed", String(isActive));
  });
}

function setCooldownMs(nextMs, { skipInput = false } = {}) {
  state.cooldownMs = normalizeCooldownMs(nextMs);
  saveCooldownToStorage();
  syncCooldownUi({ skipInput });
}

if (els.cooldownSlider) {
  els.cooldownSlider.addEventListener("input", () => {
    setCooldownMs(Number(els.cooldownSlider.value) * 1000);
  });
}

if (els.cooldownDecBtn) {
  els.cooldownDecBtn.addEventListener("click", () => {
    setCooldownMs(state.cooldownMs - COOLDOWN_STEP_MS);
  });
}

if (els.cooldownIncBtn) {
  els.cooldownIncBtn.addEventListener("click", () => {
    setCooldownMs(state.cooldownMs + COOLDOWN_STEP_MS);
  });
}

if (els.cooldownInput) {
  els.cooldownInput.addEventListener("input", () => {
    const raw = els.cooldownInput.value.trim();
    if (raw === "" || raw === ".") return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    const clampedSec = clamp(parsed, MIN_COOLDOWN_MS / 1000, MAX_COOLDOWN_MS / 1000);
    setCooldownMs(clampedSec * 1000, { skipInput: true });
  });

  const commitCooldownInput = () => {
    const raw = els.cooldownInput.value.trim();
    if (raw === "") {
      syncCooldownUi();
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      syncCooldownUi();
      return;
    }
    setCooldownMs(parsed * 1000);
  };

  els.cooldownInput.addEventListener("change", commitCooldownInput);
  els.cooldownInput.addEventListener("blur", commitCooldownInput);
  els.cooldownInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitCooldownInput();
      els.cooldownInput.blur();
    }
  });
}

els.cooldownPresetBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    setCooldownMs(Number(btn.dataset.cooldown) * 1000);
  });
});

function renderSinglePhraseList(listEl, phrases, type) {
  listEl.innerHTML = "";
  if (phrases.length === 0) {
    const emptyLi = document.createElement("li");
    emptyLi.className = "phrase-empty";
    emptyLi.textContent = "No phrases configured";
    listEl.appendChild(emptyLi);
    return;
  }

  phrases.forEach((phrase, index) => {
    const li = document.createElement("li");
    li.className = "phrase-item";

    const isEditing =
      state.editing && state.editing.type === type && state.editing.index === index;

    if (isEditing) {
      const editInput = document.createElement("input");
      editInput.type = "text";
      editInput.className = "phrase-edit-input";
      editInput.value = phrase;

      const actions = document.createElement("div");
      actions.className = "phrase-actions";

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "phrase-btn phrase-btn-save";
      saveBtn.textContent = "Save";
      saveBtn.addEventListener("click", () => commitEdit(type, index, editInput.value));

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "phrase-btn";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        state.editing = null;
        renderPhraseLists();
      });

      editInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commitEdit(type, index, editInput.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          state.editing = null;
          renderPhraseLists();
        }
      });

      actions.append(saveBtn, cancelBtn);
      li.append(editInput, actions);
      requestAnimationFrame(() => {
        editInput.focus();
        editInput.select();
      });
    } else {
      const span = document.createElement("span");
      span.className = "phrase-text";
      span.textContent = phrase;
      span.title = phrase;

      const actions = document.createElement("div");
      actions.className = "phrase-actions";

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "phrase-btn";
      editBtn.textContent = "Edit";
      editBtn.addEventListener("click", () => {
        state.editing = { type, index };
        renderPhraseLists();
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "phrase-btn phrase-btn-del";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => deletePhrase(type, index));

      actions.append(editBtn, delBtn);
      li.append(span, actions);
    }

    listEl.appendChild(li);
  });
}

function renderPhraseLists() {
  renderSinglePhraseList(els.nextList, state.nextPhrases, "next");
  renderSinglePhraseList(els.prevList, state.prevPhrases, "prev");
}

els.addNextBtn.addEventListener("click", () => {
  if (addPhrase("next", els.nextInput.value)) els.nextInput.value = "";
});
els.nextInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (addPhrase("next", els.nextInput.value)) els.nextInput.value = "";
  }
});

els.addPrevBtn.addEventListener("click", () => {
  if (addPhrase("prev", els.prevInput.value)) els.prevInput.value = "";
});
els.prevInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (addPhrase("prev", els.prevInput.value)) els.prevInput.value = "";
  }
});

els.resetPhrasesBtn.addEventListener("click", resetDefaultPhrases);
els.undoPhraseBtn.addEventListener("click", undoDeletePhrase);

// ==========================================================================
// PDF Loading, Studio Preview & Thumbnail Filmstrip
// ==========================================================================

function setDeckError(message) {
  if (message) {
    els.deckErrorMsg.textContent = message;
    els.deckErrorMsg.classList.remove("hidden");
  } else {
    els.deckErrorMsg.textContent = "";
    els.deckErrorMsg.classList.add("hidden");
  }
}

function syncDeckUi() {
  const hasDeck = Boolean(state.pdfDoc && state.totalPages > 0);

  els.emptyStage.classList.toggle("hidden", hasDeck);
  els.deckToolbar.classList.toggle("hidden", !hasDeck);
  els.previewStage.classList.toggle("hidden", !hasDeck);
  els.filmstripBar.classList.toggle("hidden", !hasDeck);

  els.presentBtn.disabled = !hasDeck;

  if (hasDeck) {
    els.titlebarDeckName.textContent = `${state.pdfFileName} · ${state.totalPages} ${
      state.totalPages === 1 ? "slide" : "slides"
    }`;
    els.titlebarDeckName.classList.add("has-deck");
    els.previewSlideCounter.textContent = `Slide ${state.currentPage} of ${state.totalPages}`;
    els.previewPrevBtn.disabled = state.currentPage <= 1;
    els.previewNextBtn.disabled = state.currentPage >= state.totalPages;
    els.presentHint.textContent = `Starts on Slide ${state.currentPage} with offline voice control`;
  } else {
    els.titlebarDeckName.textContent = "No presentation loaded";
    els.titlebarDeckName.classList.remove("has-deck");
    els.presentHint.textContent = "Open a PDF deck to start presenting";
  }

  document.querySelectorAll(".filmstrip-item").forEach((item) => {
    const pageNum = Number(item.dataset.page);
    item.classList.toggle("is-active", pageNum === state.currentPage);
  });
}

async function renderPreviewSlide(pageNum) {
  if (!state.pdfDoc) return;

  if (state.previewRendering) {
    state.previewPendingPage = pageNum;
    if (state.previewRenderTask) {
      try {
        state.previewRenderTask.cancel();
      } catch (_) {}
    }
    return;
  }

  state.previewRendering = true;

  try {
    const page = await state.pdfDoc.getPage(pageNum);
    if (state.previewPendingPage !== null) return;

    const wrap = els.previewCanvas.parentElement;
    const availW = Math.max(320, (wrap ? wrap.clientWidth : 700) - 8);
    const availH = Math.max(220, (wrap ? wrap.clientHeight : 460) - 8);

    const baseViewport = page.getViewport({ scale: 1 });
    const fitScale = Math.min(availW / baseViewport.width, availH / baseViewport.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const renderViewport = page.getViewport({ scale: fitScale * dpr });

    const canvas = els.previewCanvas;
    canvas.width = Math.floor(renderViewport.width);
    canvas.height = Math.floor(renderViewport.height);
    canvas.style.width = `${Math.floor(baseViewport.width * fitScale)}px`;
    canvas.style.height = `${Math.floor(baseViewport.height * fitScale)}px`;

    const ctx = canvas.getContext("2d");
    const task = page.render({ canvasContext: ctx, viewport: renderViewport });
    state.previewRenderTask = task;
    await task.promise;
  } catch (err) {
    if (err && err.name !== "RenderingCancelledException") {
      console.error("Preview render error:", err);
    }
  } finally {
    state.previewRenderTask = null;
    state.previewRendering = false;
    if (state.previewPendingPage !== null) {
      const next = state.previewPendingPage;
      state.previewPendingPage = null;
      renderPreviewSlide(next);
    }
  }
}

async function buildFilmstrip(loadToken) {
  els.filmstripTrack.innerHTML = "";
  if (!state.pdfDoc) return;

  for (let p = 1; p <= state.totalPages; p++) {
    if (loadToken !== state.deckLoadToken) return;

    const item = document.createElement("button");
    item.type = "button";
    item.className = "filmstrip-item" + (p === state.currentPage ? " is-active" : "");
    item.dataset.page = String(p);
    item.title = `Slide ${p}`;

    const thumbCanvas = document.createElement("canvas");
    const badge = document.createElement("span");
    badge.className = "filmstrip-num";
    badge.textContent = String(p);

    item.append(thumbCanvas, badge);
    item.addEventListener("click", () => {
      state.currentPage = p;
      syncDeckUi();
      renderPreviewSlide(p);
    });
    els.filmstripTrack.appendChild(item);

    try {
      const page = await state.pdfDoc.getPage(p);
      if (loadToken !== state.deckLoadToken) return;
      const baseVp = page.getViewport({ scale: 1 });
      const scale = Math.min(130 / baseVp.width, 76 / baseVp.height);
      const vp = page.getViewport({ scale });
      thumbCanvas.width = Math.max(1, Math.floor(vp.width));
      thumbCanvas.height = Math.max(1, Math.floor(vp.height));
      await page.render({ canvasContext: thumbCanvas.getContext("2d"), viewport: vp })
        .promise;
    } catch (err) {
      console.warn(`Thumbnail render skipped for page ${p}:`, err);
    }
  }
}

async function loadPdfBytes(uint8Array, fileName) {
  setDeckError("");
  const loadToken = ++state.deckLoadToken;

  try {
    if (!window.pdfjsLib) {
      throw new Error("Local PDF.js engine did not initialize.");
    }

    const loadingTask = window.pdfjsLib.getDocument({ data: uint8Array.slice() });
    const pdfDoc = await loadingTask.promise;
    if (loadToken !== state.deckLoadToken) {
      pdfDoc.destroy();
      return;
    }

    if (state.pdfDoc) {
      try {
        state.pdfDoc.destroy();
      } catch (_) {}
    }

    state.pdfDoc = pdfDoc;
    state.pdfFileName = fileName || "Presentation.pdf";
    state.totalPages = pdfDoc.numPages;
    state.currentPage = 1;

    syncDeckUi();
    await renderPreviewSlide(1);
    buildFilmstrip(loadToken);
  } catch (err) {
    console.error("Failed to open PDF:", err);
    if (err && err.name === "PasswordException") {
      setDeckError("This PDF is password-protected and cannot be opened.");
    } else {
      setDeckError("Could not read this PDF file. Please choose a valid .pdf presentation.");
    }
  }
}

async function openPdfViaDialog() {
  if (!desktopApi) return;
  try {
    const result = await desktopApi.openPdfDialog();
    if (!result || !result.data) return;
    await loadPdfBytes(result.data, result.fileName);
  } catch (err) {
    console.error("Native PDF dialog error:", err);
    setDeckError("Failed to open the selected file.");
  }
}

function closeCurrentDeck() {
  state.deckLoadToken++;
  if (state.pdfDoc) {
    try {
      state.pdfDoc.destroy();
    } catch (_) {}
  }
  state.pdfDoc = null;
  state.pdfFileName = "";
  state.totalPages = 0;
  state.currentPage = 1;
  els.filmstripTrack.innerHTML = "";
  setDeckError("");
  syncDeckUi();
}

els.openPdfBtn.addEventListener("click", openPdfViaDialog);
els.changePdfBtn.addEventListener("click", openPdfViaDialog);
els.closePdfBtn.addEventListener("click", closeCurrentDeck);

els.previewPrevBtn.addEventListener("click", () => {
  if (state.currentPage > 1) {
    state.currentPage--;
    syncDeckUi();
    renderPreviewSlide(state.currentPage);
  }
});

els.previewNextBtn.addEventListener("click", () => {
  if (state.currentPage < state.totalPages) {
    state.currentPage++;
    syncDeckUi();
    renderPreviewSlide(state.currentPage);
  }
});

window.addEventListener("resize", () => {
  if (state.pdfDoc && !state.isPresenting) {
    renderPreviewSlide(state.currentPage);
  }
});

// Drag & Drop PDF Anywhere in Studio
let dragDepth = 0;

function isFileDrag(e) {
  return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
}

window.addEventListener("dragenter", (e) => {
  if (state.isPresenting || !isFileDrag(e)) return;
  e.preventDefault();
  dragDepth++;
  els.globalDropOverlay.classList.add("is-visible");
  els.emptyDropCard.classList.add("is-drag-over");
});

window.addEventListener("dragover", (e) => {
  if (state.isPresenting || !isFileDrag(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});

window.addEventListener("dragleave", (e) => {
  if (state.isPresenting) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    els.globalDropOverlay.classList.remove("is-visible");
    els.emptyDropCard.classList.remove("is-drag-over");
  }
});

window.addEventListener("drop", async (e) => {
  dragDepth = 0;
  els.globalDropOverlay.classList.remove("is-visible");
  els.emptyDropCard.classList.remove("is-drag-over");

  if (state.isPresenting) return;
  e.preventDefault();

  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (!file) return;

  if (!file.name.toLowerCase().endsWith(".pdf") && file.type !== "application/pdf") {
    setDeckError("Only .pdf presentation files are supported.");
    return;
  }

  const buffer = await file.arrayBuffer();
  await loadPdfBytes(new Uint8Array(buffer), file.name);
});

// ==========================================================================
// Microphone Picker, Live Audio Meter & Native Offline Sherpa-ONNX Engine
// ==========================================================================

function setEngineBadge(status, label) {
  state.speechState = status;
  els.engineStatusBadge.classList.remove("is-loading", "is-ready", "is-error");
  els.engineStatusBadge.classList.add(`is-${status}`);
  els.engineStatusText.textContent = label;
}

function formatDisplayTranscript(cleanText, maxLen = 68) {
  if (!cleanText || cleanText.length <= maxLen) return cleanText;
  const tail = cleanText.slice(-maxLen).trim();
  const firstSpace = tail.indexOf(" ");
  const trimmed = firstSpace > 0 && firstSpace < 14 ? tail.slice(firstSpace + 1) : tail;
  return `…${trimmed}`;
}

function applySpeechStatus(status) {
  if (!status) return;
  const nextState = status.state || "loading";
  const label =
    status.label ||
    (nextState === "ready"
      ? "Offline Ready"
      : nextState === "error"
      ? "Engine Error"
      : "Loading Engine...");

  state.speechError = status.error || "";
  setEngineBadge(nextState, label);

  if (nextState === "ready") {
    if (state.isVoiceTesting && state.audioMode === "test") {
      if (desktopApi) desktopApi.startSpeechSession();
      els.voiceTestReadout.classList.remove("is-error");
      els.voiceTestReadout.textContent = "Listening offline — speak any trigger phrase...";
    } else if (state.isPresenting) {
      if (state.audioMode === "present") {
        if (desktopApi) desktopApi.startSpeechSession();
        setHudMicStatus("Mic: Listening (Offline)");
        els.heardText.textContent = "Listening offline...";
      } else {
        setHudMicStatus("Mic: Starting...");
        startAudioSession("present")
          .then(() => {
            if (state.isPresenting) {
              setHudMicStatus("Mic: Listening (Offline)");
              els.heardText.textContent = "Listening offline...";
            }
          })
          .catch((err) => {
            console.error("Presentation mic error:", err);
            setHudMicStatus("Mic: Unavailable (Keyboard Only)", "mic-error");
            els.heardText.textContent = "Use ← / → arrow keys or swipe to navigate";
          });
      }
    }
  } else if (nextState === "error") {
    const errMsg = state.speechError || "Failed to initialize speech engine";
    els.voiceTestReadout.textContent = `Offline speech engine unavailable: ${errMsg}`;
    els.voiceTestReadout.classList.add("is-error");
    if (state.isPresenting) {
      setHudMicStatus("Mic: Offline Engine Error", "mic-error");
      els.heardText.textContent = "Use ← / → arrow keys or swipe to navigate";
    }
  }
}

async function initOfflineSpeechModel() {
  setEngineBadge("loading", "Loading Engine...");
  try {
    if (!desktopApi) {
      throw new Error("Desktop speech bridge is unavailable.");
    }

    const info = await desktopApi.getAppInfo();
    if (els.modalAppVersion && info && info.version) {
      els.modalAppVersion.textContent = `Slideck Desktop v${info.version} · 100% Offline Sherpa-ONNX & PDF Engine`;
    }

    desktopApi.onSpeechStatus((status) => {
      applySpeechStatus(status);
    });

    desktopApi.onSpeechTranscript((payload) => {
      if (!payload || !payload.text || !state.audioMode) return;
      handleRecognizedText(payload.text, state.audioMode);
    });

    const initialStatus = await desktopApi.initSpeechEngine(getAllTriggerPhrases());
    applySpeechStatus(initialStatus);
  } catch (err) {
    console.error("Offline speech engine init error:", err);
    applySpeechStatus({
      state: "error",
      label: "Engine Error",
      error: err && err.message ? err.message : "Failed to initialize speech engine"
    });
  }
}

async function populateMicrophones() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;

  try {
    const savedId = localStorage.getItem(MIC_STORAGE_KEY) || "";
    const devices = await navigator.mediaDevices.enumerateDevices();
    const audioInputs = devices.filter((d) => d.kind === "audioinput");

    els.micSelect.innerHTML = "";
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.textContent = "System Default Microphone";
    els.micSelect.appendChild(defaultOpt);

    let foundSaved = false;
    audioInputs.forEach((dev, idx) => {
      if (!dev.deviceId || dev.deviceId === "default") return;
      const opt = document.createElement("option");
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `Microphone ${idx + 1}`;
      if (dev.deviceId === savedId) foundSaved = true;
      els.micSelect.appendChild(opt);
    });

    state.selectedMicId = foundSaved ? savedId : "";
    els.micSelect.value = state.selectedMicId;
  } catch (err) {
    console.warn("Could not enumerate microphones:", err);
  }
}

els.micSelect.addEventListener("change", async () => {
  state.selectedMicId = els.micSelect.value;
  try {
    localStorage.setItem(MIC_STORAGE_KEY, state.selectedMicId);
  } catch (_) {}

  if (state.isVoiceTesting) {
    stopAudioSession();
    await startVoiceTest();
  }
});

els.refreshMicsBtn.addEventListener("click", populateMicrophones);
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener("devicechange", populateMicrophones);
}

function setMeterLevel(percent) {
  const clamped = clamp(Math.round(percent), 0, 100);
  els.audioMeterFill.style.width = `${clamped}%`;
  els.audioMeter.setAttribute("aria-valuenow", String(clamped));
}

function stopAudioSession() {
  if (state.meterRafId !== null) {
    cancelAnimationFrame(state.meterRafId);
    state.meterRafId = null;
  }
  setMeterLevel(0);

  if (desktopApi && typeof desktopApi.stopSpeechSession === "function") {
    desktopApi.stopSpeechSession();
  }

  if (state.workletNode) {
    try {
      state.workletNode.port.onmessage = null;
      state.workletNode.disconnect();
    } catch (_) {}
    state.workletNode = null;
  }

  if (state.processorNode) {
    try {
      state.processorNode.onaudioprocess = null;
      state.processorNode.disconnect();
    } catch (_) {}
    state.processorNode = null;
  }

  if (state.analyserNode) {
    try {
      state.analyserNode.disconnect();
    } catch (_) {}
    state.analyserNode = null;
  }

  if (state.silentGainNode) {
    try {
      state.silentGainNode.disconnect();
    } catch (_) {}
    state.silentGainNode = null;
  }

  if (state.mediaStream) {
    state.mediaStream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch (_) {}
    });
    state.mediaStream = null;
  }

  if (state.audioContext) {
    try {
      state.audioContext.close();
    } catch (_) {}
    state.audioContext = null;
  }

  state.audioMode = null;
}

function handleRecognizedText(rawText, mode) {
  const clean = normalizePhrase(rawText);
  if (!clean) return;

  const display = formatDisplayTranscript(clean);
  if (mode === "present") {
    els.heardText.textContent = `Heard: "${display}"`;
    wakePresentationHud();
  } else if (mode === "test") {
    els.voiceTestReadout.classList.remove("is-error");
    els.voiceTestReadout.textContent = `Heard: "${display}"`;
  }

  const now = Date.now();
  if (state.cooldownMs > 0 && now - state.lastTriggerTime < state.cooldownMs) return;

  const matchedNext = state.nextPhrases.find((p) => clean.includes(p));
  const matchedPrev = !matchedNext
    ? state.prevPhrases.find((p) => clean.includes(p))
    : null;

  if (!matchedNext && !matchedPrev) return;

  state.lastTriggerTime = now;

  // Reset the streaming utterance so the matched phrase never re-triggers after cooldown
  if (desktopApi && typeof desktopApi.resetSpeechStream === "function") {
    desktopApi.resetSpeechStream();
  }

  if (mode === "present") {
    if (matchedNext) nextSlide();
    else prevSlide();
    flashSlideCounter();
    if (state.cooldownMs > 0) {
      startHudCooldownCountdown();
    } else {
      syncHudCooldownWidget();
    }
  } else if (mode === "test") {
    const label = matchedNext
      ? `Matched Next: "${matchedNext}"`
      : `Matched Previous: "${matchedPrev}"`;
    els.voiceTestReadout.textContent = label;
    els.voiceTestReadout.classList.add("is-matched");
    setTimeout(() => {
      els.voiceTestReadout.classList.remove("is-matched");
    }, 1100);
  }
}

async function startAudioSession(mode) {
  stopAudioSession();

  const audioConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1
  };
  if (state.selectedMicId) {
    audioConstraints.deviceId = { exact: state.selectedMicId };
  }

  let mediaStream;
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: audioConstraints
    });
  } catch (err) {
    // Fallback to default mic if previously saved device was unplugged
    if (state.selectedMicId) {
      state.selectedMicId = "";
      els.micSelect.value = "";
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: false,
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });
    } else {
      throw err;
    }
  }

  // Refresh device labels now that mic permission is active
  populateMicrophones();

  let audioContext;
  try {
    audioContext = new AudioContext({ sampleRate: 16000 });
  } catch (_) {
    audioContext = new AudioContext();
  }
  if (audioContext.state === "suspended") {
    await audioContext.resume();
  }

  const source = audioContext.createMediaStreamSource(mediaStream);
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);

  const silentGain = audioContext.createGain();
  silentGain.gain.value = 0;

  state.mediaStream = mediaStream;
  state.audioContext = audioContext;
  state.analyserNode = analyser;
  state.silentGainNode = silentGain;
  state.audioMode = mode;

  // Drive live level meter in Studio Voice Test mode
  if (mode === "test") {
    const timeData = new Uint8Array(analyser.fftSize);
    const updateMeter = () => {
      if (!state.analyserNode || state.audioMode !== "test") return;
      state.analyserNode.getByteTimeDomainData(timeData);
      let sumSquares = 0;
      for (let i = 0; i < timeData.length; i++) {
        const normalized = (timeData[i] - 128) / 128;
        sumSquares += normalized * normalized;
      }
      const rms = Math.sqrt(sumSquares / timeData.length);
      setMeterLevel(Math.min(100, rms * 340));
      state.meterRafId = requestAnimationFrame(updateMeter);
    };
    state.meterRafId = requestAnimationFrame(updateMeter);
  }

  // Start native Sherpa-ONNX streaming session if ready
  if (desktopApi && state.speechState === "ready") {
    desktopApi.startSpeechSession();
  }

  // Prefer off-main-thread AudioWorklet for jitter-free 16 kHz PCM streaming
  let workletAttached = false;
  if (audioContext.audioWorklet) {
    try {
      await audioContext.audioWorklet.addModule("audio-worklet.js");
      if (state.audioContext !== audioContext || state.audioMode !== mode) {
        return;
      }

      const workletNode = new AudioWorkletNode(
        audioContext,
        "slideck-pcm-processor",
        {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          processorOptions: { chunkMs: 100 }
        }
      );

      workletNode.port.onmessage = (event) => {
        if (!state.audioMode || state.speechState !== "ready" || !desktopApi) return;
        const msg = event.data;
        if (msg && msg.samples && msg.samples.length > 0) {
          desktopApi.sendAudioChunk(msg.samples, msg.sampleRate || audioContext.sampleRate);
        }
      };

      source.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(audioContext.destination);
      state.workletNode = workletNode;
      workletAttached = true;
    } catch (err) {
      console.warn("AudioWorklet unavailable, falling back to ScriptProcessor:", err);
    }
  }

  if (!workletAttached) {
    const processor = audioContext.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = (event) => {
      if (!state.audioMode || state.speechState !== "ready" || !desktopApi) return;
      const channelData = event.inputBuffer.getChannelData(0);
      if (channelData && channelData.length > 0) {
        desktopApi.sendAudioChunk(new Float32Array(channelData), audioContext.sampleRate);
      }
    };

    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioContext.destination);
    state.processorNode = processor;
  }
}

async function startVoiceTest() {
  state.isVoiceTesting = true;
  state.lastTriggerTime = 0;
  els.voiceTestBtn.classList.add("is-active");
  els.voiceTestLabel.textContent = "Stop Test";
  els.voiceTestReadout.classList.remove("is-error", "is-matched");
  els.voiceTestReadout.textContent =
    state.speechState === "ready"
      ? "Listening offline — speak any trigger phrase..."
      : "Mic active (waiting for offline speech engine)...";

  try {
    await startAudioSession("test");
  } catch (err) {
    console.error("Voice test mic error:", err);
    stopVoiceTest();
    els.voiceTestReadout.classList.add("is-error");
    els.voiceTestReadout.textContent =
      "Could not access microphone. Check Windows microphone privacy settings.";
  }
}

function stopVoiceTest() {
  state.isVoiceTesting = false;
  if (state.audioMode === "test") {
    stopAudioSession();
  }
  els.voiceTestBtn.classList.remove("is-active");
  els.voiceTestLabel.textContent = "Test Voice";
  els.voiceTestReadout.classList.remove("is-matched");
  if (!els.voiceTestReadout.classList.contains("is-error")) {
    els.voiceTestReadout.innerHTML =
      "Click <strong>Test Voice</strong> to check mic levels &amp; trigger matching before presenting.";
  }
}

els.voiceTestBtn.addEventListener("click", () => {
  if (state.isVoiceTesting) stopVoiceTest();
  else startVoiceTest();
});

// ==========================================================================
// Fullscreen Presentation Stage, HUD & 1:1 Swipe Navigation
// ==========================================================================

const slideOffsetSpring = new Spring1D(0);

function applySlideTransform(x) {
  els.slideCanvas.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
}

function isCooldownActive() {
  return (
    state.cooldownMs > 0 &&
    state.lastTriggerTime > 0 &&
    Date.now() - state.lastTriggerTime < state.cooldownMs
  );
}

function stopHudCooldownCountdown() {
  if (state.hudCooldownRafId !== null) {
    cancelAnimationFrame(state.hudCooldownRafId);
    state.hudCooldownRafId = null;
  }
  if (state.hudCooldownFlashTimer !== null) {
    clearTimeout(state.hudCooldownFlashTimer);
    state.hudCooldownFlashTimer = null;
  }
  if (els.hudCooldownWidget) {
    els.hudCooldownWidget.classList.remove("is-just-ready");
  }
}

function syncHudCooldownWidget({ justFinished = false } = {}) {
  if (!els.hudCooldownWidget || !els.hudCooldownText || !els.hudCooldownRing) return;

  const widget = els.hudCooldownWidget;
  const ring = els.hudCooldownRing;
  const textEl = els.hudCooldownText;

  widget.classList.remove("is-ready", "is-cooling", "is-off");

  if (state.cooldownMs <= 0) {
    widget.classList.add("is-off");
    textEl.textContent = "Cooldown Off";
    widget.title = "Voice trigger cooldown is turned off";
    ring.style.strokeDasharray = "";
    ring.style.strokeDashoffset = "0";
    return;
  }

  const remainingMs =
    state.lastTriggerTime > 0
      ? Math.max(0, state.cooldownMs - (Date.now() - state.lastTriggerTime))
      : 0;

  ring.style.strokeDasharray = HUD_COOLDOWN_RING_CIRCUMFERENCE.toFixed(2);

  if (remainingMs > 0) {
    const ratio = clamp(remainingMs / state.cooldownMs, 0, 1);
    const offset = HUD_COOLDOWN_RING_CIRCUMFERENCE * (1 - ratio);
    const remainingSec = (Math.ceil(remainingMs / 100) / 10).toFixed(1);

    widget.classList.add("is-cooling");
    textEl.textContent = `Wait · ${remainingSec}s`;
    widget.title = `Voice trigger cooldown active: ${remainingSec}s remaining`;
    ring.style.strokeDashoffset = offset.toFixed(2);
    return;
  }

  const label = formatCooldownLabel(state.cooldownMs);
  widget.classList.add("is-ready");
  textEl.textContent = `Ready · ${label}`;
  widget.title = `Voice triggers ready (${label} cooldown)`;
  ring.style.strokeDashoffset = "0";

  if (justFinished) {
    widget.classList.add("is-just-ready");
    if (state.hudCooldownFlashTimer !== null) {
      clearTimeout(state.hudCooldownFlashTimer);
    }
    state.hudCooldownFlashTimer = setTimeout(() => {
      state.hudCooldownFlashTimer = null;
      widget.classList.remove("is-just-ready");
    }, 420);
  }
}

function startHudCooldownCountdown() {
  stopHudCooldownCountdown();
  if (!state.isPresenting || state.cooldownMs <= 0) {
    syncHudCooldownWidget();
    return;
  }

  wakePresentationHud();

  const tick = () => {
    if (!state.isPresenting) {
      state.hudCooldownRafId = null;
      return;
    }

    const remainingMs = Math.max(0, state.cooldownMs - (Date.now() - state.lastTriggerTime));
    if (remainingMs > 0) {
      syncHudCooldownWidget();
      state.hudCooldownRafId = requestAnimationFrame(tick);
    } else {
      state.hudCooldownRafId = null;
      syncHudCooldownWidget({ justFinished: true });
      wakePresentationHud();
    }
  };

  tick();
}

function wakePresentationHud() {
  if (!state.isPresenting) return;
  els.presentationStage.classList.remove("hud-idle");
  if (state.hudIdleTimer) clearTimeout(state.hudIdleTimer);
  state.hudIdleTimer = setTimeout(() => {
    if (state.isPresenting && !isCooldownActive()) {
      els.presentationStage.classList.add("hud-idle");
    }
  }, HUD_IDLE_DELAY_MS);
}

function setHudMicStatus(text, variant = "") {
  els.micStatus.textContent = text;
  els.micStatus.classList.remove("mic-error", "mic-unavailable");
  if (variant) els.micStatus.classList.add(variant);

  els.hudMicDot.classList.remove("is-listening", "is-error", "is-unavailable");
  if (variant === "mic-error") els.hudMicDot.classList.add("is-error");
  else if (variant === "mic-unavailable") els.hudMicDot.classList.add("is-unavailable");
  else if (text.toLowerCase().includes("listening")) {
    els.hudMicDot.classList.add("is-listening");
  }
}

function updateStageNavButtons() {
  els.stagePrevBtn.disabled = state.currentPage <= 1;
  els.stageNextBtn.disabled = state.currentPage >= state.totalPages;
}

function flashSlideCounter() {
  els.slideCounter.classList.add("flash-green");
  setTimeout(() => {
    els.slideCounter.classList.remove("flash-green");
  }, 520);
}

async function renderStageSlide(pageNum, direction = 0) {
  if (!state.pdfDoc) return;

  if (state.stageRendering) {
    state.stagePendingPage = { pageNum, direction };
    if (state.stageRenderTask) {
      try {
        state.stageRenderTask.cancel();
      } catch (_) {}
    }
    return;
  }

  state.stageRendering = true;

  try {
    const page = await state.pdfDoc.getPage(pageNum);
    if (state.stagePendingPage !== null) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const viewport = page.getViewport({ scale: 1.65 * dpr });
    const canvas = els.slideCanvas;
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);

    const task = page.render({ canvasContext: canvas.getContext("2d"), viewport });
    state.stageRenderTask = task;
    await task.promise;

    els.slideCounter.textContent = `Slide ${pageNum} / ${state.totalPages}`;
    updateStageNavButtons();

    if (direction !== 0 && !prefersReducedMotion()) {
      slideOffsetSpring.setImmediate(direction * 34, applySlideTransform);
      slideOffsetSpring.animateTo(0, {
        dampingRatio: 1.0,
        response: 0.34,
        onUpdate: applySlideTransform
      });
    } else {
      slideOffsetSpring.setImmediate(0, applySlideTransform);
    }
  } catch (err) {
    if (err && err.name !== "RenderingCancelledException") {
      console.error("Presentation render error:", err);
    }
  } finally {
    state.stageRenderTask = null;
    state.stageRendering = false;
    if (state.stagePendingPage !== null) {
      const next = state.stagePendingPage;
      state.stagePendingPage = null;
      renderStageSlide(next.pageNum, next.direction);
    }
  }
}

function nextSlide() {
  if (state.currentPage < state.totalPages) {
    state.currentPage++;
    renderStageSlide(state.currentPage, 1);
    wakePresentationHud();
  }
}

function prevSlide() {
  if (state.currentPage > 1) {
    state.currentPage--;
    renderStageSlide(state.currentPage, -1);
    wakePresentationHud();
  }
}

async function enterPresentation() {
  if (!state.pdfDoc || state.isPresenting) return;

  if (state.isVoiceTesting) {
    stopVoiceTest();
  }
  closeShortcutsModal();

  state.isPresenting = true;
  state.lastTriggerTime = 0;
  stopHudCooldownCountdown();
  syncHudCooldownWidget();

  els.studioShell.classList.add("hidden");
  els.presentationStage.classList.remove("hidden");
  wakePresentationHud();

  if (desktopApi) {
    await desktopApi.setFullscreen(true);
  }

  renderStageSlide(state.currentPage, 0);

  if (state.speechState === "ready") {
    setHudMicStatus("Mic: Starting...");
    els.heardText.textContent = "Listening offline...";
    try {
      await startAudioSession("present");
      if (state.isPresenting) {
        setHudMicStatus("Mic: Listening (Offline)");
      }
    } catch (err) {
      console.error("Presentation mic error:", err);
      setHudMicStatus("Mic: Unavailable (Keyboard Only)", "mic-error");
      els.heardText.textContent = "Use ← / → arrow keys or swipe to navigate";
    }
  } else if (state.speechState === "loading") {
    setHudMicStatus("Mic: Engine Loading...", "mic-unavailable");
    els.heardText.textContent = "Keyboard navigation active while offline model finishes loading";
  } else {
    setHudMicStatus("Mic: Offline Engine Error", "mic-error");
    els.heardText.textContent = "Use ← / → arrow keys or swipe to navigate";
  }
}

async function exitPresentation({ skipFullscreenExit = false } = {}) {
  if (!state.isPresenting) return;

  state.isPresenting = false;
  state.stagePendingPage = null;
  stopHudCooldownCountdown();

  if (state.hudIdleTimer) {
    clearTimeout(state.hudIdleTimer);
    state.hudIdleTimer = null;
  }
  els.presentationStage.classList.remove("hud-idle");

  stopAudioSession();

  if (state.stageRenderTask) {
    try {
      state.stageRenderTask.cancel();
    } catch (_) {}
  }

  if (!skipFullscreenExit && desktopApi) {
    await desktopApi.setFullscreen(false);
  }

  els.presentationStage.classList.add("hidden");
  els.studioShell.classList.remove("hidden");

  syncDeckUi();
  renderPreviewSlide(state.currentPage);
}

// 1:1 Direct-Manipulation Swipe on Stage
(function setupSwipeGestures() {
  let pointerId = null;
  let startX = 0;
  let startY = 0;
  let isDragging = false;
  let samples = [];

  els.slideViewport.addEventListener("pointerdown", (e) => {
    if (!state.isPresenting || e.button !== 0) return;
    slideOffsetSpring.stop();
    pointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    isDragging = false;
    samples = [{ t: performance.now(), v: 0 }];
    wakePresentationHud();
  });

  els.slideViewport.addEventListener("pointermove", (e) => {
    if (pointerId !== e.pointerId) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    if (!isDragging) {
      if (Math.abs(dx) < 10) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.15) {
        pointerId = null;
        return;
      }
      isDragging = true;
      try {
        els.slideViewport.setPointerCapture(pointerId);
      } catch (_) {}
    }

    const atStart = state.currentPage <= 1 && dx > 0;
    const atEnd = state.currentPage >= state.totalPages && dx < 0;
    const visualX =
      atStart || atEnd ? rubberband(dx, window.innerWidth * 0.45, 0.45) : dx;

    slideOffsetSpring.value = visualX;
    applySlideTransform(visualX);

    samples.push({ t: performance.now(), v: visualX });
    if (samples.length > 8) samples.shift();
  });

  const endSwipe = (e) => {
    if (pointerId !== e.pointerId) return;
    const wasDragging = isDragging;
    pointerId = null;
    isDragging = false;

    try {
      if (els.slideViewport.hasPointerCapture(e.pointerId)) {
        els.slideViewport.releasePointerCapture(e.pointerId);
      }
    } catch (_) {}

    if (!wasDragging) return;

    const vx = computeVelocity(samples);
    const projected = slideOffsetSpring.value + projectMomentum(vx, 0.992);
    const threshold = Math.min(140, window.innerWidth * 0.16);

    if (projected < -threshold && state.currentPage < state.totalPages) {
      nextSlide();
    } else if (projected > threshold && state.currentPage > 1) {
      prevSlide();
    } else {
      slideOffsetSpring.animateTo(0, {
        dampingRatio: Math.abs(vx) > 300 ? 0.85 : 1.0,
        response: 0.34,
        velocity: vx,
        onUpdate: applySlideTransform
      });
    }
  };

  els.slideViewport.addEventListener("pointerup", endSwipe);
  els.slideViewport.addEventListener("pointercancel", endSwipe);
})();

els.presentationStage.addEventListener("pointermove", wakePresentationHud, {
  passive: true
});
els.stagePrevBtn.addEventListener("click", prevSlide);
els.stageNextBtn.addEventListener("click", nextSlide);
els.presentBtn.addEventListener("click", enterPresentation);
els.exitBtn.addEventListener("click", () => exitPresentation());

// ==========================================================================
// Shortcuts Modal & Global Keyboard Shortcuts
// ==========================================================================

function openShortcutsModal() {
  els.shortcutsModal.classList.remove("hidden");
  els.shortcutsModal.setAttribute("aria-hidden", "false");
}

function closeShortcutsModal() {
  els.shortcutsModal.classList.add("hidden");
  els.shortcutsModal.setAttribute("aria-hidden", "true");
}

els.openShortcutsBtn.addEventListener("click", openShortcutsModal);
els.closeShortcutsBtn.addEventListener("click", closeShortcutsModal);
els.shortcutsBackdrop.addEventListener("click", closeShortcutsModal);

document.addEventListener("keydown", (e) => {
  if (state.isPresenting) {
    if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
      e.preventDefault();
      nextSlide();
    } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
      e.preventDefault();
      prevSlide();
    } else if (e.key === "Escape") {
      e.preventDefault();
      exitPresentation();
    }
    return;
  }

  if (e.key === "Escape" && !els.shortcutsModal.classList.contains("hidden")) {
    e.preventDefault();
    closeShortcutsModal();
    return;
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
    e.preventDefault();
    openPdfViaDialog();
    return;
  }

  if (e.key === "F5" && state.pdfDoc) {
    e.preventDefault();
    enterPresentation();
  }
});

// ==========================================================================
// Startup
// ==========================================================================

loadPhrasesFromStorage();
loadCooldownFromStorage();
renderPhraseLists();
syncCooldownUi();
syncDeckUi();
populateMicrophones();
initOfflineSpeechModel();
