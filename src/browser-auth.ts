import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import type {
  LeetCodeCredentials,
  LeetCodeViewer,
} from "./contracts.ts";
import { AppError } from "./errors.ts";

const DEFAULT_ORIGIN = "https://leetcode.com";
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_SETTLE_MS = 750;
const DEFAULT_VALIDATION_RETRY_DELAY_MS = 1_000;
const DEFAULT_CONTEXT_CLOSE_TIMEOUT_MS = 3_000;
const DEFAULT_PROFILE_REMOVE_ATTEMPTS = 3;
const DEFAULT_PROFILE_REMOVE_RETRY_DELAY_MS = 100;

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
}

export interface BrowserPagePort {
  goto(
    url: string,
    options?: { waitUntil?: "domcontentloaded"; timeout?: number },
  ): Promise<unknown>;
}

export interface BrowserContextPort {
  pages(): BrowserPagePort[];
  newPage(): Promise<BrowserPagePort>;
  cookies(urls?: string | string[]): Promise<BrowserCookie[]>;
  close(): Promise<void>;
  on(event: "close", listener: () => void): unknown;
}

export interface BrowserAuthAcquireOptions {
  validate: (credentials: LeetCodeCredentials) => Promise<LeetCodeViewer>;
  timeoutMs?: number;
  onProgress?: (message: string) => void;
}

export interface BrowserAuthResult {
  credentials: LeetCodeCredentials;
  viewer: LeetCodeViewer;
}

export interface BrowserAuthDriver {
  acquireCredentials(
    options: BrowserAuthAcquireOptions,
  ): Promise<BrowserAuthResult>;
}

