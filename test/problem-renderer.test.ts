import { describe, expect, test } from "bun:test";
import type { JudgeResult, Problem } from "../src/contracts.ts";
import {
  htmlToTerminalText,
  renderJudgeDocument,
  renderProblemDocument,
} from "../src/problem-renderer.ts";

describe("terminal problem rendering", () => {
  test("preserves semantic statement content without terminal-only HTML", () => {
    const text = htmlToTerminalText(`
      <h2>Example &amp; constraints</h2>
      <p>Read <a href="https://example.com/docs">the docs</a>.</p>
      <ul><li>First</li><li><code>x &lt; 10</code></li></ul>
      <pre>const x = 1;\nreturn x;</pre>
      <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
      <p><img alt="graph" src="https://example.com/graph.png"></p>
      <script>secretScript()</script>
    `);

    expect(text).toContain("Example & constraints");
    expect(text).toContain("the docs (https://example.com/docs)");
    expect(text).toContain("- First");
    expect(text).toContain("`x < 10`");
    expect(text).toContain("const x = 1;\nreturn x;");
    expect(text).toContain("A | B");
    expect(text).toContain("[Image: graph] (https://example.com/graph.png)");
    expect(text).not.toContain("secretScript");
    expect(text).not.toMatch(/<\/?[a-z]/i);
  });

  test("renders a complete problem document with sample and languages", () => {
    const problem: Problem = {
      provider: "leetcode",
      ref: "leetcode:two-sum",
      questionId: "1",
      frontendId: "1",
      title: "Two Sum",
      titleSlug: "two-sum",
      url: "https://leetcode.com/problems/two-sum/",
      contentHtml: "<p>Find two numbers.</p>",
      sampleTestCase: "[2,7,11,15]\n9",
      exampleTestcases: null,
      metadata: null,
      metadataRaw: null,
      canRun: true,
      codeSnippets: [
        { lang: "TypeScript", langSlug: "typescript", code: "" },
      ],
    };

    expect(renderProblemDocument(problem)).toContain(
      "1. Two Sum\nhttps://leetcode.com/problems/two-sum/",
    );
    expect(renderProblemDocument(problem)).toContain(
      "Languages: typescript",
    );
    expect(renderProblemDocument(problem)).toContain(
      "Sample input:\n[2,7,11,15]\n9",
    );
  });
});

describe("terminal judge rendering", () => {
  test("includes failure diagnostics and expected output", () => {
    const result: JudgeResult = {
      kind: "submit",
      id: "42",
      state: "SUCCESS",
      accepted: false,
      statusCode: 11,
      statusMessage: "Wrong Answer",
      runSuccess: true,
      totalCorrect: 1,
      totalTestcases: 2,
      runtime: null,
      memory: null,
      compileError: null,
      runtimeError: null,
      lastTestcase: "[1,2]",
      codeOutput: "[2,1]",
      expectedOutput: "[1,2]",
      standardOutput: "debug",
    };

    const rendered = renderJudgeDocument(result);
    expect(rendered).toContain("SUBMIT 42: Wrong Answer");
    expect(rendered).toContain("Last testcase:\n[1,2]");
    expect(rendered).toContain("Expected:\n[1,2]");
    expect(rendered).toContain("Stdout:\ndebug");
  });
});
