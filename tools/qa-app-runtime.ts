#!/usr/bin/env node
// Root-owned service. Only this process reads S3 env snapshots or talks to Docker.
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { parse } from "dotenv";
import * as v from "valibot";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  DeploymentCatalog,
  DEPLOYMENT_CONFIGURATION_SCHEMA,
  DEPLOYMENT_QUERY_SCHEMA,
  type DeploymentReceipt,
} from "./qa-deployments.ts";

const MANAGED = "product.factory.qa-runtime";

const RUN = "product.factory.qa-run";

const REPOSITORIES = ["client", "server", "parser", "social-data-package", "signaling"] as const;

// Signaling has no uploaded snapshot; its local profile is generated per run.
const SNAPSHOTS = ["client", "server", "parser", "social-data-package"] as const;

const IMAGES = {
  postgres: "pgvector/pgvector:0.8.1-pg17",
  redis: "redis:7.4.2-bookworm",
  client: "node:22.21.1-bookworm",
  server: "node:22.21.1-bookworm",
  parser: "node:24.10.0-bookworm",
  "social-data-package": "node:22.21.1-bookworm",
  signaling: "node:22.21.1-bookworm",
};

const LIMIT = 4 * 1024 * 1024;

// These repositories install the organization's private packages from GitHub Packages.
const PACKAGE_REPOSITORIES: ReadonlySet<Repository> = new Set([
  "server",
  "parser",
  "social-data-package",
]);

// npm still loads each checkout's project .npmrc (scope registry) beside this user config.
const NPM_USERCONFIG = "/run/factory/npmrc";

const CONFIG_SCHEMA = v.object({
  uid: v.number(),
  gid: v.number(),
  workspaceRoot: v.string(),
  baseRoot: v.string(),
  stateRoot: v.string(),
  socket: v.string(),
  stagingApiUrl: v.optional(v.string()),
  deploymentConfigPath: v.optional(v.string()),
});

const PREPARE_SCHEMA = v.strictObject({
  action: v.literal("prepare"),
  runId: v.string(),
  ownerPid: v.number(),
  workspace: v.string(),
  client: v.literal("local"),
  backend: v.picklist(["local", "staging"]),
  webUrl: v.string(),
  apiUrl: v.string(),
  signalingUrl: v.optional(v.string()),
});

const REQUEST_SCHEMA = v.union([
  DEPLOYMENT_QUERY_SCHEMA,
  PREPARE_SCHEMA,
  v.strictObject({ action: v.literal("release"), runId: v.string() }),
  v.strictObject({ action: v.literal("status") }),
  v.strictObject({
    action: v.picklist(["run", "start"]),
    runId: v.string(),
    repository: v.picklist(REPOSITORIES),
    command: v.array(v.string()),
  }),
  v.strictObject({
    action: v.picklist(["logs", "job-status"]),
    runId: v.string(),
    repository: v.picklist(REPOSITORIES),
    jobId: v.string(),
  }),
  v.strictObject({
    action: v.literal("stop"),
    runId: v.string(),
    repository: v.picklist(REPOSITORIES),
  }),
]);

const CLEANUP_SCHEMA = v.strictObject({
  id: v.string(),
  directory: v.string(),
  mounts: v.array(v.string()),
  workspace: v.optional(v.string()),
  // Root-only bind of the validated checkout; app containers and cleanup use it, never the agent path.
  staging: v.optional(v.string()),
});

type Repository = (typeof REPOSITORIES)[number];

type Env = { [key: string]: string };

type Configuration = v.InferOutput<typeof CONFIG_SCHEMA>;

type RuntimeRequest = v.InferOutput<typeof REQUEST_SCHEMA>;

type PrepareRequest = v.InferOutput<typeof PREPARE_SCHEMA>;

type CleanupState = v.InferOutput<typeof CLEANUP_SCHEMA>;

type DockerHost = {
  Mounts?: { Type: "bind" | "volume"; Source: string; Target: string; ReadOnly?: boolean }[];
  CapDrop?: string[];
  CapAdd?: string[];
  SecurityOpt?: string[];
  Memory?: number;
  PidsLimit?: number;
  PortBindings?: { [port: string]: { HostIp: string; HostPort: string }[] };
};

type ContainerOptions = {
  host?: DockerHost;
  container?: {
    WorkingDir: string;
    Cmd: string[];
    ExposedPorts?: { [port: string]: Record<string, never> };
  };
};

type DockerBody = {
  Image: string;
  Env: string[];
  Labels: { [label: string]: string };
  HostConfig: DockerHost & { NetworkMode: string; LogConfig: { Type: string } };
  WorkingDir?: string;
  Cmd?: string[];
  ExposedPorts?: { [port: string]: Record<string, never> };
};

type CommandResult = { exitCode: number; output: string };

type JobStatus = {
  jobId: string;
  repository: Repository;
  state: "starting" | "running" | "exited" | "stopped" | "unavailable";
  processExitCode: number | null;
  oomKillCount: number | null;
  oomKilled: boolean | null;
};

type RuntimeResult =
  | DeploymentReceipt
  | CommandResult
  | JobStatus
  | { cleaned: boolean; jobs?: JobStatus[] }
  | { stopped: boolean; jobs: JobStatus[] }
  | { jobId: string }
  | {
      runId: string;
      dependencies: string[];
      clientProfile: string;
      webUrl: string;
      apiUrl: string;
    };

