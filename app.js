// === Constants ===
const DEFAULT_NEXT_PHRASES = ["next slide", "let's move on"];
const DEFAULT_PREV_PHRASES = ["previous slide", "go back"];
const STORAGE_KEY = "slideck_phrases_v1";
const TRIGGER_COOLDOWN_MS = 2500;
const PDF_WORKER_URL = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

// === Normalization & Phrase Helpers ===
function normalizePhrase(text) {
    return String(text || "")
        .toLowerCase()
        .replace(/[.,!?;:]/g, "")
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

// === State ===
const state = {
    nextPhrases: sanitizePhraseList(DEFAULT_NEXT_PHRASES),
    prevPhrases: sanitizePhraseList(DEFAULT_PREV_PHRASES),
    editing: null, // { type: "next" | "prev", index: number } | null
    pdfDoc: null,
    pdfFileName: "",
    pdfHasError: false,
    currentPage: 1,
    totalPages: 0,
    isPresenting: false,
    lastTriggerTime: 0,
    isRendering: false,
    renderTask: null,
    pendingPage: null,
    speechActive: false,
    speechFatalError: false,
    enteredFullscreen: false,
    activeOverlay: null // "triggers" | "guide" | null
};

// === DOM References ===
const els = {
    setupPanel: document.getElementById("setup-panel"),
    browserWarning: document.getElementById("browser-warning"),
    stage: document.getElementById("presentation-stage"),
    nextInput: document.getElementById("next-input"),
    prevInput: document.getElementById("prev-input"),
    addNextBtn: document.getElementById("add-next-btn"),
    addPrevBtn: document.getElementById("add-prev-btn"),
    resetPhrasesBtn: document.getElementById("reset-phrases-btn"),
    nextList: document.getElementById("next-list"),
    prevList: document.getElementById("prev-list"),
    phraseFeedback: document.getElementById("phrase-feedback"),
    fileInput: document.getElementById("file-input"),
    fileStatus: document.getElementById("file-status"),
    presentBtn: document.getElementById("present-btn"),
    exitBtn: document.getElementById("exit-btn"),
    micStatus: document.getElementById("mic-status"),
    heardText: document.getElementById("heard-text"),
    slideCounter: document.getElementById("slide-counter"),
    slideCanvas: document.getElementById("slide-canvas"),

    // New UI Elements
    navHomeBtn: document.getElementById("nav-home-btn"),
    navGuideBtn: document.getElementById("nav-guide-btn"),
    navPresentBtn: document.getElementById("nav-present-btn"),
    brandLogoLink: document.getElementById("brand-logo-link"),
    openTriggersBtn: document.getElementById("open-triggers-btn"),
    uploadTriggerBtn: document.getElementById("upload-trigger-btn"),
    uploadBtnLabel: document.getElementById("upload-btn-label"),
    cardTriggers: document.getElementById("card-triggers"),
    cardDeck: document.getElementById("card-deck"),
    cardBrowseBtn: document.getElementById("card-browse-btn"),
    cardReady: document.getElementById("card-ready"),
    triggerTotalCount: document.getElementById("trigger-total-count"),
    triggerBreakdown: document.getElementById("trigger-breakdown"),
    triggerPreviewChips: document.getElementById("trigger-preview-chips"),
    deckRingWrap: document.getElementById("deck-ring-wrap"),
    deckRingLabel: document.getElementById("deck-ring-label"),
    deckSlideCount: document.getElementById("deck-slide-count"),
    micReadinessLabel: document.getElementById("mic-readiness-label"),
    micReadinessSub: document.getElementById("mic-readiness-sub"),
    triggersDrawer: document.getElementById("triggers-drawer"),
    triggersBackdrop: document.getElementById("triggers-backdrop"),
    closeTriggersBtn: document.getElementById("close-triggers-btn"),
    doneTriggersBtn: document.getElementById("done-triggers-btn"),
    guideModal: document.getElementById("guide-modal"),
    guideBackdrop: document.getElementById("guide-backdrop"),
    closeGuideBtn: document.getElementById("close-guide-btn"),
    gotItGuideBtn: document.getElementById("got-it-guide-btn"),
    globalDropOverlay: document.getElementById("global-drop-overlay")
};

// === Speech Support Detection (Early so dashboard can reflect readiness) ===
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const isSpeechSupported = Boolean(SpeechRecognition);
const recognition = isSpeechSupported ? new SpeechRecognition() : null;

// === Storage Helpers ===
function loadPhrases() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) {
            state.nextPhrases = sanitizePhraseList(DEFAULT_NEXT_PHRASES);
            state.prevPhrases = sanitizePhraseList(DEFAULT_PREV_PHRASES);
            return;
        }

        const parsed = JSON.parse(raw);
        if (
            parsed &&
            Array.isArray(parsed.nextPhrases) &&
            Array.isArray(parsed.prevPhrases) &&
            parsed.nextPhrases.every((item) => typeof item === "string") &&
            parsed.prevPhrases.every((item) => typeof item === "string")
        ) {
            state.nextPhrases = sanitizePhraseList(parsed.nextPhrases);
            state.prevPhrases = sanitizePhraseList(parsed.prevPhrases);
            return;
        }
    } catch (err) {
        console.warn("Could not load saved phrases from localStorage:", err);
    }

    state.nextPhrases = sanitizePhraseList(DEFAULT_NEXT_PHRASES);
    state.prevPhrases = sanitizePhraseList(DEFAULT_PREV_PHRASES);
}

