// === Constants ===
const DEFAULT_NEXT_PHRASES = ["next slide", "let's move on"];
const DEFAULT_PREV_PHRASES = ["previous slide", "go back"];
const STORAGE_KEY = "slideck_phrases_v1";
const TRIGGER_COOLDOWN_MS = 2500;
const PDF_WORKER_URL = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
const MOBILE_BREAKPOINT_PX = 720;
const HUD_IDLE_DELAY_MS = 3500;

// === Reduced Motion & Apple Fluid Physics Helpers ===
const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
function prefersReducedMotion() {
    return reducedMotionQuery.matches;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

// Apple WWDC 2018 momentum projection (exponential decay)
function projectMomentum(velocityPxPerSec, decelerationRate = 0.998) {
    return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

// Apple progressive rubber-banding at soft boundaries
function rubberband(overshoot, dimension, constant = 0.55) {
    const safeDim = Math.max(1, dimension);
    return (overshoot * safeDim * constant) / (safeDim + constant * Math.abs(overshoot));
}

// Interruptible 1D Spring parameterized by Apple's dampingRatio + response (seconds)
class Spring1D {
    constructor(initialValue = 0) {
        this.value = initialValue;
        this.target = initialValue;
        this.velocity = 0;
        this.rafId = null;
        this.lastTime = 0;
        this.onUpdate = null;
        this.onComplete = null;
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
        {
            dampingRatio = 1.0,
            response = 0.36,
            velocity = null,
            precision = 0.35,
            onUpdate = null,
            onComplete = null
        } = {}
    ) {
        if (onUpdate) this.onUpdate = onUpdate;
        this.onComplete = onComplete;
        this.target = target;

        if (velocity !== null) {
            this.velocity = velocity;
        }

        if (prefersReducedMotion()) {
            this.setImmediate(target, this.onUpdate);
            if (this.onComplete) this.onComplete();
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

            // Sub-step integration for stability at any refresh rate
            const subSteps = Math.max(1, Math.ceil(rawDt / 0.004));
            const dt = rawDt / subSteps;

            for (let i = 0; i < subSteps; i++) {
                const displacement = this.value - this.target;
                const force = -stiffness * displacement - damping * this.velocity;
                this.velocity += force * dt;
                this.value += this.velocity * dt;
            }

            if (this.onUpdate) {
                this.onUpdate(this.value);
            }

            const settled =
                Math.abs(this.value - this.target) < precision &&
                Math.abs(this.velocity) < precision * 2.5;

            if (settled) {
                this.value = this.target;
                this.velocity = 0;
                this.rafId = null;
                if (this.onUpdate) this.onUpdate(this.value);
                const done = this.onComplete;
                this.onComplete = null;
                if (done) done();
                return;
            }

            this.rafId = requestAnimationFrame(step);
        };

        this.rafId = requestAnimationFrame(step);
    }
}

// Compute release velocity (px/s) from recent pointer samples (last 90ms)
function computeVelocity(samples) {
    if (!samples || samples.length < 2) return 0;
    const latest = samples[samples.length - 1];
    let oldest = samples[0];
    for (let i = samples.length - 2; i >= 0; i--) {
        if (latest.t - samples[i].t <= 95) {
            oldest = samples[i];
        } else {
            break;
        }
    }
    const dt = (latest.t - oldest.t) / 1000;
    if (dt < 0.004) return 0;
    return clamp((latest.v - oldest.v) / dt, -4500, 4500);
}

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
    lastDeleted: null, // { type: "next" | "prev", index: number, phrase: string } | null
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
    activeOverlay: null, // "triggers" | "guide" | null
    lastOverlayTriggerEl: null,
    hudIdleTimer: null
};

// === DOM References ===
const els = {
    setupPanel: document.getElementById("setup-panel"),
    setupCanvas: document.getElementById("setup-canvas"),
    topNavWrap: document.getElementById("top-nav-wrap"),
    browserWarning: document.getElementById("browser-warning"),
    stage: document.getElementById("presentation-stage"),
    statusBar: document.getElementById("status-bar"),
    hudMicDot: document.getElementById("hud-mic-dot"),
    stagePrevBtn: document.getElementById("stage-prev-btn"),
    stageNextBtn: document.getElementById("stage-next-btn"),
    slideViewport: document.getElementById("slide-viewport"),
    nextInput: document.getElementById("next-input"),
    prevInput: document.getElementById("prev-input"),
    addNextBtn: document.getElementById("add-next-btn"),
    addPrevBtn: document.getElementById("add-prev-btn"),
    resetPhrasesBtn: document.getElementById("reset-phrases-btn"),
    nextList: document.getElementById("next-list"),
    prevList: document.getElementById("prev-list"),
    phraseFeedback: document.getElementById("phrase-feedback"),
    undoPhraseBtn: document.getElementById("undo-phrase-btn"),
    fileInput: document.getElementById("file-input"),
    fileStatus: document.getElementById("file-status"),
    presentBtn: document.getElementById("present-btn"),
    exitBtn: document.getElementById("exit-btn"),
    micStatus: document.getElementById("mic-status"),
    heardText: document.getElementById("heard-text"),
    slideCounter: document.getElementById("slide-counter"),
    slideCanvas: document.getElementById("slide-canvas"),

    // Navigation & Dashboard Elements
    pillNav: document.getElementById("pill-nav"),
    pillNavIndicator: document.getElementById("pill-nav-indicator"),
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
    triggersPanel: document.getElementById("triggers-panel"),
    drawerGrabber: document.getElementById("drawer-grabber"),
    closeTriggersBtn: document.getElementById("close-triggers-btn"),
    doneTriggersBtn: document.getElementById("done-triggers-btn"),
    guideModal: document.getElementById("guide-modal"),
    guideBackdrop: document.getElementById("guide-backdrop"),
    guideDialog: document.getElementById("guide-dialog"),
    guideGrabber: document.getElementById("guide-grabber"),
    closeGuideBtn: document.getElementById("close-guide-btn"),
    gotItGuideBtn: document.getElementById("got-it-guide-btn"),
    globalDropOverlay: document.getElementById("global-drop-overlay")
};

// === Speech Support Detection ===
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

// === Sticky Top Bar Scroll Edge & Card Specular Sheen ===
function updateTopNavScrollState() {
    if (!els.topNavWrap) return;
    els.topNavWrap.classList.toggle("is-scrolled", window.scrollY > 8);
}

window.addEventListener("scroll", updateTopNavScrollState, { passive: true });
updateTopNavScrollState();

if (window.matchMedia("(pointer: fine)").matches) {
    document.querySelectorAll(".glass-card").forEach((card) => {
        card.addEventListener("pointermove", (e) => {
            const rect = card.getBoundingClientRect();
            const x = ((e.clientX - rect.left) / rect.width) * 100;
            const y = ((e.clientY - rect.top) / rect.height) * 100;
            card.style.setProperty("--sheen-x", `${x.toFixed(1)}%`);
            card.style.setProperty("--sheen-y", `${y.toFixed(1)}%`);
        });
    });
}

// === Segmented Pill Nav Spring Sliding Indicator ===
const navIndicatorX = new Spring1D(0);
const navIndicatorW = new Spring1D(0);
let navIndicatorInitialized = false;

function renderNavIndicator() {
    if (!els.pillNavIndicator) return;
    els.pillNavIndicator.style.transform = `translate3d(${navIndicatorX.value.toFixed(2)}px, 0, 0)`;
    els.pillNavIndicator.style.width = `${Math.max(0, navIndicatorW.value).toFixed(2)}px`;
    els.pillNavIndicator.style.opacity = "1";
}

function moveNavIndicator(targetBtn, immediate = false) {
    if (!els.pillNav || !els.pillNavIndicator || !targetBtn) return;
    const navRect = els.pillNav.getBoundingClientRect();
    const btnRect = targetBtn.getBoundingClientRect();
    if (!btnRect.width) return;

    const targetX = btnRect.left - navRect.left;
    const targetW = btnRect.width;

    els.pillNav.classList.add("has-indicator");

    if (immediate || !navIndicatorInitialized) {
        navIndicatorInitialized = true;
        navIndicatorX.setImmediate(targetX, renderNavIndicator);
        navIndicatorW.setImmediate(targetW, renderNavIndicator);
        return;
    }

    navIndicatorX.animateTo(targetX, {
        dampingRatio: 1.0,
        response: 0.34,
        onUpdate: renderNavIndicator
    });
    navIndicatorW.animateTo(targetW, {
        dampingRatio: 1.0,
        response: 0.34,
        onUpdate: renderNavIndicator
    });
}

window.addEventListener("resize", () => {
    const activeBtn = state.activeOverlay === "guide" ? els.navGuideBtn : els.navHomeBtn;
    moveNavIndicator(activeBtn, true);
});

// === Background Canvas Depth Push (Apple Sheet Depth) ===
function applyBackgroundDepth(progress) {
    if (!els.setupCanvas) return;
    if (prefersReducedMotion()) {
        els.setupCanvas.style.transform = "";
        return;
    }
    const clamped = clamp(progress, 0, 1);
    if (clamped <= 0.001) {
        els.setupCanvas.style.transform = "";
        return;
    }
    const scale = 1 - clamped * 0.022;
    const ty = clamped * 6;
    els.setupCanvas.style.transform = `translate3d(0, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
}

// === Spring-Driven Voice Triggers Sheet (Interruptible + 1:1 Drag + Rubber-Band) ===
const drawerSpring = new Spring1D(0);
let drawerClosedOffset = 520;
let drawerIsMobile = false;
let drawerVisible = false;

function getDrawerMetrics() {
    const isMobile = window.innerWidth <= MOBILE_BREAKPOINT_PX;
    const rect = els.triggersPanel ? els.triggersPanel.getBoundingClientRect() : null;
    const closedOffset = isMobile
        ? Math.max(window.innerHeight * 0.9, rect ? rect.height + 32 : 640)
        : Math.max(480, rect ? rect.width + 32 : 500);
    return { isMobile, closedOffset };
}

function renderDrawerPosition(offsetPx) {
    if (!els.triggersPanel || !els.triggersBackdrop) return;
    const progress = clamp(1 - offsetPx / Math.max(1, drawerClosedOffset), 0, 1);

    if (prefersReducedMotion()) {
        els.triggersPanel.style.transform = "translate3d(0, 0, 0)";
        els.triggersPanel.style.opacity = progress.toFixed(3);
    } else {
        els.triggersPanel.style.opacity = "1";
        els.triggersPanel.style.transform = drawerIsMobile
            ? `translate3d(0, ${offsetPx.toFixed(2)}px, 0)`
            : `translate3d(${offsetPx.toFixed(2)}px, 0, 0)`;
    }

    els.triggersBackdrop.style.opacity = progress.toFixed(3);
    applyBackgroundDepth(progress);
}

function showTriggersSheet({ velocity = 0 } = {}) {
    if (!els.triggersDrawer || !els.triggersPanel) return;

    const metrics = getDrawerMetrics();
    drawerIsMobile = metrics.isMobile;
    drawerClosedOffset = metrics.closedOffset;

    if (!drawerVisible) {
        drawerVisible = true;
        els.triggersDrawer.classList.add("is-visible", "is-interactive");
        els.triggersDrawer.setAttribute("aria-hidden", "false");
        drawerSpring.setImmediate(drawerClosedOffset, renderDrawerPosition);
    } else {
        els.triggersDrawer.classList.add("is-interactive");
        els.triggersDrawer.setAttribute("aria-hidden", "false");
    }

    const useBounce = Math.abs(velocity) > 350;
    drawerSpring.animateTo(0, {
        dampingRatio: useBounce ? 0.86 : 1.0,
        response: 0.36,
        velocity: velocity || null,
        onUpdate: renderDrawerPosition
    });
}

function hideTriggersSheet({ velocity = 0, immediate = false } = {}) {
    if (!els.triggersDrawer || !drawerVisible) return;

    const metrics = getDrawerMetrics();
    drawerIsMobile = metrics.isMobile;
    drawerClosedOffset = metrics.closedOffset;

    els.triggersDrawer.classList.remove("is-interactive");
    els.triggersDrawer.setAttribute("aria-hidden", "true");

    const finishHide = () => {
        drawerVisible = false;
        els.triggersDrawer.classList.remove("is-visible");
        applyBackgroundDepth(0);
    };

    if (immediate) {
        drawerSpring.setImmediate(drawerClosedOffset, renderDrawerPosition);
        finishHide();
        return;
    }

    drawerSpring.animateTo(drawerClosedOffset, {
        dampingRatio: 1.0,
        response: 0.32,
        velocity: velocity || null,
        onUpdate: renderDrawerPosition,
        onComplete: finishHide
    });
}

// 1:1 Pointer Drag Gesture for Voice Triggers Sheet (Interruptible, Hysteresis, Momentum Projection)
function setupDrawerGestures() {
    if (!els.triggersPanel) return;

    let pointerId = null;
    let startClient = 0;
    let startCross = 0;
    let startOffset = 0;
    let isDragging = false;
    let startedOnGrabber = false;
    let samples = [];

    els.triggersPanel.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || !drawerVisible) return;

        // Ignore direct drag starts on interactive controls/inputs unless on the grabber
        const target = e.target;
        const onGrabber = Boolean(target.closest("#drawer-grabber"));
        const onHeader = Boolean(target.closest(".drawer-header"));
        const onInteractive = Boolean(target.closest("button, input, a, label, textarea"));

        if (!onGrabber && onInteractive) return;

        const metrics = getDrawerMetrics();
        drawerIsMobile = metrics.isMobile;
        drawerClosedOffset = metrics.closedOffset;

        // On mobile, only drag from grabber/header unless scrolled to top
        const bodyEl = els.triggersPanel.querySelector(".drawer-body");
        if (drawerIsMobile && !onGrabber && !onHeader && bodyEl && bodyEl.scrollTop > 0) {
            return;
        }

        // Interrupt any in-flight spring cleanly at its live presentation value
        drawerSpring.stop();

        pointerId = e.pointerId;
        startedOnGrabber = onGrabber || onHeader;
        startClient = drawerIsMobile ? e.clientY : e.clientX;
        startCross = drawerIsMobile ? e.clientX : e.clientY;
        startOffset = drawerSpring.value;
        isDragging = false;
        samples = [{ t: performance.now(), v: startOffset }];
    });

    els.triggersPanel.addEventListener("pointermove", (e) => {
        if (pointerId !== e.pointerId) return;

        const currentClient = drawerIsMobile ? e.clientY : e.clientX;
        const currentCross = drawerIsMobile ? e.clientX : e.clientY;
        const deltaMain = currentClient - startClient;
        const deltaCross = currentCross - startCross;

        // ~10px hysteresis before committing direction
        if (!isDragging) {
            if (Math.abs(deltaMain) < 10) return;
            if (!startedOnGrabber && Math.abs(deltaCross) > Math.abs(deltaMain) * 1.15) {
                pointerId = null;
                return;
            }
            isDragging = true;
            try {
                els.triggersPanel.setPointerCapture(pointerId);
            } catch (_) {
                // Capture may fail on synthetic events
            }
        }

        const rawOffset = startOffset + deltaMain;
        const nextOffset =
            rawOffset < 0
                ? rubberband(rawOffset, drawerClosedOffset, 0.45)
                : rawOffset;

        drawerSpring.value = nextOffset;
        renderDrawerPosition(nextOffset);

        const now = performance.now();
        samples.push({ t: now, v: nextOffset });
        if (samples.length > 8) samples.shift();
    });

    const endDrag = (e) => {
        if (pointerId !== e.pointerId) return;
        const wasDragging = isDragging;
        pointerId = null;
        isDragging = false;

        try {
            if (els.triggersPanel.hasPointerCapture(e.pointerId)) {
                els.triggersPanel.releasePointerCapture(e.pointerId);
            }
        } catch (_) {
            // Ignore release errors
        }

        if (!wasDragging) return;

        const releaseVelocity = computeVelocity(samples);
        const projected = drawerSpring.value + projectMomentum(releaseVelocity, 0.994);
        const dismissThreshold = drawerClosedOffset * 0.34;

        if (projected > dismissThreshold || releaseVelocity > 750) {
            state.activeOverlay = null;
            syncNavActiveState();
            hideTriggersSheet({ velocity: releaseVelocity });
            restoreFocusAfterOverlay();
        } else {
            showTriggersSheet({ velocity: releaseVelocity });
        }
    };

    els.triggersPanel.addEventListener("pointerup", endDrag);
    els.triggersPanel.addEventListener("pointercancel", endDrag);
}

setupDrawerGestures();

// === Spring-Driven Quick-Start Guide Modal (Origin-Anchored + Pull-Down Dismiss) ===
const guideSpring = new Spring1D(0); // 0 = closed, 1 = open
let guideVisible = false;
let guideDragOffsetY = 0;

function anchorGuideToTrigger(triggerEl) {
    if (!els.guideDialog || !triggerEl) {
        if (els.guideDialog) els.guideDialog.style.transformOrigin = "50% 35%";
        return;
    }
    const triggerRect = triggerEl.getBoundingClientRect();
    const dialogRect = els.guideDialog.getBoundingClientRect();
    if (!dialogRect.width || !dialogRect.height) return;

    const ox = clamp(
        ((triggerRect.left + triggerRect.width / 2 - dialogRect.left) / dialogRect.width) * 100,
        10,
        90
    );
    const oy = clamp(
        ((triggerRect.top + triggerRect.height / 2 - dialogRect.top) / dialogRect.height) * 100,
        -20,
        100
    );
    els.guideDialog.style.transformOrigin = `${ox.toFixed(1)}% ${oy.toFixed(1)}%`;
}

function renderGuideProgress(progress, extraDragY = 0) {
    if (!els.guideDialog || !els.guideBackdrop) return;
    const p = clamp(progress, 0, 1.15);
    const alpha = clamp(progress, 0, 1);

    if (prefersReducedMotion()) {
        els.guideDialog.style.transform = "translate3d(0, 0, 0)";
        els.guideDialog.style.opacity = alpha.toFixed(3);
    } else {
        const scale = 0.92 + p * 0.08;
        const ty = (1 - p) * 18 + extraDragY;
        els.guideDialog.style.transform = `translate3d(0, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
        els.guideDialog.style.opacity = alpha.toFixed(3);
    }

    const dragFade = clamp(1 - Math.max(0, extraDragY) / 320, 0, 1);
    els.guideBackdrop.style.opacity = (alpha * dragFade).toFixed(3);
    applyBackgroundDepth(alpha * dragFade);
}

function showGuideSheet(triggerEl = null) {
    if (!els.guideModal || !els.guideDialog) return;

    guideDragOffsetY = 0;
    if (!guideVisible) {
        guideVisible = true;
        els.guideModal.classList.add("is-visible", "is-interactive");
        els.guideModal.setAttribute("aria-hidden", "false");
        anchorGuideToTrigger(triggerEl || els.navGuideBtn);
        guideSpring.setImmediate(0, (v) => renderGuideProgress(v, 0));
    } else {
        els.guideModal.classList.add("is-interactive");
        els.guideModal.setAttribute("aria-hidden", "false");
    }

    guideSpring.animateTo(1, {
        dampingRatio: 1.0,
        response: 0.34,
        precision: 0.002,
        onUpdate: (v) => renderGuideProgress(v, 0)
    });
}

function hideGuideSheet({ immediate = false } = {}) {
    if (!els.guideModal || !guideVisible) return;

    els.guideModal.classList.remove("is-interactive");
    els.guideModal.setAttribute("aria-hidden", "true");

    const finishHide = () => {
        guideVisible = false;
        guideDragOffsetY = 0;
        els.guideModal.classList.remove("is-visible");
        applyBackgroundDepth(0);
    };

    if (immediate) {
        guideSpring.setImmediate(0, (v) => renderGuideProgress(v, 0));
        finishHide();
        return;
    }

    const startExtra = guideDragOffsetY;
    guideSpring.animateTo(0, {
        dampingRatio: 1.0,
        response: 0.26,
        precision: 0.004,
        onUpdate: (v) => renderGuideProgress(v, startExtra * (1 - v) + startExtra * v),
        onComplete: finishHide
    });
}

// Pull-down drag to dismiss Guide modal from grabber/header
function setupGuideGestures() {
    if (!els.guideDialog) return;

    let pointerId = null;
    let startY = 0;
    let isDragging = false;
    let samples = [];

    els.guideDialog.addEventListener("pointerdown", (e) => {
        if (e.button !== 0 || !guideVisible) return;
        const onHandle = Boolean(e.target.closest("#guide-grabber, .modal-header"));
        const onInteractive = Boolean(e.target.closest("button, a, input"));
        if (!onHandle || onInteractive) return;

        guideSpring.stop();
        pointerId = e.pointerId;
        startY = e.clientY;
        isDragging = false;
        samples = [{ t: performance.now(), v: 0 }];
    });

    els.guideDialog.addEventListener("pointermove", (e) => {
        if (pointerId !== e.pointerId) return;
        const dy = e.clientY - startY;

        if (!isDragging) {
            if (Math.abs(dy) < 10) return;
            isDragging = true;
            try {
                els.guideDialog.setPointerCapture(pointerId);
            } catch (_) {
                // Ignore capture error
            }
        }

        const clampedDy = dy < 0 ? rubberband(dy, 260, 0.4) : dy;
        guideDragOffsetY = clampedDy;
        renderGuideProgress(1, clampedDy);

        samples.push({ t: performance.now(), v: clampedDy });
        if (samples.length > 8) samples.shift();
    });

    const endDrag = (e) => {
        if (pointerId !== e.pointerId) return;
        const wasDragging = isDragging;
        pointerId = null;
        isDragging = false;

        try {
            if (els.guideDialog.hasPointerCapture(e.pointerId)) {
                els.guideDialog.releasePointerCapture(e.pointerId);
            }
        } catch (_) {
            // Ignore release error
        }

        if (!wasDragging) return;

        const releaseVy = computeVelocity(samples);
        const projected = guideDragOffsetY + projectMomentum(releaseVy, 0.992);
        if (projected > 120 || releaseVy > 650) {
            state.activeOverlay = null;
            syncNavActiveState();
            hideGuideSheet();
            restoreFocusAfterOverlay();
        } else {
            const snapSpring = new Spring1D(guideDragOffsetY);
            snapSpring.animateTo(0, {
                dampingRatio: 0.88,
                response: 0.34,
                velocity: releaseVy,
                onUpdate: (val) => {
                    guideDragOffsetY = val;
                    renderGuideProgress(1, val);
                }
            });
        }
    };

    els.guideDialog.addEventListener("pointerup", endDrag);
    els.guideDialog.addEventListener("pointercancel", endDrag);
}

setupGuideGestures();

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
            emptyChip.textContent = "Add voice triggers";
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

// === Overlay Controllers ===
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
    moveNavIndicator(isGuideOpen ? els.navGuideBtn : els.navHomeBtn);
}