type ActiveState = CleanupState & {
  workspace: string;
  // The validated checkout, held open so later operations cannot be redirected by a rename.
  handle: fs.FileHandle;
  ownerPid: number;
  startTime: string;
  created: number;
  profiles: Partial<Record<Repository, { source: string; values: Env }>>;
  apps: Partial<Record<Repository, string>>;
  jobs: {
    [id: string]: {
      repository: Repository;
      log: string;
      pid: string;
      exit: string;
      oomBefore: number | null;
      receipt?: JobStatus;
    };
  };
  secrets: string[];
  network: string;
  backend: "local" | "staging";
  webPort: string;
  apiPort: string;
  signalingPort?: string;
  abort: AbortController;
};

let config: Configuration;

let active: ActiveState | undefined;

let server: net.Server;

function current(): ActiveState {
  assert(active !== undefined);

  return active;
}

let serial = Promise.resolve();

function assert(condition: boolean): asserts condition {
  if (!condition) {
    throw new Error("Invalid runtime request or host preparation");
  }
}

async function rootPath(value: string): Promise<string> {
  assert(path.isAbsolute(value) && path.normalize(value) === value);

  for (let ancestor = value; ; ancestor = path.dirname(ancestor)) {
    // Ancestor validation is ordered before using the privileged path.
    // oxlint-disable-next-line eslint/no-await-in-loop
    const info = await fs.lstat(ancestor);
    assert(!info.isSymbolicLink() && info.uid === 0 && !(info.mode & 0o022));

    if (ancestor === "/") {
      break;
    }
  }

  return value;
}

async function command(
  args: string[],
  timeout = 120000,
  signal?: AbortSignal,
): Promise<CommandResult> {
  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), {
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    const abort = () => child.kill("SIGKILL");
    signal?.addEventListener("abort", abort, { once: true });

    if (signal?.aborted) {
      abort();
    }

    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;

        if (size > LIMIT) {
          child.kill("SIGKILL");
        } else {
          chunks.push(chunk);
        }
      });
    }

    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);

      if (size > LIMIT) {
        reject(new Error("Command output limit exceeded"));
      } else {
        resolve({ exitCode: code ?? 124, output: Buffer.concat(chunks).toString("utf8") });
      }
    });
  });
}

async function checked(args: string[], timeout?: number): Promise<string> {
  const result = await command(args, timeout);
  assert(result.exitCode === 0);

  return result.output.trim();
}

// Env is JSON in the root-only socket request, never an argument or CLI env file.
async function dockerCreate(name: string, body: DockerBody): Promise<void> {
  const bytes = JSON.stringify(body);
  await new Promise<void>((resolve, reject) => {
    const request = http.request(
      {
        socketPath: "/var/run/docker.sock",
        method: "POST",
        path: "/v1.44/containers/create?name=" + encodeURIComponent(name),
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bytes) },
      },
      (response) => {
        response.resume();
        response.on("end", () =>
          response.statusCode === 201 ? resolve() : reject(new Error("Container creation failed")),
        );
      },
    );

    request.setTimeout(60000, () => request.destroy(new Error("Docker deadline exceeded")));
    request.on("error", reject);
    request.end(bytes);
  });
}

async function owner(pid: number): Promise<string> {
  assert(Number.isSafeInteger(pid) && pid > 1);
  const info = await fs.stat(`/proc/${pid}`);
  assert(info.uid === config.uid || info.uid === 0);
  const value = await fs.readFile(`/proc/${pid}/stat`, "utf8");

  return value.slice(value.lastIndexOf(")") + 2).split(" ")[19];
}

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

// The agent owns everything below the workspace root and may rename or replace any
// entry at any time. Resolve one component at a time from an open descriptor, so no
// path the agent controls is ever re-resolved by name after it was checked.
async function entry(parent: fs.FileHandle, name: string, flags: number, mode?: number) {
  assert(name !== "" && name !== "." && name !== ".." && !name.includes("/"));

  return await fs.open(`/proc/self/fd/${parent.fd}/${name}`, flags | constants.O_NOFOLLOW, mode);
}

async function agentDirectory(opened: fs.FileHandle): Promise<void> {
  const info = await opened.stat();
  assert(info.isDirectory() && info.uid === config.uid && !(info.mode & 0o022));
}

async function openWorkspace(value: string): Promise<fs.FileHandle> {
  assert(value.startsWith(config.workspaceRoot + "/"));
  let opened = await fs.open(config.workspaceRoot, DIRECTORY);

  try {
    await agentDirectory(opened);

    for (const name of path.relative(config.workspaceRoot, value).split("/")) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each step opens from the previous descriptor
      const next = await entry(opened, name, DIRECTORY);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await opened.close();
      opened = next;
      // oxlint-disable-next-line eslint/no-await-in-loop
      await agentDirectory(opened);
    }

    return opened;
  } catch (error) {
    await opened.close().catch(() => {});
    throw error;
  }
}

// util-linux must not canonicalize: /proc/<pid>/fd/<n> names the opened inode itself.
function descriptor(opened: fs.FileHandle): string {
  return `/proc/${process.pid}/fd/${opened.fd}`;
}

async function workspace(value: string): Promise<string> {
  const rootInfo = await fs.lstat(config.workspaceRoot);
  assert(
    rootInfo.isDirectory() &&
      !rootInfo.isSymbolicLink() &&
      rootInfo.uid === config.uid &&
      !(rootInfo.mode & 0o022),
  );
  assert(value.startsWith(config.workspaceRoot + "/"));
  assert((await fs.realpath(value)) === value);

  for (let ancestor = value; ancestor !== config.workspaceRoot; ancestor = path.dirname(ancestor)) {
    assert(ancestor.startsWith(config.workspaceRoot + "/"));
    // oxlint-disable-next-line eslint/no-await-in-loop -- validate before traversing further
    const info = await fs.lstat(ancestor);
    assert(
      info.isDirectory() &&
        !info.isSymbolicLink() &&
        info.uid === config.uid &&
        !(info.mode & 0o022),
    );
  }

  await Promise.all(
    REPOSITORIES.map(async (repo) => {
      const info = await fs.lstat(path.join(value, repo));
      assert(
        info.isDirectory() &&
          !info.isSymbolicLink() &&
          info.uid === config.uid &&
          !(info.mode & 0o022),
      );

      // Refuse existing envs rather than overwriting candidate files or following links.
      try {
        await fs.lstat(path.join(value, repo, ".env"));
        throw new Error("Existing env");
      } catch (error) {
        assert(error instanceof Error && "code" in error && error.code === "ENOENT");
      }
    }),
  );

  return value;
}