function savePhrases() {
    try {
        const payload = {
            nextPhrases: state.nextPhrases,
            prevPhrases: state.prevPhrases
        };
        localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (err) {
        console.warn("Could not save phrases to localStorage:", err);
    }
}

// === Dashboard Live State Synchronization ===
function updateDashboardCards() {
    // 1. Voice Triggers Card
    const nextCount = state.nextPhrases.length;
    const prevCount = state.prevPhrases.length;
    const totalCount = nextCount + prevCount;
    const phraseLabel = totalCount === 1 ? "Phrase" : "Phrases";

    if (els.triggerTotalCount) {
        els.triggerTotalCount.textContent = `${totalCount} ${phraseLabel}`;
    }
    if (els.triggerBreakdown) {
        els.triggerBreakdown.textContent = `${nextCount} Next · ${prevCount} Prev`;
    }
    if (els.triggerPreviewChips) {
        els.triggerPreviewChips.innerHTML = "";
        const sampleChips = [];
        if (state.nextPhrases[0]) {
            sampleChips.push({ text: `"${state.nextPhrases[0]}"`, isPrev: false });
        }
        if (state.prevPhrases[0]) {
            sampleChips.push({ text: `"${state.prevPhrases[0]}"`, isPrev: true });
        }
        if (sampleChips.length === 0) {
            const emptyChip = document.createElement("span");
            emptyChip.className = "trigger-chip";
            emptyChip.textContent = "Click to add triggers";
            els.triggerPreviewChips.appendChild(emptyChip);
        } else {
            sampleChips.forEach((chip) => {
                const span = document.createElement("span");
                span.className = chip.isPrev ? "trigger-chip trigger-chip-prev" : "trigger-chip";
                span.textContent = chip.text;
                els.triggerPreviewChips.appendChild(span);
            });
        }
    }

    // 2. Presentation Deck Card & Upload CTA
    const hasPdf = Boolean(state.pdfDoc);
    if (els.deckRingWrap && els.deckRingLabel) {
        els.deckRingWrap.classList.toggle("is-loaded", hasPdf);
        els.deckRingWrap.classList.toggle("is-error", !hasPdf && state.pdfHasError);
        if (hasPdf) {
            els.deckRingLabel.textContent = "✓";
        } else if (state.pdfHasError) {
            els.deckRingLabel.textContent = "!";
        } else {
            els.deckRingLabel.textContent = "PDF";
        }
    }

    if (els.deckSlideCount) {
        if (hasPdf) {
            const slideWord = state.totalPages === 1 ? "Slide" : "Slides";
            els.deckSlideCount.textContent = `${state.totalPages} ${slideWord}`;
        } else if (state.pdfHasError) {
            els.deckSlideCount.textContent = "Load Failed";
        } else {
            els.deckSlideCount.textContent = "No PDF yet";
        }
    }

    if (els.uploadTriggerBtn && els.uploadBtnLabel) {
        els.uploadTriggerBtn.classList.toggle("is-loaded", hasPdf);
        els.uploadBtnLabel.textContent = hasPdf ? "PDF Loaded · Replace" : "Upload Slide (PDF only)";
    }

    // 3. Ready to Present Card & Top-Right Nav CTA
    els.presentBtn.disabled = !hasPdf;
    if (els.navPresentBtn) {
        els.navPresentBtn.disabled = !hasPdf;
        els.navPresentBtn.title = hasPdf
            ? `Start presenting ${state.pdfFileName}`
            : "Upload a PDF first to start presenting";
    }

    if (els.cardReady) {
        els.cardReady.classList.toggle("is-ready", hasPdf);
        els.cardReady.classList.toggle("is-keyboard-only", !isSpeechSupported);
    }

    if (els.micReadinessLabel && els.micReadinessSub) {
        if (!isSpeechSupported) {
            els.micReadinessLabel.textContent = "Keyboard Only";
            els.micReadinessSub.textContent = hasPdf
                ? "Ready with ← / → arrow keys"
                : "Upload a PDF to present";
        } else {
            els.micReadinessLabel.textContent = hasPdf ? "Ready Now" : "Voice Ready";
            els.micReadinessSub.textContent = hasPdf
                ? "Mic activates on presentation start"
                : "Upload a PDF to begin";
        }
    }
}

// === Overlay Controllers (Right-Side Drawer & Guide Modal) ===
function syncNavActiveState() {
    const isGuideOpen = state.activeOverlay === "guide";
    if (els.navHomeBtn) {
        els.navHomeBtn.classList.toggle("active", !isGuideOpen);
        if (!isGuideOpen) {
            els.navHomeBtn.setAttribute("aria-current", "page");
        } else {
            els.navHomeBtn.removeAttribute("aria-current");
        }
    }
    if (els.navGuideBtn) {
        els.navGuideBtn.classList.toggle("active", isGuideOpen);
        if (isGuideOpen) {
            els.navGuideBtn.setAttribute("aria-current", "page");
        } else {
            els.navGuideBtn.removeAttribute("aria-current");
        }
    }
}

function closeAllOverlays() {
    state.activeOverlay = null;
    if (els.triggersDrawer) {
        els.triggersDrawer.classList.remove("is-open");
        els.triggersDrawer.setAttribute("aria-hidden", "true");
    }
    if (els.guideModal) {
        els.guideModal.classList.remove("is-open");
        els.guideModal.setAttribute("aria-hidden", "true");
    }
    syncNavActiveState();
}

function openTriggersDrawer() {
    closeAllOverlays();
    state.activeOverlay = "triggers";
    if (els.triggersDrawer) {
        els.triggersDrawer.classList.add("is-open");
        els.triggersDrawer.setAttribute("aria-hidden", "false");
    }
    syncNavActiveState();
    queueMicrotask(() => {
        if (els.nextInput) els.nextInput.focus();
    });
}

function openGuideModal() {
    closeAllOverlays();
    state.activeOverlay = "guide";
    if (els.guideModal) {
        els.guideModal.classList.add("is-open");
        els.guideModal.setAttribute("aria-hidden", "false");
    }
    syncNavActiveState();
}

// === Phrase UI ===
function setPhraseFeedback(message = "", isError = false) {
    els.phraseFeedback.textContent = message;
    els.phraseFeedback.classList.toggle("status-error", isError);
}

function setFileStatus(message = "", isError = false) {
    els.fileStatus.textContent = message;
    els.fileStatus.classList.toggle("status-error", isError);
}

function getPhraseLists(listType) {
    if (listType === "next") {
        return {
            targetList: state.nextPhrases,
            otherList: state.prevPhrases,
            otherLabel: "Previous"
        };
    }
    return {
        targetList: state.prevPhrases,
        otherList: state.nextPhrases,
        otherLabel: "Next"
    };
}

function saveEditedPhrase(listType, index, rawValue) {
    const normalized = normalizePhrase(rawValue);
    if (!normalized) {
        setPhraseFeedback("Phrase cannot be empty.", true);
        return;
    }

    const { targetList, otherList, otherLabel } = getPhraseLists(listType);
    const duplicateInSameList = targetList.some((p, i) => i !== index && p === normalized);
    if (duplicateInSameList) {
        setPhraseFeedback(`"${normalized}" is already in this list.`, true);
        return;
    }

    if (otherList.includes(normalized)) {
        setPhraseFeedback(`"${normalized}" is already used as a "${otherLabel}" trigger.`, true);
        return;
    }

    targetList[index] = normalized;
    state.editing = null;
    savePhrases();
    setPhraseFeedback("");
    renderLists();
}

function deletePhrase(listType, index) {
    const { targetList } = getPhraseLists(listType);
    targetList.splice(index, 1);

    if (state.editing && state.editing.type === listType) {
        if (state.editing.index === index) {
            state.editing = null;
        } else if (state.editing.index > index) {
            state.editing.index--;
        }
    }

    savePhrases();
    setPhraseFeedback("");
    renderLists();
}

function renderPhraseList(listEl, phrases, listType) {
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
            state.editing !== null &&
            state.editing.type === listType &&
            state.editing.index === index;

        if (isEditing) {
            const input = document.createElement("input");
            input.type = "text";
            input.className = "phrase-edit-input";
            input.value = phrase;

            const actions = document.createElement("div");
            actions.className = "phrase-actions";

            const saveBtn = document.createElement("button");
            saveBtn.type = "button";
            saveBtn.textContent = "Save";
            saveBtn.addEventListener("click", () => saveEditedPhrase(listType, index, input.value));

            const cancelBtn = document.createElement("button");
            cancelBtn.type = "button";
            cancelBtn.className = "btn-secondary";
            cancelBtn.textContent = "Cancel";
            cancelBtn.addEventListener("click", () => {
                state.editing = null;
                setPhraseFeedback("");
                renderLists();
            });

            input.addEventListener("keydown", (e) => {
                if (e.key === "Enter") {
                    e.preventDefault();
                    saveEditedPhrase(listType, index, input.value);
                } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    state.editing = null;
                    setPhraseFeedback("");
                    renderLists();
                }
            });

            actions.appendChild(saveBtn);
            actions.appendChild(cancelBtn);
            li.appendChild(input);
            li.appendChild(actions);
            listEl.appendChild(li);

            queueMicrotask(() => {
                input.focus();
                input.select();
            });
            return;
        }

        const span = document.createElement("span");
        span.className = "phrase-text";
        span.textContent = phrase;

        const actions = document.createElement("div");
        actions.className = "phrase-actions";

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "btn-secondary";
        editBtn.textContent = "Edit";
        editBtn.addEventListener("click", () => {
            state.editing = { type: listType, index };
            setPhraseFeedback("");
            renderLists();
        });

        const deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "btn-danger";
        deleteBtn.textContent = "Delete";
        deleteBtn.addEventListener("click", () => deletePhrase(listType, index));

        actions.appendChild(editBtn);
        actions.appendChild(deleteBtn);
        li.appendChild(span);
        li.appendChild(actions);
        listEl.appendChild(li);
    });
}

