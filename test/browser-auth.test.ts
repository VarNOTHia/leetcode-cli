import { describe, expect, test } from "vitest";
import {
  PlaywrightBrowserAuthDriver,
  browserLaunchCandidates,
  credentialCandidates,
  launchBrowserWithCandidates,
  type BrowserCookie,
  type BrowserLaunchCandidate,
} from "../src/browser-auth.ts";
import { AppError } from "../src/errors.ts";

function cookie(
  name: string,
  value: string,
  overrides: Partial<BrowserCookie> = {},
): BrowserCookie {
  return {
    name,
    value,
    domain: ".leetcode.com",
    path: "/",
    expires: -1,
    httpOnly: name === "LEETCODE_SESSION",
    ...overrides,
  };
}

describe("browser authentication", () => {
  test("builds deterministic pairs from URL-filtered cookie candidates", () => {
    const candidates = credentialCandidates(
      [
        cookie("csrftoken", "domain-csrf"),
        cookie("LEETCODE_SESSION", "session"),
        cookie("csrftoken", "exact-csrf", { domain: "leetcode.com" }),
        cookie("csrftoken", "expired", { expires: 10 }),
        cookie("unrelated", "ignored"),
      ],
      "https://leetcode.com/graphql",
      20,
    );

    expect(candidates).toEqual([
      { session: "session", csrfToken: "exact-csrf" },
      { session: "session", csrfToken: "domain-csrf" },
    ]);
  });

  test("orders an explicit browser first, then channels, then discovered executables", () => {
    const localChrome =
      "C:\\Users\\coder\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
    const programFilesEdge =
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe";
    const explicit = "D:\\Portable\\Chrome\\chrome.exe";
    const existing = new Set([localChrome, programFilesEdge]);
    const env = {
      LEETCODE_CLI_BROWSER_PATH: explicit,
      LOCALAPPDATA: "C:\\Users\\coder\\AppData\\Local",
      PROGRAMFILES: "C:\\Program Files",
    };

    expect(
      browserLaunchCandidates(env, "win32", (path) => existing.has(path)),
    ).toEqual([
      { executablePath: explicit, headless: false },
      { channel: "chrome", headless: false },
      { channel: "msedge", headless: false },
      { executablePath: localChrome, headless: false },
      { executablePath: programFilesEdge, headless: false },
    ]);

    expect(
      browserLaunchCandidates(
        { LOCALAPPDATA: env.LOCALAPPDATA },
        "win32",
        (path) => path === localChrome,
      ),
    ).toEqual([
      { channel: "chrome", headless: false },
      { channel: "msedge", headless: false },
      { executablePath: localChrome, headless: false },
    ]);
  });

  test("attempts browser launch candidates in order and stops at the first success", async () => {
    const candidates: BrowserLaunchCandidate[] = [
      { executablePath: "/explicit/chrome", headless: false },
      { channel: "chrome", headless: false },
      { channel: "msedge", headless: false },
      { executablePath: "/discovered/chrome", headless: false },
    ];
    const attempts: BrowserLaunchCandidate[] = [];
    const context = {
      pages: () => [],
      newPage: async () => ({ goto: async () => {} }),
      cookies: async (): Promise<BrowserCookie[]> => [],
      close: async () => {},
      on: () => {},
    };

    const result = await launchBrowserWithCandidates(
      "/tmp/auth-profile",
      candidates,
      async (profileDirectory, candidate) => {
        expect(profileDirectory).toBe("/tmp/auth-profile");
        attempts.push(candidate);
        if (candidate !== candidates[2]) {
          throw new Error("unavailable");
        }
        return context;
      },
    );

    expect(result).toBe(context);
    expect(attempts).toEqual(candidates.slice(0, 3));
  });

  test("reuses the persistent context's initial page, validates cookies, and cleans up", async () => {
    let now = 0;
    let closed = false;
    let newPageCalls = 0;
    const state = { removedPath: "", navigatedTo: "" };
    let closeListener = () => {};
    const initialPage = {
      goto: async (url: string) => {
        state.navigatedTo = url;
      },
    };
    const context = {
      on: (_event: "close", listener: () => void) => {
        closeListener = listener;
      },
      pages: () => [initialPage],
      newPage: async () => {
        newPageCalls += 1;
        return initialPage;
      },
      cookies: async () => [
        cookie("LEETCODE_SESSION", "browser-session"),
        cookie("csrftoken", "browser-csrf"),
      ],
      close: async () => {
        closed = true;
        closeListener();
      },
    };
    const driver = new PlaywrightBrowserAuthDriver({
      launchContext: async () => context,
      makeTempDirectory: async () => "/tmp/exact-auth-profile",
      removeTempDirectory: async (path) => {
        state.removedPath = path;
      },
      now: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
      pollIntervalMs: 1,
      settleMs: 0,
    });
    const validated: string[] = [];

    const result = await driver.acquireCredentials({
      timeoutMs: 100,
      validate: async (credentials) => {
        validated.push(`${credentials.session}:${credentials.csrfToken}`);
        return { username: "coder" };
      },
    });

    expect(result).toEqual({
      credentials: {
        session: "browser-session",
        csrfToken: "browser-csrf",
      },
      viewer: { username: "coder" },
    });
    expect(validated).toEqual(["browser-session:browser-csrf"]);
    expect(state.navigatedTo).toBe("https://leetcode.com/accounts/login/");
    expect(newPageCalls).toBe(0);
    expect(closed).toBe(true);
    expect(state.removedPath).toBe("/tmp/exact-auth-profile");
  });

  test("creates a page when the persistent context has no initial page", async () => {
    let newPageCalls = 0;
    let navigatedTo = "";
    const context = {
      on: () => {},
      pages: () => [],
      newPage: async () => {
        newPageCalls += 1;
        return {
          goto: async (url: string) => {
            navigatedTo = url;
          },
        };
      },
      cookies: async () => [
        cookie("LEETCODE_SESSION", "fallback-session"),
        cookie("csrftoken", "fallback-csrf"),
      ],
      close: async () => {},
    };
    const driver = new PlaywrightBrowserAuthDriver({
      launchContext: async () => context,
      makeTempDirectory: async () => "/tmp/no-initial-page-profile",
      removeTempDirectory: async () => {},
      settleMs: 0,
    });

    await driver.acquireCredentials({
      timeoutMs: 100,
      validate: async () => ({ username: "coder" }),
    });

    expect(newPageCalls).toBe(1);
    expect(navigatedTo).toBe("https://leetcode.com/accounts/login/");
  });

  test("treats a user-closed browser as cancellation and still cleans up", async () => {
    let closeListener = () => {};
    let removed = false;
    const context = {
      on: (_event: "close", listener: () => void) => {
        closeListener = listener;
      },
      pages: () => [],
      newPage: async () => ({ goto: async () => {} }),
      cookies: async (): Promise<BrowserCookie[]> => {
        closeListener();
        throw new Error("closed");
      },
      close: async () => {},
    };
    const driver = new PlaywrightBrowserAuthDriver({
      launchContext: async () => context,
      makeTempDirectory: async () => "/tmp/cancelled-auth-profile",
      removeTempDirectory: async () => {
        removed = true;
      },
      pollIntervalMs: 1,
      settleMs: 0,
    });

    await expect(
      driver.acquireCredentials({
        timeoutMs: 100,
        validate: async () => ({ username: null }),
      }),
    ).rejects.toMatchObject({
      code: "AUTH_LOGIN_CANCELLED",
      exitCode: 3,
    });
    expect(removed).toBe(true);
  });

  test("times out without mistaking missing cookies for a valid login", async () => {
    let now = 0;
    let closed = false;
    const context = {
      on: () => {},
      pages: () => [],
      newPage: async () => ({ goto: async () => {} }),
      cookies: async (): Promise<BrowserCookie[]> => [],
      close: async () => {
        closed = true;
      },
    };
    const driver = new PlaywrightBrowserAuthDriver({
      launchContext: async () => context,
      makeTempDirectory: async () => "/tmp/timed-out-auth-profile",
      removeTempDirectory: async () => {},
      now: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
      pollIntervalMs: 5,
      settleMs: 0,
    });

    await expect(
      driver.acquireCredentials({
        timeoutMs: 10,
        validate: async () => {
          throw new Error("must not validate");
        },
      }),
    ).rejects.toMatchObject({
      code: "AUTH_LOGIN_CANCELLED",
      details: { reason: "timeout", timeoutMs: 10 },
    });
    expect(closed).toBe(true);
  });

  test("retries only explicit transient validation failures within the login timeout", async () => {
    let now = 0;
    let validations = 0;
    const progress: string[] = [];
    const context = {
      on: () => {},
      pages: () => [],
      newPage: async () => ({ goto: async () => {} }),
      cookies: async () => [
        cookie("LEETCODE_SESSION", "retry-session"),
        cookie("csrftoken", "retry-csrf"),
      ],
      close: async () => {},
    };
    const driver = new PlaywrightBrowserAuthDriver({
      launchContext: async () => context,
      makeTempDirectory: async () => "/tmp/retry-auth-profile",
      removeTempDirectory: async () => {},
      now: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
      pollIntervalMs: 250,
      settleMs: 0,
    });

    const result = await driver.acquireCredentials({
      timeoutMs: 3_500,
      onProgress: (message) => progress.push(message),
      validate: async () => {
        validations += 1;
        if (validations === 1) {
          throw new AppError("REMOTE_NETWORK_ERROR", "offline");
        }
        if (validations === 2) {
          throw new AppError("RATE_LIMITED", "slow down");
        }
        if (validations === 3) {
          throw new AppError("REMOTE_HTTP_ERROR", "upstream failed", {
            details: { status: 503 },
          });
        }
        return { username: "coder" };
      },
    });

    expect(result.viewer).toEqual({ username: "coder" });
    expect(validations).toBe(4);
    expect(
      progress.filter((message) => message.includes("temporarily unavailable")),
    ).toHaveLength(1);
    expect(progress.join("\n")).not.toContain("retry-session");
    expect(progress.join("\n")).not.toContain("retry-csrf");
  });

  test("stops transient validation retries at the overall login timeout", async () => {
    let now = 0;
    let validations = 0;
    const context = {
      on: () => {},
      pages: () => [],
      newPage: async () => ({ goto: async () => {} }),
      cookies: async () => [
        cookie("LEETCODE_SESSION", "timeout-session"),
        cookie("csrftoken", "timeout-csrf"),
      ],
      close: async () => {},
    };
    const driver = new PlaywrightBrowserAuthDriver({
      launchContext: async () => context,
      makeTempDirectory: async () => "/tmp/retry-timeout-profile",
      removeTempDirectory: async () => {},
      now: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
      },
      pollIntervalMs: 100,
      settleMs: 0,
    });

    await expect(
      driver.acquireCredentials({
        timeoutMs: 2_100,
        validate: async () => {
          validations += 1;
          throw new AppError("REMOTE_NETWORK_ERROR", "offline");
        },
      }),
    ).rejects.toMatchObject({
      code: "AUTH_LOGIN_CANCELLED",
      details: { reason: "timeout", timeoutMs: 2_100 },
    });
    expect(validations).toBe(3);
  });

  test("does not retry schema or non-5xx validation failures", async () => {
    for (const validationError of [
      new AppError("REMOTE_SCHEMA_ERROR", "bad payload"),
      new AppError("REMOTE_HTTP_ERROR", "bad request", {
        details: { status: 400 },
      }),
    ]) {
      let validations = 0;
      const context = {
        on: () => {},
        pages: () => [],
        newPage: async () => ({ goto: async () => {} }),
        cookies: async () => [
          cookie("LEETCODE_SESSION", "invalid-session"),
          cookie("csrftoken", "invalid-csrf"),
        ],
        close: async () => {},
      };
      const driver = new PlaywrightBrowserAuthDriver({
        launchContext: async () => context,
        makeTempDirectory: async () => "/tmp/non-retry-auth-profile",
        removeTempDirectory: async () => {},
        pollIntervalMs: 1,
        settleMs: 0,
      });

      await expect(
        driver.acquireCredentials({
          timeoutMs: 100,
          validate: async () => {
            validations += 1;
            throw validationError;
          },
        }),
      ).rejects.toBe(validationError);
      expect(validations).toBe(1);
    }
  });

  test("bounds browser close, retries profile removal, and reports sanitized warnings", async () => {
    let removalAttempts = 0;
    const progress: string[] = [];
    const context = {
      on: () => {},
      pages: () => [],
      newPage: async () => ({ goto: async () => {} }),
      cookies: async () => [
        cookie("LEETCODE_SESSION", "cleanup-session-secret"),
        cookie("csrftoken", "cleanup-csrf-secret"),
      ],
      close: () => new Promise<void>(() => {}),
    };
    const driver = new PlaywrightBrowserAuthDriver({
      launchContext: async () => context,
      makeTempDirectory: async () => "/tmp/private-cleanup-profile",
      removeTempDirectory: async () => {
        removalAttempts += 1;
        throw new Error("failed to remove /tmp/private-cleanup-profile");
      },
      contextCloseTimeoutMs: 5,
      profileRemoveAttempts: 3,
      profileRemoveRetryDelayMs: 0,
      settleMs: 0,
    });

    const result = await driver.acquireCredentials({
      timeoutMs: 100,
      onProgress: (message) => progress.push(message),
      validate: async () => ({ username: "coder" }),
    });

    expect(result.viewer).toEqual({ username: "coder" });
    expect(removalAttempts).toBe(3);
    expect(progress).toContain(
      "Warning: the browser did not close cleanly; temporary login data cleanup may be incomplete.",
    );
    expect(progress).toContain(
      "Warning: the temporary browser profile could not be removed after multiple attempts; login data may remain in the system temporary directory.",
    );
    const output = progress.join("\n");
    expect(output).not.toContain("cleanup-session-secret");
    expect(output).not.toContain("cleanup-csrf-secret");
    expect(output).not.toContain("/tmp/private-cleanup-profile");
  });
});
