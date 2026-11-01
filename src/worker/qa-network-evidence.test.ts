import { mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { packageNetworkCapture, sanitizeNetworkUrl } from "./qa-network-evidence.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function attempt(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "qa-network-"));

  directories.push(directory);
  await mkdir(join(directory, "internal"));

  return directory;
}

function har(...entries: readonly object[]): string {
  return JSON.stringify({ log: { entries } });
}

function fetchEntry(file: string, mimeType = "application/json") {
  return {
    startedDateTime: "2026-04-20T10:00:00.000Z",
    time: 5,
    _resourceType: "fetch",
    request: { method: "GET", url: "https://api.test/boards", headers: [] },
    response: { status: 200, statusText: "OK", headers: [], content: { mimeType, _file: file } },
  };
}

describe("QA network evidence", () => {
  it("does not read a capture too large for one string, and removes it", async () => {
    const directory = await attempt();
    const harPath = join(directory, "internal/network.har");

    // Sparse: the size is real to stat, the disk stays empty.
    await writeFile(harPath, "");
    await truncate(harPath, 600 * 1024 * 1024);

    await expect(packageNetworkCapture(directory)).resolves.toEqual([
      "Browser network capture was too large to read (600 MB); network evidence is unavailable.",
    ]);
    await expect(readdir(join(directory, "internal"))).resolves.toEqual([]);
  });

  it("notes an oversized body instead of keeping it", async () => {
    const directory = await attempt();
    const file = `${"a".repeat(40)}.json`;

    await writeFile(join(directory, "internal", file), `"${"x".repeat(1024 * 1024 + 10)}"`);
    await writeFile(join(directory, "internal/network.har"), har(fetchEntry(file)));

    await expect(packageNetworkCapture(directory)).resolves.toEqual([]);

    const [line] = (await readFile(join(directory, "network/index.jsonl"), "utf8")).split("\n");

    expect(JSON.parse(line ?? "")).toMatchObject({
      responseBody: null,
      note: "response body not kept (1025 KB, over the 1 MB limit)",
    });
    await expect(readdir(join(directory, "network"))).resolves.toEqual(["index.jsonl"]);
  });

  it("keeps the first whole WebSocket frames of a long session", async () => {
    const directory = await attempt();
    const file = `${"b".repeat(32)}.jsonl`;
    const frame = `${JSON.stringify({ type: "send", opcode: 1, data: "y".repeat(1000) })}\n`;

    await writeFile(join(directory, "internal", file), frame.repeat(2000));
    await writeFile(
      join(directory, "internal/network.har"),
      har({ ...fetchEntry(file, "x-unknown"), _resourceType: "websocket" }),
    );

    await packageNetworkCapture(directory);

    const frames = await readFile(join(directory, "network/bodies/00001-response.jsonl"), "utf8");

    expect(frames.length).toBeLessThanOrEqual(1024 * 1024);
    expect(frames.endsWith("}\n")).toBe(true);
    expect(
      JSON.parse(await readFile(join(directory, "network/index.jsonl"), "utf8")),
    ).toMatchObject({ note: "response body truncated to its first 1 MB" });
  });

  it("reports an unreadable capture and still removes the raw files", async () => {
    const directory = await attempt();
    const file = `${"c".repeat(40)}.json`;

    await writeFile(join(directory, "internal", file), "{}");
    await writeFile(join(directory, "internal/network.har"), '{"log":');

    await expect(packageNetworkCapture(directory)).resolves.toEqual([
      "Browser network capture was empty or invalid; network request metadata is unavailable.",
    ]);
    await expect(readdir(join(directory, "internal"))).resolves.toEqual([]);
  });

  it.each([
    ["https://app.test/a?page=2&q=boards", "https://app.test/a?page=2&q=boards"],
    [
      "https://s3.test/v.mp4?X-Amz-Signature=abc&X-Amz-Credential=def&id=7",
      "https://s3.test/v.mp4?X-Amz-Signature=[REDACTED]&X-Amz-Credential=[REDACTED]&id=7",
    ],
    [
      "https://app.test/callback?code=one-time&state=xyz",
      "https://app.test/callback?code=[REDACTED]&state=[REDACTED]",
    ],
    ["not a url", "[invalid URL]"],
  ])("keeps the query of %s without credentials", (url, expected) => {
    expect(sanitizeNetworkUrl(url)).toBe(expected);
  });
});