function restoreFocusAfterOverlay() {
    const triggerEl = state.lastOverlayTriggerEl;
    state.lastOverlayTriggerEl = null;
    if (triggerEl && typeof triggerEl.focus === "function") {
        queueMicrotask(() => triggerEl.focus());
    }
}

function closeAllOverlays({ immediate = false, restoreFocus = true } = {}) {
    const hadOverlay = Boolean(state.activeOverlay);
    state.activeOverlay = null;
    hideTriggersSheet({ immediate });
    hideGuideSheet({ immediate });
    syncNavActiveState();
    if (hadOverlay && restoreFocus) {
        restoreFocusAfterOverlay();
    }
}

function openTriggersDrawer(triggerEl = null) {
    if (state.activeOverlay === "guide") {
        hideGuideSheet({ immediate: false });
    }
    state.lastOverlayTriggerEl = triggerEl || document.activeElement;
    state.activeOverlay = "triggers";
    showTriggersSheet();
    syncNavActiveState();
    queueMicrotask(() => {
        if (els.nextInput) els.nextInput.focus();
    });
}

function openGuideModal(triggerEl = null) {
    if (state.activeOverlay === "triggers") {
        hideTriggersSheet({ immediate: false });
    }
    state.lastOverlayTriggerEl = triggerEl || document.activeElement;
    state.activeOverlay = "guide";
    showGuideSheet(triggerEl || els.navGuideBtn);
    syncNavActiveState();
    queueMicrotask(() => {
        if (els.closeGuideBtn) els.closeGuideBtn.focus();
    });
}