function renderLists() {
    renderPhraseList(els.nextList, state.nextPhrases, "next");
    renderPhraseList(els.prevList, state.prevPhrases, "prev");
    updateDashboardCards();
}

function addPhrase(listType, inputEl) {
    const normalized = normalizePhrase(inputEl.value);
    if (!normalized) {
        setPhraseFeedback("Please enter a phrase before adding.", true);
        return;
    }

    const { targetList, otherList, otherLabel } = getPhraseLists(listType);

    if (targetList.includes(normalized)) {
        setPhraseFeedback(`"${normalized}" is already in this list.`, true);
        return;
    }

    if (otherList.includes(normalized)) {
        setPhraseFeedback(`"${normalized}" is already used as a "${otherLabel}" trigger.`, true);
        return;
    }

    targetList.push(normalized);
    inputEl.value = "";
    savePhrases();
    setPhraseFeedback("");
    renderLists();
}

function resetPhrasesToDefaults() {
    state.nextPhrases = sanitizePhraseList(DEFAULT_NEXT_PHRASES);
    state.prevPhrases = sanitizePhraseList(DEFAULT_PREV_PHRASES);
    state.editing = null;
    savePhrases();
    setPhraseFeedback("Default phrases restored.");
    renderLists();
}

els.addNextBtn.addEventListener("click", () => addPhrase("next", els.nextInput));
els.addPrevBtn.addEventListener("click", () => addPhrase("prev", els.prevInput));
els.resetPhrasesBtn.addEventListener("click", resetPhrasesToDefaults);

