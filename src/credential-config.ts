import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  join,
  posix,
  win32,
} from "node:path";
import { parse, stringify } from "smol-toml";

export interface StoredCredentialRecord {
  version: 1;
  origin: "https://leetcode.com";
  session: string;
  csrfToken: string;
  username: string | null;
  storedAt: string;
}

export interface CredentialConfigFile {
  read(): Promise<unknown | null>;
  write(record: StoredCredentialRecord): Promise<void>;
  clear(): Promise<boolean>;
}

export interface DefaultCredentialConfigPathOptions {
  path?: string;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
}

export function defaultCredentialConfigPath(
  options: DefaultCredentialConfigPathOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? win32 : posix;
  if (options.path !== undefined) {
    return pathApi.isAbsolute(options.path)
      ? options.path
      : pathApi.resolve(options.path);
  }
  const home = options.homeDirectory ?? homedir();
  return pathApi.join(home, ".leetcode-cli", "config.toml");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return (
    isRecord(error) &&
    typeof error.code === "string" &&
    error.code === "ENOENT"
  );
}

async function securePermissions(path: string, mode: number): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  await chmod(path, mode);
}

function decodeAuthTable(document: unknown): unknown | null {
  if (!isRecord(document) || !("auth" in document)) {
    return null;
  }
  const auth = document.auth;
  if (!isRecord(auth)) {
    return auth;
  }
  return {
    version: auth.version,
    origin: auth.origin,
    session: auth.session,
    csrfToken: auth.csrf_token,
    username: "username" in auth ? auth.username : null,
    storedAt: auth.stored_at,
  };
}

function encodeAuthTable(
  record: StoredCredentialRecord,
): Record<string, unknown> {
  const auth: Record<string, unknown> = {
    version: record.version,
    origin: record.origin,
    session: record.session,
    csrf_token: record.csrfToken,
    stored_at: record.storedAt,
  };
  if (record.username !== null) {
    auth.username = record.username;
  }
  return auth;
}

function parseDocument(source: string): Record<string, unknown> {
  const document: unknown = parse(source);
  if (!isRecord(document)) {
    throw new TypeError("The credential config root must be a TOML table.");
  }
  return document;
}

function encodeDocument(document: Record<string, unknown>): string {
  return `${stringify(document)}\n`;
}

export class TomlCredentialConfigFile implements CredentialConfigFile {
  readonly path: string;

  constructor(options: DefaultCredentialConfigPathOptions = {}) {
    this.path = defaultCredentialConfigPath(options);
  }

  async read(): Promise<unknown | null> {
    const source = await this.readSource();
    return source === null ? null : decodeAuthTable(parseDocument(source));
  }

  async write(record: StoredCredentialRecord): Promise<void> {
    let document: Record<string, unknown> = {};
    const existingSource = await this.readSource();
    if (existingSource !== null) {
      try {
        document = parseDocument(existingSource);
      } catch {
        // A force-login must be able to recover a malformed config. The CLI
        // writes a fresh valid document because malformed TOML cannot be
        // merged safely.
      }
    }
    document.auth = encodeAuthTable(record);
    await this.writeDocument(document);
  }

  async clear(): Promise<boolean> {
    const source = await this.readSource();
    if (source === null) {
      return false;
    }

    let document: Record<string, unknown>;
    try {
      document = parseDocument(source);
    } catch {
      await unlink(this.path);
      return true;
    }
    if (!("auth" in document)) {
      return false;
    }
    delete document.auth;
    if (Object.keys(document).length === 0) {
      await unlink(this.path);
    } else {
      await this.writeDocument(document);
    }
    return true;
  }

  private async readSource(): Promise<string | null> {
    try {
      return await readFile(this.path, "utf8");
    } catch (error) {
      if (isMissingFile(error)) {
        return null;
      }
      throw error;
    }
  }

  private async writeDocument(
    document: Record<string, unknown>,
  ): Promise<void> {
    const directory = dirname(this.path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await securePermissions(directory, 0o700);

    const temporaryPath = join(
      directory,
      `.${basename(this.path)}.${process.pid}.${randomUUID()}.tmp`,
    );
    let temporaryExists = false;
    try {
      await writeFile(temporaryPath, encodeDocument(document), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      temporaryExists = true;
      await securePermissions(temporaryPath, 0o600);
      await rename(temporaryPath, this.path);
      temporaryExists = false;
      await securePermissions(this.path, 0o600);
    } finally {
      if (temporaryExists) {
        await unlink(temporaryPath).catch(() => undefined);
      }
    }
  }
}