// === Phrase UI ===
function setPhraseFeedback(message = "", isError = false, showUndo = false) {
    els.phraseFeedback.textContent = message;
    els.phraseFeedback.classList.toggle("status-error", isError);
    if (els.undoPhraseBtn) {
        els.undoPhraseBtn.classList.toggle("hidden", !showUndo);
    }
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
    state.lastDeleted = null;
    savePhrases();
    setPhraseFeedback("");
    renderLists();
}

function deletePhrase(listType, index) {
    const { targetList } = getPhraseLists(listType);
    const [removed] = targetList.splice(index, 1);

    if (state.editing && state.editing.type === listType) {
        if (state.editing.index === index) {
            state.editing = null;
        } else if (state.editing.index > index) {
            state.editing.index--;
        }
    }

    state.lastDeleted = removed ? { type: listType, index, phrase: removed } : null;
    savePhrases();
    setPhraseFeedback(removed ? `Removed "${removed}".` : "", false, Boolean(removed));
    renderLists();
}

function undoDeletePhrase() {
    if (!state.lastDeleted) return;
    const { type, index, phrase } = state.lastDeleted;
    const { targetList, otherList } = getPhraseLists(type);

    if (!targetList.includes(phrase) && !otherList.includes(phrase)) {
        const insertAt = clamp(index, 0, targetList.length);
        targetList.splice(insertAt, 0, phrase);
        savePhrases();
    }

    state.lastDeleted = null;
    setPhraseFeedback(`Restored "${phrase}".`, false, false);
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
    state.lastDeleted = null;
    savePhrases();
    setPhraseFeedback("");
    renderLists();
}

