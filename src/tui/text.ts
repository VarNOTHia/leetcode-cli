import type { JudgeResult } from "../contracts.ts";
import type { SubmissionAttempt } from "../attempt-store.ts";
import { renderJudgeDocument } from "../problem-renderer.ts";

function hardWrap(value: string, width: number): string[] {
  if (value.length === 0) {
    return [""];
  }
  const result: string[] = [];
  let remaining = value;
  while (remaining.length > width) {
    const candidate = remaining.slice(0, width + 1);
    const breakpoint = Math.max(candidate.lastIndexOf(" "), candidate.lastIndexOf("\t"));
    const splitAt = breakpoint > Math.floor(width * 0.4) ? breakpoint : width;
    result.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }
  result.push(remaining);
  return result;
}

/** Wraps a semantic document into terminal rows without dropping long content. */
export function wrapDocument(document: string, columns: number): string[] {
  const width = Math.max(20, columns);
  return document
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .flatMap((line) => hardWrap(line, width));
}

function displayValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "(none)";
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function renderAttemptDocument(attempt: SubmissionAttempt): string {
  const heading = [
    `${attempt.titleSlug} / ${attempt.remoteSubmissionId ?? "(remote id unavailable)"}`,
    `State: ${attempt.state}`,
    `Language: ${attempt.language}`,
    `Source: ${attempt.sourcePath}`,
    `Submitted: ${attempt.createdAt}`,
  ];
  if (attempt.errorMessage !== null) {
    heading.push(`Error: ${attempt.errorCode ?? "unknown"} - ${attempt.errorMessage}`);
  }
  const result = attempt.result === null ? "(No terminal judge result.)" : renderJudgeDocument(attempt.result);
  return [
    ...heading,
    "",
    result,
    "",
    "Source snapshot:",
    attempt.sourceSnapshot,
  ].join("\n");
}

export function renderRunDocument(result: JudgeResult): string {
  return renderJudgeDocument(result);
}

export function statusGlyph(
  state: "untouched" | "unknown" | "failed" | "accepted",
): string {
  if (state === "accepted") {
    return "[+]";
  }
  if (state === "failed") {
    return "[x]";
  }
  if (state === "unknown") {
    return "[?]";
  }
  return "[ ]";
}

export function attemptVerdict(attempt: SubmissionAttempt): string {
  if (attempt.state === "prepared") {
    return "prepared";
  }
  if (attempt.state === "pending") {
    return "pending";
  }
  if (attempt.state === "unknown" || attempt.state === "start_unknown") {
    return "unknown";
  }
  return attempt.result?.statusMessage ?? (attempt.accepted ? "Accepted" : "failed");
}

export function printableJudgeField(value: unknown): string {
  return displayValue(value);
}
