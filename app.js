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
    currentPage: 1,
    totalPages: 0,
    isPresenting: false,
    lastTriggerTime: 0,
    isRendering: false,
    renderTask: null,
    pendingPage: null,
    speechActive: false,
    speechFatalError: false,
    enteredFullscreen: false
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
    slideCanvas: document.getElementById("slide-canvas")
};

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
const isSpeechSupported = Boolean(SpeechRecognition);
const recognition = isSpeechSupported ? new SpeechRecognition() : null;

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
    if (!state.isPresenting) return;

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
});

els.presentBtn.addEventListener("click", enterPresentation);
els.exitBtn.addEventListener("click", exitPresentation);