function resetPhrasesToDefaults() {
    state.nextPhrases = sanitizePhraseList(DEFAULT_NEXT_PHRASES);
    state.prevPhrases = sanitizePhraseList(DEFAULT_PREV_PHRASES);
    state.editing = null;
    state.lastDeleted = null;
    savePhrases();
    setPhraseFeedback("Default phrases restored.");
    renderLists();
}

els.addNextBtn.addEventListener("click", () => addPhrase("next", els.nextInput));
els.addPrevBtn.addEventListener("click", () => addPhrase("prev", els.prevInput));
els.resetPhrasesBtn.addEventListener("click", resetPhrasesToDefaults);
if (els.undoPhraseBtn) {
    els.undoPhraseBtn.addEventListener("click", undoDeletePhrase);
}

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
        setFileStatus(
            "Could not load PDF. Please check that the file is a valid, unencrypted PDF.",
            true
        );
        updateDashboardCards();
    }
}

els.fileInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    await loadPdfFile(file);
    els.fileInput.value = "";
});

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

window.addEventListener("dragleave", () => {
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

// === Presentation Stage Slide Rendering, HUD Auto-Idle & Swipe Gestures ===
const slideOffsetSpring = new Spring1D(0);

function applySlideTransform(x) {
    if (!els.slideCanvas) return;
    if (prefersReducedMotion()) {
        els.slideCanvas.style.transform = "";
        return;
    }
    els.slideCanvas.style.transform =
        Math.abs(x) < 0.25 ? "" : `translate3d(${x.toFixed(2)}px, 0, 0)`;
}

function updateStageNavButtons() {
    if (els.stagePrevBtn) {
        els.stagePrevBtn.disabled = state.currentPage <= 1;
    }
    if (els.stageNextBtn) {
        els.stageNextBtn.disabled = state.currentPage >= state.totalPages;
    }
}

function wakePresentationHud() {
    if (!state.isPresenting || !els.stage) return;
    els.stage.classList.remove("hud-idle");
    if (state.hudIdleTimer) {
        clearTimeout(state.hudIdleTimer);
    }
    state.hudIdleTimer = setTimeout(() => {
        if (state.isPresenting && els.stage) {
            els.stage.classList.add("hud-idle");
        }
    }, HUD_IDLE_DELAY_MS);
}

async function renderSlide(pageNum, direction = 0) {
    if (!state.pdfDoc) return;

    if (state.isRendering) {
        state.pendingPage = { pageNum, direction };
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
            console.error("Error rendering slide:", err);
        }
    } finally {
        state.renderTask = null;
        state.isRendering = false;

        if (state.pendingPage !== null) {
            const next = state.pendingPage;
            state.pendingPage = null;
            renderSlide(next.pageNum, next.direction);
        }
    }
}

function nextSlide() {
    if (state.currentPage < state.totalPages) {
        state.currentPage++;
        renderSlide(state.currentPage, 1);
        wakePresentationHud();
    }
}

function prevSlide() {
    if (state.currentPage > 1) {
        state.currentPage--;
        renderSlide(state.currentPage, -1);
        wakePresentationHud();
    }
}

// 1:1 Direct-Manipulation Horizontal Swipe on Presentation Stage
function setupSlideSwipeGestures() {
    if (!els.slideViewport) return;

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
            } catch (_) {
                // Ignore capture error
            }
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
        } catch (_) {
            // Ignore release error
        }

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
}

