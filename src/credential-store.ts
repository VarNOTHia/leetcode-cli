import { z } from "zod";
import type {
  LeetCodeCredentials,
  ResolvedCredentials,
} from "./contracts.ts";
import {
  TomlCredentialConfigFile,
  type CredentialConfigFile,
  type StoredCredentialRecord,
} from "./credential-config.ts";
import { AppError } from "./errors.ts";

const credentialSchema = z.object({
  session: z.string().min(1).refine((value) => !/[\r\n;]/.test(value)),
  csrfToken: z.string().min(1).refine((value) => !/[\r\n;]/.test(value)),
});

const storedCredentialSchema = z.object({
  version: z.literal(1),
  origin: z.literal("https://leetcode.com"),
  session: credentialSchema.shape.session,
  csrfToken: credentialSchema.shape.csrfToken,
  username: z.string().nullable(),
  storedAt: z.string(),
});

export interface CredentialStore {
  load(): Promise<ResolvedCredentials | null>;
  save(credentials: LeetCodeCredentials, username: string | null): Promise<void>;
  clear(): Promise<boolean>;
  hasEnvironmentOverride(): boolean;
}

export interface LeetCodeCredentialStoreOptions {
  env: Record<string, string | undefined>;
  configFile?: CredentialConfigFile | null;
  now?: () => Date;
}

export class LeetCodeCredentialStore implements CredentialStore {
  private readonly env: Record<string, string | undefined>;
  private readonly configFile: CredentialConfigFile | null;
  private readonly now: () => Date;

  constructor(options: LeetCodeCredentialStoreOptions) {
    this.env = options.env;
    this.configFile =
      options.configFile === undefined
        ? new TomlCredentialConfigFile()
        : options.configFile;
    this.now = options.now ?? (() => new Date());
  }

  hasEnvironmentOverride(): boolean {
    return (
      this.hasEnvironmentVariable("LEETCODE_SESSION") ||
      this.hasEnvironmentVariable("LEETCODE_CSRF_TOKEN")
    );
  }

  async load(): Promise<ResolvedCredentials | null> {
    const session = this.env.LEETCODE_SESSION;
    const csrfToken = this.env.LEETCODE_CSRF_TOKEN;
    const hasSession = this.hasEnvironmentVariable("LEETCODE_SESSION");
    const hasCsrfToken = this.hasEnvironmentVariable(
      "LEETCODE_CSRF_TOKEN",
    );

    if (hasSession || hasCsrfToken) {
      if (!hasSession || !hasCsrfToken) {
        throw new AppError(
          "AUTH_REQUIRED",
          "Both LEETCODE_SESSION and LEETCODE_CSRF_TOKEN must be configured together.",
          { details: { source: "environment" } },
        );
      }
      const parsed = credentialSchema.safeParse({ session, csrfToken });
      if (!parsed.success) {
        throw new AppError(
          "AUTH_REQUIRED",
          "LeetCode credentials from the environment are malformed.",
          { details: { source: "environment" } },
        );
      }
      return {
        credentials: parsed.data,
        source: "environment",
        writable: false,
      };
    }

    if (this.configFile === null) {
      return null;
    }

    let decoded: unknown | null;
    try {
      decoded = await this.configFile.read();
    } catch (error) {
      throw new AppError(
        "AUTH_STORE_ERROR",
        "Could not read LeetCode credentials from the user config file.",
        {
          cause: error,
          details: {
            source: "config",
            hint:
              "Run 'lc auth login --force' to replace the user config file, or repair/remove it manually.",
          },
        },
      );
    }
    if (decoded === null) {
      return null;
    }

    const parsed = storedCredentialSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new AppError(
        "AUTH_STORE_ERROR",
        "Stored LeetCode credentials are invalid; run 'lc auth login --force' to replace them.",
        {
          details: {
            source: "config",
            reason: "schema_validation_failed",
            hint: "Run 'lc auth login --force' to replace the damaged credentials.",
          },
        },
      );
    }
    return {
      credentials: {
        session: parsed.data.session,
        csrfToken: parsed.data.csrfToken,
      },
      source: "config",
      writable: true,
    };
  }

  async save(
    credentials: LeetCodeCredentials,
    username: string | null,
  ): Promise<void> {
    this.assertEnvironmentDoesNotOverride("save");
    if (this.configFile === null) {
      throw new AppError(
        "AUTH_STORE_ERROR",
        "The user config file is unavailable.",
      );
    }
    const parsed = credentialSchema.safeParse(credentials);
    if (!parsed.success) {
      throw new AppError(
        "AUTH_STORE_ERROR",
        "Refusing to store malformed LeetCode credentials.",
      );
    }
    const record: StoredCredentialRecord = {
      version: 1,
      origin: "https://leetcode.com",
      session: parsed.data.session,
      csrfToken: parsed.data.csrfToken,
      username,
      storedAt: this.now().toISOString(),
    };
    try {
      await this.configFile.write(record);
    } catch (error) {
      throw new AppError(
        "AUTH_STORE_ERROR",
        "Could not save LeetCode credentials to the user config file.",
        { cause: error },
      );
    }
  }

  async clear(): Promise<boolean> {
    this.assertEnvironmentDoesNotOverride("clear");
    if (this.configFile === null) {
      throw new AppError(
        "AUTH_STORE_ERROR",
        "The user config file is unavailable.",
      );
    }
    try {
      return await this.configFile.clear();
    } catch (error) {
      throw new AppError(
        "AUTH_STORE_ERROR",
        "Could not clear LeetCode credentials from the user config file.",
        { cause: error },
      );
    }
  }

  private assertEnvironmentDoesNotOverride(operation: "save" | "clear"): void {
    if (!this.hasEnvironmentOverride()) {
      return;
    }
    const verb = operation === "save" ? "log in with the browser" : "log out";
    throw new AppError(
      "INVALID_USAGE",
      `Environment credentials are read-only. Unset LEETCODE_SESSION and LEETCODE_CSRF_TOKEN before trying to ${verb}.`,
      {
        details: {
          source: "environment",
          hint: "Unset LEETCODE_SESSION and LEETCODE_CSRF_TOKEN first.",
        },
      },
    );
  }

  private hasEnvironmentVariable(
    name: "LEETCODE_SESSION" | "LEETCODE_CSRF_TOKEN",
  ): boolean {
    return Object.prototype.hasOwnProperty.call(this.env, name);
  }
}