function endpoint(value: string, local: boolean): URL {
  const url = new URL(value);
  assert(
    ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
  );

  if (local) {
    assert(
      url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname) &&
        Number(url.port) > 1024 &&
        url.pathname === "/",
    );
  }

  return url;
}

async function base(repo: (typeof SNAPSHOTS)[number]): Promise<Env> {
  const file = await rootPath(path.join(config.baseRoot, repo + ".env"));
  const info = await fs.stat(file);
  assert(
    info.isFile() &&
      info.nlink === 1 &&
      (info.mode & 0o777) === 0o600 &&
      info.size > 0 &&
      info.size <= 131072,
  );
  const bytes = await fs.readFile(file);
  assert(!bytes.includes(0));
  const values = parse(bytes);
  assert(Object.keys(values).length > 0);

  return values;
}

async function packagesToken(): Promise<string> {
  // Installed beside the env snapshots by the worker's --qa-envs credential sync.
  const file = await rootPath(path.join(config.baseRoot, "github-packages.token"));
  const info = await fs.stat(file);
  assert(
    info.isFile() &&
      info.nlink === 1 &&
      (info.mode & 0o777) === 0o600 &&
      info.size > 0 &&
      info.size <= 4096,
  );
  const token = (await fs.readFile(file, "utf8")).trim();
  // A strict token shape also prevents injecting other npmrc settings.
  assert(/^(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,1024}$/u.test(token));

  return token;
}

function clientProfile(
  values: Env,
  webUrl: string,
  apiUrl: string,
  backendUrl: string,
  mode: string,
  signaling?: URL,
) {
  const safe = Object.fromEntries(
    Object.entries(values).filter(
      ([key]) =>
        key.startsWith("NEXT_PUBLIC_") && !/(PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE_KEY)/u.test(key),
    ),
  );

  const profile = {
    ...safe,
    ENVIRONMENT: mode,
    NEXT_PUBLIC_ENVIRONMENT: mode,
    BACKEND_URL: backendUrl,
    NEXT_PUBLIC_BACKEND_URL: apiUrl,
    NEXT_PUBLIC_API_URL: "/api/proxy",
    NEXT_PUBLIC_APP_URL: webUrl,
    // React Scan's non-production overlay intercepts pointer input in QA browsers.
    NEXT_PUBLIC_REACT_SCAN_DISABLED: "true",
  };

  if (!signaling) {
    return profile;
  }

  // Staging signaling cannot verify tickets signed with a local run's secret.
  return {
    ...profile,
    NEXT_PUBLIC_SIGNALING_URL: `ws://${signaling.host}`,
    NEXT_PUBLIC_SIGNALING_HTTP_URL: `http://${signaling.host}`,
  };
}

function serialize(values: Env): string {
  return (
    Object.entries(values)
      .map(([key, value]) => {
        assert(/^[A-Z][A-Z0-9_]*$/u.test(key));

        if (/^[A-Za-z0-9_./:@%+-]*$/u.test(value)) {
          return key + "=" + value;
        }

        for (const quote of ["'", "`", '"']) {
          const encoded = `${key}=${quote}${value}${quote}`;

          if (parse(encoded)[key] === value) {
            return encoded;
          }
        }

        throw new Error("Env value cannot be preserved by dotenv serialization");
      })
      .join("\n") + "\n"
  );
}

function redact(value: string): string {
  let output = value;

  for (const secret of current().secrets.toSorted((a, b) => b.length - a.length)) {
    output = output.split(secret).join("[REDACTED]");
  }

  return output.replace(/(Bearer\s+)[A-Za-z0-9._-]+/giu, "$1[REDACTED]");
}

async function persist() {
  // Only cleanup coordinates are durable; env content is confined to private profiles.
  await fs.writeFile(
    path.join(config.stateRoot, "active.json"),
    JSON.stringify({
      id: current().id,
      directory: current().directory,
      mounts: current().mounts,
      workspace: current().workspace,
      staging: current().staging,
    }),
    { mode: 0o600 },
  );
}

// Bind the opened checkout (not its name) into the root-only run directory. Docker
// resolves bind sources by path, so it must never see a path the agent can swap.
async function stage(): Promise<void> {
  const staging = path.join(current().directory, "workspace");
  await fs.mkdir(staging, { mode: 0o700 });
  current().staging = staging;
  await persist();
  // Left shared like its parent: unmounting it must also reach propagated copies.
  // Cleanup removes env mounts (and their propagated copies) before chowning it.
  await checked(["mount", "--no-canonicalize", "--bind", descriptor(current().handle), staging]);
  const [opened, bound] = await Promise.all([current().handle.stat(), fs.stat(staging)]);
  assert(opened.dev === bound.dev && opened.ino === bound.ino);
}

function stagedCheckout(): string {
  const staging = current().staging;
  assert(staging !== undefined);

  return staging;
}

