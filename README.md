# Slideck

A 100% offline, voice-controlled PDF presentation studio for Windows — organized as a monorepo with **Slideck Web** (product showcase site) and **Slideck Desktop** (Electron desktop app & `.exe` installer).

## Repository Structure

```text
Slideck/
├── web/                  # Slideck Web — static product showcase hosted on Cloudflare Pages
│   ├── index.html
│   ├── style.css
│   ├── main.js
│   └── assets/
├── desktop/              # Slideck Desktop — Electron studio app & Windows .exe installer
│   ├── package.json
│   ├── scripts/
│   ├── build/
│   └── src/
└── .github/workflows/    # Automated Windows .exe release pipeline
```

## Slideck Desktop (`desktop/`)

### Features
- **Native 2-Pane Studio Workspace:** Custom frameless desktop titlebar, drag-and-drop PDF loader, live slide preview canvas, and clickable bottom thumbnail filmstrip.
- **100% Offline Streaming Speech Recognition:** Bundles an on-device Sherpa-ONNX streaming neural speech model (`sherpa-onnx-nemo-streaming-fast-conformer-transducer-en-480ms-int8`) with dynamic trigger-phrase hotword biasing and local `pdf.js` — zero internet connection, zero API keys, and your slides never leave your machine.
- **Microphone Picker & Live Voice Test:** Choose your exact headset or lapel microphone, watch live audio input levels, and test voice trigger matching directly in the studio before presenting.
- **Custom Voice Triggers:** Add, inline-edit, delete (with Undo), or reset "Next" and "Previous" spoken phrases, and customize the anti-skip cooldown (0s–10s, default 2.5s).
- **Fullscreen Presentation Stage:** Floating auto-hiding HUD with live heard transcript, green slide-counter trigger flash, keyboard shortcuts (`→`/`Space`/`PgDn`, `←`/`PgUp`, `Esc`), and 1:1 horizontal swipe gestures.

### Local Development
Requires **Node.js 20+**.

```bash
cd desktop
npm install
npm start
```

> On the first run, `npm run prepare-assets` automatically copies local `pdf.js` into `desktop/src/vendor/` and downloads the ~101 MB offline Sherpa-ONNX English streaming speech model into `desktop/resources/models/` (gitignored).

### Build Windows Installer (`Slideck-Setup.exe`)

```bash
cd desktop
npm run dist:win
```

The installer is generated at `desktop/dist/Slideck-Setup.exe`.

## Slideck Web (`web/`)

Static product showcase website hosted on **Cloudflare Pages** at [slideck-presentations.pages.dev](https://slideck-presentations.pages.dev/). All interactive app features have been moved to `desktop/`; the web showcase links directly to the latest `Slideck-Setup.exe` GitHub Release download URL so visitors download the installer directly from the website.

### Preview Locally

```bash
python -m http.server 8000 --directory web
```

Then open `http://localhost:8000`.

## Automated Deployment & Releases

1. **Cloudflare Pages (`web/`):**
   - Connected directly to this repository (`main` branch, build output directory `web`).
   - Pushing changes under `web/` to `main` automatically deploys Slideck Web to [https://slideck-presentations.pages.dev/](https://slideck-presentations.pages.dev/).
2. **Windows `.exe` Releases (`release-desktop.yml`):**
   - Push a version tag (e.g., `git tag v1.0.0 && git push origin v1.0.0`) or trigger the workflow manually from the **Actions** tab.
   - GitHub Actions builds `Slideck-Setup.exe` with the offline speech model bundled and publishes it to **GitHub Releases**, automatically updating the direct download button on Slideck Web.
