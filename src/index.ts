import { BrowserContext, chromium, Locator, Page, Response } from "playwright";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";

const DOWNLOADS_DIR = path.join(__dirname, "../downloads");
const BROWSER_PROFILE_DIR = path.join(__dirname, "../.browser-profile");
const STATEMENTS_URL = "https://secure.ally.com/bank/statements-and-forms";

const MONTH_PATTERN =
  /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?|\d{1,2}\/\d{4})\b/i;

// ─── Helpers ────────────────────────────────────────────────────────────────

async function waitForUser(prompt: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, () => {
      rl.close();
      resolve();
    });
  });
  if (process.stdin.isTTY) process.stdin.pause();
}

function getExistingFilenames(): Set<string> {
  if (!fs.existsSync(DOWNLOADS_DIR)) return new Set();
  return new Set(
    fs.readdirSync(DOWNLOADS_DIR).filter((name) => name.endsWith(".pdf"))
  );
}

function mainEl(page: Page): Locator {
  return page.locator("main").first();
}

const CHROME_MAC_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function launchBrowser() {
  const options = {
    headless: false,
    acceptDownloads: true,
    ignoreDefaultArgs: ["--enable-automation"],
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-features=PdfViewer",
    ],
    viewport: { width: 1280, height: 800 },
  };

  if (fs.existsSync(CHROME_MAC_PATH)) {
    console.log("→ Launching Google Chrome...");
    return await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
      ...options,
      channel: "chrome",
    });
  }

  console.log("→ Launching Playwright's bundled browser (Chrome for Testing).");
  return await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, options);
}

