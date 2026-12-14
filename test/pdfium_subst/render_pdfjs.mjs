// Renders subst_fonts.pdf with this pdf.js build (build/generic) in headless
// Chrome, PDFium glyphs on (the default with a wasmUrl). Prints the page
// console; exits non-zero on any "PDFium glyphs:" error.
// Usage: node render_pdfjs.mjs GENERIC_DIR TEST_DIR SCALE OUT.png
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import puppeteer from "puppeteer";

const [genericDir, testDir, scale, out] = process.argv.slice(2);
const here = path.dirname(new URL(import.meta.url).pathname);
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
  } else if (url === "/harness.html") {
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

const browser = await puppeteer.launch({ args: ["--no-sandbox"] });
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
await page.goto(`${base}/harness.html`);
await page.waitForFunction("window.harnessReady === true");
const dataUrl = await page.evaluate(
  (url, s) => window.renderPdf(url, s),
  `${base}/subst_fonts.pdf`,
  Number(scale)
);
fs.writeFileSync(out, Buffer.from(dataUrl.split(",")[1], "base64"));
console.log(`pdf.js render -> ${out}`);
await browser.close();
server.close();
if (errors.length) {
  console.log(`${errors.length} PDFium glyphs error(s)`);
  process.exit(1);
}