async function mountedProfile(repo: Repository, values: Env): Promise<void> {
  const source = path.join(current().directory, repo + ".env");
  await fs.writeFile(source, serialize(values), {
    mode: repo === "client" ? 0o444 : 0o600,
    flag: "wx",
  });

  if (repo === "client") {
    // The root service uses umask 0077. Set the sanitized profile's final
    // permissions explicitly before exposing its read-only workspace mount.
    await fs.chmod(source, 0o444);
  }

  await mountedFile(repo, source);
  current().profiles[repo] = { source, values };
}

async function mountedFile(repo: Repository, source: string): Promise<void> {
  const target = path.join(current().workspace, repo, ".env");
  // Record the target before allocation, including empty mountpoint placeholders.
  current().mounts.push(target);
  await persist();
  // A read-only bind in the root-only run directory; binding it again keeps it read-only,
  // so the agent-visible mount never needs a remount by an agent-controlled path.
  const readonly = path.join(current().directory, `mount-${repo}.env`);
  await fs.writeFile(readonly, "", { mode: 0o600, flag: "wx" });
  await checked(["mount", "--bind", source, readonly]);
  await checked(["mount", "-o", "remount,bind,ro", readonly]);
  const directory = await entry(current().handle, repo, DIRECTORY);

  try {
    await agentDirectory(directory);

    const placeholder = await entry(
      directory,
      ".env",
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );

    try {
      await checked(["mount", "--no-canonicalize", "--bind", readonly, descriptor(placeholder)]);
    } finally {
      await placeholder.close();
    }
  } finally {
    await directory.close();
  }
}

async function create(
  name: string,
  image: string,
  env: Env,
  extra: ContainerOptions = {},
): Promise<void> {
  await checked(["docker", "image", "inspect", image]).catch(() =>
    checked(["docker", "pull", image], 600000),
  );
  await dockerCreate(name, {
    Image: image,
    Env: Object.entries(env).map(([key, value]) => key + "=" + value),
    Labels: { [MANAGED]: "1", [RUN]: current().id },
    HostConfig: { NetworkMode: current().network, LogConfig: { Type: "none" }, ...extra.host },
    ...extra.container,
  });
  await checked(["docker", "start", name]);
}

// oxlint-disable eslint/no-await-in-loop -- readiness probes must wait for the preceding result
async function ready(name: string, args: string[]): Promise<void> {
  const deadline = Date.now() + 60000;

  while (true) {
    const result = await command(["docker", "exec", name, ...args], 5000);

    if (result.exitCode === 0) {
      return;
    }

    assert(Date.now() < deadline);
    await delay(100);
  }
}

// oxlint-enable eslint/no-await-in-loop

// /proc/self/mountinfo field 5 is the mount point, with octal escapes for whitespace and "\\".
async function mountPoints(): Promise<string[]> {
  const table = await fs.readFile("/proc/self/mountinfo", "utf8");

  return table
    .split("\n")
    .filter(Boolean)
    .map((line) =>
      line
        .split(" ")[4]
        .replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))),
    );
}

// Bind mounts expose their source inode, so these identify this run's env mounts.
async function runFiles(directory: string): Promise<Set<string>> {
  const identities = new Set<string>();
  let names: string[] = [];

  try {
    names = await fs.readdir(directory);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }

  for (const name of names) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a short, root-only directory
    const info = await fs.stat(path.join(directory, name));

    if (info.isFile()) {
      identities.add(`${info.dev}:${info.ino}`);
    }
  }

  return identities;
}

async function releaseEnv(parent: string, identities: Set<string>): Promise<void> {
  const directory = await openWorkspace(parent);

  try {
    const env = await entry(directory, ".env", constants.O_RDONLY);

    try {
      const info = await env.stat();

      if (!identities.has(`${info.dev}:${info.ino}`)) {
        return;
      }

      // Lazy: the descriptor that names the mount keeps it busy until closed.
      await checked(["umount", "--no-canonicalize", "-l", descriptor(env)]);
    } finally {
      await env.close();
    }
  } finally {
    await directory.close();
  }

  await removePlaceholder(parent);
}

// Only the empty root-owned file this service created, reached without following links.
async function removePlaceholder(parent: string): Promise<void> {
  const directory = await openWorkspace(parent);

  try {
    const placeholder = `/proc/self/fd/${directory.fd}/.env`;
    const info = await fs.lstat(placeholder).catch(() => undefined);

    if (info?.isFile() && info.uid === 0 && info.size === 0) {
      await fs.unlink(placeholder);
    }
  } finally {
    await directory.close();
  }
}

// Before staging (or after a reboot dropped it) no app container ever ran with
// root on this checkout; validate its path as before and fail closed on a swap.
async function unstagedRoot(state: CleanupState): Promise<string | undefined> {
  const root =
    state.workspace ?? (state.mounts[0] ? path.dirname(path.dirname(state.mounts[0])) : undefined);

  return root === undefined ? undefined : await workspace(root);
}

