import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import {
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import type { CodeSnippet } from "./contracts.ts";
import { AppError } from "./errors.ts";

export const MAX_SOURCE_BYTES = 256 * 1024;

export interface WorkspaceSource {
  absolutePath: string;
  relativePath: string;
  sourceCode: string;
  sourceHash: string;
  sizeBytes: number;
}

export interface ReadWorkspaceSourceOptions {
  maxBytes?: number;
}

export interface LanguageOption {
  label: string;
  langSlug: string;
}

export interface LanguageResolution {
  options: LanguageOption[];
  inferredLangSlug: string | null;
}

const EXTENSION_LANGUAGE_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  ".bash": ["bash"],
  ".c": ["c"],
  ".cc": ["cpp"],
  ".cpp": ["cpp"],
  ".cs": ["csharp"],
  ".cxx": ["cpp"],
  ".dart": ["dart"],
  ".ex": ["elixir"],
  ".exs": ["elixir"],
  ".go": ["golang"],
  ".hs": ["haskell"],
  ".java": ["java"],
  ".js": ["javascript"],
  ".jsx": ["javascript"],
  ".kt": ["kotlin"],
  ".kts": ["kotlin"],
  ".mjs": ["javascript"],
  ".php": ["php"],
  ".py": ["python3", "python"],
  ".rb": ["ruby"],
  ".rs": ["rust"],
  ".scala": ["scala"],
  ".sh": ["bash"],
  ".sql": ["mysql", "mssql", "oraclesql"],
  ".swift": ["swift"],
  ".ts": ["typescript"],
  ".tsx": ["typescript"],
};

function outsideRoot(root: string, target: string): boolean {
  const fromRoot = relative(root, target);
  return (
    fromRoot === ".." ||
    fromRoot.startsWith(`..${sep}`) ||
    isAbsolute(fromRoot)
  );
}

export async function readWorkspaceSource(
  inputPath: string,
  workingDirectory: string,
  options: ReadWorkspaceSourceOptions = {},
): Promise<WorkspaceSource> {
  const requested = inputPath.trim();
  if (requested.length === 0) {
    throw new AppError("INVALID_USAGE", "Source path cannot be empty.");
  }
  if (isAbsolute(requested)) {
    throw new AppError(
      "INVALID_USAGE",
      "TUI source paths must be relative to the startup directory.",
    );
  }

  const maxBytes = options.maxBytes ?? MAX_SOURCE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new AppError("INVALID_USAGE", "Source size limit is invalid.");
  }

  let root: string;
  let target: string;
  try {
    root = await realpath(workingDirectory);
    const lexicalTarget = resolve(root, requested);
    if (outsideRoot(root, lexicalTarget)) {
      throw new AppError(
        "INVALID_USAGE",
        "The selected source file escapes the TUI startup directory.",
      );
    }
    target = await realpath(lexicalTarget);
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(
      "FILE_NOT_FOUND",
      "The selected source file could not be resolved.",
      { cause: error },
    );
  }
  if (outsideRoot(root, target)) {
    throw new AppError(
      "INVALID_USAGE",
      "The selected source file escapes the TUI startup directory.",
    );
  }

  let metadata;
  try {
    metadata = await stat(target);
  } catch (error) {
    throw new AppError(
      "FILE_NOT_FOUND",
      "The selected source file could not be inspected.",
      { cause: error },
    );
  }
  if (!metadata.isFile()) {
    throw new AppError("INVALID_USAGE", "The selected source path is not a file.");
  }
  if (metadata.size > maxBytes) {
    throw new AppError(
      "INVALID_USAGE",
      `The selected source file exceeds the ${maxBytes}-byte safety limit.`,
      { details: { maxBytes } },
    );
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(target);
  } catch (error) {
    throw new AppError("FILE_NOT_FOUND", "Could not read the selected source file.", {
      cause: error,
    });
  }
  if (bytes.byteLength > maxBytes) {
    throw new AppError(
      "INVALID_USAGE",
      `The selected source file exceeds the ${maxBytes}-byte safety limit.`,
      { details: { maxBytes } },
    );
  }
  if (bytes.includes(0)) {
    throw new AppError(
      "INVALID_USAGE",
      "The selected source file appears to be binary.",
    );
  }
  const sourceCode = bytes.toString("utf8");
  return {
    absolutePath: target,
    relativePath: relative(root, target),
    sourceCode,
    sourceHash: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.byteLength,
  };
}

export function resolveLanguage(
  sourcePath: string,
  snippets: CodeSnippet[],
): LanguageResolution {
  const seen = new Set<string>();
  const options: LanguageOption[] = [];
  for (const snippet of snippets) {
    if (seen.has(snippet.langSlug)) {
      continue;
    }
    seen.add(snippet.langSlug);
    options.push({ label: snippet.lang, langSlug: snippet.langSlug });
  }
  const candidates =
    EXTENSION_LANGUAGE_CANDIDATES[extname(sourcePath).toLowerCase()] ?? [];
  const available = new Set(options.map((option) => option.langSlug));
  const supportedCandidates = candidates.filter((candidate) =>
    available.has(candidate),
  );
  const inferredLangSlug =
    supportedCandidates.length === 1 ? supportedCandidates[0] ?? null : null;
  return { options, inferredLangSlug };
}