els.nextInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
        e.preventDefault();
        addPhrase("next", els.nextInput);
    }
});

els.prevInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
        e.preventDefault();
        addPhrase("prev", els.prevInput);
    }
});

loadPhrases();
renderLists();

// === PDF Loading & Rendering ===
pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;

function isPdfFile(file) {
    if (!file) return false;
    const lowerName = (file.name || "").toLowerCase();
    return file.type === "application/pdf" || lowerName.endsWith(".pdf");
}

async function loadPdfFile(file) {
    if (!file) return;

    if (!isPdfFile(file)) {
        state.pdfDoc = null;
        state.pdfFileName = "";
        state.pdfHasError = true;
        state.totalPages = 0;
        state.currentPage = 1;
        setFileStatus("Please upload a valid .pdf file only.", true);
        updateDashboardCards();
        return;
    }

    state.pdfHasError = false;
    els.presentBtn.disabled = true;
    if (els.navPresentBtn) els.navPresentBtn.disabled = true;
    setFileStatus("Loading PDF...");

    try {
        const arrayBuffer = await file.arrayBuffer();
        const loadedPdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        state.pdfDoc = loadedPdf;
        state.pdfFileName = file.name;
        state.pdfHasError = false;
        state.totalPages = loadedPdf.numPages;
        state.currentPage = 1;
        const slideLabel = state.totalPages === 1 ? "slide" : "slides";
        setFileStatus(`Loaded: ${file.name} (${state.totalPages} ${slideLabel})`);
        updateDashboardCards();
    } catch (err) {
        console.error("Failed to load PDF:", err);
        state.pdfDoc = null;
        state.pdfFileName = "";
        state.pdfHasError = true;
        state.totalPages = 0;
        state.currentPage = 1;
        setFileStatus("Could not load PDF. Please check that the file is a valid, unencrypted PDF.", true);
        updateDashboardCards();
    }
}