// oxlint-disable eslint/no-await-in-loop -- remove containers before networks/volumes, then unmount envs
async function cleanup(state: CleanupState): Promise<void> {
  // Inspect labels independently, so partial preparation or a killed service is recoverable.
  for (const [kind, listing, removal] of [
    ["container", ["ls", "-aq"], ["rm", "-f"]],
    ["network", ["ls", "-q"], ["rm"]],
    ["volume", ["ls", "-q"], ["rm"]],
  ] satisfies [string, string[], string[]][]) {
    const ids = await checked(["docker", kind, ...listing, "--filter", `label=${RUN}=${state.id}`]);

    if (ids) {
      await checked(["docker", kind, ...removal, ...ids.split(/\s+/u)]);
    }
  }

  assert(state.directory.startsWith(config.stateRoot + "/"));
  // The agent may have moved or replaced its checkout, so recorded paths are only
  // hints. Find this run's env mounts by the files they expose instead.
  const identities = await runFiles(state.directory);

  for (const target of await mountPoints()) {
    if (target.startsWith(config.workspaceRoot + "/") && path.basename(target) === ".env") {
      await releaseEnv(path.dirname(target), identities);
    }
  }

  // Placeholders whose mount never happened (a crash between the two steps).
  for (const target of state.mounts) {
    await removePlaceholder(path.dirname(target)).catch(() => {});
  }

  // App containers write as root so private backend envs remain outside the
  // native agent's UID. Return generated files to that UID before acknowledging
  // cleanup, including crash recovery. Never follow checkout symlinks. The staged
  // bind is the validated checkout itself, wherever the agent has moved it.
  const { staging } = state;

  const root =
    staging !== undefined && (await command(["mountpoint", "-q", staging])).exitCode === 0
      ? staging
      : await unstagedRoot(state);

  if (root) {
    await checked([
      "chown",
      "-R",
      "-P",
      "--no-dereference",
      "--preserve-root",
      "--",
      `${config.uid}:${config.gid}`,
      root,
    ]);
  }

  // Root-only mounts in the run directory: the staged checkout and read-only env sources.
  for (const target of (await mountPoints()).toSorted((a, b) => b.length - a.length)) {
    if (target.startsWith(state.directory + "/")) {
      await checked(["umount", target]);
    }
  }

  await fs.rm(state.directory, { recursive: true, force: true });
  await fs.rm(path.join(config.stateRoot, "active.json"), { force: true });

  if (active?.id === state.id) {
    await active.handle.close().catch(() => {});
    active = undefined;
  }
}

// oxlint-enable eslint/no-await-in-loop

async function prepare(request: PrepareRequest): Promise<RuntimeResult> {
  assert(
    !active &&
      /^[0-9a-f-]{36}$/u.test(request.runId) &&
      request.client === "local" &&
      ["local", "staging"].includes(request.backend),
  );
  const root = await workspace(request.workspace);
  const startTime = await owner(request.ownerPid);

  const web = endpoint(request.webUrl, true),
    api = endpoint(request.apiUrl, request.backend === "local");

  assert(web.port !== api.port || request.backend !== "local");
  assert((request.signalingUrl !== undefined) === (request.backend === "local"));

  const signaling =
    request.signalingUrl === undefined ? undefined : endpoint(request.signalingUrl, true);

  assert(!signaling || ![web.port, api.port].includes(signaling.port));

  // Validate every required snapshot before allocating anything.
  const [clientBase, serverBase, parserBase, socialBase] = await Promise.all(SNAPSHOTS.map(base));

  const token = await packagesToken();

  const bases = {
    client: clientBase,
    server: serverBase,
    parser: parserBase,
    "social-data-package": socialBase,
  };

  const id = request.runId;
  const checkout = await openWorkspace(root);
  active = {
    id,
    workspace: root,
    handle: checkout,
    directory: path.join(config.stateRoot, id),
    ownerPid: request.ownerPid,
    startTime,
    created: Date.now(),
    mounts: [],
    profiles: {},
    apps: {},
    jobs: {},
    secrets: [
      token,
      ...Object.values(bases).flatMap((values) =>
        Object.entries(values)
          .filter(
            ([key, value]) =>
              !key.startsWith("NEXT_PUBLIC_") &&
              /(KEY|SECRET|PASSWORD|TOKEN|PASS)/u.test(key) &&
              value.length >= 4,
          )
          .map(([, value]) => value),
      ),
    ],
    network: "factory-qa-" + id,
    backend: request.backend,
    webPort: web.port,
    apiPort: api.port,
    signalingPort: signaling?.port,
    abort: new AbortController(),
  };

  try {
    await fs.mkdir(current().directory, { mode: 0o700 });
    await stage();
    await fs.writeFile(path.join(current().directory, "empty.env"), "", { mode: 0o600 });
    // Root-only like backend profiles (app containers run as root); removed with this directory.
    await fs.writeFile(
      path.join(current().directory, "npmrc"),
      `//npm.pkg.github.com/:_authToken=${token}\n`,
      { mode: 0o600, flag: "wx" },
    );
    await persist();
    await checked([
      "docker",
      "network",
      "create",
      "--label",
      `${RUN}=${id}`,
      "--label",
      `${MANAGED}=1`,
      current().network,
    ]);
    let dependencies: string[] = [];

    if (request.backend === "local") {
      const postgres = "qa-pg-" + id,
        redis = "qa-redis-" + id;

      const password = randomBytes(32).toString("hex");
      // Signs the server's collab tickets; local signaling must verify them.
      const collabSecret = randomBytes(32).toString("hex");
      current().secrets.push(password, collabSecret);
      const volume = "qa-pg-data-" + id;
      await checked([
        "docker",
        "volume",
        "create",
        "--label",
        `${RUN}=${id}`,
        "--label",
        `${MANAGED}=1`,
        volume,
      ]);
      await create(
        postgres,
        IMAGES.postgres,
        { POSTGRES_USER: "factory_qa", POSTGRES_DB: "factory_qa", POSTGRES_PASSWORD: password },
        {
          host: {
            Mounts: [{ Type: "volume", Source: volume, Target: "/var/lib/postgresql/data" }],
          },
        },
      );
      await create(redis, IMAGES.redis, {});
      await ready(postgres, [
        "psql",
        "-U",
        "factory_qa",
        "-d",
        "factory_qa",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        "CREATE EXTENSION IF NOT EXISTS vector",
      ]);
      await ready(redis, ["redis-cli", "ping"]);
      dependencies = ["postgres", "redis"];
      await mountedProfile("server", {
        ...bases.server,
        DB_HOST: postgres,
        DB_PORT: "5432",
        DB_USER: "factory_qa",
        DB_NAME: "factory_qa",
        DB_PASS: password,
        DB_SSL_ENABLED: "false",
        DB_SSL_REJECT_UNAUTHORIZED: "false",
        DB_SYNC: "false",
        REDIS_HOST: redis,
        REDIS_PORT: "6379",
        REDIS_PASSWORD: "",
        APP_PORT: api.port,
        CLIENT_URL: request.webUrl,
        SERVER_URL: request.apiUrl,
        COOKIE_DOMAIN: "",
        NODE_ENV: "local",
        ENV_FILE_PATH: "/workspace/server/.env",
        COLLAB_JWT_SECRET: collabSecret,
      });
      await mountedProfile("parser", {
        ...bases.parser,
        // The server enqueues parser-transcribe on its Redis; the parser must read it there.
        REDIS_HOST: redis,
        REDIS_PORT: "6379",
        REDIS_PASSWORD: "",
        REDIS_MAIN_SERVICE_HOST: redis,
        REDIS_MAIN_SERVICE_PORT: "6379",
        REDIS_MAIN_SERVICE_PASSWORD: "",
        NODE_ENV: "local",
        ENVIROMENT_FILE_PATH: "/workspace/parser/.env",
      });
      await mountedProfile("social-data-package", bases["social-data-package"]);
      assert(signaling !== undefined);
      await mountedProfile("signaling", { PORT: signaling.port, COLLAB_JWT_SECRET: collabSecret });
    } else {
      // Docker must not create untracked host files under the workspace bind.
      // Empty private placeholders expose no backend env and are removed on release.
      const empty = path.join(current().directory, "empty.env");
      await mountedFile("server", empty);
      await mountedFile("parser", empty);
      await mountedFile("social-data-package", empty);
      await mountedFile("signaling", empty);
    }

    // Both client profiles are prepared from the same snapshot; only the selected one is exposed.
    const localApi = `http://qa-app-server-${id}:${api.port}`;

    const stageApi =
      request.backend === "staging"
        ? request.apiUrl
        : config.stagingApiUrl || "https://api.staging.example.com";

    const profiles = {
      staging: clientProfile(bases.client, request.webUrl, stageApi, stageApi, "staging"),
      local: clientProfile(
        bases.client,
        request.webUrl,
        request.apiUrl,
        localApi,
        "local",
        signaling,
      ),
    };

    await Promise.all(
      Object.entries(profiles).map(async ([mode, values]) => {
        await fs.writeFile(
          path.join(current().directory, `client-${mode}.env`),
          serialize(values),
          { mode: 0o600 },
        );
      }),
    );
    await mountedProfile("client", profiles[request.backend]);

    return {
      runId: id,
      dependencies,
      clientProfile: request.backend,
      webUrl: request.webUrl,
      apiUrl: request.apiUrl,
    };
  } catch (error) {
    await cleanup(current());
    throw error;
  }
}

