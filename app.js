const state = {
    nextPhrases: ["next slide", "let's move on"],
    prevPhrases: ["previous slide", "go back"],
    pdfDoc: null,
    currentPage: 1,
    totalPages: 0,
    isPresenting: false,
    lastTriggerTime: 0
};

function renderLists() {
    const nextList = document.getElementById('next-list');
    const prevList = document.getElementById('prev-list');

    nextList.innerHTML = '';
    state.nextPhrases.forEach(phrase => {
        const li = document.createElement('li');
        li.textContent = phrase;
        nextList.appendChild(li);
    });

    prevList.innerHTML = '';
    state.prevPhrases.forEach(phrase => {
        const li = document.createElement('li');
        li.textContent = phrase;
        prevList.appendChild(li);
    });
}

document.getElementById('add-next-btn').addEventListener('click', () => {
    const input = document.getElementById('next-input');
    const val = input.value.trim().toLowerCase();
    if (val) {
        state.nextPhrases.push(val);
        input.value = '';
        renderLists();
    }
});

document.getElementById('add-prev-btn').addEventListener('click', () => {
    const input = document.getElementById('prev-input');
    const val = input.value.trim().toLowerCase();
    if (val) {
        state.prevPhrases.push(val);
        input.value = '';
        renderLists();
    }
});

renderLists();

pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";

document.getElementById('file-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const arrayBuffer = await file.arrayBuffer();
    state.pdfDoc = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    state.totalPages = state.pdfDoc.numPages;
    state.currentPage = 1;
    document.getElementById('present-btn').disabled = false;
});

async function renderSlide(pageNum) {
    const page = await state.pdfDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1.5 });
    const canvas = document.getElementById('slide-canvas');
    const ctx = canvas.getContext('2d');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: ctx, viewport: viewport }).promise;
    document.getElementById('slide-counter').textContent = `Slide ${state.currentPage} / ${state.totalPages}`;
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

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const recognition = new SpeechRecognition();

recognition.continuous = true;
recognition.interimResults = true;
recognition.lang = "en-US";

recognition.onstart = () => {
    document.getElementById('mic-status').textContent = "Mic: Listening 🟢";
};

recognition.onend = () => {
    if (state.isPresenting) {
        recognition.start();
    } else {
        document.getElementById('mic-status').textContent = "Mic: Off 🔴";
    }
};

recognition.onresult = (event) => {
    const now = Date.now();
    if (now - state.lastTriggerTime < 2500) return;

    let liveTranscript = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
        liveTranscript += event.results[i][0].transcript.toLowerCase();
    }

    const cleanTranscript = liveTranscript.replace(/[.,!?]/g, "");
    document.getElementById('heard-text').textContent = `Heard: "${cleanTranscript}"`;

    const matchedNext = state.nextPhrases.some(phrase => cleanTranscript.includes(phrase));
    const matchedPrev = state.prevPhrases.some(phrase => cleanTranscript.includes(phrase));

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
    const counter = document.getElementById('slide-counter');
    counter.classList.add('flash-green');
    setTimeout(() => {
        counter.classList.remove('flash-green');
    }, 500);
}

document.addEventListener('keydown', (e) => {
    if (!state.isPresenting) return;
    if (e.key === 'ArrowRight') {
        nextSlide();
    } else if (e.key === 'ArrowLeft') {
        prevSlide();
    }
});

document.getElementById('present-btn').addEventListener('click', () => {
    state.isPresenting = true;
    document.getElementById('setup-panel').classList.add('hidden');
    const stage = document.getElementById('presentation-stage');
    stage.classList.remove('hidden');
    if (stage.requestFullscreen) {
        stage.requestFullscreen();
    }
    renderSlide(state.currentPage);
    recognition.start();
});

document.getElementById('exit-btn').addEventListener('click', () => {
    state.isPresenting = false;
    recognition.stop();
    if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen();
    }
    document.getElementById('presentation-stage').classList.add('hidden');
    document.getElementById('setup-panel').classList.remove('hidden');
});



