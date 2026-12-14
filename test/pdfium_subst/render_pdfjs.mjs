// Renders the pages of the jobs file with this pdf.js build (build/generic)
// in headless Chrome, PDFium glyphs on (the default with a wasmUrl). Prints
// the page console; exits non-zero on any "PDFium glyphs:" error.
// Usage: node render_pdfjs.mjs GENERIC_DIR TEST_DIR JOBS.json [WASM_DIR TAG]
//   Writes TEST_DIR/<name>.pdfjs.png per job (see render_pdfium.py); with
//   WASM_DIR (a folder of GENERIC_DIR/web, default "wasm") and TAG, writes
//   TEST_DIR/<name>.pdfjs-<TAG>.png.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import puppeteer from "puppeteer";

const [genericDir, testDir, jobsPath, wasmDir = "wasm", tag = ""] =
  process.argv.slice(2);
const jobs = JSON.parse(fs.readFileSync(jobsPath, "utf8"));
const here = import.meta.dirname;
const TYPES = {
  ".html": "text/html",
  ".mjs": "text/javascript",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".pdf": "application/pdf",
};

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file;
  if (url.startsWith("/generic/")) {
    file = path.join(genericDir, url.slice(9));
  } else if (url.startsWith("/harness.html")) {
    file = path.join(here, "harness.html");
  } else {
    file = path.join(testDir, url.slice(1));
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
    });
    res.end(data);
  });
});
await new Promise(resolve => {
  server.listen(0, "127.0.0.1", resolve);
});
const base = `http://127.0.0.1:${server.address().port}`;

// CHROME_ARGS (space-separated): extra flags, e.g. a GPU canvas like the app's.
const extraArgs = (process.env.CHROME_ARGS || "").split(" ").filter(Boolean);
const browser = await puppeteer.launch({
  args: ["--no-sandbox", ...extraArgs],
});
const page = await browser.newPage();
const errors = [];
page.on("console", msg => {
  const text = msg.text();
  console.log(`[page ${msg.type()}] ${text}`);
  if (text.includes("PDFium glyphs:")) {
    errors.push(text);
  }
});
page.on("pageerror", err => {
  console.log(`[page exception] ${err.message}`);
  errors.push(err.message);
});
await page.goto(`${base}/harness.html?wasm=${wasmDir}`);
// Which GPU path the canvas got (CHROME_ARGS): logged, not asserted.
console.log(
  "GPU renderer:",
  await page.evaluate(() => {
    const gl = document.createElement("canvas").getContext("webgl");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "no WebGL";
  })
);
await page.waitForFunction("window.harnessReady === true");
for (const job of jobs) {
  const dataUrl = await page.evaluate(
    (url, options) => window.renderPdf(url, options),
    `${base}/${job.pdf}`,
    {
      page: job.page,
      scale: job.scale,
      dpr: job.dpr ?? 1,
      rotation: job.rotation ?? 0,
      intent: job.intent ?? "display",
    }
  );
  const out = path.join(
    testDir,
    tag ? `${job.name}.pdfjs-${tag}.png` : `${job.name}.pdfjs.png`
  );
  fs.writeFileSync(out, Buffer.from(dataUrl.split(",")[1], "base64"));
  console.log(`pdf.js render ${job.name} -> ${out}`);
  if (job.textLayer && !tag) {
    // The text layer's boxes, for text_layer_widths.py.
    const items = await page.evaluate(
      (url, pageIndex) => window.textItems(url, pageIndex),
      `${base}/${job.pdf}`,
      job.page
    );
    const textOut = path.join(testDir, `${job.name}.text.json`);
    fs.writeFileSync(textOut, JSON.stringify(items));
    console.log(`pdf.js text layer ${job.name}: ${items.length} items`);
  }
}
await browser.close();
server.close();
if (errors.length) {
  console.log(`${errors.length} PDFium glyphs error(s)`);
  process.exit(1);
}