async function app(repo: Repository): Promise<string> {
  const profile = current().profiles[repo];
  assert(profile !== undefined);
  const existing = current().apps[repo];

  if (existing !== undefined) {
    return existing;
  }

  const name = `qa-app-${repo}-${current().id}`;

  const port =
    repo === "client"
      ? current().webPort
      : repo === "server"
        ? current().apiPort
        : repo === "signaling"
          ? current().signalingPort
          : undefined;

  const packages = PACKAGE_REPOSITORIES.has(repo);

  const host: DockerHost = {
    Mounts: [
      { Type: "bind", Source: stagedCheckout(), Target: "/workspace" },
      ...REPOSITORIES.map((repository) => ({
        Type: "bind" as const,
        Source: repository === repo ? profile.source : path.join(current().directory, "empty.env"),
        Target: `/workspace/${repository}/.env`,
        ReadOnly: true,
      })),
      ...(packages
        ? [
            {
              Type: "bind" as const,
              Source: path.join(current().directory, "npmrc"),
              Target: NPM_USERCONFIG,
              ReadOnly: true,
            },
          ]
        : []),
    ],
    CapDrop: ["ALL"],
    CapAdd: ["DAC_OVERRIDE", "FOWNER"],
    SecurityOpt: ["no-new-privileges"],
    // Server migrations and ts-jest type-check the whole project; 3 and 4 GiB were OOM-killed.
    Memory: (repo === "client" || repo === "server" ? 6 : 3) * 1024 ** 3,
    PidsLimit: 1024,
  };

  const container: NonNullable<ContainerOptions["container"]> = {
    WorkingDir: `/workspace/${repo}`,
    Cmd: ["sleep", "infinity"],
  };

  if (port) {
    host.PortBindings = { [port + "/tcp"]: [{ HostIp: "127.0.0.1", HostPort: port }] };
    container.ExposedPorts = { [port + "/tcp"]: {} };
  }

  // The token stays in the mounted user config, never in container env or repository envs.
  const env = packages
    ? { ...profile.values, NPM_CONFIG_USERCONFIG: NPM_USERCONFIG }
    : profile.values;

  await create(name, IMAGES[repo], env, { host, container });
  current().apps[repo] = name;

  return name;
}