els.fileInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    await loadPdfFile(file);
    // Allow selecting the same file again if needed
    els.fileInput.value = "";
});

// Trigger File Picker from Hero CTA & Deck Card Browse Button
function openFilePicker() {
    els.fileInput.click();
}

if (els.uploadTriggerBtn) {
    els.uploadTriggerBtn.addEventListener("click", openFilePicker);
}
if (els.cardBrowseBtn) {
    els.cardBrowseBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openFilePicker();
    });
}

// Drag-and-Drop on Presentation Deck Card + Global Window
let windowDragDepth = 0;

function hasFilePayload(event) {
    const types = event.dataTransfer && event.dataTransfer.types;
    return Boolean(types && Array.from(types).includes("Files"));
}

function setGlobalDropVisible(visible) {
    if (!els.globalDropOverlay) return;
    els.globalDropOverlay.classList.toggle("is-visible", visible);
    els.globalDropOverlay.setAttribute("aria-hidden", String(!visible));
}

if (els.cardDeck) {
    els.cardDeck.addEventListener("dragover", (e) => {
        if (state.isPresenting || !hasFilePayload(e)) return;
        e.preventDefault();
        els.cardDeck.classList.add("drag-over");
    });

    els.cardDeck.addEventListener("dragleave", () => {
        els.cardDeck.classList.remove("drag-over");
    });

    els.cardDeck.addEventListener("drop", async (e) => {
        if (state.isPresenting) return;
        e.preventDefault();
        e.stopPropagation();
        windowDragDepth = 0;
        els.cardDeck.classList.remove("drag-over");
        setGlobalDropVisible(false);

        const droppedFile = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (droppedFile) {
            await loadPdfFile(droppedFile);
        }
    });
}

