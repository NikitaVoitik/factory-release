import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, expect, test, vi } from "vitest";
import * as v from "valibot";
import { prepareAgentGuidance } from "./agent-guidance.ts";

// Failure inventory at the publication/consumption seam:
// - edits require restarting a loader or retain old saved role instructions;
// - Cloud receives inaccessible host paths rather than skill/reference contents;
// - a removed skill/reference survives the next download;
// - malformed, missing, oversized, executable or traversal content reaches Codex;
// - local symlinks escape the editable directory or a failed publish changes S3;
// - partial source configuration silently falls back to packaged guidance.
// - role-only skills leak into another role's catalog or Cloud prompt;
// - global skills disappear when selecting a role;
// - global/role name collisions silently shadow a skill.
// - missing optional instructions prevent publishing or using valid skills.
// - co-located runtime JSON or operator docs become remote agent instructions.
// Real publisher process + SDK HTTP transport own these contracts. Invocation
// suites separately protect routing on start/resume, not these storage cases.

afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "factory-guidance-"));
  const source = join(root, "source");
  const materialized = join(root, "runs");
  const requests: string[] = [];
  let object: string | undefined;
  let status = 200;

  const server = createServer((request, response) => {
    void (async () => {
      requests.push(`${request.method} ${request.url}`);

      if (request.method === "PUT") {
        object = await text(request);
        response.writeHead(200, { etag: '"synthetic-guidance"' }).end();
      } else if (object === undefined || status !== 200) {
        response.writeHead(status === 200 ? 404 : status).end();
      } else {
        response.writeHead(200, { "content-type": "application/json" }).end(object);
      }
    })().catch(() => response.destroy());
  });

  await mkdir(source);
  await mkdir(materialized);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = v.parse(v.object({ port: v.number() }), server.address());
  const endpoint = `http://127.0.0.1:${address.port}`;

  const environment = {
    ...process.env,
    AWS_ACCESS_KEY_ID: "synthetic",
    AWS_SECRET_ACCESS_KEY: "synthetic",
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_ENDPOINT_URL_S3: endpoint,
    FACTORY_GUIDANCE_S3_BUCKET: "synthetic-guidance",
    FACTORY_GUIDANCE_S3_REGION: "us-east-1",
  };

  for (const [name, value] of Object.entries(environment)) {
    if (name.startsWith("AWS_") || name.startsWith("FACTORY_GUIDANCE_")) {
      vi.stubEnv(name, value);
    }
  }

  const files = {
    "shared.md": "SHARED_FIRST",
    "qa/playbook.md": "QA_FIRST",
    "software/playbook.md": "SOFTWARE_FIRST",
    "skills/common/SKILL.md":
      '---\nname: common\ndescription: "Shared procedure."\n---\nGLOBAL_SKILL',
    "skills/common/references/context.md": "GLOBAL_REFERENCE",
    "software/skills/design/SKILL.md":
      '---\nname: test-design\ndescription: "Software procedure."\n---\nSOFTWARE_SKILL',
    "software/skills/design/references/context.md": "SOFTWARE_REFERENCE",
    "qa/skills/test-design/SKILL.md":
      '---\nname: test-design\ndescription: "Design task-specific checks."\n---\nSKILL_FIRST\nRead references/cases.md.',
    "qa/skills/test-design/references/cases.md": "REFERENCE_FIRST",
  };

  async function edit(values: Record<string, string>) {
    for (const [path, contents] of Object.entries(values)) {
      // eslint-disable-next-line no-await-in-loop -- materialize independent source files
      await mkdir(join(source, path, ".."), { recursive: true });
      // eslint-disable-next-line no-await-in-loop
      await writeFile(join(source, path), contents);
    }
  }

  await edit(files);
  await edit({
    "qa/config.json": '{"marker":"RUNTIME_CONFIG_NOT_GUIDANCE"}',
    "software/config.json": '{"marker":"RUNTIME_CONFIG_NOT_GUIDANCE"}',
    "README.md": "OPERATOR_DOC_NOT_GUIDANCE",
  });

  return {
    root,
    source,
    materialized,
    environment,
    files,
    requests,
    edit,
    setObject(value: string | undefined, httpStatus = 200) {
      object = value;
      status = httpStatus;
    },
    async publish() {
      const child = spawn(
        process.execPath,
        [
          "tools/publish-guidance.ts",
          source,
          environment.FACTORY_GUIDANCE_S3_BUCKET,
          environment.FACTORY_GUIDANCE_S3_REGION,
        ],
        { env: environment, stdio: ["ignore", "pipe", "pipe"] },
      );

      const completed = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });

      const output = text(child.stdout);
      const diagnostics = text(child.stderr);

      return { code: await completed, output: await output, diagnostics: await diagnostics };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("publishing edits refreshes native and Cloud guidance without frozen role text", async () => {
  const f = await fixture();

  try {
    expect((await f.publish()).code).toBe(0);
    const first = await prepareAgentGuidance("qa", "LEGACY_ROLE", f.environment, f.materialized);
    expect(first).toContain("SHARED_FIRST");
    expect(first).toContain("QA_FIRST");
    expect(first).not.toContain("SOFTWARE_FIRST");
    expect(first).not.toContain("LEGACY_ROLE");
    expect(first).not.toContain("Software procedure.");
    const common = first.match(/^Skill common: (.+)$/mu)?.[1] ?? "";
    expect(await readFile(common, "utf8")).toContain("GLOBAL_SKILL");
    await expect(
      readFile(join(common, "..", "..", "..", "software/skills/design/SKILL.md")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    const skill = first.match(/^Skill test-design: (.+)$/mu)?.[1] ?? "";
    expect(await readFile(skill, "utf8")).toContain("SKILL_FIRST");
    expect(await readFile(join(skill, "..", "references", "cases.md"), "utf8")).toBe(
      "REFERENCE_FIRST",
    );

    await f.edit({
      "shared.md": "SHARED_SECOND",
      "qa/playbook.md": "QA_SECOND",
      "software/playbook.md": "SOFTWARE_SECOND",
      "qa/skills/test-design/SKILL.md":
        '---\nname: test-design\ndescription: "Updated check design."\n---\nSKILL_SECOND',
    });
    await rm(join(f.source, "qa/skills/test-design/references/cases.md"));
    expect((await f.publish()).code).toBe(0);
    const next = await prepareAgentGuidance("qa", "LEGACY_ROLE", f.environment, f.materialized);
    expect(next).toContain("SHARED_SECOND");
    expect(next).toContain("QA_SECOND");
    expect(next).not.toContain("FIRST");
    expect(next).toContain("Updated check design.");
    const nextSkill = next.match(/^Skill test-design: (.+)$/mu)?.[1] ?? "";
    expect(await readFile(nextSkill, "utf8")).toContain("SKILL_SECOND");
    await expect(readFile(join(nextSkill, "..", "references", "cases.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const cloud = await prepareAgentGuidance("software", "LEGACY_ROLE", f.environment);
    expect(cloud).toContain("SOFTWARE_SECOND");
    expect(cloud).toContain("SOFTWARE_SKILL");
    expect(cloud).toContain("SOFTWARE_REFERENCE");
    expect(cloud).toContain("GLOBAL_SKILL");
    expect(cloud).toContain("GLOBAL_REFERENCE");
    expect(cloud).not.toContain("SKILL_SECOND");
    expect(cloud).not.toContain("qa/skills/");
    expect(cloud).not.toContain(f.root);
    expect(cloud).not.toContain("LEGACY_ROLE");
    expect(cloud).not.toContain("RUNTIME_CONFIG_NOT_GUIDANCE");
    expect(cloud).not.toContain("OPERATOR_DOC_NOT_GUIDANCE");
    expect(f.requests).toEqual([
      "PUT /synthetic-guidance/guidance/current.json?x-id=PutObject",
      "GET /synthetic-guidance/guidance/current.json?x-id=GetObject",
      "PUT /synthetic-guidance/guidance/current.json?x-id=PutObject",
      "GET /synthetic-guidance/guidance/current.json?x-id=GetObject",
      "GET /synthetic-guidance/guidance/current.json?x-id=GetObject",
    ]);
    const receipts = join(process.cwd(), "test-results", "agent-guidance");
    await mkdir(receipts, { recursive: true });
    await writeFile(
      join(receipts, `${f.root.split("/").at(-1)}.json`),
      JSON.stringify({
        requests: f.requests,
        nativeFirstSkill: await readFile(skill, "utf8"),
        nativeUpdatedSkill: await readFile(nextSkill, "utf8"),
        removedReferenceAbsent: true,
        cloudHasUpdatedRoleAndSkill: true,
        globalSkillsAvailable: true,
        otherRoleSkillsExcluded: true,
        frozenRoleOmitted: true,
      }),
    );
  } finally {
    await f.close();
  }
}, 30_000);

test.each([
  { name: "shared instructions", omitted: ["shared.md"] },
  { name: "selected role instructions", omitted: ["qa/playbook.md"] },
  { name: "all role instructions", omitted: ["qa/playbook.md", "software/playbook.md"] },
  {
    name: "all instructions",
    omitted: ["shared.md", "qa/playbook.md", "software/playbook.md"],
  },
])(
  "publishes and loads skills without $name",
  async (scenario) => {
    const f = await fixture();

    try {
      await Promise.all(scenario.omitted.map((path) => rm(join(f.source, path))));
      expect((await f.publish()).code).toBe(0);
      const prompt = await prepareAgentGuidance("qa", "", f.environment);

      for (const [path, contents] of Object.entries(f.files).filter(
        ([candidate]) => candidate === "shared.md" || candidate === "qa/playbook.md",
      )) {
        expect(prompt.includes(contents)).toBe(!scenario.omitted.includes(path));
      }

      expect(prompt).toContain("Skill common:");
      expect(prompt).toContain("SKILL_FIRST");
      expect(prompt).not.toContain("SOFTWARE_SKILL");
      const receipts = join(process.cwd(), "test-results", "agent-guidance");
      await mkdir(receipts, { recursive: true });
      await writeFile(
        join(receipts, `${f.root.split("/").at(-1)}.json`),
        JSON.stringify({ omitted: scenario.omitted, requests: f.requests, prompt }),
      );
    } finally {
      await f.close();
    }
  },
  30_000,
);

test.each([
  { name: "missing object", object: undefined, error: /UnknownError|NotFound/u },
  { name: "malformed JSON", object: "not JSON", error: /JSON/u },
  { name: "oversized object", object: "x".repeat(1024 * 1024 + 1), error: /exceeds 1 MiB/u },
  { name: "non-text instructions", change: { "shared.md": 42 }, error: /Invalid type/u },
  { name: "path traversal", change: { "../outside.md": "escape" }, error: /Invalid format/u },
  { name: "absolute path", change: { "/outside.md": "escape" }, error: /Invalid format/u },
  {
    name: "executable skill",
    change: { "skills/test-design/run.sh": "echo unsafe" },
    error: /Invalid format/u,
  },
  {
    name: "missing skill description",
    change: { "skills/test-design/SKILL.md": "# invalid" },
    error: /single-line descriptions/u,
  },
  {
    name: "global and QA skill name collision",
    change: {
      "qa/skills/test-design/SKILL.md":
        '---\nname: common\ndescription: "Conflicting QA procedure."\n---\nQA',
    },
    error: /unique names/u,
  },
  {
    name: "global and software skill name collision",
    change: {
      "software/skills/design/SKILL.md":
        '---\nname: common\ndescription: "Conflicting software procedure."\n---\nSOFTWARE',
    },
    error: /unique names/u,
  },
  { name: "unknown envelope field", extra: { release: "not supported" }, error: /Invalid key/u },
])("rejects $name rather than using stale or packaged guidance", async (scenario) => {
  const f = await fixture();

  try {
    const files = { ...f.files };

    if ("change" in scenario) {
      Object.assign(files, scenario.change);
    }

    const object = "extra" in scenario ? { files, ...scenario.extra } : { files };
    f.setObject("object" in scenario ? scenario.object : JSON.stringify(object));

    const invocation = prepareAgentGuidance(
      "qa",
      "PACKAGED_FALLBACK",
      f.environment,
      f.materialized,
    );

    await expect(invocation).rejects.toThrow(scenario.error);
    expect(f.requests).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("publisher refuses executable files and symlinks before changing S3", async () => {
  const f = await fixture();

  try {
    await writeFile(join(f.source, "skills/common/script.sh"), "not a guidance file");
    expect((await f.publish()).code).not.toBe(0);
    expect(f.requests).toEqual([]);
    await rm(join(f.source, "skills/common/script.sh"));
    const outside = join(f.root, "private.md");
    await writeFile(outside, "SYNTHETIC_PRIVATE_CONTENT");
    await symlink(outside, join(f.source, "qa/skills/test-design/private.md"));
    const result = await f.publish();
    expect(result.code).not.toBe(0);
    expect(result.output + result.diagnostics).not.toContain("SYNTHETIC_PRIVATE_CONTENT");
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
}, 30_000);

test("partial S3 configuration fails before transport; other roles retain their configuration", async () => {
  const f = await fixture();

  try {
    await expect(
      prepareAgentGuidance("qa", "LEGACY", {
        ...f.environment,
        FACTORY_GUIDANCE_S3_REGION: "",
      }),
    ).rejects.toThrow(/region/iu);
    expect(await prepareAgentGuidance("analyst", "CUSTOM_ROLE", f.environment)).toBe("CUSTOM_ROLE");
    expect(f.requests).toEqual([]);
  } finally {
    await f.close();
  }
});
