import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  TomlCredentialConfigFile,
  defaultCredentialConfigPath,
  type CredentialConfigFile,
  type StoredCredentialRecord,
} from "../src/credential-config.ts";
import { LeetCodeCredentialStore } from "../src/credential-store.ts";

class FakeConfigFile implements CredentialConfigFile {
  value: unknown | null = null;
  reads = 0;
  writes: StoredCredentialRecord[] = [];
  clears = 0;

  async read(): Promise<unknown | null> {
    this.reads += 1;
    return this.value;
  }

  async write(record: StoredCredentialRecord): Promise<void> {
    this.writes.push(record);
    this.value = record;
  }

  async clear(): Promise<boolean> {
    this.clears += 1;
    const existed = this.value !== null;
    this.value = null;
    return existed;
  }
}

describe("TomlCredentialConfigFile", () => {
  test("uses one portable user-home path on Unix and Windows", () => {
    expect(
      defaultCredentialConfigPath({
        platform: "darwin",
        homeDirectory: "/Users/coder",
      }),
    ).toBe("/Users/coder/.leetcode-cli/config.toml");
    expect(
      defaultCredentialConfigPath({
        platform: "win32",
        homeDirectory: "C:\\Users\\coder",
      }),
    ).toBe("C:\\Users\\coder\\.leetcode-cli\\config.toml");
  });

  test("round-trips TOML atomically and clears it idempotently", async () => {
    const root = await mkdtemp(join(tmpdir(), "leetcode-cli-config-test-"));
    const path = join(root, "nested", "config.toml");
    const file = new TomlCredentialConfigFile({ path });
    const record: StoredCredentialRecord = {
      version: 1,
      origin: "https://leetcode.com",
      session: "stored-session",
      csrfToken: "stored-csrf",
      username: "coder",
      storedAt: "2026-07-29T00:00:00.000Z",
    };

    try {
      await expect(file.read()).resolves.toBeNull();
      await file.write(record);

      await expect(file.read()).resolves.toEqual(record);
      const source = await readFile(path, "utf8");
      expect(source).toContain("[auth]");
      expect(source).toContain('session = "stored-session"');
      expect(source).toContain('csrf_token = "stored-csrf"');
      expect(source.trimStart().startsWith("{")).toBe(false);

      if (process.platform !== "win32") {
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        expect((await stat(join(root, "nested"))).mode & 0o777).toBe(0o700);
      }

      await expect(file.clear()).resolves.toBe(true);
      await expect(file.clear()).resolves.toBe(false);
      await expect(file.read()).resolves.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects malformed TOML without exposing it through AppError JSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "leetcode-cli-config-test-"));
    const path = join(root, "config.toml");
    const secret = "secret-that-must-not-leak";
    await writeFile(path, `[auth]\nsession = "${secret}\n`, "utf8");
    const store = new LeetCodeCredentialStore({
      env: {},
      configFile: new TomlCredentialConfigFile({ path }),
    });

    try {
      let caught: unknown;
      try {
        await store.load();
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: "AUTH_STORE_ERROR",
        details: { source: "config" },
      });
      expect(JSON.stringify(caught)).not.toContain(secret);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("updates only the auth table and preserves other config values", async () => {
    const root = await mkdtemp(join(tmpdir(), "leetcode-cli-config-test-"));
    const path = join(root, "config.toml");
    await writeFile(path, '[ui]\ntheme = "quiet"\n', "utf8");
    const file = new TomlCredentialConfigFile({ path });

    try {
      await file.write({
        version: 1,
        origin: "https://leetcode.com",
        session: "stored-session",
        csrfToken: "stored-csrf",
        username: null,
        storedAt: "2026-07-29T00:00:00.000Z",
      });
      expect(await readFile(path, "utf8")).toContain('theme = "quiet"');

      await expect(file.clear()).resolves.toBe(true);
      const remaining = await readFile(path, "utf8");
      expect(remaining).toContain("[ui]");
      expect(remaining).not.toContain("[auth]");
      await expect(file.clear()).resolves.toBe(false);
      await expect(file.read()).resolves.toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a new login can replace a damaged config file", async () => {
    const root = await mkdtemp(join(tmpdir(), "leetcode-cli-config-test-"));
    const path = join(root, "config.toml");
    await mkdir(root, { recursive: true });
    await writeFile(path, "not = [valid", "utf8");
    const store = new LeetCodeCredentialStore({
      env: {},
      configFile: new TomlCredentialConfigFile({ path }),
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });

    try {
      await store.save({ session: "new-session", csrfToken: "new-csrf" }, null);
      await expect(store.load()).resolves.toEqual({
        credentials: { session: "new-session", csrfToken: "new-csrf" },
        source: "config",
        writable: true,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("LeetCodeCredentialStore", () => {
  test("uses a complete environment pair without reading the config file", async () => {
    const configFile = new FakeConfigFile();
    configFile.value = "must-not-be-read";
    const store = new LeetCodeCredentialStore({
      env: {
        LEETCODE_SESSION: "env-session",
        LEETCODE_CSRF_TOKEN: "env-csrf",
      },
      configFile,
    });

    await expect(store.load()).resolves.toEqual({
      credentials: { session: "env-session", csrfToken: "env-csrf" },
      source: "environment",
      writable: false,
    });
    expect(configFile.reads).toBe(0);
  });

  test("rejects a partial environment pair without falling back", async () => {
    const configFile = new FakeConfigFile();
    const store = new LeetCodeCredentialStore({
      env: { LEETCODE_SESSION: "only-session" },
      configFile,
    });

    await expect(store.load()).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      exitCode: 3,
    });
    expect(configFile.reads).toBe(0);
  });

  test("treats explicitly empty environment values as a malformed override", async () => {
    const configFile = new FakeConfigFile();
    configFile.value = {
      version: 1,
      origin: "https://leetcode.com",
      session: "stored-session",
      csrfToken: "stored-csrf",
      username: "coder",
      storedAt: "2026-07-29T00:00:00.000Z",
    };
    const store = new LeetCodeCredentialStore({
      env: {
        LEETCODE_SESSION: "",
        LEETCODE_CSRF_TOKEN: "",
      },
      configFile,
    });

    expect(store.hasEnvironmentOverride()).toBe(true);
    await expect(store.load()).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      exitCode: 3,
      details: { source: "environment" },
    });
    expect(configFile.reads).toBe(0);
  });

  test("does not fall back when only an empty environment variable exists", async () => {
    const configFile = new FakeConfigFile();
    configFile.value = "must-not-be-read";
    const store = new LeetCodeCredentialStore({
      env: { LEETCODE_CSRF_TOKEN: "" },
      configFile,
    });

    expect(store.hasEnvironmentOverride()).toBe(true);
    await expect(store.load()).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      exitCode: 3,
      details: { source: "environment" },
    });
    expect(configFile.reads).toBe(0);
  });

  test("round-trips one versioned config record", async () => {
    const configFile = new FakeConfigFile();
    const store = new LeetCodeCredentialStore({
      env: {},
      configFile,
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });

    await store.save(
      { session: "stored-session", csrfToken: "stored-csrf" },
      "coder",
    );

    expect(configFile.writes).toEqual([
      {
        version: 1,
        origin: "https://leetcode.com",
        session: "stored-session",
        csrfToken: "stored-csrf",
        username: "coder",
        storedAt: "2026-07-29T00:00:00.000Z",
      },
    ]);
    await expect(store.load()).resolves.toEqual({
      credentials: {
        session: "stored-session",
        csrfToken: "stored-csrf",
      },
      source: "config",
      writable: true,
    });
  });

  test("fails closed on a damaged record without exposing it", async () => {
    const configFile = new FakeConfigFile();
    const secretValue = "secret-that-must-not-leak";
    configFile.value = { version: 999, session: secretValue };
    const store = new LeetCodeCredentialStore({ env: {}, configFile });

    let caught: unknown;
    try {
      await store.load();
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ code: "AUTH_STORE_ERROR", exitCode: 3 });
    expect(caught).toMatchObject({
      message: expect.stringContaining("lc auth login --force"),
      details: {
        source: "config",
        reason: "schema_validation_failed",
        hint: expect.stringContaining("lc auth login --force"),
      },
    });
    expect(JSON.stringify(caught)).not.toContain(secretValue);
  });

  test("does not mutate the config while environment credentials override it", async () => {
    const configFile = new FakeConfigFile();
    const store = new LeetCodeCredentialStore({
      env: {
        LEETCODE_SESSION: "env-session",
        LEETCODE_CSRF_TOKEN: "env-csrf",
      },
      configFile,
    });

    await expect(
      store.save({ session: "new-session", csrfToken: "new-csrf" }, null),
    ).rejects.toMatchObject({ code: "INVALID_USAGE" });
    await expect(store.clear()).rejects.toMatchObject({ code: "INVALID_USAGE" });
    expect(configFile.writes).toHaveLength(0);
    expect(configFile.clears).toBe(0);
  });

  test("clear is idempotent", async () => {
    const configFile = new FakeConfigFile();
    const store = new LeetCodeCredentialStore({ env: {}, configFile });

    await expect(store.clear()).resolves.toBe(false);
    await store.save({ session: "session", csrfToken: "csrf" }, null);
    await expect(store.clear()).resolves.toBe(true);
    await expect(store.clear()).resolves.toBe(false);
  });
});
