import type { JudgeResult, Problem } from "./contracts.ts";

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

function decodeCodePoint(value: string, radix: number): string {
  const codePoint = Number.parseInt(value, radix);
  if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return "�";
  }
  return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, digits: string) =>
      decodeCodePoint(digits, 16),
    )
    .replace(/&#(\d+);/g, (_match, digits: string) =>
      decodeCodePoint(digits, 10),
    )
    .replace(/&([a-z]+);/gi, (match, name: string) =>
      NAMED_ENTITIES[name.toLowerCase()] ?? match,
    );
}

function attributes(token: string): Record<string, string> {
  const values: Record<string, string> = {};
  const body = token.replace(/^<\/?\s*[\w:-]+|\/?>$/g, "");
  const pattern = /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of body.matchAll(pattern)) {
    const name = match[1]?.toLowerCase();
    if (name !== undefined) {
      values[name] = decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? "");
    }
  }
  return values;
}

function safeReference(value: string | undefined): string | null {
  if (value === undefined || value.trim().length === 0) {
    return null;
  }
  const trimmed = value.trim();
  return /^(?:https?:\/\/|\/)/i.test(trimmed) ? trimmed : null;
}

function appendNewline(chunks: string[]): void {
  const last = chunks.at(-1) ?? "";
  if (!last.endsWith("\n")) {
    chunks.push("\n");
  }
}

const BLOCK_TAGS = new Set([
  "blockquote",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "pre",
  "table",
  "ul",
  "ol",
]);

interface OpenElement {
  tag: string;
  href: string | null;
}

export function htmlToTerminalText(html: string): string {
  const chunks: string[] = [];
  const stack: OpenElement[] = [];
  let preDepth = 0;
  let ignoredDepth = 0;
  const tokens = html.match(/<!--[\s\S]*?-->|<![^>]*>|<\/?[A-Za-z][^>]*>|[^<]+/g) ?? [];

  for (const token of tokens) {
    if (token.startsWith("<!--") || /^<!/i.test(token)) {
      continue;
    }
    if (!token.startsWith("<")) {
      if (ignoredDepth > 0) {
        continue;
      }
      const decoded = decodeHtmlEntities(token);
      chunks.push(preDepth > 0 ? decoded : decoded.replace(/\s+/g, " "));
      continue;
    }

    const closing = /^<\//.test(token);
    const name = token.match(/^<\/?\s*([\w:-]+)/)?.[1]?.toLowerCase();
    if (name === undefined) {
      continue;
    }

    if (closing) {
      const element = stack.pop();
      if (name === "script" || name === "style") {
        ignoredDepth = Math.max(0, ignoredDepth - 1);
      }
      if (ignoredDepth > 0) {
        continue;
      }
      if (name === "pre") {
        preDepth = Math.max(0, preDepth - 1);
      }
      if (name === "code" && preDepth === 0) {
        chunks.push("`");
      }
      if (name === "a" && element?.href !== null && element?.href !== undefined) {
        chunks.push(` (${element.href})`);
      }
      if (name === "td" || name === "th") {
        chunks.push(" | ");
      }
      if (name === "tr" || name === "li" || BLOCK_TAGS.has(name)) {
        appendNewline(chunks);
      }
      continue;
    }

    const selfClosing = /\/\s*>$/.test(token) || ["br", "hr", "img"].includes(name);
    const attrs = attributes(token);
    const href = name === "a" ? safeReference(attrs.href) : null;
    if (!selfClosing) {
      stack.push({ tag: name, href });
    }
    if (name === "script" || name === "style") {
      ignoredDepth += 1;
      continue;
    }
    if (ignoredDepth > 0) {
      continue;
    }
    if (BLOCK_TAGS.has(name)) {
      appendNewline(chunks);
    }
    if (name === "pre") {
      preDepth += 1;
    }
    if (name === "code" && preDepth === 0) {
      chunks.push("`");
    }
    if (name === "br") {
      appendNewline(chunks);
    } else if (name === "hr") {
      appendNewline(chunks);
      chunks.push("────────\n");
    } else if (name === "li") {
      appendNewline(chunks);
      chunks.push("- ");
    } else if (name === "tr") {
      appendNewline(chunks);
    } else if (name === "img") {
      const source = safeReference(attrs.src);
      const alt = attrs.alt?.trim() || "image";
      chunks.push(`[Image: ${alt}]${source === null ? "" : ` (${source})`}`);
    }
  }

  return chunks
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function printable(value: unknown): string {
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

export function renderProblemDocument(problem: Problem): string {
  const languages = problem.codeSnippets
    .map((snippet) => snippet.langSlug)
    .join(", ");
  const statement =
    problem.contentHtml === null
      ? "(Statement unavailable; authentication or Premium may be required.)"
      : htmlToTerminalText(problem.contentHtml);
  return [
    `${problem.frontendId}. ${problem.title}`,
    problem.url,
    "",
    `Languages: ${languages || "(none)"}`,
    "",
    statement,
    "",
    "Sample input:",
    problem.sampleTestCase ?? "(none)",
  ].join("\n");
}

export function renderJudgeDocument(result: JudgeResult): string {
  const verdict = result.statusMessage ?? result.state;
  const lines = [
    `${result.kind.toUpperCase()} ${result.id}: ${verdict}`,
    `Accepted: ${result.accepted ? "yes" : "no"}`,
    `Runtime: ${result.runtime ?? "(none)"}`,
    `Memory: ${result.memory ?? "(none)"}`,
  ];
  for (const [label, value] of [
    ["Compile error", result.compileError],
    ["Runtime error", result.runtimeError],
    ["Last testcase", result.lastTestcase],
    ["Output", result.codeOutput],
    ["Expected", result.expectedOutput],
    ["Stdout", result.standardOutput],
  ] as const) {
    if (value !== null && value !== undefined) {
      lines.push("", `${label}:`, printable(value));
    }
  }
  return lines.join("\n");
}