setupSlideSwipeGestures();

// === Speech Recognition ===
function setMicStatus(text, variant = "") {
    els.micStatus.textContent = text;
    els.micStatus.classList.remove("mic-error", "mic-unavailable");
    if (variant) {
        els.micStatus.classList.add(variant);
    }

    if (els.hudMicDot) {
        els.hudMicDot.classList.remove("is-listening", "is-error", "is-unavailable");
        if (variant === "mic-error") {
            els.hudMicDot.classList.add("is-error");
        } else if (variant === "mic-unavailable") {
            els.hudMicDot.classList.add("is-unavailable");
        } else if (text.toLowerCase().includes("listening")) {
            els.hudMicDot.classList.add("is-listening");
        }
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
            setMicStatus("Mic: Could Not Start", "mic-error");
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
        setMicStatus("Mic: Listening");
    };

    recognition.onerror = (event) => {
        const errorCode = event.error;
        if (errorCode === "no-speech" || errorCode === "aborted") {
            return;
        }

        state.speechFatalError = true;
        wakePresentationHud();
        if (errorCode === "not-allowed" || errorCode === "service-not-allowed") {
            setMicStatus("Mic: Permission Denied", "mic-error");
            els.heardText.textContent = "Voice disabled — use ← / → arrow keys";
        } else if (errorCode === "audio-capture") {
            setMicStatus("Mic: No Microphone Found", "mic-error");
            els.heardText.textContent = "Voice disabled — use ← / → arrow keys";
        } else if (errorCode === "network") {
            setMicStatus("Mic: Network Error", "mic-error");
            els.heardText.textContent = "Speech requires internet — use ← / → arrow keys";
        } else {
            setMicStatus(`Mic: Error (${errorCode})`, "mic-error");
            els.heardText.textContent = "Voice disabled — use ← / → arrow keys";
        }
    };

    recognition.onend = () => {
        state.speechActive = false;
        if (state.isPresenting && !state.speechFatalError) {
            startRecognition();
        } else if (!state.isPresenting) {
            setMicStatus("Mic: Off");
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
        wakePresentationHud();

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
    }, 520);
}