async function inspectJob(container: string, pid = "", exit = "") {
  const output = await checked([
    "docker",
    "exec",
    container,
    "node",
    "-e",
    `const fs=require('node:fs');
function read(path) { try { return fs.readFileSync(path,'utf8'); } catch { return ''; } }
const [pidPath,exitPath]=process.argv.slice(1);
const pid=Number(read(pidPath));
const finished=read(exitPath).trim();
let running=false;
if(pid>0) { try { process.kill(pid,0); running=true; } catch {} }
const counters=read('/sys/fs/cgroup/memory.events') || read('/sys/fs/cgroup/memory/memory.oom_control');
const counter=counters.match(/^oom_kill ([0-9]+)$/m);
console.log(JSON.stringify({started:pid>0,running,exitCode:finished===''?null:Number(finished),oomKills:counter?Number(counter[1]):null}));`,
    pid,
    exit,
  ]);

  return v.parse(
    v.strictObject({
      started: v.boolean(),
      running: v.boolean(),
      exitCode: v.nullable(v.number()),
      oomKills: v.nullable(v.number()),
    }),
    JSON.parse(output),
  );
}

async function jobStatus(jobId: string): Promise<JobStatus> {
  const job = current().jobs[jobId];
  assert(job !== undefined);

  if (job.receipt) {
    return job.receipt;
  }

  const container = current().apps[job.repository];
  assert(container !== undefined);
  const info = await inspectJob(container, job.pid, job.exit).catch(() => undefined);

  const state = !info
    ? "unavailable"
    : info.exitCode !== null
      ? "exited"
      : info.running
        ? "running"
        : info.started
          ? "exited"
          : "starting";

  const oomKillCount =
    info?.oomKills !== null && info?.oomKills !== undefined && job.oomBefore !== null
      ? Math.max(0, info.oomKills - job.oomBefore)
      : null;

  const receipt: JobStatus = {
    jobId,
    repository: job.repository,
    state,
    processExitCode: info?.exitCode ?? null,
    oomKillCount,
    oomKilled: oomKillCount === null ? null : state === "exited" && oomKillCount > 0,
  };

  if (state === "exited") {
    job.receipt = receipt;
  }

  return receipt;
}

async function jobReceipts(repository?: Repository): Promise<JobStatus[]> {
  const selected = [];

  for (const [jobId, job] of Object.entries(current().jobs)) {
    if (repository === undefined || job.repository === repository) {
      selected.push(jobId);
    }
  }

  return await Promise.all(selected.map(async (jobId) => await jobStatus(jobId)));
}

// Terminates every live process in a foreground run's session (setsid makes the wrapper
// shell its leader, so npm/sh/node descendants share its session id), SIGTERM then SIGKILL.
const REAPER = `const fs=require('node:fs');
const file=process.argv[1];
function read() { try { return Number(fs.readFileSync(file,'utf8')); } catch { return 0; } }
function members(sid) {
  const pids=[];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const stat=fs.readFileSync('/proc/'+name+'/stat','utf8');
      const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
      if (fields[0]!=='Z' && Number(fields[3])===sid) pids.push(Number(name));
    } catch {}
  }
  return pids;
}
function signal(sid,name) { for (const pid of members(sid)) { try { process.kill(pid,name); } catch {} } }
const sleep=(ms)=>new Promise((resolve)=>setTimeout(resolve,ms));
(async()=>{
  let sid=read();
  // An interrupted docker exec client may race the wrapper's first write.
  for (let waited=0; !(sid>1) && waited<2000; waited+=100) { await sleep(100); sid=read(); }
  if (sid>1) {
    signal(sid,'SIGTERM');
    for (let waited=0; members(sid).length && waited<5000; waited+=100) await sleep(100);
    signal(sid,'SIGKILL');
    for (let waited=0; members(sid).length && waited<2000; waited+=100) await sleep(100);
  }
  fs.rmSync(file,{force:true});
})();`;

async function run(container: string, args: string[], cancel: AbortSignal) {
  const pid = "/tmp/factory-qa-run-" + randomUUID() + ".pid";
  const signal = AbortSignal.any([current().abort.signal, cancel]);

  try {
    return await command(
      [
        "docker",
        "exec",
        container,
        "setsid",
        "-w",
        "sh",
        "-c",
        'pid="$1"; shift; printf "%s\\n" "$$" >"$pid"; "$@"; code=$?; exit "$code"',
        "factory-run",
        pid,
        ...args,
      ],
      1200000,
      signal,
    );
  } finally {
    // docker exec only kills its local client. A run owns nothing after it returns, so
    // timeouts, disconnects, releases and leftover background children all end here.
    await command(["docker", "exec", container, "node", "-e", REAPER, pid], 30000).catch(
      () => undefined,
    );
  }
}

