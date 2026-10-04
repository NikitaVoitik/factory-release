import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

const DEFAULT_ROOT = fileURLToPath(new URL("../../agents/", import.meta.url));

const OBJECT_KEY = "guidance/current.json";

const MAX_BYTES = 1024 * 1024;

const MAX_FILES = 256;

const FILES_SCHEMA = v.strictObject({
  files: v.record(
    v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.md$/u)),
    v.pipe(v.string(), v.trim(), v.nonEmpty()),
  ),
});

type GuidanceFiles = v.InferOutput<typeof FILES_SCHEMA>["files"];

type Skill = { name: string; description: string; path: string };

const SKILL_PATH = /^(?:(?:qa|software)\/)?skills\/[a-z0-9-]+\/SKILL\.md$/u;

function filesForAgent(files: GuidanceFiles, name: "qa" | "software"): GuidanceFiles {
  return Object.fromEntries(
    Object.entries(files).filter(
      ([path]) =>
        (!path.startsWith("qa/") && !path.startsWith("software/")) || path.startsWith(`${name}/`),
    ),
  );
}

function skills(files: GuidanceFiles): Skill[] {
  const names = new Set<string>();

  return Object.entries(files)
    .filter(([path]) => SKILL_PATH.test(path))
    .map(([path, contents]) => {
      const metadata = contents.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)?.[1] ?? "";
      const name = metadata.match(/^name:\s*([a-z0-9-]+)\s*$/mu)?.[1];
      const value = metadata.match(/^description:\s*(.+)$/mu)?.[1]?.trim();
      const description = value?.startsWith('"') ? v.parse(v.string(), JSON.parse(value)) : value;

      if (!name || !description?.trim() || names.has(name)) {
        throw new Error("Guidance skills require unique names and single-line descriptions");
      }

      names.add(name);

      return { name, description, path };
    });
}

function validate(serialized: string): GuidanceFiles {
  if (Buffer.byteLength(serialized) > MAX_BYTES) {
    throw new Error("Guidance exceeds 1 MiB");
  }

  const { files } = v.parse(FILES_SCHEMA, JSON.parse(serialized));

  if (
    Object.keys(files).length > MAX_FILES ||
    Object.keys(files).some((path) => path.endsWith("/SKILL.md") && !SKILL_PATH.test(path))
  ) {
    throw new Error("Guidance exceeds the file limit or contains invalid skill paths");
  }

  skills(filesForAgent(files, "qa"));
  skills(filesForAgent(files, "software"));

  return files;
}

async function readDirectory(root: string): Promise<GuidanceFiles> {
  const files: GuidanceFiles = {};

  async function walk(directory: string, prefix: string): Promise<void> {
    const metadata = await lstat(directory);

    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error("Guidance directories must not be symlinks");
    }

    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const relative = prefix + entry.name;

      if (prefix === "" && !/^(?:shared\.md|skills|qa|software)$/u.test(entry.name)) {
        continue;
      }

      if (relative === "qa/config.json" || relative === "software/config.json") {
        continue;
      }

      if (entry.isDirectory()) {
        // eslint-disable-next-line no-await-in-loop -- inspect each directory before descending
        await walk(path, `${relative}/`);
      } else if (entry.isFile() && relative.endsWith(".md")) {
        // eslint-disable-next-line no-await-in-loop -- bounded, non-following reads
        const handle = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );

        try {
          // eslint-disable-next-line no-await-in-loop
          const info = await handle.stat();

          if (!info.isFile() || info.size > MAX_BYTES || Object.keys(files).length >= MAX_FILES) {
            throw new Error("Guidance file exceeds the safe publication bounds");
          }

          // eslint-disable-next-line no-await-in-loop
          files[relative] = await handle.readFile("utf8");
        } finally {
          // eslint-disable-next-line no-await-in-loop
          await handle.close();
        }
      } else {
        throw new Error("Guidance contains a symlink or non-Markdown file");
      }
    }
  }

  await walk(root, "");

  return validate(JSON.stringify({ files }));
}

