import { describe, expect, test } from "bun:test";
import { AuthService } from "../src/auth-service.ts";
import type {
  BrowserAuthAcquireOptions,
  BrowserAuthDriver,
} from "../src/browser-auth.ts";
import type {
  LeetCodeCredentials,
  LeetCodeViewer,
  ResolvedCredentials,
} from "../src/contracts.ts";
import type { CredentialStore } from "../src/credential-store.ts";
import { AppError } from "../src/errors.ts";

class MemoryCredentialStore implements CredentialStore {
  resolved: ResolvedCredentials | null = null;
  environmentOverride = false;
  saved: Array<{
    credentials: LeetCodeCredentials;
    username: string | null;
  }> = [];
  clearResults: boolean[] = [];
  clears = 0;

  async load(): Promise<ResolvedCredentials | null> {
    return this.resolved;
  }

  async save(
    credentials: LeetCodeCredentials,
    username: string | null,
  ): Promise<void> {
    this.saved.push({ credentials, username });
    this.resolved = {
      credentials,
      source: "keychain",
      writable: true,
    };
  }

  async clear(): Promise<boolean> {
    this.clears += 1;
    return this.clearResults.shift() ?? false;
  }

  hasEnvironmentOverride(): boolean {
    return this.environmentOverride;
  }
}

interface ServiceFixtureOptions {
  store?: MemoryCredentialStore;
  validate?: (
    credentials: LeetCodeCredentials,
  ) => Promise<LeetCodeViewer>;
  createDriver?: () => BrowserAuthDriver;
}

function serviceFixture(options: ServiceFixtureOptions = {}): {
  service: AuthService;
  store: MemoryCredentialStore;
} {
  const store = options.store ?? new MemoryCredentialStore();
  const validate =
    options.validate ??
    (async (): Promise<LeetCodeViewer> => ({ username: "coder" }));
  const createDriver =
    options.createDriver ??
    (() => {
      throw new Error("browser driver must not be created");
    });
  return {
    service: new AuthService({
      credentialStore: store,
      createValidator: (credentials) => ({
        validateSession: () => validate(credentials),
      }),
      createBrowserAuthDriver: createDriver,
    }),
    store,
  };
}

describe("AuthService", () => {
  test("reports missing credentials and rejects authenticated access", async () => {
    const { service } = serviceFixture();

    await expect(service.status()).resolves.toEqual({
      state: "missing",
      source: null,
      writable: true,
      username: null,
    });
    await expect(service.authenticated()).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
      exitCode: 3,
    });
  });

  test("reports and returns an authenticated stored session", async () => {
    const store = new MemoryCredentialStore();
    const credentials = { session: "stored-session", csrfToken: "stored-csrf" };
    store.resolved = {
      credentials,
      source: "keychain",
      writable: true,
    };
    const validated: LeetCodeCredentials[] = [];
    const { service } = serviceFixture({
      store,
      validate: async (candidate) => {
        validated.push(candidate);
        return { username: "coder" };
      },
    });

    await expect(service.status()).resolves.toEqual({
      state: "authenticated",
      source: "keychain",
      writable: true,
      username: "coder",
    });
    await expect(service.authenticated()).resolves.toEqual({
      resolved: store.resolved,
      viewer: { username: "coder" },
    });
    expect(validated).toEqual([credentials, credentials]);
  });

  test("maps only rejected sessions to expired", async () => {
    const store = new MemoryCredentialStore();
    store.resolved = {
      credentials: { session: "expired-session", csrfToken: "expired-csrf" },
      source: "keychain",
      writable: true,
    };
    const { service } = serviceFixture({
      store,
      validate: async () => {
        throw new AppError("AUTH_EXPIRED", "expired");
      },
    });

    await expect(service.status()).resolves.toEqual({
      state: "expired",
      source: "keychain",
      writable: true,
      username: null,
    });
  });

  test("keeps network failures distinct from expiry", async () => {
    const store = new MemoryCredentialStore();
    store.resolved = {
      credentials: { session: "stored-session", csrfToken: "stored-csrf" },
      source: "keychain",
      writable: true,
    };
    const networkError = new AppError("REMOTE_NETWORK_ERROR", "offline");
    const { service } = serviceFixture({
      store,
      validate: async () => {
        throw networkError;
      },
    });

    await expect(service.status()).rejects.toBe(networkError);
    expect(store.resolved).not.toBeNull();
  });

  test("validates browser credentials before saving them", async () => {
    const store = new MemoryCredentialStore();
    const credentials = {
      session: "browser-session",
      csrfToken: "browser-csrf",
    };
    const order: string[] = [];
    let acquireOptions: BrowserAuthAcquireOptions | undefined;
    const { service } = serviceFixture({
      store,
      validate: async (candidate) => {
        order.push("validate");
        expect(candidate).toEqual(credentials);
        return { username: "new-user" };
      },
      createDriver: () => ({
        acquireCredentials: async (options) => {
          order.push("browser");
          acquireOptions = options;
          const viewer = await options.validate(credentials);
          return { credentials, viewer };
        },
      }),
    });
    const originalSave = store.save.bind(store);
    store.save = async (candidate, username) => {
      order.push("save");
      await originalSave(candidate, username);
    };

    await expect(service.login()).resolves.toEqual({
      state: "authenticated",
      source: "keychain",
      writable: true,
      username: "new-user",
      changed: true,
    });
    expect(order).toEqual(["browser", "validate", "save"]);
    expect(store.saved).toEqual([{ credentials, username: "new-user" }]);
    expect(Object.hasOwn(acquireOptions ?? {}, "onProgress")).toBe(false);
    expect(Object.hasOwn(acquireOptions ?? {}, "timeoutMs")).toBe(false);
  });

  test("does not open a browser when the stored session is already valid", async () => {
    const store = new MemoryCredentialStore();
    store.resolved = {
      credentials: { session: "stored-session", csrfToken: "stored-csrf" },
      source: "keychain",
      writable: true,
    };
    let browserCreated = false;
    const { service } = serviceFixture({
      store,
      createDriver: () => {
        browserCreated = true;
        throw new Error("browser must not be created");
      },
    });

    await expect(service.login()).resolves.toMatchObject({
      state: "authenticated",
      username: "coder",
      changed: false,
    });
    expect(browserCreated).toBe(false);
    expect(store.saved).toHaveLength(0);
  });

  test("does not replace an expired environment override", async () => {
    const store = new MemoryCredentialStore();
    store.environmentOverride = true;
    store.resolved = {
      credentials: { session: "env-session", csrfToken: "env-csrf" },
      source: "environment",
      writable: false,
    };
    let browserCreated = false;
    const { service } = serviceFixture({
      store,
      validate: async () => {
        throw new AppError("AUTH_EXPIRED", "expired");
      },
      createDriver: () => {
        browserCreated = true;
        throw new Error("browser must not be created");
      },
    });

    await expect(service.login()).rejects.toMatchObject({
      code: "INVALID_USAGE",
      details: {
        source: "environment",
        hint: expect.stringContaining("Unset LEETCODE_SESSION"),
      },
    });
    expect(browserCreated).toBe(false);
    expect(store.saved).toHaveLength(0);
  });

  test("delegates logout to the credential store", async () => {
    const store = new MemoryCredentialStore();
    store.clearResults.push(true, false);
    const { service } = serviceFixture({ store });

    await expect(service.logout()).resolves.toBe(true);
    await expect(service.logout()).resolves.toBe(false);
    expect(store.clears).toBe(2);
  });
});
