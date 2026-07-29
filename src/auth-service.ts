import type {
  AuthStatus,
  LeetCodeCredentials,
  LeetCodeViewer,
  ResolvedCredentials,
} from "./contracts.ts";
import type {
  BrowserAuthAcquireOptions,
  BrowserAuthDriver,
} from "./browser-auth.ts";
import type { CredentialStore } from "./credential-store.ts";
import { AppError } from "./errors.ts";

interface SessionValidator {
  validateSession(): Promise<LeetCodeViewer>;
}

export interface AuthServiceOptions {
  credentialStore: CredentialStore;
  createValidator: (credentials: LeetCodeCredentials) => SessionValidator;
  createBrowserAuthDriver: () => BrowserAuthDriver;
}

export interface AuthenticatedSession {
  resolved: ResolvedCredentials;
  viewer: LeetCodeViewer;
}

export interface LoginOptions {
  force?: boolean;
  timeoutMs?: number;
  onProgress?: (message: string) => void;
}

export interface LoginResult extends AuthStatus {
  changed: boolean;
}

function environmentOverrideError(): AppError {
  return new AppError(
    "INVALID_USAGE",
    "Environment credentials are read-only. Unset LEETCODE_SESSION and LEETCODE_CSRF_TOKEN before browser login.",
    {
      details: {
        source: "environment",
        hint: "Unset LEETCODE_SESSION and LEETCODE_CSRF_TOKEN first.",
      },
    },
  );
}

export class AuthService {
  private readonly credentialStore: CredentialStore;
  private readonly createValidator: (
    credentials: LeetCodeCredentials,
  ) => SessionValidator;
  private readonly createBrowserAuthDriver: () => BrowserAuthDriver;

  constructor(options: AuthServiceOptions) {
    this.credentialStore = options.credentialStore;
    this.createValidator = options.createValidator;
    this.createBrowserAuthDriver = options.createBrowserAuthDriver;
  }

  async loadOptional(): Promise<ResolvedCredentials | null> {
    return this.credentialStore.load();
  }

  async authenticated(): Promise<AuthenticatedSession> {
    const resolved = await this.credentialStore.load();
    if (resolved === null) {
      throw new AppError(
        "AUTH_REQUIRED",
        "Remote judging requires an authenticated LeetCode session.",
      );
    }
    const viewer = await this.createValidator(
      resolved.credentials,
    ).validateSession();
    return { resolved, viewer };
  }

  async status(): Promise<AuthStatus> {
    const resolved = await this.credentialStore.load();
    if (resolved === null) {
      return {
        state: "missing",
        source: null,
        writable: true,
        username: null,
      };
    }
    try {
      const viewer = await this.createValidator(
        resolved.credentials,
      ).validateSession();
      return {
        state: "authenticated",
        source: resolved.source,
        writable: resolved.writable,
        username: viewer.username,
      };
    } catch (error) {
      if (error instanceof AppError && error.code === "AUTH_EXPIRED") {
        return {
          state: "expired",
          source: resolved.source,
          writable: resolved.writable,
          username: null,
        };
      }
      throw error;
    }
  }

  async login(options: LoginOptions = {}): Promise<LoginResult> {
    const force = options.force === true;
    if (this.credentialStore.hasEnvironmentOverride()) {
      if (!force) {
        try {
          const status = await this.status();
          if (status.state === "authenticated") {
            return { ...status, changed: false };
          }
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "AUTH_REQUIRED") {
            throw error;
          }
        }
      }
      throw environmentOverrideError();
    }

    if (!force) {
      const status = await this.status();
      if (status.state === "authenticated") {
        return { ...status, changed: false };
      }
    }

    const driver = this.createBrowserAuthDriver();
    const acquireOptions: BrowserAuthAcquireOptions = {
      validate: (credentials: LeetCodeCredentials) =>
        this.createValidator(credentials).validateSession(),
      ...(options.onProgress === undefined
        ? {}
        : { onProgress: options.onProgress }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    };
    const result = await driver.acquireCredentials(acquireOptions);
    await this.credentialStore.save(
      result.credentials,
      result.viewer.username,
    );
    return {
      state: "authenticated",
      source: "keychain",
      writable: true,
      username: result.viewer.username,
      changed: true,
    };
  }

  async logout(): Promise<boolean> {
    return this.credentialStore.clear();
  }
}