async function ensureStatementsPage(page: Page): Promise<void> {
  if (page.url().includes("/bank/statements-and-forms")) return;
  console.log(`  ↩ Returning to statements (was: ${page.url()})`);
  await page.goto(STATEMENTS_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await waitForStatementsReady(page);
}

async function waitForStatementsReady(page: Page): Promise<void> {
  await mainEl(page).waitFor({ state: "visible", timeout: 30_000 });
  await page
    .locator("main select, main table tbody tr, main [role='row']")
    .first()
    .waitFor({ state: "visible", timeout: 30_000 })
    .catch(() => {});
  await page.waitForTimeout(1500);
}

interface StatementEntry {
  filename: string;
  label: string;
}

async function downloadAllyDocs(existingFiles: Set<string>): Promise<StatementEntry[]> {
  if (!fs.existsSync(DOWNLOADS_DIR)) fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

  const context = await launchBrowser();
  const page = context.pages()[0] ?? (await context.newPage());

  try {
    console.log("\n→ Opening Ally login in the browser...");
    await page.goto("https://secure.ally.com/", { waitUntil: "domcontentloaded", timeout: 60_000 });

    console.log("\n─────────────────────────────────────────");
    console.log("Log in to Ally in the browser (including MFA).");
    console.log("The script will take over once you're on your dashboard.");
    console.log("─────────────────────────────────────────");
    await waitForUser("Press ENTER once you're fully logged in: ");

    console.log("\n→ Navigating to Statements...");
    await page.goto(STATEMENTS_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await waitForStatementsReady(page);
    console.log("✓ Statements page ready.");

    console.log("\n→ Scanning and downloading documents...");
    return await scrapeAndDownload(page, context, existingFiles);
  } finally {
    await context.close().catch(() => {});
  }
}

interface RowTarget {
  year: string;
  rowIndex: number;
  filename: string;
  label: string;
}

async function scrapeAndDownload(
  page: Page,
  context: BrowserContext,
  existingFiles: Set<string>
): Promise<StatementEntry[]> {
  const downloaded: StatementEntry[] = [];
  const targets: RowTarget[] = [];

  await ensureStatementsPage(page);
  console.log("\n  Checking Statements...");
  await clickTab(page, "Statements");

  const years = await getAvailableYears(page);
  console.log(`    Years: ${years.join(", ")}`);

  for (const year of years) {
    await ensureStatementsPage(page);
    await clickTab(page, "Statements");
    await selectYear(page, year);
    await waitAfterYearChange(page);

    let rows = await getDocumentRows(page);
    if (rows.length === 0) {
      console.log(`      (still loading ${year} — waiting longer...)`);
      await waitAfterYearChange(page, 30_000);
      rows = await getDocumentRows(page);
    }
    console.log(`    ${year}: ${rows.length} statement(s)`);

    for (let i = 0; i < rows.length; i++) {
      const rowText = (await rows[i].innerText().catch(() => "")).trim();
      const filename = buildFilename(rowText, year, i);
      if (existingFiles.has(filename)) {
        console.log(`      skip ${filename} (already have it)`);
        continue;
      }
      if (!(await hasDownloadLink(rows[i]))) continue;

      targets.push({
        year,
        rowIndex: i,
        filename,
        label: rowText.split("\n")[0].trim(),
      });
    }
  }

  if (targets.length === 0) {
    console.log("\n  No new statements found.");
    await saveDebugScreenshot(page);
    return downloaded;
  }

  console.log(`\n→ Downloading ${targets.length} file(s)...`);

  for (const target of targets) {
    console.log(`  ${target.filename} ...`);
    try {
      await ensureStatementsPage(page);
      await clickTab(page, "Statements");
      await selectYear(page, target.year);
      await waitAfterYearChange(page);

      const rows = await getDocumentRows(page);
      const row = rows[target.rowIndex];
      if (!row) throw new Error(`row ${target.rowIndex} missing after re-select`);

      const link = findDownloadLink(row);
      const destPath = path.join(DOWNLOADS_DIR, target.filename);
      await savePdfFromClick(context, page, () => link.click(), destPath);

      downloaded.push({ filename: target.filename, label: target.label });
      existingFiles.add(target.filename);
      console.log(`  ✓ ${target.filename}`);
    } catch (err) {
      console.error(`  ✗ ${target.filename} —`, err instanceof Error ? err.message : err);
    } finally {
      await closeExtraTabs(context, page);
    }
  }

  if (downloaded.length === 0) await saveDebugScreenshot(page);
  return downloaded;
}

async function saveDebugScreenshot(page: Page): Promise<void> {
  const debugDir = path.join(__dirname, "../.debug");
  fs.mkdirSync(debugDir, { recursive: true });
  const debugPath = path.join(debugDir, "last-run.png");
  await page.screenshot({ path: debugPath, fullPage: true });
  console.log(`  (debug screenshot: ${debugPath})`);
}

function isPdfContentType(contentType: string, url: string): boolean {
  return contentType.includes("application/pdf") || url.toLowerCase().includes("pdf");
}

function isPdfResponse(response: Response): boolean {
  return isPdfContentType(response.headers()["content-type"] ?? "", response.url());
}

async function savePdfFromClick(
  context: BrowserContext,
  mainPage: Page,
  click: () => Promise<void>,
  destPath: string
): Promise<void> {
  const pagesBefore = new Set(context.pages());
  let pdfBuffer: Buffer | null = null;

  const onResponse = async (response: Response) => {
    if (pdfBuffer || !isPdfResponse(response)) return;
    try {
      const body = await response.body();
      if (body.length > 100 && body.slice(0, 4).toString() === "%PDF") pdfBuffer = body;
    } catch {
      // body may already be consumed
    }
  };

  context.on("response", onResponse);

  try {
    const downloadPromise = mainPage.waitForEvent("download", { timeout: 5000 }).catch(() => null);
    const popupPromise = context.waitForEvent("page", { timeout: 20_000 }).catch(() => null);

    await click();

    for (let i = 0; i < 10 && !pdfBuffer; i++) {
      await mainPage.waitForTimeout(500);
    }

    if (pdfBuffer) {
      fs.writeFileSync(destPath, pdfBuffer);
      return;
    }

    const download = await downloadPromise;
    if (download) {
      await download.saveAs(destPath);
      return;
    }

    let popup: Page | null = await popupPromise;
    if (!popup) {
      popup = context.pages().find((p) => !pagesBefore.has(p) && p !== mainPage) ?? null;
    }

    if (popup) {
      await popup.waitForLoadState("domcontentloaded", { timeout: 20_000 }).catch(() => {});
      await popup.waitForTimeout(1500);

      const popupPdfResponse = await popup
        .waitForResponse(isPdfResponse, { timeout: 8000 })
        .catch(() => null);
      if (popupPdfResponse) {
        const body = await popupPdfResponse.body();
        if (body.length > 100 && body.slice(0, 4).toString() === "%PDF") {
          fs.writeFileSync(destPath, body);
          return;
        }
      }

      if (await savePdfFromViewerPage(popup, destPath)) return;
      if (await savePdfFromViewerPage(mainPage, destPath)) return;

      const url = popup.url();
      if (url && !url.startsWith("about:") && (await fetchPdfToFile(context, url, destPath))) return;
    }

    throw new Error("could not capture PDF");
  } finally {
    context.off("response", onResponse);
  }
}

/** Save PDF bytes when Chrome opens its built-in PDF viewer in a tab. */
async function savePdfFromViewerPage(page: Page, destPath: string): Promise<boolean> {
  try {
    const bytes = await page.evaluate(async () => {
      const embed = document.querySelector("embed[type='application/pdf']") as { src?: string } | null;
      const src = embed?.src || window.location.href;
      if (!src || src === "about:blank") return null;
      const res = await fetch(src);
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      return Array.from(new Uint8Array(buf));
    });
    if (bytes && bytes.length > 100 && Buffer.from(bytes).slice(0, 4).toString() === "%PDF") {
      fs.writeFileSync(destPath, Buffer.from(bytes));
      return true;
    }
  } catch {
    // viewer fetch failed
  }
  return false;
}

async function fetchPdfToFile(context: BrowserContext, url: string, destPath: string): Promise<boolean> {
  if (url.startsWith("blob:") || url.startsWith("chrome-extension:")) return false;
  try {
    const response = await context.request.get(url);
    if (!response.ok()) return false;
    const body = await response.body();
    if (body.length > 100 && body.slice(0, 4).toString() === "%PDF") {
      fs.writeFileSync(destPath, body);
      return true;
    }
  } catch {
    // request failed
  }
  return false;
}

async function closeExtraTabs(context: BrowserContext, mainPage: Page): Promise<void> {
  for (const p of context.pages()) {
    if (p !== mainPage) await p.close().catch(() => {});
  }
}

async function clickTab(page: Page, tabText: string): Promise<void> {
  const tab = mainEl(page)
    .locator(`[role="tab"]:has-text("${tabText}"), button:has-text("${tabText}")`)
    .first();
  if (await tab.isVisible({ timeout: 3000 }).catch(() => false)) {
    await tab.click();
    await waitAfterYearChange(page);
  }
}

const LOADING_SELECTOR =
  '[role="progressbar"], [class*="loading" i], [class*="spinner" i], [class*="Spinner"], [aria-busy="true"]';

/** Ally's SPA needs time to fetch and render rows after a year/tab change. */
async function waitAfterYearChange(page: Page, maxMs = 25_000): Promise<void> {
  await page.waitForTimeout(400);

  const loader = page.locator(LOADING_SELECTOR);
  if (await loader.first().isVisible({ timeout: 3000 }).catch(() => false)) {
    await loader.first().waitFor({ state: "hidden", timeout: maxMs }).catch(() => {});
  }

  await waitForStableTable(page, maxMs);
}

async function waitForStableTable(page: Page, maxMs = 25_000): Promise<void> {
  const root = mainEl(page);
  const table = root.locator("table tbody").first();

  await table.waitFor({ state: "attached", timeout: maxMs }).catch(() => {});

  let lastText = "";
  let stableTicks = 0;
  const start = Date.now();

  while (Date.now() - start < maxMs) {
    const text = (await table.innerText().catch(() => "")).trim();
    if (text.length > 0 && text === lastText) {
      stableTicks++;
      if (stableTicks >= 3) return;
    } else {
      stableTicks = 0;
      lastText = text;
    }
    await page.waitForTimeout(600);
  }
}

async function findYearSelect(page: Page): Promise<Locator | null> {
  const selects = mainEl(page).locator("select");
  const count = await selects.count();
  for (let i = 0; i < count; i++) {
    const sel = selects.nth(i);
    const options = await sel.locator("option").allTextContents();
    if (options.some((o) => /^20\d{2}$/.test(o.trim()))) return sel;
  }
  return null;
}

async function getAvailableYears(page: Page): Promise<string[]> {
  const sel = await findYearSelect(page);
  if (sel) {
    const options = await sel.locator("option").allTextContents();
    return options.map((o) => o.trim()).filter((o) => /^20\d{2}$/.test(o));
  }

  // Custom combobox fallback
  const trigger = mainEl(page).locator('[role="combobox"], button').filter({ hasText: /^20\d{2}$/ }).first();
  if (await trigger.isVisible({ timeout: 2000 }).catch(() => false)) {
    await trigger.click();
    await page.waitForTimeout(500);
    const options = await page.locator('[role="option"], li').allTextContents();
    await page.keyboard.press("Escape").catch(() => {});
    const years = options.map((o) => o.trim()).filter((o) => /^20\d{2}$/.test(o));
    if (years.length > 0) return [...new Set(years)];
  }

  return [String(new Date().getFullYear())];
}

async function selectYear(page: Page, year: string): Promise<void> {
  const sel = await findYearSelect(page);
  if (sel) {
    await sel.selectOption({ label: year }).catch(() => sel.selectOption({ value: year }));
    return;
  }

  const trigger = mainEl(page).locator('[role="combobox"], button').filter({ hasText: /^20\d{2}$/ }).first();
  if (await trigger.isVisible({ timeout: 2000 }).catch(() => false)) {
    await trigger.click();
    await page.waitForTimeout(300);
    await page.locator(`[role="option"]:has-text("${year}"), li:has-text("${year}")`).first().click();
  }
}

function isHeaderRow(text: string): boolean {
  return /^(date|statement|document|description|period|tax form)/i.test(text.trim());
}

async function getDocumentRows(page: Page): Promise<Locator[]> {
  const root = mainEl(page);
  let loc = root.locator("table tbody tr");
  if ((await loc.count()) === 0) loc = root.locator("[role='row']");

  const rows: Locator[] = [];
  const count = await loc.count();
  for (let i = 0; i < count; i++) {
    const row = loc.nth(i);
    if (!(await row.isVisible().catch(() => false))) continue;
    const text = (await row.innerText().catch(() => "")).trim();
    if (!text || text.length < 2 || isHeaderRow(text)) continue;
    if (MONTH_PATTERN.test(text)) rows.push(row);
  }
  return rows;
}

function findDownloadLink(row: Locator): Locator {
  return row
    .locator(
      'a[href*="pdf"], a[download], [aria-label*="download" i], [aria-label*="view" i], [title*="download" i], [title*="view" i], button, a'
    )
    .last();
}

async function hasDownloadLink(row: Locator): Promise<boolean> {
  return findDownloadLink(row)
    .isVisible({ timeout: 500 })
    .catch(() => false);
}

function buildFilename(rowText: string, year: string, rowIndex: number): string {
  const monthMap: Record<string, string> = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
  };

  const withYear = rowText.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[,\s]+(20\d{2})\b/i
  );
  if (withYear) return `ally_statement_${normalizeDate(`${withYear[1]} ${withYear[2]}`)}.pdf`;

  const slash = rowText.match(/\b(\d{1,2})\/(20\d{2})\b/);
  if (slash) return `ally_statement_${slash[2]}-${slash[1].padStart(2, "0")}.pdf`;

  const monthOnly = rowText.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/i
  );
  if (monthOnly) {
    const month = monthMap[monthOnly[1].slice(0, 3).toLowerCase()];
    return `ally_statement_${year}-${month}.pdf`;
  }

  return `ally_statement_${year}_row${rowIndex + 1}.pdf`;
}