export interface PlaywrightBrowserAuthDriverOptions {
  origin?: string;
  env?: Record<string, string | undefined>;
  launchContext?: (profileDirectory: string) => Promise<BrowserContextPort>;
  makeTempDirectory?: () => Promise<string>;
  removeTempDirectory?: (path: string) => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  pollIntervalMs?: number;
  settleMs?: number;
  contextCloseTimeoutMs?: number;
  profileRemoveAttempts?: number;
  profileRemoveRetryDelayMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function retryableValidationError(error: unknown): error is AppError {
  if (!(error instanceof AppError)) {
    return false;
  }
  if (error.code === "REMOTE_NETWORK_ERROR" || error.code === "RATE_LIMITED") {
    return true;
  }
  if (error.code !== "REMOTE_HTTP_ERROR" || !isRecord(error.details)) {
    return false;
  }
  const status = error.details.status;
  return typeof status === "number" && status >= 500 && status < 600;
}

async function completesWithin(
  promise: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => false,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function cookieScore(cookie: BrowserCookie, host: string): number {
  const exactDomain = cookie.domain === host ? 10_000 : 0;
  return exactDomain + cookie.path.length * 100 + cookie.domain.length;
}

function usableCookie(cookie: BrowserCookie, nowSeconds: number): boolean {
  return (
    cookie.value.length > 0 &&
    !/[\r\n;]/.test(cookie.value) &&
    (cookie.expires <= 0 || cookie.expires > nowSeconds)
  );
}

export function credentialCandidates(
  cookies: BrowserCookie[],
  targetUrl = `${DEFAULT_ORIGIN}/graphql`,
  nowSeconds = Date.now() / 1_000,
): LeetCodeCredentials[] {
  const host = new URL(targetUrl).hostname;
  const sessions = cookies
    .filter(
      (cookie) =>
        cookie.name === "LEETCODE_SESSION" && usableCookie(cookie, nowSeconds),
    )
    .sort((left, right) => cookieScore(right, host) - cookieScore(left, host));
  const csrfTokens = cookies
    .filter(
      (cookie) =>
        cookie.name === "csrftoken" && usableCookie(cookie, nowSeconds),
    )
    .sort((left, right) => cookieScore(right, host) - cookieScore(left, host));

  const result: LeetCodeCredentials[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    for (const csrfToken of csrfTokens) {
      const key = `${session.value}\u0000${csrfToken.value}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      result.push({ session: session.value, csrfToken: csrfToken.value });
      if (result.length >= 16) {
        return result;
      }
    }
  }
  return result;
}

function executableFromPath(
  names: string[],
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string[] {
  const path = env.PATH;
  if (!path) {
    return [];
  }
  const pathApi = platform === "win32" ? win32 : posix;
  const candidates: string[] = [];
  for (const directory of path.split(pathApi.delimiter)) {
    if (!directory) {
      continue;
    }
    for (const name of names) {
      candidates.push(pathApi.join(directory, name));
    }
  }
  return candidates;
}

export function browserExecutableCandidates(
  env: Record<string, string | undefined> = process.env,
  platform = process.platform,
  fileExists: (path: string) => boolean = existsSync,
): string[] {
  const candidates: string[] = [];
  const pathApi = platform === "win32" ? win32 : posix;

  if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      pathApi.join(
        homedir(),
        "Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      ),
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else if (platform === "win32") {
    for (const root of [
      env.LOCALAPPDATA,
      env.PROGRAMFILES,
      env["PROGRAMFILES(X86)"],
    ]) {
      if (!root) {
        continue;
      }
      candidates.push(
        pathApi.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        pathApi.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
      );
    }
  } else {
    candidates.push(
      ...executableFromPath(
        [
          "google-chrome",
          "google-chrome-stable",
          "chromium",
          "chromium-browser",
          "microsoft-edge",
          "microsoft-edge-stable",
        ],
        env,
        platform,
      ),
    );
  }

  return [...new Set(candidates)].filter((candidate) => fileExists(candidate));
}

export type BrowserLaunchCandidate =
  | { executablePath: string; headless: boolean }
  | { channel: "chrome" | "msedge"; headless: boolean };

export function browserLaunchCandidates(
  env: Record<string, string | undefined> = process.env,
  platform = process.platform,
  fileExists: (path: string) => boolean = existsSync,
): BrowserLaunchCandidate[] {
  const candidates: BrowserLaunchCandidate[] = [];
  const configured = env.LEETCODE_CLI_BROWSER_PATH;
  if (configured) {
    candidates.push({ executablePath: configured, headless: false });
  }

  candidates.push(
    { channel: "chrome", headless: false },
    { channel: "msedge", headless: false },
  );

  for (const executablePath of browserExecutableCandidates(
    env,
    platform,
    fileExists,
  )) {
    if (executablePath !== configured) {
      candidates.push({ executablePath, headless: false });
    }
  }
  return candidates;
}

export async function launchBrowserWithCandidates(
  profileDirectory: string,
  candidates: BrowserLaunchCandidate[],
  launchPersistentContext: (
    profileDirectory: string,
    options: BrowserLaunchCandidate,
  ) => Promise<BrowserContextPort>,
): Promise<BrowserContextPort> {
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return await launchPersistentContext(profileDirectory, candidate);
    } catch (error) {
      lastError = error;
    }
  }

  throw new AppError(
    "AUTH_BROWSER_UNAVAILABLE",
    "Could not launch Google Chrome or Microsoft Edge for LeetCode login.",
    { cause: lastError },
  );
}

async function launchSystemBrowser(
  profileDirectory: string,
  env: Record<string, string | undefined>,
): Promise<BrowserContextPort> {
  let playwright: typeof import("playwright-core");
  try {
    playwright = await import("playwright-core");
  } catch (error) {
    throw new AppError(
      "AUTH_BROWSER_UNAVAILABLE",
      "Browser login requires the playwright-core dependency.",
      { cause: error },
    );
  }

  return launchBrowserWithCandidates(
    profileDirectory,
    browserLaunchCandidates(env),
    async (directory, options) =>
      (await playwright.chromium.launchPersistentContext(
        directory,
        options,
      )) as unknown as BrowserContextPort,
  );
}

export class PlaywrightBrowserAuthDriver implements BrowserAuthDriver {
  private readonly origin: string;
  private readonly env: Record<string, string | undefined>;
  private readonly launchContext: (
    profileDirectory: string,
  ) => Promise<BrowserContextPort>;
  private readonly makeTempDirectory: () => Promise<string>;
  private readonly removeTempDirectory: (path: string) => Promise<void>;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly settleMs: number;
  private readonly contextCloseTimeoutMs: number;
  private readonly profileRemoveAttempts: number;
  private readonly profileRemoveRetryDelayMs: number;

  constructor(options: PlaywrightBrowserAuthDriverOptions = {}) {
    this.origin = options.origin ?? DEFAULT_ORIGIN;
    this.env = options.env ?? process.env;
    this.launchContext =
      options.launchContext ??
      ((profileDirectory) => launchSystemBrowser(profileDirectory, this.env));
    this.makeTempDirectory =
      options.makeTempDirectory ??
      (() => mkdtemp(join(tmpdir(), "leetcode-cli-auth-")));
    this.removeTempDirectory =
      options.removeTempDirectory ??
      ((path) => rm(path, { recursive: true, force: true }));
    this.sleep =
      options.sleep ??
      ((milliseconds) =>
        new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    this.contextCloseTimeoutMs = Math.max(
      1,
      options.contextCloseTimeoutMs ?? DEFAULT_CONTEXT_CLOSE_TIMEOUT_MS,
    );
    this.profileRemoveAttempts = Math.max(
      1,
      Math.trunc(
        options.profileRemoveAttempts ?? DEFAULT_PROFILE_REMOVE_ATTEMPTS,
      ),
    );
    this.profileRemoveRetryDelayMs = Math.max(
      0,
      options.profileRemoveRetryDelayMs ??
        DEFAULT_PROFILE_REMOVE_RETRY_DELAY_MS,
    );
  }

  async acquireCredentials(
    options: BrowserAuthAcquireOptions,
  ): Promise<BrowserAuthResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (timeoutMs <= 0) {
      throw new AppError("INVALID_USAGE", "Browser login timeout must be positive.");
    }

    const profileDirectory = await this.makeTempDirectory();
    let context: BrowserContextPort | null = null;
    let closed = false;
    let interrupted = false;
    let closePromise: Promise<void> | null = null;
    const beginContextClose = (): Promise<void> | null => {
      const activeContext = context;
      if (activeContext === null) {
        return null;
      }
      closePromise ??= Promise.resolve().then(() => activeContext.close());
      return closePromise;
    };
    const closeForSignal = (): void => {
      interrupted = true;
      const pendingClose = beginContextClose();
      if (pendingClose !== null) {
        void pendingClose.catch(() => undefined);
      }
    };
    process.once("SIGINT", closeForSignal);
    process.once("SIGTERM", closeForSignal);

    try {
      options.onProgress?.("Opening an isolated browser window...");
      context = await this.launchContext(profileDirectory);
      context.on("close", () => {
        closed = true;
      });
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(`${this.origin}/accounts/login/`, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });
      options.onProgress?.(
        "Complete the LeetCode sign-in in the browser; the CLI never reads your password.",
      );

      const targetUrl = `${this.origin}/graphql`;
      const deadline = this.now() + timeoutMs;
      let candidateSignature = "";
      let stableSince = this.now();
      let nextValidationAt = 0;
      let validationRetryWarningShown = false;

      while (this.now() < deadline) {
        if (closed || interrupted) {
          throw new AppError(
            "AUTH_LOGIN_CANCELLED",
            "Browser login was cancelled before LeetCode authentication completed.",
          );
        }

        let cookies: BrowserCookie[];
        try {
          cookies = await context.cookies(targetUrl);
        } catch (error) {
          if (closed || interrupted) {
            throw new AppError(
              "AUTH_LOGIN_CANCELLED",
              "Browser login was cancelled before LeetCode authentication completed.",
              { cause: error },
            );
          }
          throw error;
        }
        const candidates = credentialCandidates(
          cookies,
          targetUrl,
          this.now() / 1_000,
        );
        const signature = candidates
          .map((candidate) => `${candidate.session}\u0000${candidate.csrfToken}`)
          .join("\u0001");
        if (signature !== candidateSignature) {
          candidateSignature = signature;
          stableSince = this.now();
          nextValidationAt = stableSince + this.settleMs;
        }

        if (
          candidates.length > 0 &&
          this.now() >= nextValidationAt &&
          this.now() - stableSince >= this.settleMs
        ) {
          options.onProgress?.("LeetCode cookies found; validating the session...");
          for (const credentials of candidates) {
            try {
              const viewer = await options.validate(credentials);
              return { credentials, viewer };
            } catch (error) {
              if (error instanceof AppError && error.code === "AUTH_EXPIRED") {
                continue;
              }
              if (retryableValidationError(error)) {
                if (!validationRetryWarningShown) {
                  options.onProgress?.(
                    "LeetCode session validation is temporarily unavailable; retrying until the login timeout.",
                  );
                  validationRetryWarningShown = true;
                }
                break;
              }
              throw error;
            }
          }
          nextValidationAt =
            this.now() + DEFAULT_VALIDATION_RETRY_DELAY_MS;
        }
        await this.sleep(this.pollIntervalMs);
      }

      throw new AppError(
        "AUTH_LOGIN_CANCELLED",
        "Timed out waiting for LeetCode browser login.",
        { details: { reason: "timeout", timeoutMs } },
      );
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        "AUTH_BROWSER_UNAVAILABLE",
        "The browser login flow failed before credentials could be acquired.",
        { cause: error },
      );
    } finally {
      process.removeListener("SIGINT", closeForSignal);
      process.removeListener("SIGTERM", closeForSignal);
      const pendingClose = beginContextClose();
      if (pendingClose !== null) {
        const closedCleanly = await completesWithin(
          pendingClose,
          this.contextCloseTimeoutMs,
        );
        if (!closedCleanly) {
          options.onProgress?.(
            "Warning: the browser did not close cleanly; temporary login data cleanup may be incomplete.",
          );
        }
      }

      let profileRemoved = false;
      for (let attempt = 1; attempt <= this.profileRemoveAttempts; attempt += 1) {
        try {
          await this.removeTempDirectory(profileDirectory);
          profileRemoved = true;
          break;
        } catch {
          if (attempt < this.profileRemoveAttempts) {
            await this.sleep(this.profileRemoveRetryDelayMs).catch(
              () => undefined,
            );
          }
        }
      }
      if (!profileRemoved) {
        options.onProgress?.(
          "Warning: the temporary browser profile could not be removed after multiple attempts; login data may remain in the system temporary directory.",
        );
      }
    }
  }
}
