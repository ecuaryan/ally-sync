# Ally Statement Downloader

A small TypeScript CLI that automates downloading monthly Ally Bank statements to a local folder. Built for a recurring personal workflow: log in once, let the script handle navigation and downloads, skip files you already have, upload to cloud storage on your own schedule.

## Features

- **Interactive login only** — you log into Ally in a visible Chrome window (including MFA); the script takes over after that
- **Incremental sync** — compares filenames in `downloads/` and only fetches new statements
- **Year-aware** — walks Ally's year dropdown (2020–present) and names files consistently
- **No credentials on disk** — nothing is stored in `.env` or config files; session cookies live only in a local browser profile (gitignored)
- **Safe to re-run** — existing PDFs are skipped automatically

## Tech stack

- [TypeScript](https://www.typescriptlang.org/) / Node.js
- [Playwright](https://playwright.dev/) for browser automation (uses installed Google Chrome when available)

## How it works

1. Launches Chrome with a persistent local profile (`.browser-profile/`, gitignored)
2. Waits for you to log in, then navigates to Ally's Statements page
3. For each year in the dropdown, scrapes statement rows and downloads any PDFs not already in `downloads/`
4. Captures PDFs from network responses or Chrome's PDF viewer, closes extra tabs, and exits cleanly

Files are saved as `ally_statement_YYYY-MM.pdf` (e.g. `ally_statement_2025-06.pdf`).

## Getting started

**Prerequisites:** Node.js 18+, [Google Chrome](https://www.google.com/chrome/) (recommended)

```bash
git clone <your-repo-url>
cd ally-sync
npm install
npx playwright install chromium   # fallback browser if Chrome isn't found
npm run build
```

## Usage

```bash
npm start
```

Or during development:

```bash
npm run dev
```

1. Chrome opens at Ally's login page — sign in and complete MFA
2. Press **ENTER** in the terminal when you see your dashboard
3. The script downloads new statements to `downloads/` and prints a summary

### Re-running

The script reads existing PDF filenames at startup. If everything is already downloaded, it scans Ally, finds nothing new, and exits without re-downloading.

## What stays local (do not commit)

| Path | Contents |
|------|----------|
| `downloads/` | Your bank statement PDFs |
| `.browser-profile/` | Chrome profile with Ally session cookies |
| `.debug/` | Debug screenshots from failed runs |

These paths are listed in `.gitignore`. The repository contains **source code only**.

## Troubleshooting

**Ally blocks login ("Something's not working")**

Install Google Chrome, delete `.browser-profile/`, and try again. Ally often rejects Playwright's bundled test browser.

**0 statements found**

Ally's page may have changed, or the year dropdown hadn't finished loading. Check `.debug/last-run.png` after a failed run and adjust selectors in `src/index.ts` if needed.

**macOS permission prompts**

Allow your terminal app to control Chrome under **System Settings → Privacy & Security → Automation**.

**Script doesn't exit after "Done"**

Run `npm run build` to pick up the latest code — the process should exit immediately after the summary.

## Disclaimer

This is a personal automation tool, not affiliated with Ally Bank. Use at your own risk. Review Ally's terms of service regarding automated access to your account. Only run this on machines you trust.
