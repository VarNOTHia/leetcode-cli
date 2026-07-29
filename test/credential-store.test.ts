import { describe, expect, test } from "bun:test";
import {
  LeetCodeCredentialStore,
  type SecretBackend,
} from "../src/credential-store.ts";

class FakeSecrets implements SecretBackend {
  value: string | null = null;
  gets = 0;
  sets: Array<{ service: string; name: string; value: string }> = [];
  deletes = 0;

  async get(): Promise<string | null> {
    this.gets += 1;
    return this.value;
  }

  async set(options: {
    service: string;
    name: string;
    value: string;
  }): Promise<void> {
    this.sets.push(options);
    this.value = options.value;
  }

  async delete(): Promise<boolean> {
    this.deletes += 1;
    const existed = this.value !== null;
    this.value = null;
    return existed;
  }
}

describe("LeetCodeCredentialStore", () => {
  test("uses a complete environment pair without reading Keychain", async () => {
    const secrets = new FakeSecrets();
    secrets.value = "must-not-be-read";
    const store = new LeetCodeCredentialStore({
      env: {
        LEETCODE_SESSION: "env-session",
        LEETCODE_CSRF_TOKEN: "env-csrf",
      },
      secrets,
    });

    await expect(store.load()).resolves.toEqual({
      credentials: { session: "env-session", csrfToken: "env-csrf" },
      source: "environment",
      writable: false,
    });
    expect(secrets.gets).toBe(0);
  });

  test("rejects a partial environment pair without falling back", async () => {
    const secrets = new FakeSecrets();
    const store = new LeetCodeCredentialStore({
      env: { LEETCODE_SESSION: "only-session" },
      secrets,
    });

    await expect(store.load()).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      exitCode: 3,
    });
    expect(secrets.gets).toBe(0);
  });

  test("treats explicitly empty environment values as a malformed override", async () => {
    const secrets = new FakeSecrets();
    secrets.value = JSON.stringify({
      version: 1,
      origin: "https://leetcode.com",
      session: "stored-session",
      csrfToken: "stored-csrf",
      username: "coder",
      storedAt: "2026-07-29T00:00:00.000Z",
    });
    const store = new LeetCodeCredentialStore({
      env: {
        LEETCODE_SESSION: "",
        LEETCODE_CSRF_TOKEN: "",
      },
      secrets,
    });

    expect(store.hasEnvironmentOverride()).toBe(true);
    await expect(store.load()).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      exitCode: 3,
      details: { source: "environment" },
    });
    expect(secrets.gets).toBe(0);
  });

  test("does not fall back when only an empty environment variable exists", async () => {
    const secrets = new FakeSecrets();
    secrets.value = "must-not-be-read";
    const store = new LeetCodeCredentialStore({
      env: { LEETCODE_CSRF_TOKEN: "" },
      secrets,
    });

    expect(store.hasEnvironmentOverride()).toBe(true);
    await expect(store.load()).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      exitCode: 3,
      details: { source: "environment" },
    });
    expect(secrets.gets).toBe(0);
  });

  test("round-trips one atomic versioned Keychain record", async () => {
    const secrets = new FakeSecrets();
    const store = new LeetCodeCredentialStore({
      env: {},
      secrets,
      now: () => new Date("2026-07-29T00:00:00.000Z"),
    });

    await store.save(
      { session: "stored-session", csrfToken: "stored-csrf" },
      "coder",
    );

    expect(secrets.sets).toHaveLength(1);
    expect(JSON.parse(secrets.sets[0]?.value ?? "{}")).toEqual({
      version: 1,
      origin: "https://leetcode.com",
      session: "stored-session",
      csrfToken: "stored-csrf",
      username: "coder",
      storedAt: "2026-07-29T00:00:00.000Z",
    });
    await expect(store.load()).resolves.toEqual({
      credentials: {
        session: "stored-session",
        csrfToken: "stored-csrf",
      },
      source: "keychain",
      writable: true,
    });
  });

  test("fails closed on a damaged record without exposing it", async () => {
    const secrets = new FakeSecrets();
    const secretValue = "secret-that-must-not-leak";
    secrets.value = JSON.stringify({ version: 999, session: secretValue });
    const store = new LeetCodeCredentialStore({ env: {}, secrets });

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
        source: "keychain",
        reason: "schema_validation_failed",
        hint: expect.stringContaining("lc auth login --force"),
      },
    });
    expect(JSON.stringify(caught)).not.toContain(secretValue);
  });

  test("gives a force-login recovery hint for invalid Keychain JSON", async () => {
    const secrets = new FakeSecrets();
    secrets.value = "not-json";
    const store = new LeetCodeCredentialStore({ env: {}, secrets });

    await expect(store.load()).rejects.toMatchObject({
      code: "AUTH_STORE_ERROR",
      message: expect.stringContaining("lc auth login --force"),
      details: {
        source: "keychain",
        reason: "invalid_json",
        hint: expect.stringContaining("lc auth login --force"),
      },
    });
  });

  test("does not mutate Keychain while environment credentials override it", async () => {
    const secrets = new FakeSecrets();
    const store = new LeetCodeCredentialStore({
      env: {
        LEETCODE_SESSION: "env-session",
        LEETCODE_CSRF_TOKEN: "env-csrf",
      },
      secrets,
    });

    await expect(
      store.save({ session: "new-session", csrfToken: "new-csrf" }, null),
    ).rejects.toMatchObject({ code: "INVALID_USAGE" });
    await expect(store.clear()).rejects.toMatchObject({ code: "INVALID_USAGE" });
    expect(secrets.sets).toHaveLength(0);
    expect(secrets.deletes).toBe(0);
  });

  test("clear is idempotent", async () => {
    const secrets = new FakeSecrets();
    const store = new LeetCodeCredentialStore({ env: {}, secrets });

    await expect(store.clear()).resolves.toBe(false);
    await store.save({ session: "session", csrfToken: "csrf" }, null);
    await expect(store.clear()).resolves.toBe(true);
    await expect(store.clear()).resolves.toBe(false);
  });
});