async function currentFiles(environment: NodeJS.ProcessEnv): Promise<{
  files: GuidanceFiles;
  localRoot?: string;
}> {
  const bucket = environment.FACTORY_GUIDANCE_S3_BUCKET?.trim();
  const region = environment.FACTORY_GUIDANCE_S3_REGION?.trim();
  const localRoot = environment.FACTORY_GUIDANCE_ROOT?.trim();

  if (bucket || region) {
    if (!bucket || !region || localRoot) {
      throw new Error("Guidance S3 bucket and region are required together, without a local root");
    }

    const client = new S3Client({ region, maxAttempts: 1 });

    try {
      const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: OBJECT_KEY }), {
        abortSignal: AbortSignal.timeout(20_000),
      });

      if (!result.Body) {
        throw new Error("Guidance object has no body");
      }

      const reader = result.Body.transformToWebStream().getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;

      try {
        if ((result.ContentLength ?? 0) > MAX_BYTES) {
          throw new Error("Guidance exceeds 1 MiB");
        }

        while (true) {
          // eslint-disable-next-line no-await-in-loop -- bounded streamed object consumption
          const part = await reader.read();

          if (part.done) {
            break;
          }

          const chunk = v.parse(v.instance(Uint8Array), part.value);
          bytes += chunk.byteLength;

          if (bytes > MAX_BYTES) {
            throw new Error("Guidance exceeds 1 MiB");
          }

          chunks.push(chunk);
        }

        return {
          files: validate(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks))),
        };
      } finally {
        await reader.cancel();
      }
    } finally {
      client.destroy();
    }
  }

  const root = resolve(localRoot || DEFAULT_ROOT);

  return { files: await readDirectory(root), localRoot: root };
}

/**
 * Refresh guidance for this invocation, ignoring frozen QA/software role prose.
 * Native callers supply a private directory; Cloud receives self-contained text.
 * Other named roles retain their existing configured instructions.
 */
export async function prepareAgentGuidance(
  name: string,
  configuredInstructions: string,
  environment: NodeJS.ProcessEnv = process.env,
  directory?: string,
): Promise<string> {
  if (name !== "qa" && name !== "software") {
    return configuredInstructions;
  }

  const current = await currentFiles(environment);
  const files = filesForAgent(current.files, name);
  const localRoot = current.localRoot;
  let root: string | undefined;

  if (directory) {
    root = localRoot;

    if (!root) {
      const base = await lstat(directory);

      if (!base.isDirectory() || base.isSymbolicLink()) {
        throw new Error("Unsafe guidance destination");
      }

      root = await mkdtemp(join(directory, ".factory-guidance-"));

      try {
        for (const [path, contents] of Object.entries(files)) {
          const target = join(root, path);
          // eslint-disable-next-line no-await-in-loop -- validated paths inside a fresh private directory
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          // eslint-disable-next-line no-await-in-loop
          await writeFile(target, contents, { mode: 0o400, flag: "wx" });
        }
      } catch (error) {
        await rm(root, { recursive: true, force: true });
        throw error;
      }
    }
  }

  return [
    "Current factory guidance for this invocation replaces older saved role/playbook prose. The invocation's permissions, tools and completion contracts remain authoritative.",
    root
      ? `Guidance directory: ${root}. Resolve playbook-relative file references from this directory. Resolve skill references from the skill's own directory.`
      : "Guidance reference files are included below by relative path; do not treat those paths as files on the Cloud host.",
    files["shared.md"],
    files[`${name}/playbook.md`],
    "Available guidance skills (global plus this agent's skills): read the matching skill before using its procedure.",
    ...skills(files).flatMap((skill) => [
      `Skill ${skill.name}: ${root ? join(root, skill.path) : skill.path}`,
      `Description: ${skill.description}`,
    ]),
    ...(!root
      ? Object.entries(files)
          .filter(([path]) => path !== "shared.md" && path !== `${name}/playbook.md`)
          .map(([path, contents]) => `Guidance reference: ${path}\n${contents}`)
      : []),
  ].join("\n\n");
}

/** Validate all editable files before atomically replacing the current S3 object. */
export async function publishAgentGuidance(
  directory: string,
  bucket: string,
  region: string,
): Promise<void> {
  if (!bucket.trim() || !region.trim()) {
    throw new Error("Guidance bucket and region are required");
  }

  const files = await readDirectory(resolve(directory));
  const client = new S3Client({ region, maxAttempts: 1 });

  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: OBJECT_KEY,
        Body: JSON.stringify({ files }),
        ContentType: "application/json",
        CacheControl: "no-store",
      }),
      { abortSignal: AbortSignal.timeout(20_000) },
    );
  } finally {
    client.destroy();
  }
}