window.addEventListener("dragenter", (e) => {
    if (state.isPresenting || !hasFilePayload(e)) return;
    e.preventDefault();
    windowDragDepth++;
    setGlobalDropVisible(true);
});

window.addEventListener("dragover", (e) => {
    if (state.isPresenting || !hasFilePayload(e)) return;
    e.preventDefault();
});

window.addEventListener("dragleave", (e) => {
    if (state.isPresenting) return;
    if (windowDragDepth > 0) {
        windowDragDepth--;
    }
    if (windowDragDepth === 0) {
        setGlobalDropVisible(false);
        if (els.cardDeck) els.cardDeck.classList.remove("drag-over");
    }
});

window.addEventListener("drop", async (e) => {
    if (state.isPresenting) return;
    e.preventDefault();
    windowDragDepth = 0;
    setGlobalDropVisible(false);
    if (els.cardDeck) els.cardDeck.classList.remove("drag-over");

    const droppedFile = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (droppedFile) {
        await loadPdfFile(droppedFile);
    }
});

async function renderSlide(pageNum) {
    if (!state.pdfDoc) return;

    if (state.isRendering) {
        state.pendingPage = pageNum;
        if (state.renderTask) {
            state.renderTask.cancel();
        }
        return;
    }

    state.isRendering = true;

    try {
        const page = await state.pdfDoc.getPage(pageNum);
        if (state.pendingPage !== null) {
            return;
        }

        const viewport = page.getViewport({ scale: 1.5 });
        const canvas = els.slideCanvas;
        const ctx = canvas.getContext("2d");
        canvas.width = viewport.width;
        canvas.height = viewport.height;

        const renderTask = page.render({ canvasContext: ctx, viewport });
        state.renderTask = renderTask;
        await renderTask.promise;

        els.slideCounter.textContent = `Slide ${pageNum} / ${state.totalPages}`;
    } catch (err) {
        if (err && err.name !== "RenderingCancelledException") {
            console.error("Error rendering slide:", err);
        }
    } finally {
        state.renderTask = null;
        state.isRendering = false;

        if (state.pendingPage !== null) {
            const nextPage = state.pendingPage;
            state.pendingPage = null;
            renderSlide(nextPage);
        }
    }
}

function nextSlide() {
    if (state.currentPage < state.totalPages) {
        state.currentPage++;
        renderSlide(state.currentPage);
    }
}

function prevSlide() {
    if (state.currentPage > 1) {
        state.currentPage--;
        renderSlide(state.currentPage);
    }
}

// === Speech Recognition ===
function setMicStatus(text, variant = "") {
    els.micStatus.textContent = text;
    els.micStatus.classList.remove("mic-error", "mic-unavailable");
    if (variant) {
        els.micStatus.classList.add(variant);
    }
}