async function handle(request: RuntimeRequest, cancel: AbortSignal): Promise<RuntimeResult> {
  if (request.action === "get_active_deployment" || request.action === "list_recent_deployments") {
    if (!config.deploymentConfigPath) {
      return {
        repository: request.repository,
        observedAt: new Date().toISOString(),
        status: "unconfigured",
      };
    }

    // Credential sync follows helper startup; read the current private snapshot.
    const deploymentPath = await rootPath(config.deploymentConfigPath);
    const deploymentInfo = await fs.lstat(deploymentPath);

    assert(
      deploymentInfo.isFile() &&
        !(deploymentInfo.mode & 0o077) &&
        deploymentInfo.size <= 128 * 1024,
    );

    const catalog = new DeploymentCatalog(
      v.parse(
        DEPLOYMENT_CONFIGURATION_SCHEMA,
        JSON.parse(await fs.readFile(deploymentPath, "utf8")),
      ),
    );

    return await catalog.lookup(request);
  }

  if (request.action === "status") {
    return { cleaned: active === undefined };
  }

  if (request.action === "prepare") {
    return await prepare(request);
  }

  if (request.action === "release" && !active) {
    return { cleaned: true };
  }

  assert(active !== undefined && current().id === request.runId);

  if (request.action === "release") {
    const jobs = await jobReceipts();
    await cleanup(current());

    return { cleaned: true, jobs };
  }

  assert(["run", "start", "logs", "job-status", "stop"].includes(request.action));

  if (request.action === "job-status") {
    assert(current().jobs[request.jobId]?.repository === request.repository);

    return await jobStatus(request.jobId);
  }

  const container = await app(request.repository);

  if (request.action === "stop") {
    const jobs = await jobReceipts(request.repository);
    await checked(["docker", "rm", "-f", container]);

    for (const receipt of jobs) {
      if (receipt.state === "running" || receipt.state === "starting") {
        receipt.state = "stopped";
      }

      current().jobs[receipt.jobId].receipt = receipt;
    }

    delete current().apps[request.repository];

    return { stopped: true, jobs };
  }

  if (request.action === "logs") {
    const job = current().jobs[request.jobId];
    assert(job !== undefined && job.repository === request.repository);
    const result = await command(["docker", "exec", container, "tail", "-c", "65536", job.log]);

    return { ...result, output: redact(result.output) };
  }

  assert("command" in request);
  assert(
    Array.isArray(request.command) &&
      request.command.length > 0 &&
      request.command.length <= 128 &&
      request.command.every((part) => !part.includes("\0") && part.length < 65536),
  );

  if (request.action === "start") {
    const jobId = randomUUID(),
      log = "/tmp/factory-qa-" + jobId + ".log";

    const pid = "/tmp/factory-qa-" + jobId + ".pid";
    const exit = "/tmp/factory-qa-" + jobId + ".exit";
    const oomBefore = (await inspectJob(container)).oomKills;

    await checked([
      "docker",
      "exec",
      "-d",
      container,
      "sh",
      "-c",
      'log="$1"; pid="$2"; receipt="$3"; shift 3; printf "%s\\n" "$$" >"$pid"; "$@" >"$log" 2>&1; code=$?; printf "%s\\n" "$code" >"$receipt"; exit "$code"',
      "factory-start",
      log,
      pid,
      exit,
      ...request.command,
    ]);
    current().jobs[jobId] = { repository: request.repository, log, pid, exit, oomBefore };

    return { jobId };
  }

  const result = await run(container, request.command, cancel);

  return { ...result, output: redact(result.output) };
}

async function main() {
  assert(process.getuid?.() === 0);
  config = v.parse(
    CONFIG_SCHEMA,
    JSON.parse(await fs.readFile(await rootPath(process.argv[2]), "utf8")),
  );

  assert(
    Number.isSafeInteger(config.uid) &&
      config.uid > 0 &&
      Number.isSafeInteger(config.gid) &&
      config.gid > 0,
  );

  await rootPath(path.dirname(config.stateRoot));
  await fs.mkdir(config.stateRoot, { mode: 0o700, recursive: true });
  await rootPath(config.stateRoot);

  try {
    const stale = v.parse(
      CLEANUP_SCHEMA,
      JSON.parse(await fs.readFile(path.join(config.stateRoot, "active.json"), "utf8")),
    );

    await cleanup(stale);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }

  await rootPath(path.dirname(config.socket));
  await fs.rm(config.socket, { force: true });
  server = net.createServer((socket) => {
    let input = "";
    let received = false;
    // Clients never half-close before the reply, so EOF or reset means the caller is gone.
    const cancel = new AbortController();
    socket.setTimeout(1200000, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("close", () => cancel.abort());
    socket.on("data", (chunk) => {
      // Keep reading after the request line so a disconnect is observed during execution.
      if (received) {
        return;
      }

      input += chunk.toString("utf8");

      if (input.length > 262144) {
        socket.destroy();

        return;
      }

      if (!input.includes("\n")) {
        return;
      }

      received = true;
      let request: RuntimeRequest | undefined;

      try {
        request = v.parse(REQUEST_SCHEMA, JSON.parse(input.split("\n", 1)[0]));
      } catch {
        request = undefined;
      }

      if (request?.action === "release" && active?.id === request.runId) {
        // Interrupt foreground execution before queuing ordered teardown.
        active.abort.abort();
      }

      serial = serial.then(async () => {
        try {
          assert(request !== undefined);
          const result = await handle(request, cancel.signal);
          socket.end(JSON.stringify({ ok: true, result }) + "\n");
        } catch {
          socket.end(
            JSON.stringify({
              ok: false,
              error: "QA app runtime operation failed; inspect private host preparation",
            }) + "\n",
          );
        }

        return undefined;
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.socket, resolve);
  });
  await fs.chown(config.socket, 0, config.gid);
  await fs.chmod(config.socket, 0o660);

  let watching = false;

  const watchdog = setInterval(() => {
    if (!active || watching) {
      return;
    }

    watching = true;
    const state = current();
    void owner(state.ownerPid)
      .then(
        (value) => value === state.startTime,
        () => false,
      )
      .then((alive) => {
        if (active?.id === state.id && (!alive || Date.now() - state.created > 3600000)) {
          // Interrupt foreground execution before queuing ordered teardown.
          state.abort.abort();
          serial = serial
            .then(async () => {
              if (active?.id === state.id) {
                await cleanup(state);
              }

              return undefined;
            })
            .catch(() => process.exit(1));
        }

        return undefined;
      })
      .finally(() => {
        watching = false;
      });
  }, 1000);

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      clearInterval(watchdog);
      server.close();
      active?.abort.abort();
      serial = serial
        .then(async () => {
          if (active) {
            await cleanup(current());
          }

          return undefined;
        })
        .then(
          () => process.exit(0),
          () => process.exit(1),
        );
    });
  }
}

main().catch(() => {
  console.error("QA app runtime startup failed; inspect private host preparation");
  process.exit(1);
});
