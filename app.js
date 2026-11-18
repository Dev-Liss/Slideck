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