function startRecognition() {
    if (!recognition || !state.isPresenting || state.speechFatalError || state.speechActive) {
        return;
    }
    try {
        recognition.start();
    } catch (err) {
        if (err && err.name !== "InvalidStateError") {
            console.error("Failed to start speech recognition:", err);
            state.speechFatalError = true;
            setMicStatus("Mic: Could Not Start 🔴", "mic-error");
            els.heardText.textContent = "Voice disabled — use ← / → arrow keys";
        }
    }
}

function stopRecognition() {
    if (!recognition) return;
    try {
        recognition.stop();
    } catch (err) {
        console.warn("Failed to stop speech recognition:", err);
    }
}

if (!isSpeechSupported) {
    els.browserWarning.textContent =
        "Voice control isn't supported in this browser (use Chrome or Edge for voice triggers). You can still upload a PDF and present using the Left/Right arrow keys.";
    els.browserWarning.classList.remove("hidden");
    setMicStatus("Mic: Unavailable (Keyboard Only)", "mic-unavailable");
    els.heardText.textContent = "Use ← / → arrow keys to navigate";
} else {
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = "en-US";

    recognition.onstart = () => {
        state.speechActive = true;
        setMicStatus("Mic: Listening 🟢");
    };

    recognition.onerror = (event) => {
        const errorCode = event.error;
        if (errorCode === "no-speech" || errorCode === "aborted") {
            return;
        }

        state.speechFatalError = true;
        if (errorCode === "not-allowed" || errorCode === "service-not-allowed") {
            setMicStatus("Mic: Permission Denied 🔴", "mic-error");
            els.heardText.textContent = "Voice disabled — use ← / → arrow keys";
        } else if (errorCode === "audio-capture") {
            setMicStatus("Mic: No Microphone Found 🔴", "mic-error");
            els.heardText.textContent = "Voice disabled — use ← / → arrow keys";
        } else if (errorCode === "network") {
            setMicStatus("Mic: Network Error 🔴", "mic-error");
            els.heardText.textContent = "Speech requires internet — use ← / → arrow keys";
        } else {
            setMicStatus(`Mic: Error (${errorCode}) 🔴`, "mic-error");
            els.heardText.textContent = "Voice disabled — use ← / → arrow keys";
        }
    };

    recognition.onend = () => {
        state.speechActive = false;
        if (state.isPresenting && !state.speechFatalError) {
            startRecognition();
        } else if (!state.isPresenting) {
            setMicStatus("Mic: Off 🔴");
        }
    };

    recognition.onresult = (event) => {
        const now = Date.now();
        if (now - state.lastTriggerTime < TRIGGER_COOLDOWN_MS) return;

        let liveTranscript = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
            liveTranscript += event.results[i][0].transcript;
        }

        const cleanTranscript = normalizePhrase(liveTranscript);
        els.heardText.textContent = `Heard: "${cleanTranscript}"`;

        const matchedNext = state.nextPhrases.some((phrase) => cleanTranscript.includes(phrase));
        const matchedPrev = state.prevPhrases.some((phrase) => cleanTranscript.includes(phrase));

        if (matchedNext) {
            state.lastTriggerTime = now;
            nextSlide();
            flashSlideCounter();
        } else if (matchedPrev) {
            state.lastTriggerTime = now;
            prevSlide();
            flashSlideCounter();
        }
    };
}

function flashSlideCounter() {
    els.slideCounter.classList.add("flash-green");
    setTimeout(() => {
        els.slideCounter.classList.remove("flash-green");
    }, 500);
}

