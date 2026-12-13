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
    pdfDoc: null,
    currentPage: 1,
    totalPages: 0,
    isPresenting: false,
    lastTriggerTime: 0,
    isRendering: false,
    renderTask: null,
    pendingPage: null
};

// === DOM References ===
const els = {
    setupPanel: document.getElementById("setup-panel"),
    stage: document.getElementById("presentation-stage"),
    nextInput: document.getElementById("next-input"),
    prevInput: document.getElementById("prev-input"),
    addNextBtn: document.getElementById("add-next-btn"),
    addPrevBtn: document.getElementById("add-prev-btn"),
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
    slideCanvas: document.getElementById("slide-canvas")
};

// === Phrase UI ===
function setPhraseFeedback(message = "", isError = false) {
    els.phraseFeedback.textContent = message;
    els.phraseFeedback.classList.toggle("status-error", isError);
}

function setFileStatus(message = "", isError = false) {
    els.fileStatus.textContent = message;
    els.fileStatus.classList.toggle("status-error", isError);
}

function renderLists() {
    els.nextList.innerHTML = "";
    state.nextPhrases.forEach((phrase) => {
        const li = document.createElement("li");
        li.textContent = phrase;
        els.nextList.appendChild(li);
    });

    els.prevList.innerHTML = "";
    state.prevPhrases.forEach((phrase) => {
        const li = document.createElement("li");
        li.textContent = phrase;
        els.prevList.appendChild(li);
    });
}

function addPhrase(listType, inputEl) {
    const normalized = normalizePhrase(inputEl.value);
    if (!normalized) {
        setPhraseFeedback("Please enter a phrase before adding.", true);
        return;
    }

    const targetList = listType === "next" ? state.nextPhrases : state.prevPhrases;
    const otherList = listType === "next" ? state.prevPhrases : state.nextPhrases;
    const otherLabel = listType === "next" ? "Previous" : "Next";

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
    setPhraseFeedback("");
    renderLists();
}

els.addNextBtn.addEventListener("click", () => addPhrase("next", els.nextInput));
els.addPrevBtn.addEventListener("click", () => addPhrase("prev", els.prevInput));

renderLists();

// === PDF Loading & Rendering ===
pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;

els.fileInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    els.presentBtn.disabled = true;
    setFileStatus("Loading PDF...");

    try {
        const arrayBuffer = await file.arrayBuffer();
        const loadedPdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        state.pdfDoc = loadedPdf;
        state.totalPages = loadedPdf.numPages;
        state.currentPage = 1;
        els.presentBtn.disabled = false;
        const slideLabel = state.totalPages === 1 ? "slide" : "slides";
        setFileStatus(`Loaded: ${file.name} (${state.totalPages} ${slideLabel})`);
    } catch (err) {
        console.error("Failed to load PDF:", err);
        state.pdfDoc = null;
        state.totalPages = 0;
        state.currentPage = 1;
        els.presentBtn.disabled = true;
        setFileStatus("Could not load PDF. Please check that the file is a valid, unencrypted PDF.", true);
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
const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const recognition = new SpeechRecognition();

recognition.continuous = true;
recognition.interimResults = true;
recognition.lang = "en-US";

recognition.onstart = () => {
    els.micStatus.textContent = "Mic: Listening 🟢";
};

recognition.onend = () => {
    if (state.isPresenting) {
        recognition.start();
    } else {
        els.micStatus.textContent = "Mic: Off 🔴";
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

function flashSlideCounter() {
    els.slideCounter.classList.add("flash-green");
    setTimeout(() => {
        els.slideCounter.classList.remove("flash-green");
    }, 500);
}

// === Presentation Controls & Event Listeners ===
document.addEventListener("keydown", (e) => {
    if (!state.isPresenting) return;
    if (e.key === "ArrowRight") {
        nextSlide();
    } else if (e.key === "ArrowLeft") {
        prevSlide();
    }
});

els.presentBtn.addEventListener("click", () => {
    state.isPresenting = true;
    els.setupPanel.classList.add("hidden");
    els.stage.classList.remove("hidden");
    if (els.stage.requestFullscreen) {
        els.stage.requestFullscreen();
    }
    renderSlide(state.currentPage);
    recognition.start();
});

els.exitBtn.addEventListener("click", () => {
    state.isPresenting = false;
    recognition.stop();
    if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen();
    }
    els.stage.classList.add("hidden");
    els.setupPanel.classList.remove("hidden");
});
