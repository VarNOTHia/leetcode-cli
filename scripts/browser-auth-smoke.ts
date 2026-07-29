import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { chromium } from "playwright-core";
import { browserExecutableCandidates } from "../src/browser-auth.ts";

const executablePath = browserExecutableCandidates()[0];
if (executablePath === undefined) {
  throw new Error(
    "No supported Chrome/Edge executable was found. Set LEETCODE_CLI_BROWSER_PATH.",
  );
}

const headed = process.argv.includes("--headed");
const profileDirectory = await mkdtemp(
  join(tmpdir(), "leetcode-cli-browser-smoke-"),
);
const server = Bun.serve({
  port: 0,
  fetch: () => {
    const headers = new Headers({ "content-type": "text/html; charset=utf-8" });
    headers.append(
      "set-cookie",
      "LEETCODE_SESSION_TEST=opaque-session; HttpOnly; Path=/; SameSite=Lax",
    );
    headers.append(
      "set-cookie",
      "csrftoken_test=opaque-csrf; Path=/; SameSite=Lax",
    );
    return new Response("<!doctype html><title>browser auth smoke</title>", {
      headers,
    });
  },
});
let context: BrowserContext | null = null;

try {
  context = await chromium.launchPersistentContext(profileDirectory, {
    executablePath,
    headless: !headed,
  });
  const page = await context.newPage();
  const url = `http://127.0.0.1:${server.port}/`;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const cookies = await context.cookies(url);
  const pageCookies = await page.evaluate(() => document.cookie);
  const session = cookies.find(
    (cookie) => cookie.name === "LEETCODE_SESSION_TEST",
  );
  const csrf = cookies.find((cookie) => cookie.name === "csrftoken_test");

  if (!session?.httpOnly || csrf === undefined) {
    throw new Error("Browser context did not return the expected cookie pair.");
  }
  if (pageCookies.includes("LEETCODE_SESSION_TEST")) {
    throw new Error("The HttpOnly cookie was unexpectedly visible to page JavaScript.");
  }

  process.stdout.write(
    `${JSON.stringify({
      runtime: `bun ${Bun.version}`,
      browserVersion: context.browser()?.version() ?? null,
      mode: headed ? "headed" : "headless",
      cookieNames: [
        { name: session.name, httpOnly: session.httpOnly },
        { name: csrf.name, httpOnly: csrf.httpOnly },
      ],
      pageJavaScriptCanReadSession: false,
    })}\n`,
  );
} finally {
  if (context !== null) {
    await context.close().catch(() => undefined);
  }
  server.stop(true);
  await rm(profileDirectory, { recursive: true, force: true });
}