// === Presentation Lifecycle & Event Listeners ===
async function enterPresentation() {
    if (!state.pdfDoc || state.isPresenting) return;

    closeAllOverlays();
    setGlobalDropVisible(false);

    state.isPresenting = true;
    state.speechFatalError = false;
    state.lastTriggerTime = 0;
    state.enteredFullscreen = false;

    els.setupPanel.classList.add("hidden");
    els.stage.classList.remove("hidden");

    if (isSpeechSupported) {
        setMicStatus("Mic: Starting...");
        els.heardText.textContent = "Waiting for speech...";
    } else {
        setMicStatus("Mic: Unavailable (Keyboard Only)", "mic-unavailable");
        els.heardText.textContent = "Use ← / → arrow keys to navigate";
    }

    const fullscreenPromise = els.stage.requestFullscreen
        ? els.stage.requestFullscreen()
        : Promise.resolve();

    renderSlide(state.currentPage);
    startRecognition();

    try {
        await fullscreenPromise;
        if (state.isPresenting) {
            state.enteredFullscreen = Boolean(document.fullscreenElement);
        }
    } catch (err) {
        console.warn("Fullscreen request was declined or unavailable:", err);
        state.enteredFullscreen = false;
    }
}

function exitPresentation() {
    if (!state.isPresenting) return;

    state.isPresenting = false;
    state.enteredFullscreen = false;
    state.pendingPage = null;

    stopRecognition();

    if (state.renderTask) {
        try {
            state.renderTask.cancel();
        } catch (err) {
            console.warn("Failed to cancel active PDF render:", err);
        }
    }

    if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch((err) => {
            console.warn("Failed to exit fullscreen:", err);
        });
    }

    els.stage.classList.add("hidden");
    els.setupPanel.classList.remove("hidden");

    if (isSpeechSupported) {
        setMicStatus("Mic: Off 🔴");
    } else {
        setMicStatus("Mic: Unavailable (Keyboard Only)", "mic-unavailable");
    }
}

document.addEventListener("fullscreenchange", () => {
    if (document.fullscreenElement === els.stage) {
        state.enteredFullscreen = true;
        return;
    }
    if (state.isPresenting && state.enteredFullscreen && !document.fullscreenElement) {
        exitPresentation();
    }
});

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

    if (e.key === "Escape" && state.activeOverlay) {
        e.preventDefault();
        closeAllOverlays();
    }
});

// Navigation, Drawer & Modal Event Wiring
if (els.navHomeBtn) {
    els.navHomeBtn.addEventListener("click", () => {
        closeAllOverlays();
        window.scrollTo({ top: 0, behavior: "smooth" });
    });
}
if (els.brandLogoLink) {
    els.brandLogoLink.addEventListener("click", (e) => {
        e.preventDefault();
        closeAllOverlays();
        window.scrollTo({ top: 0, behavior: "smooth" });
    });
}
if (els.navGuideBtn) {
    els.navGuideBtn.addEventListener("click", openGuideModal);
}
if (els.openTriggersBtn) {
    els.openTriggersBtn.addEventListener("click", openTriggersDrawer);
}
if (els.cardTriggers) {
    els.cardTriggers.addEventListener("click", openTriggersDrawer);
    els.cardTriggers.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openTriggersDrawer();
        }
    });
}
if (els.triggersBackdrop) els.triggersBackdrop.addEventListener("click", closeAllOverlays);
if (els.closeTriggersBtn) els.closeTriggersBtn.addEventListener("click", closeAllOverlays);
if (els.doneTriggersBtn) els.doneTriggersBtn.addEventListener("click", closeAllOverlays);
if (els.guideBackdrop) els.guideBackdrop.addEventListener("click", closeAllOverlays);
if (els.closeGuideBtn) els.closeGuideBtn.addEventListener("click", closeAllOverlays);
if (els.gotItGuideBtn) els.gotItGuideBtn.addEventListener("click", closeAllOverlays);

els.presentBtn.addEventListener("click", enterPresentation);
if (els.navPresentBtn) {
    els.navPresentBtn.addEventListener("click", enterPresentation);
}
els.exitBtn.addEventListener("click", exitPresentation);

// Initial dashboard sync
updateDashboardCards();
