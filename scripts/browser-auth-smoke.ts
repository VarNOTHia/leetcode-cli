import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { chromium } from "playwright-core";
import {
  browserLaunchCandidates,
  launchBrowserWithCandidates,
} from "../src/browser-auth.ts";

const headed = process.argv.includes("--headed");
const profileDirectory = await mkdtemp(
  join(tmpdir(), "leetcode-cli-browser-smoke-"),
);
const server = createServer((_request, response) => {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "set-cookie": [
      "LEETCODE_SESSION_TEST=opaque-session; HttpOnly; Path=/; SameSite=Lax",
      "csrftoken_test=opaque-csrf; Path=/; SameSite=Lax",
    ],
  });
  response.end("<!doctype html><title>browser auth smoke</title>");
});
await new Promise<void>((resolve, reject) => {
  const onError = (error: Error): void => {
    reject(error);
  };
  server.once("error", onError);
  server.listen(0, "127.0.0.1", () => {
    server.off("error", onError);
    resolve();
  });
});
const address = server.address();
if (address === null || typeof address === "string") {
  server.close();
  throw new Error("Browser auth smoke server did not bind to a TCP port.");
}
let context: BrowserContext | null = null;

try {
  const candidates = browserLaunchCandidates().map((candidate) => ({
    ...candidate,
    headless: !headed,
  }));
  context = (await launchBrowserWithCandidates(
    profileDirectory,
    candidates,
    (directory, options) =>
      chromium.launchPersistentContext(directory, options),
  )) as BrowserContext;
  const page = context.pages()[0] ?? (await context.newPage());
  const url = `http://127.0.0.1:${address.port}/`;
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
      runtime: `node ${process.version}`,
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
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    });
  });
  await rm(profileDirectory, { recursive: true, force: true });
}