// === Presentation Lifecycle & Event Listeners ===
async function enterPresentation() {
    if (!state.pdfDoc || state.isPresenting) return;

    closeAllOverlays({ immediate: true, restoreFocus: false });
    setGlobalDropVisible(false);

    state.isPresenting = true;
    state.speechFatalError = false;
    state.lastTriggerTime = 0;
    state.enteredFullscreen = false;

    els.setupPanel.classList.add("hidden");
    els.stage.classList.remove("hidden");
    wakePresentationHud();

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

    renderSlide(state.currentPage, 0);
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

    if (state.hudIdleTimer) {
        clearTimeout(state.hudIdleTimer);
        state.hudIdleTimer = null;
    }
    els.stage.classList.remove("hud-idle");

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
        setMicStatus("Mic: Off");
    } else {
        setMicStatus("Mic: Unavailable (Keyboard Only)", "mic-unavailable");
    }

    // Re-sync pill nav indicator now that setup panel is visible again
    requestAnimationFrame(() => moveNavIndicator(els.navHomeBtn, true));
}

if (els.stage) {
    els.stage.addEventListener("pointermove", wakePresentationHud, { passive: true });
}
if (els.stagePrevBtn) {
    els.stagePrevBtn.addEventListener("click", prevSlide);
}
if (els.stageNextBtn) {
    els.stageNextBtn.addEventListener("click", nextSlide);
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

// Navigation, Sheet & Modal Event Wiring
if (els.navHomeBtn) {
    els.navHomeBtn.addEventListener("click", () => {
        closeAllOverlays({ restoreFocus: false });
        window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    });
}
if (els.brandLogoLink) {
    els.brandLogoLink.addEventListener("click", (e) => {
        e.preventDefault();
        closeAllOverlays({ restoreFocus: false });
        window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    });
}
if (els.navGuideBtn) {
    els.navGuideBtn.addEventListener("click", () => openGuideModal(els.navGuideBtn));
}
if (els.openTriggersBtn) {
    els.openTriggersBtn.addEventListener("click", () => openTriggersDrawer(els.openTriggersBtn));
}
if (els.cardTriggers) {
    els.cardTriggers.addEventListener("click", () => openTriggersDrawer(els.cardTriggers));
    els.cardTriggers.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openTriggersDrawer(els.cardTriggers);
        }
    });
}
if (els.triggersBackdrop) els.triggersBackdrop.addEventListener("click", () => closeAllOverlays());
if (els.closeTriggersBtn) els.closeTriggersBtn.addEventListener("click", () => closeAllOverlays());
if (els.doneTriggersBtn) els.doneTriggersBtn.addEventListener("click", () => closeAllOverlays());
if (els.guideBackdrop) els.guideBackdrop.addEventListener("click", () => closeAllOverlays());
if (els.closeGuideBtn) els.closeGuideBtn.addEventListener("click", () => closeAllOverlays());
if (els.gotItGuideBtn) els.gotItGuideBtn.addEventListener("click", () => closeAllOverlays());

els.presentBtn.addEventListener("click", enterPresentation);
if (els.navPresentBtn) {
    els.navPresentBtn.addEventListener("click", enterPresentation);
}
els.exitBtn.addEventListener("click", exitPresentation);

// Initial dashboard & segmented pill indicator sync
updateDashboardCards();
requestAnimationFrame(() => moveNavIndicator(els.navHomeBtn, true));
if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
        const activeBtn = state.activeOverlay === "guide" ? els.navGuideBtn : els.navHomeBtn;
        moveNavIndicator(activeBtn, true);
    });
}
