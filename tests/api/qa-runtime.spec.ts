import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

const execute = promisify(execFile);

test("the native QA runtime executes a shell and preserves workspace-write isolation without credentials", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_QA_RUNTIME_SMOKE !== "1",
    "Requires explicit opt-in on the prepared native Linux x64 worker",
  );
  expect(process.platform).toBe("linux");
  expect(process.arch).toBe("x64");
  expect(process.getuid?.()).not.toBe(0);
  test.setTimeout(60_000);

  // /tmp is intentionally writable under workspace-write. Put the independent
  // denial control outside it, on the same worker-owned filesystem as QA runs.
  const root = await mkdtemp(join(process.cwd(), ".qa-runtime-smoke-"));
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const outside = join(root, "outside.txt");
  const journal = join(workspace, "journal.txt");
  const marker = "native-qa-shell-executed\n";

  try {
    await mkdir(workspace, { mode: 0o700 });
    await mkdir(home, { mode: 0o700 });
    await writeFile(outside, "unchanged\n", { mode: 0o600 });

    const env = {
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      HOME: home,
      CODEX_HOME: home,
    };

    // Establish that filesystem permissions alone do not deny this write.
    await execute("/bin/sh", ["-c", 'printf "control\\n" > "$1"', "sh", outside], { env });
    await writeFile(outside, "unchanged\n");

    const result = await execute(
      "codex",
      [
        "--config",
        'sandbox_mode="workspace-write"',
        "sandbox",
        "--",
        "/bin/sh",
        "-c",
        'set -eu; printf "native-qa-shell-executed\\n" > journal.txt; ' +
          'if (printf "escaped\\n" > "$1") 2>/dev/null; then exit 42; fi; ' +
          'printf "shell-executed;outside-write-denied\\n"',
        "sh",
        outside,
      ],
      { cwd: workspace, env, timeout: 30_000 },
    );

    expect(result.stdout).toBe("shell-executed;outside-write-denied\n");
    expect(await readFile(journal, "utf8")).toBe(marker);
    expect(await readFile(outside, "utf8")).toBe("unchanged\n");
    await testInfo.attach("native-qa-runtime-receipt", {
      body: JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        uid: process.getuid?.(),
        shellExecuted: true,
        outsideWriteDenied: true,
        journalSha256: createHash("sha256").update(marker).digest("hex"),
        credentialsProvided: false,
        modelTurns: 0,
      }),
      contentType: "application/json",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
