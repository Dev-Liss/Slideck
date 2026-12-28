const { app, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");

const svgPath = path.resolve(__dirname, "..", "src", "assets", "slideck-logo.svg");
const outDir = path.resolve(__dirname, "..", "build");
const outPng = path.join(outDir, "icon.png");
const outIco = path.join(outDir, "icon.ico");

// Pack an array of { size, pngBuffer } into a standard Windows .ico file
function buildIco(entries) {
  const headerSize = 6;
  const dirEntrySize = 16;
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type: 1 = ICO
  header.writeUInt16LE(entries.length, 4);

  let dataOffset = headerSize + entries.length * dirEntrySize;
  const dirBuffers = [];
  const dataBuffers = [];

  for (const { size, pngBuffer } of entries) {
    const dir = Buffer.alloc(dirEntrySize);
    dir.writeUInt8(size >= 256 ? 0 : size, 0); // Width (0 = 256)
    dir.writeUInt8(size >= 256 ? 0 : size, 1); // Height (0 = 256)
    dir.writeUInt8(0, 2); // Color palette
    dir.writeUInt8(0, 3); // Reserved
    dir.writeUInt16LE(1, 4); // Color planes
    dir.writeUInt16LE(32, 6); // Bits per pixel
    dir.writeUInt32LE(pngBuffer.length, 8); // Image size
    dir.writeUInt32LE(dataOffset, 12); // Offset
    dirBuffers.push(dir);
    dataBuffers.push(pngBuffer);
    dataOffset += pngBuffer.length;
  }

  return Buffer.concat([header, ...dirBuffers, ...dataBuffers]);
}

app.whenReady().then(async () => {
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const svg = fs.readFileSync(svgPath, "utf8");
    const html = `<!doctype html>
      <html>
        <body style="margin:0;padding:0;width:512px;height:512px;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center;">
          ${svg.replace("<svg ", '<svg width="512" height="512" ')}
        </body>
      </html>`;

    const win = new BrowserWindow({
      width: 512,
      height: 512,
      show: false,
      transparent: true,
      frame: false,
      webPreferences: { offscreen: true }
    });

    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    await new Promise((r) => setTimeout(r, 150));

    const baseImage = await win.webContents.capturePage({
      x: 0,
      y: 0,
      width: 512,
      height: 512
    });
    fs.writeFileSync(outPng, baseImage.toPNG());

    const sizes = [256, 128, 64, 48, 32, 16];
    const entries = sizes.map((size) => ({
      size,
      pngBuffer: baseImage.resize({ width: size, height: size, quality: "best" }).toPNG()
    }));

    const icoBuffer = buildIco(entries);
    fs.writeFileSync(outIco, icoBuffer);

    console.log(
      `[generate-icon] Wrote icon.png (${fs.statSync(outPng).size} B) and icon.ico (${icoBuffer.length} B)`
    );
    app.quit();
  } catch (err) {
    console.error("[generate-icon] Failed:", err);
    app.exit(1);
  }
});
