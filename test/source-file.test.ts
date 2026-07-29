import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkspaceSource, resolveLanguage } from "../src/source-file.ts";

const tempDirectories: string[] = [];

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "lc-source-test-"));
  tempDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of tempDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("workspace source safety", () => {
  test("reads, hashes, and normalizes a regular file below the startup directory", async () => {
    const root = await tempDirectory();
    await mkdir(join(root, "src", "temp"), { recursive: true });
    await writeFile(join(root, "src", "temp", "two-sum.ts"), "return [0, 1];\n");

    const source = await readWorkspaceSource("src/temp/two-sum.ts", root);

    expect(source).toMatchObject({
      relativePath: "src/temp/two-sum.ts",
      sourceCode: "return [0, 1];\n",
      sizeBytes: 15,
    });
    expect(source.sourceHash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("rejects absolute paths, parent traversal, and symlinks escaping the root", async () => {
    const root = await tempDirectory();
    const outside = await tempDirectory();
    const outsideFile = join(outside, "company-source.ts");
    await writeFile(outsideFile, "do not submit");
    await symlink(outsideFile, join(root, "escape.ts"));

    await expect(readWorkspaceSource(outsideFile, root)).rejects.toMatchObject({
      code: "INVALID_USAGE",
    });
    await expect(
      readWorkspaceSource("../company-source.ts", root),
    ).rejects.toMatchObject({ code: "INVALID_USAGE" });
    await expect(readWorkspaceSource("escape.ts", root)).rejects.toMatchObject({
      code: "INVALID_USAGE",
      message: expect.stringContaining("escapes"),
    });
  });

  test("rejects directories, oversized files, and binary input", async () => {
    const root = await tempDirectory();
    await mkdir(join(root, "directory"));
    await writeFile(join(root, "large.ts"), "123456");
    await writeFile(join(root, "binary.ts"), Buffer.from([1, 0, 2]));

    await expect(readWorkspaceSource("directory", root)).rejects.toMatchObject({
      code: "INVALID_USAGE",
    });
    await expect(
      readWorkspaceSource("large.ts", root, { maxBytes: 5 }),
    ).rejects.toMatchObject({ code: "INVALID_USAGE", details: { maxBytes: 5 } });
    await expect(readWorkspaceSource("binary.ts", root)).rejects.toMatchObject({
      code: "INVALID_USAGE",
      message: expect.stringContaining("binary"),
    });
  });
});

describe("language resolution", () => {
  const snippets = [
    { lang: "TypeScript", langSlug: "typescript", code: "" },
    { lang: "Python3", langSlug: "python3", code: "" },
    { lang: "MySQL", langSlug: "mysql", code: "" },
    { lang: "MS SQL Server", langSlug: "mssql", code: "" },
  ];

  test("infers a supported LeetCode language from the file extension", () => {
    expect(resolveLanguage("src/two-sum.ts", snippets)).toMatchObject({
      inferredLangSlug: "typescript",
    });
    expect(resolveLanguage("solution.py", snippets)).toMatchObject({
      inferredLangSlug: "python3",
    });
  });

  test("requires a choice for ambiguous or unsupported extensions", () => {
    const sql = resolveLanguage("query.sql", snippets);
    expect(sql.inferredLangSlug).toBeNull();
    expect(sql.options.map((option) => option.langSlug)).toEqual([
      "typescript",
      "python3",
      "mysql",
      "mssql",
    ]);
    expect(resolveLanguage("solution.txt", snippets).inferredLangSlug).toBeNull();
  });
});
