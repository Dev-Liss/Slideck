# Slideck

A lightweight, client-side **voice-controlled PDF presentation app** built with vanilla HTML, CSS, and JavaScript. Upload a PDF deck, configure spoken trigger phrases, and present hands-free in fullscreen with full keyboard fallback.

## Features

- **Voice-Triggered Slide Navigation:** Uses the browser Web Speech API to listen for custom "Next" and "Previous" phrases while you present, with a 2.5-second cooldown and visual slide-counter flash feedback.
- **Persistent Phrase Management:** Add, inline-edit, delete, or reset trigger phrases to defaults. Phrases are normalized automatically (case and punctuation insensitive) and saved in `localStorage`.
- **Client-Side PDF Rendering:** Loads and renders local `.pdf` decks directly in the browser via PDF.js—your slides never leave your machine.
- **Graceful Browser & Mic Fallbacks:** Browsers without Web Speech API support (or sessions with microphone permission denied) display a clear status notice and continue working seamlessly in keyboard-only mode.
- **Synced Fullscreen Lifecycle:** Entering presentation mode opens fullscreen and activates the microphone; clicking **Exit** or pressing `Esc` cleanly stops the microphone and returns to setup.

## Quick Start

Slideck requires no build step or package installation. Serve the repository over `http://localhost` so the browser treats it as a secure context for microphone permissions and PDF.js workers (avoid opening `index.html` directly via `file://`).

### Using Python
```bash
python -m http.server 8000
```

### Using Node.js
```bash
npx serve -l 8000
```

Then open **`http://localhost:8000`** in Chrome or Edge.

## Browser Support

| Browser | Voice Triggers | Keyboard Presenting | Notes |
|---|---|---|---|
| **Google Chrome** | Supported | Supported | Recommended for full voice control |
| **Microsoft Edge** | Supported | Supported | Recommended for full voice control |
| **Mozilla Firefox** | Not supported | Supported | Shows warning banner; uses keyboard-only mode |
| **Safari** | Limited / Varies | Supported | Falls back to keyboard-only mode if unavailable |

## How to Use

1. **Configure Voice Triggers:**
   - Default **Next** triggers: `next slide`, `let's move on`
   - Default **Previous** triggers: `previous slide`, `go back`
   - Type a phrase and click **Add** (or press `Enter`) to add custom triggers.
   - Use **Edit** (press `Enter` to save, `Esc` to cancel) or **Delete** on any phrase, or click **Reset to Defaults** to restore built-in phrases.
2. **Upload a PDF:**
   - Choose a local `.pdf` file under **Upload Presentation (PDF)**. Once loaded, the file name and slide count are shown and **Start Presentation** is enabled.
3. **Present:**
   - Click **Start Presentation** and allow microphone access when prompted.
   - Speak any configured phrase or use keyboard shortcuts to navigate slides.

### Keyboard Shortcuts (Presentation Mode)

| Key | Action |
|---|---|
| `→` / `PageDown` / `Space` | Next slide |
| `←` / `PageUp` | Previous slide |
| `Esc` | Exit fullscreen and stop presentation |

## Notes & Troubleshooting

- **Internet connection required:** PDF.js is loaded from CDN, and Chrome/Edge's Web Speech API requires an active internet connection for speech recognition.
- **Microphone permission denied:** If mic access is blocked, Slideck stops retrying automatically, shows `Mic: Permission Denied` in the status bar, and keeps keyboard navigation active. Re-enable microphone access in your browser's site settings and start presenting again.
- **Accidental double triggers:** A built-in **2.5-second cooldown** prevents the same spoken phrase from skipping multiple slides while interim speech results update.
- **Encrypted PDFs:** Password-protected or corrupted PDF files cannot be rendered and will show an error in the upload card.
