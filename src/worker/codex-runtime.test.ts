import { expect, it, vi } from "vitest";
import { CodexRuntime } from "./codex-runtime.ts";
import type { OutputCommandRunner } from "./command-runner.ts";

it("delivers the same configured execution contract to read and run", async () => {
  const runner = {
    read: vi.fn<OutputCommandRunner["read"]>().mockResolvedValue("answer"),
    run: vi.fn<OutputCommandRunner["run"]>().mockResolvedValue(true),
  };

  const runtime = new CodexRuntime(
    {
      executable: "/opt/codex",
      model: "gpt-test",
      reasoningEffort: "high",
      mcps: { enabled: ["browser"], disabled: ["legacy"] },
    },
    runner,
  );

  const request = {
    workspace: "/work space",
    prompt: "prompt\nthrough stdin",
    additionalDirectories: ["/evidence", "/shared"],
    outputSchema: "/schema.json",
    outputLastMessage: "/result.json",
    json: true,
    ephemeral: true,
    overrides: ["mcp_servers.browser.enabled=false", "plugins.example.enabled=true"],
  };

  const args = [
    "exec",
    "--cd",
    "/work space",
    "--skip-git-repo-check",
    "--sandbox",
    "workspace-write",
    "--add-dir",
    "/evidence",
    "--add-dir",
    "/shared",
    "--color",
    "never",
    "--output-schema",
    "/schema.json",
    "--output-last-message",
    "/result.json",
    "--json",
    "--ephemeral",
    "--model",
    "gpt-test",
    "--config",
    'model_reasoning_effort="high"',
    "--config",
    "mcp_servers.browser.enabled=true",
    "--config",
    "mcp_servers.legacy.enabled=false",
    "--config",
    "mcp_servers.browser.enabled=false",
    "--config",
    "plugins.example.enabled=true",
    "-",
  ];

  await expect(runtime.read(request)).resolves.toBe("answer");
  await expect(runtime.run(request)).resolves.toBe(true);
  expect(runner.read).toHaveBeenCalledExactlyOnceWith("/opt/codex", args, request.prompt);
  expect(runner.run).toHaveBeenCalledExactlyOnceWith("/opt/codex", args, request.prompt);
});

it.each([undefined, null])(
  "omits unset options (%s) and preserves unsuccessful results",
  async (unset) => {
    const runner = {
      read: vi.fn<OutputCommandRunner["read"]>().mockResolvedValue(null),
      run: vi.fn<OutputCommandRunner["run"]>().mockResolvedValue(false),
    };

    const runtime = new CodexRuntime(
      {
        executable: "codex",
        model: unset,
        reasoningEffort: unset,
        mcps: { enabled: [], disabled: [] },
      },
      runner,
    );

    const request = { workspace: "/workspace", prompt: "task", json: false, ephemeral: false };
    await expect(runtime.read(request)).resolves.toBeNull();
    await expect(runtime.run(request)).resolves.toBe(false);

    const args = [
      "exec",
      "--cd",
      "/workspace",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "--color",
      "never",
      "-",
    ];

    expect(runner.read).toHaveBeenCalledExactlyOnceWith("codex", args, "task");
    expect(runner.run).toHaveBeenCalledExactlyOnceWith("codex", args, "task");
  },
);

it("leaves execution errors to the workflow caller", async () => {
  const error = new Error("spawn failed");

  const runtime = new CodexRuntime(
    { executable: "codex", mcps: { enabled: [], disabled: [] } },
    {
      read: vi.fn<OutputCommandRunner["read"]>().mockRejectedValue(error),
      run: vi.fn<OutputCommandRunner["run"]>().mockRejectedValue(error),
    },
  );

  const request = { workspace: "/workspace", prompt: "task" };
  await expect(runtime.read(request)).rejects.toBe(error);
  await expect(runtime.run(request)).rejects.toBe(error);
});

it("runs a fresh read-only session and refuses to change a resumed session's sandbox", async () => {
  const runner = { run: vi.fn<OutputCommandRunner["run"]>().mockResolvedValue(true) };

  const runtime = new CodexRuntime(
    { executable: "codex", mcps: { enabled: [], disabled: [] } },
    runner,
  );

  await expect(
    runtime.run({
      workspace: "/workspace",
      prompt: "review",
      sandbox: "read-only",
      ephemeral: true,
    }),
  ).resolves.toBe(true);
  expect(runner.run).toHaveBeenCalledExactlyOnceWith(
    "codex",
    [
      "exec",
      "--cd",
      "/workspace",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--color",
      "never",
      "--ephemeral",
      "-",
    ],
    "review",
  );
  expect(() =>
    runtime.runResume("11111111-1111-4111-8111-111111111111", {
      workspace: "/workspace",
      prompt: "continue",
      sandbox: "read-only",
    }),
  ).toThrow("Invalid Codex resume request");
});

it("resumes an explicit persisted thread instead of starting a new Codex session", async () => {
  const runner = { run: vi.fn<OutputCommandRunner["run"]>().mockResolvedValue(true) };

  const runtime = new CodexRuntime(
    {
      executable: "/opt/codex",
      model: "gpt-test",
      reasoningEffort: "high",
      mcps: { enabled: ["playwright"], disabled: [] },
    },
    runner,
  );

  const threadId = "11111111-1111-4111-8111-111111111111";

  await expect(
    runtime.runResume(threadId, {
      workspace: "/new/workspace",
      prompt: "Continue from the previous turn.",
      outputLastMessage: "/private/reply.txt",
      json: true,
      overrides: ["plugins.example@marketplace.enabled=true"],
    }),
  ).resolves.toBe(true);
  expect(runner.run).toHaveBeenCalledExactlyOnceWith(
    "/opt/codex",
    [
      "exec",
      "resume",
      "--skip-git-repo-check",
      "--output-last-message",
      "/private/reply.txt",
      "--json",
      "--model",
      "gpt-test",
      "--config",
      'model_reasoning_effort="high"',
      "--config",
      "mcp_servers.playwright.enabled=true",
      "--config",
      "plugins.example@marketplace.enabled=true",
      threadId,
      "-",
    ],
    "Continue from the previous turn.",
  );
});

it("attaches each image with one attached-value flag before the session and prompt arguments", async () => {
  const runner = {
    read: vi.fn<OutputCommandRunner["read"]>().mockResolvedValue("answer"),
    run: vi.fn<OutputCommandRunner["run"]>().mockResolvedValue(true),
  };

  const runtime = new CodexRuntime(
    { executable: "codex", mcps: { enabled: [], disabled: [] } },
    runner,
  );

  const thread = "11111111-1111-4111-8111-111111111111";
  const images = ["/private/a.png", "/private/b.jpg"];

  await runtime.run({ workspace: "/work", prompt: "first", images });
  await runtime.runResume(thread, { workspace: "/work", prompt: "next", images });

  expect(runner.run.mock.calls[0]?.[1].slice(-3)).toEqual([
    "--image=/private/a.png",
    "--image=/private/b.jpg",
    "-",
  ]);
  expect(runner.run.mock.calls[1]?.[1].slice(-4)).toEqual([
    "--image=/private/a.png",
    "--image=/private/b.jpg",
    thread,
    "-",
  ]);
  // Rejected while building arguments, before any process starts.
  expect(() => runtime.run({ workspace: "/work", prompt: "x", images: ["relative.png"] })).toThrow(
    "Codex image paths must be absolute",
  );
  expect(runner.run).toHaveBeenCalledTimes(2);
});