function normalizeDate(raw: string): string {
  const monthMap: Record<string, string> = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
  };

  const longMatch = raw.match(/^(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)[,\s]+(\d{4})$/i);
  if (longMatch) {
    const month = monthMap[longMatch[1].slice(0, 3).toLowerCase()];
    return `${longMatch[2]}-${month}`;
  }

  const slashMatch = raw.match(/^(\d{1,2})\/(\d{4})$/);
  if (slashMatch) return `${slashMatch[2]}-${slashMatch[1].padStart(2, "0")}`;

  if (/^\d{4}-\d{2}$/.test(raw)) return raw;

  return raw.replace(/[^a-z0-9]/gi, "-");
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  console.log("╔════════════════════════════════════════╗");
  console.log("║       Ally Statement Downloader        ║");
  console.log("╚════════════════════════════════════════╝");

  const existingFiles = getExistingFilenames();
  console.log(`\n→ ${existingFiles.size} existing file(s) in downloads/`);

  const downloaded = await downloadAllyDocs(existingFiles);

  console.log("\n╔════════════════════════════════════════╗");
  console.log(`║  Done. ${downloaded.length} new file(s) downloaded.       `);
  console.log("╚════════════════════════════════════════╝");
  console.log(`\nFiles saved to: ${DOWNLOADS_DIR}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\n✗ Fatal error:", err);
    process.exit(1);
  });
