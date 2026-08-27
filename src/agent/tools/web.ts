import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { config } from "../../config.js";
import { logger } from "../../logger.js";
import { defineTool } from "./types.js";

/**
 * Claude's server-side web_search/web_fetch handles most reading. Playwright is
 * here for the pages those cannot reach: JavaScript-rendered apps and anything
 * behind a login. Drop a Playwright storageState JSON at
 * $DATA_DIR/browser-state.json and those sessions are reused automatically.
 */
let browser: Browser | null = null;
let context: BrowserContext | null = null;

const statePath = () => path.join(path.resolve(config.DATA_DIR), "browser-state.json");

async function getContext(): Promise<BrowserContext> {
  if (context) return context;
  browser ??= await chromium.launch({ headless: config.BROWSER_HEADLESS });
  const hasState = fs.existsSync(statePath());
  context = await browser.newContext({
    ...(hasState ? { storageState: statePath() } : {}),
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36",
    viewport: { width: 1440, height: 900 },
  });
  context.setDefaultTimeout(config.BROWSER_TIMEOUT_MS);
  if (hasState) logger.info("browser context restored from saved storage state");
  return context;
}

export async function closeBrowser(): Promise<void> {
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});
  context = null;
  browser = null;
}

export const readWebPage = defineTool({
  name: "read_web_page",
  description:
    "Load a URL in a real headless browser and return its visible text. Use this only when " +
    "web_search/web_fetch cannot do the job: single-page apps that render client-side, or " +
    "pages behind a saved login session. Slower and heavier than web_fetch — do not reach " +
    "for it by default.",
  schema: z.object({
    url: z.string().url(),
    wait_for_selector: z
      .string()
      .optional()
      .describe("CSS selector to wait for before reading, for slow-rendering apps"),
    max_chars: z.number().int().min(500).max(60000).default(15000),
  }),
  async run(input) {
    const ctx = await getContext();
    const page = await ctx.newPage();
    try {
      await page.goto(input.url, { waitUntil: "domcontentloaded" });
      if (input.wait_for_selector) {
        await page.waitForSelector(input.wait_for_selector, { state: "visible" });
      } else {
        await page.waitForLoadState("networkidle").catch(() => {
          /* networkidle never settles on some pages; the DOM is enough */
        });
      }
      const title = await page.title();
      const text = await page.evaluate(() => {
        for (const el of document.querySelectorAll("script,style,noscript,svg")) el.remove();
        return (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n").trim();
      });
      const body =
        text.length > input.max_chars
          ? `${text.slice(0, input.max_chars)}\n…[truncated ${text.length - input.max_chars} chars]`
          : text;
      return `url: ${page.url()}\ntitle: ${title}\n\n${body}`;
    } finally {
      await page.close().catch(() => {});
    }
  },
});

export const webTools = [readWebPage];
