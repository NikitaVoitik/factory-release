// Offline demo: one ticket through the real coordinator, with a failed QA run and a repair.
//
// Real code under demonstration: the SQLite store and its migrations, the workflow state
// machine, the dispatcher, the coordinator HTTP API with per-attempt credentials, the
// software publisher, QA report assembly, evidence packaging, the S3 upload and the
// coordinator-side evidence verifier.
//
// Local stand-ins: the Notion board (an object in memory), GitHub (a bare Git repository
// plus scripted `gh` replies) and S3 (an in-memory HTTP server). Stubbed: both Codex
// agents. No model is called.
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { S3Client } from "@aws-sdk/client-s3";
import * as v from "valibot";
import { createCoordinatorServer } from "../src/api/coordinator-server.ts";
import { CoordinatorRunner } from "../src/coordinator/coordinator-runner.ts";
import {
  LocalDispatcher,
  type LaunchRequest,
  type WorkerAuthorization,
  type WorkerHandle,
  type WorkerLauncher,
} from "../src/dispatcher/local-dispatcher.ts";
import { qaArtifactDirectory } from "../src/dispatcher/local-qa-process-launcher.ts";
import type { NotionTaskStatus, NotionTaskStatusSink } from "../src/notion/notion-task-source.ts";
import { githubOrganization } from "../src/organization-settings.ts";
import { openFactoryDatabase } from "../src/persistence/database.ts";
import { TaskStore } from "../src/persistence/task-store.ts";
import type { TaskInput } from "../src/tasks/task-input.ts";
import type { OutputCommandRunner } from "../src/worker/command-runner.ts";
import { taskBranch } from "../src/worker/git-repository.ts";
import { finalizeQaArtifacts } from "../src/worker/qa-artifacts.ts";
import { S3QaEvidenceVerifier } from "../src/worker/qa-evidence-verifier.ts";
import {
  QA_CHECK_JOURNAL_FILENAME,
  assembleQaReport,
  parseQaReport,
  type QaAgentReport,
  type QaReport,
} from "../src/worker/qa-report.ts";
import { runQaWorker, type QaAgent } from "../src/worker/qa-worker.ts";
import { GitHubSoftwarePublisher } from "../src/worker/software-publisher.ts";
import { runSoftwareWorker, type SoftwareAgent } from "../src/worker/software-worker.ts";

const exec = promisify(execFile);

const REPOSITORY = "server";

const SOURCE_FILE = "src/order-total.mjs";

const BUCKET = "demo-qa-evidence";

const organization = githubOrganization();

const repositoryName = `${organization}/${REPOSITORY}`;

const root = await mkdtemp(join(tmpdir(), "factory-demo-"));

const paths = {
  database: join(root, "factory.sqlite"),
  gitConfig: join(root, "gitconfig"),
  github: join(root, "github"),
  remote: join(root, "github", organization, `${REPOSITORY}.git`),
  seed: join(root, "seed"),
  softwareWorkspace: join(root, "software-workspace", REPOSITORY),
  qaWorkspace: join(root, "qa-workspace", REPOSITORY),
  artifacts: join(root, "artifacts"),
};

let step = 0;

function heading(title: string): void {
  step += 1;
  console.log(`\n== ${step}. ${title}`);
}

function say(line: string): void {
  console.log(`   ${line}`);
}

function expectThat(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Demo check failed: ${message}`);
  }
}

// ---------------------------------------------------------------------------------------
// Stand-in: Git and GitHub. Git commands are real. Network commands that name github.com
// are redirected to a bare repository on disk, and `gh` calls are answered from memory.
// ---------------------------------------------------------------------------------------

const gitEnvironment: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: root,
  GIT_CONFIG_GLOBAL: paths.gitConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

const githubRewrite = `url.${pathToFileURL(paths.github).href}/.insteadOf=https://github.com/`;

async function git(directory: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-c", githubRewrite, "-C", directory, ...args], {
    env: gitEnvironment,
  });

  return stdout.trim();
}

interface DemoPullRequest {
  readonly number: number;
  readonly branch: string;
  readonly url: string;
}

const pullRequests: DemoPullRequest[] = [];

function option(args: readonly string[], name: string): string {
  const value = args[args.indexOf(name) + 1];

  if (!args.includes(name) || value === undefined) {
    throw new Error(`The GitHub stand-in expected ${name}`);
  }

  return value;
}

async function pullRequestHead(pullRequest: DemoPullRequest): Promise<string> {
  return git(paths.remote, "rev-parse", `refs/heads/${pullRequest.branch}`);
}

async function githubReply(args: readonly string[]): Promise<string | null> {
  const command = args.slice(0, 2).join(" ");

  if (command === "pr list") {
    const open = pullRequests.filter((candidate) => candidate.branch === option(args, "--head"));

    return JSON.stringify(open.map(({ url }) => ({ url })));
  }

  if (command === "pr create") {
    const number = pullRequests.length + 1;
    const url = `https://github.com/${repositoryName}/pull/${number}`;

    pullRequests.push({ number, branch: option(args, "--head"), url });

    return url;
  }

  if (command === "pr edit") {
    return "";
  }

  const pullRequest = pullRequests.find(
    (candidate) => args[1] === `repos/${repositoryName}/pulls/${candidate.number}`,
  );

  if (args[0] !== "api" || !pullRequest) {
    return null;
  }

  // The head comes from the repository, so a push that did not land cannot be reported.
  return JSON.stringify({
    html_url: pullRequest.url,
    state: "open",
    head: {
      ref: pullRequest.branch,
      sha: await pullRequestHead(pullRequest),
      repo: { full_name: repositoryName },
    },
    base: { repo: { full_name: repositoryName } },
  });
}

const commandRunner: OutputCommandRunner = {
  async read(executable, args) {
    if (executable === "gh") {
      return githubReply(args);
    }

    // `git remote get-url` must keep showing the github.com address the publisher checks.
    const redirected =
      executable === "git" && args[2] !== "remote" ? ["-c", githubRewrite, ...args] : args;

    try {
      const { stdout } = await exec(executable, redirected, { env: gitEnvironment });

      return stdout.trim();
    } catch {
      return null;
    }
  },
  async run(executable, args, input) {
    return (await this.read(executable, args, input)) !== null;
  },
};

// ---------------------------------------------------------------------------------------
// Stand-in: the Notion board. One ticket with a status column. The factory writes the
// status after each attempt, and a status of "Prepped" or "QA Failed" is what admits the
// next QA or repair attempt, as on the real board.
// ---------------------------------------------------------------------------------------

const ticket = {
  source: "notion",
  sourceId: "demo-ticket-page",
  externalId: "ECM-1",
  title: "Apply percentage discount codes to the order total",
  description:
    "orderTotal(subtotalCents, discountPercent) returns the discounted total in cents. " +
    "Without a code the total is unchanged. A code can never make the total negative.",
  taskTypes: ["Feature"],
} as const satisfies TaskInput;

const board = { status: "Ready for dev", editedAt: new Date().toISOString() };

const boardSink: NotionTaskStatusSink = {
  async updateStatus(_pageId: string, status: NotionTaskStatus): Promise<void> {
    board.status = status;
    board.editedAt = new Date().toISOString();
    say(`[stand-in Notion board] the factory set the ticket status to "${status}"`);
  },
};

// ---------------------------------------------------------------------------------------
// Stand-in: S3. Path-style PUT and GET kept in memory.
// ---------------------------------------------------------------------------------------

const objects = new Map<string, Buffer>();

const s3 = createServer((request, response) => {
  void (async () => {
    const key = decodeURIComponent(new URL(request.url ?? "/", "http://s3.local").pathname);

    if (request.method === "PUT") {
      const body = await buffer(request);

      if (request.headers["if-none-match"] !== "*" || objects.has(key)) {
        response.writeHead(412).end();

        return;
      }

      objects.set(key, body);
      response.writeHead(200, { etag: '"demo"' }).end();

      return;
    }

    const object = objects.get(key);

    if (request.method !== "GET" || !object) {
      response.writeHead(404).end("<Error><Code>NoSuchKey</Code></Error>");

      return;
    }

    response.writeHead(200, { "content-length": String(object.length) }).end(object);
  })().catch(() => response.writeHead(500).end());
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return `http://127.0.0.1:${v.parse(v.object({ port: v.number() }), server.address()).port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

// ---------------------------------------------------------------------------------------
// Stub: the software agent. In production this is a Codex model editing the checkout.
// Here the edits are scripted. Everything after the edit is the real publisher.
// ---------------------------------------------------------------------------------------

const FIRST_IMPLEMENTATION = `export function orderTotal(subtotalCents, discountPercent = 0) {
  return Math.round(subtotalCents * (1 - discountPercent / 100));
}
`;

const REPAIRED_IMPLEMENTATION = `export function orderTotal(subtotalCents, discountPercent = 0) {
  const percent = Math.min(Math.max(discountPercent, 0), 100);

  return Math.round(subtotalCents * (1 - percent / 100));
}
`;

const publisher = new GitHubSoftwarePublisher(commandRunner);

const softwareAgent: SoftwareAgent = {
  async run(input) {
    const { task, qaReport } = input.request;
    const branch = taskBranch(task.id);
    const workspace = paths.softwareWorkspace;

    await git(workspace, "fetch", "origin");

    const published = await git(paths.remote, "branch", "--list", branch);

    await git(workspace, "checkout", "-B", branch, published ? `origin/${branch}` : "origin/main");

    const head = await git(workspace, "rev-parse", "HEAD");
    const failed = qaReport?.checks.filter((check) => check.status === "failed") ?? [];

    if (failed.length > 0) {
      say("[stub software agent] received the failed QA checks with the work order:");

      for (const check of failed) {
        say(`  - ${check.name}: expected ${check.expected}, observed ${check.observed}`);
      }
    }

    say(
      `[stub software agent] scripted edit of ${SOURCE_FILE} (${failed.length > 0 ? "repair" : "first implementation"}), no model call`,
    );
    await writeFile(
      join(workspace, SOURCE_FILE),
      failed.length > 0 ? REPAIRED_IMPLEMENTATION : FIRST_IMPLEMENTATION,
    );

    const publication = await publisher.publish(
      [
        {
          name: REPOSITORY,
          head,
          repository: { branch, path: workspace },
          description: {
            summary:
              failed.length > 0
                ? "Clamp the discount to 0-100% so the total cannot go negative."
                : "Apply a percentage discount to the order total.",
            testing: ["Scripted demo edit; the QA attempt runs the checks."],
          },
        },
      ],
      task,
      input.request,
    );

    const pushed = await git(workspace, "rev-parse", "HEAD");

    say(`[real publisher] committed and pushed ${pushed.slice(0, 12)} to ${branch}`);
    say(
      `[real publisher] pull request ${publication.publications[0]?.url}, head verified equal to the pushed commit`,
    );

    return publication;
  },
};

// ---------------------------------------------------------------------------------------
// Stub: the QA agent. In production this is a Codex model driving a browser with
// Playwright. Here it runs three scripted checks by executing the code at the commit
// under test. The checks are recorded in the same journal the real check tool writes, and
// the verdict is computed from that journal by the real report code.
// ---------------------------------------------------------------------------------------

const QA_CHECKS = [
  {
    name: "A 10% code reduces a 2000 cent order to 1800",
    call: "orderTotal(2000, 10)",
    expected: "1800",
  },
  { name: "No code leaves the total unchanged", call: "orderTotal(2000)", expected: "2000" },
  {
    name: "A code above 100% never makes the total negative",
    call: "orderTotal(2000, 150)",
    expected: "0",
  },
] as const;

const qaAgent: QaAgent = {
  async run(input): Promise<QaAgentReport> {
    const pullRequest = pullRequests.find(
      (candidate) => candidate.url === input.request.task.pullRequests.at(-1)?.url,
    );

    if (!pullRequest) {
      throw new Error("The task has no pull request to test");
    }

    const head = await pullRequestHead(pullRequest);

    await git(paths.qaWorkspace, "fetch", "origin");
    await git(paths.qaWorkspace, "checkout", "--detach", head);

    const commit = await git(paths.qaWorkspace, "rev-parse", "HEAD");

    say(`[stub QA agent] checked out pull request head ${commit.slice(0, 12)}, no model call`);
    await mkdir(join(input.artifactDirectory, "internal"), { recursive: true });
    await mkdir(join(input.artifactDirectory, "diagnostics"), { recursive: true });

    const moduleUrl = pathToFileURL(join(paths.qaWorkspace, SOURCE_FILE)).href;
    let journal = "";

    for (const [index, check] of QA_CHECKS.entries()) {
      const startedAt = new Date().toISOString();

      // eslint-disable-next-line no-await-in-loop -- checks run one after another, like a QA session
      const { stdout } = await exec(process.execPath, [
        "--input-type=module",
        "--eval",
        `import { orderTotal } from ${JSON.stringify(moduleUrl)}; console.log(${check.call});`,
      ]);

      const observed = stdout.trim();
      const status = observed === check.expected ? "passed" : "failed";
      const evidence = `diagnostics/check-${index + 1}.txt`;

      // eslint-disable-next-line no-await-in-loop -- evidence is written with its check
      await writeFile(
        join(input.artifactDirectory, evidence),
        `commit ${commit}\n$ ${check.call}\n${observed}\n`,
      );

      journal += `${JSON.stringify({
        event: "check_recorded",
        checkId: `check-${index + 1}`,
        startedAt,
        recordedAt: new Date().toISOString(),
        name: check.name,
        expected: check.expected,
        status,
        observed,
        evidence: [evidence],
      })}\n`;
      say(`  [${status}] ${check.name}: ${check.call} returned ${observed}`);
    }

    await appendFile(join(input.artifactDirectory, QA_CHECK_JOURNAL_FILENAME), journal);

    const report = assembleQaReport(
      { summary: "Ran the three order total checks.", outcome: null, blockingReason: null },
      journal,
      [{ repository: REPOSITORY, branch: null, commit }],
    );

    say(`[real report code] verdict computed from the check journal: ${report.outcome}`);

    return report;
  },
};

// ---------------------------------------------------------------------------------------
// The coordinator: real store, dispatcher and HTTP server. Workers run in this process
// and report back over HTTP with the credential issued for their attempt.
// ---------------------------------------------------------------------------------------

interface Coordinator {
  readonly url: string;
  readonly store: TaskStore;
  readonly runner: CoordinatorRunner;
  stop(): Promise<void>;
}

let coordinator: Coordinator | undefined;

// A started worker waits here until the demo lets it run, so the output stays in order.
let startedWorker: (() => Promise<void>) | undefined;

const negativeTests: string[] = [];

function takeStartedWorker(): (() => Promise<void>) | undefined {
  const run = startedWorker;

  startedWorker = undefined;

  return run;
}

function coordinatorUrl(): string {
  if (!coordinator) {
    throw new Error("The coordinator is not running");
  }

  return coordinator.url;
}

async function errorCode(response: Response): Promise<string> {
  const body = v.safeParse(
    v.object({ error: v.string() }),
    await response.json().catch(() => null),
  );

  return body.success ? body.output.error : "no error body";
}

/** Negative test: a software attempt's credential on the QA result route. */
async function refuseQaResultFromSoftware(
  request: LaunchRequest,
  authorization: WorkerAuthorization,
): Promise<void> {
  if (request.qaReport) {
    return;
  }

  const response = await fetch(
    `${coordinatorUrl()}/tasks/${request.task.id}/qa-attempts/${request.attemptId}/passed`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${authorization.bearerToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    },
  );

  say(
    `[negative test] the software attempt posts a QA pass with its own credential: HTTP ${response.status}`,
  );
  expectThat(response.status === 401, "a software credential must not report QA");
  negativeTests.push("software credential rejected on the QA route (401)");
}

const softwareLauncher: WorkerLauncher = {
  async launch(request: LaunchRequest, authorization: WorkerAuthorization): Promise<WorkerHandle> {
    const attempt = `${coordinatorUrl()}/tasks/${request.task.id}/software-attempts/${request.attemptId}`;

    return {
      async start() {
        startedWorker = async () => {
          await refuseQaResultFromSoftware(request, authorization);
          await runSoftwareWorker(
            {
              // The local dispatcher publishes to the task branch, as the coordinator expects.
              request: { ...request, softwareBranch: taskBranch(request.task.id) },
              authorization,
              resultUrls: { prepped: `${attempt}/prepped`, failed: `${attempt}/failed` },
            },
            { agent: softwareAgent, fetch },
          );
        };
      },
      abort() {
        // The stub worker has no process to stop.
      },
    };
  },
};

/** Before delivering the real result, try two results the coordinator must refuse. */
function qaFetchWithNegativeTests(resultUrls: { readonly passed: string }): typeof fetch {
  return async (url, init) => {
    const body = v.parse(v.string(), init?.body);
    const report = parseQaReport(body);

    if (report.outcome === "failed") {
      const forged: QaReport = {
        ...report,
        outcome: "passed",
        checks: report.checks.map((check) => ({
          ...check,
          status: "passed",
          observed: check.expected,
        })),
      };

      const response = await fetch(resultUrls.passed, { ...init, body: JSON.stringify(forged) });
      const error = await errorCode(response);

      say(
        `[negative test] the QA attempt claims "passed" over the evidence of a failed run: HTTP ${response.status} ${error}`,
      );
      expectThat(response.status === 409, "a pass that contradicts the stored report is refused");
      negativeTests.push(`pass contradicting the uploaded report rejected (409 ${error})`);
    } else {
      const [key, original] =
        [...objects.entries()].findLast(([path]) => path.endsWith("/diagnostics/check-3.txt")) ??
        [];

      if (key === undefined || original === undefined) {
        throw new Error("The evidence object to alter was not uploaded");
      }

      objects.set(key, Buffer.from(original.toString("utf8").replace(/\d/gu, "9")));

      const response = await fetch(url, init);
      const error = await errorCode(response);

      objects.set(key, original);
      say(
        `[negative test] one evidence file is altered in storage after upload: HTTP ${response.status} ${error}`,
      );
      expectThat(response.status === 409, "evidence that no longer matches its digest is refused");
      negativeTests.push(`evidence altered after upload rejected (409 ${error})`);
    }

    const response = await fetch(url, init);

    say(
      `[real coordinator] re-read the uploaded evidence, SHA-256 digests matched the manifest, result accepted: HTTP ${response.status}`,
    );

    return response;
  };
}

const qaLauncher: WorkerLauncher = {
  async launch(request: LaunchRequest, authorization: WorkerAuthorization): Promise<WorkerHandle> {
    const attempt = `${coordinatorUrl()}/tasks/${request.task.id}/qa-attempts/${request.attemptId}`;

    const resultUrls = {
      passed: `${attempt}/passed`,
      failed: `${attempt}/failed`,
      blocked: `${attempt}/blocked`,
    };

    return {
      async start() {
        startedWorker = () =>
          runQaWorker(
            {
              request,
              authorization,
              runtimeSelection: { client: "local", backend: "local" },
              artifactDirectory: qaArtifactDirectory(
                paths.artifacts,
                request.task.id,
                request.attemptId,
              ),
              resultUrls,
            },
            {
              agent: qaAgent,
              fetch: qaFetchWithNegativeTests(resultUrls),
              finalizeArtifacts: finalizeQaArtifacts,
              // The stub QA agent starts no browser or app processes to stop.
              quiesce: async () => undefined,
            },
          );
      },
      abort() {
        // The stub worker has no process to stop.
      },
    };
  },
};

async function startCoordinator(s3Url: string): Promise<Coordinator> {
  const database = openFactoryDatabase(paths.database);
  const store = new TaskStore(database);

  const evidenceClient = new S3Client({
    region: "us-east-1",
    endpoint: s3Url,
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: "demo-access-key", secretAccessKey: "demo-secret-key" },
  });

  const dispatcher = new LocalDispatcher(store, softwareLauncher, qaLauncher);

  const server = createCoordinatorServer(
    store,
    undefined,
    dispatcher,
    undefined,
    undefined,
    new S3QaEvidenceVerifier(BUCKET, evidenceClient),
  );

  // The real loop body: dispatch one queued attempt, then deliver pending ticket statuses.
  // The demo calls it step by step instead of starting its timers.
  const runner = new CoordinatorRunner(
    store,
    dispatcher,
    boardSink,
    (error) => {
      throw error;
    },
    1_000,
    undefined,
    1_000,
    undefined,
    undefined,
    // After a pass the factory asks GitHub whether the pull request was merged.
    { stateOf: async () => "open" },
  );

  return {
    url: await listen(server),
    store,
    runner,
    async stop() {
      await close(server);
      evidenceClient.destroy();
      database.$client.close();
    },
  };
}

let printedVersion = 0;

function printTransitions(taskId: string): void {
  if (!coordinator) {
    return;
  }

  for (const transition of coordinator.store.getTaskHistory(taskId)) {
    if (transition.taskVersion > printedVersion) {
      printedVersion = transition.taskVersion;
      say(
        `state v${transition.taskVersion}: ${transition.fromState ?? "(new)"} -> ${transition.toState}  [${transition.eventType}]`,
      );
    }
  }
}

function running(): Coordinator {
  if (!coordinator) {
    throw new Error("The coordinator is not running");
  }

  return coordinator;
}

/**
 * One pass of the coordinator loop: dispatch the next queued attempt, if any, and deliver
 * pending ticket statuses to the board. Then let the started worker run and report back.
 */
async function runLoopOnce(taskId: string, expected: "software" | "qa" | "nothing"): Promise<void> {
  const { runner, store } = running();

  startedWorker = undefined;
  await runner.runOnce();

  const attempt = store.getTask(taskId)?.activeAttempt;
  const run = takeStartedWorker();

  expectThat((attempt?.workType ?? "nothing") === expected, `the loop starts ${expected}`);

  if (!attempt || !run) {
    return;
  }

  say(
    `[real dispatcher] claimed the queue entry and started ${expected} attempt ${attempt.id.slice(0, 8)} with a credential for that attempt only`,
  );
  await run();
  printTransitions(taskId);
}

/** What the Notion poller does when it sees a trigger status on the board. */
function admitBoardStatus(taskId: string, status: "Prepped"): void {
  expectThat(board.status === status, `the board shows "${status}"`);

  const result = running().store.acceptNotionTrigger(ticket, status, board.editedAt);

  expectThat(result.outcome === "accepted", `the "${status}" status is admitted`);
  say(`[real store] admitted the "${status}" status from the board`);
  printTransitions(taskId);
}

async function prepareRepositories(): Promise<void> {
  await writeFile(
    paths.gitConfig,
    "[user]\n\tname = Factory demo\n\temail = factory-demo@example.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n",
  );
  await mkdir(join(paths.seed, "src"), { recursive: true });
  await mkdir(paths.remote, { recursive: true });
  await git(paths.remote, "init", "--bare", "--initial-branch=main");
  await writeFile(
    join(paths.seed, SOURCE_FILE),
    "export function orderTotal(subtotalCents) {\n  return subtotalCents;\n}\n",
  );
  await git(paths.seed, "init", "--initial-branch=main");
  await git(paths.seed, "add", "--all");
  await git(paths.seed, "commit", "--message", "Order total without discounts");
  await git(paths.seed, "push", paths.remote, "main");

  for (const workspace of [paths.softwareWorkspace, paths.qaWorkspace]) {
    // eslint-disable-next-line no-await-in-loop -- two small clones
    await exec("git", ["clone", "--quiet", paths.remote, workspace], { env: gitEnvironment });
    // eslint-disable-next-line no-await-in-loop -- two small clones
    await git(workspace, "remote", "set-url", "origin", `https://github.com/${repositoryName}.git`);
  }
}

async function main(): Promise<void> {
  console.log("Factory demo: one ticket through the real coordinator, offline.");
  console.log("");
  console.log("Real:      SQLite store and migrations, workflow state machine, dispatcher,");
  console.log("           coordinator HTTP API, per-attempt credentials, software publisher,");
  console.log("           QA report assembly, evidence packaging, S3 upload and verification.");
  console.log("Stand-ins: Notion board (in memory), GitHub (bare Git repository on disk,");
  console.log("           scripted `gh` replies), S3 (in-memory HTTP server on 127.0.0.1).");
  console.log("Stubbed:   both Codex agents. No model is called. The software agent applies");
  console.log("           scripted edits. The QA agent runs scripted checks by executing the");
  console.log("           code at the commit under test.");

  const s3Url = await listen(s3);

  // The upload code reads its S3 settings from the environment, like the real QA worker.
  Object.assign(process.env, {
    FACTORY_QA_EVIDENCE_MODE: "s3",
    FACTORY_QA_EVIDENCE_BUCKET: BUCKET,
    FACTORY_QA_EVIDENCE_REGION: "us-east-1",
    AWS_ENDPOINT_URL_S3: s3Url,
    AWS_ACCESS_KEY_ID: "demo-access-key",
    AWS_SECRET_ACCESS_KEY: "demo-secret-key",
    AWS_EC2_METADATA_DISABLED: "true",
  });
  delete process.env.AWS_PROFILE;
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.FACTORY_QA_APP_RUNTIME_SOCKET;

  await prepareRepositories();
  coordinator = await startCoordinator(s3Url);

  heading("A ticket arrives");

  const created = await fetch(`${coordinatorUrl()}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ticket),
  });

  const taskId = v.parse(v.object({ task: v.object({ id: v.string() }) }), await created.json())
    .task.id;

  say(`"${ticket.title}"`);
  say(`POST /tasks -> HTTP ${created.status}, task ${taskId.slice(0, 8)}`);
  printTransitions(taskId);

  heading("Implementation attempt");
  await runLoopOnce(taskId, "software");
  await runLoopOnce(taskId, "nothing");

  heading("The coordinator stops and starts again");
  await coordinator.stop();
  coordinator = await startCoordinator(s3Url);

  const reopened = coordinator.store.getTask(taskId);

  say(
    `reopened ${paths.database.replace(root, "<tmp>")}: task is "${reopened?.state}" at version ${reopened?.version} with ${reopened?.pullRequests.length} pull request recorded`,
  );
  expectThat(
    reopened?.state === "prepped" && reopened.pullRequests.length === 1,
    "the prepared task and its pull request survive a restart",
  );
  admitBoardStatus(taskId, "Prepped");

  heading("QA attempt on the pull request head");
  await runLoopOnce(taskId, "qa");
  expectThat(
    coordinator.store.getTask(taskId)?.state === "software_queued",
    "a failed QA run queues a repair",
  );

  heading("Repair attempt, with the failed QA report in its work order");
  await runLoopOnce(taskId, "software");
  await runLoopOnce(taskId, "nothing");
  admitBoardStatus(taskId, "Prepped");

  heading("QA attempt on the new pull request head");
  await runLoopOnce(taskId, "qa");
  await runLoopOnce(taskId, "nothing");

  heading("Result");

  const task = coordinator.store.getTask(taskId);
  const record = coordinator.store.getLatestQaReport(taskId);
  const pullRequest = pullRequests[0];

  if (!task || !record || !pullRequest) {
    throw new Error("Demo check failed: the task, QA report and pull request exist");
  }

  const head = await pullRequestHead(pullRequest);
  const tested = record.report.repositories[0]?.commit;

  say(`task state: ${task.state}, ticket status on the board: "${board.status}"`);
  say(`pull request: ${pullRequest.url} (${pullRequests.length} opened, reused for the repair)`);
  say(`pull request head: ${head}`);
  say(`commit QA tested:  ${tested}`);
  say(`QA verdict: ${record.report.outcome}, ${record.report.checks.length} checks`);
  say(`evidence objects stored: ${objects.size}`);
  say("refused along the way:");

  for (const refused of negativeTests) {
    say(`  - ${refused}`);
  }

  expectThat(task.state === "qa_passed", "the task ends in qa_passed");
  expectThat(head === tested, "QA tested the pull request head");
  expectThat(pullRequests.length === 1, "the repair reuses the pull request");
  expectThat(negativeTests.length === 3, "all three refusals happened");

  const states = coordinator.store.getTaskHistory(taskId).map((transition) => transition.toState);

  expectThat(states.includes("qa_failed"), "the history records the failed QA run");
  console.log("");
  say("The factory stops here. A human then reviews and merges the pull request.");
  await coordinator.stop();
}

try {
  await main();
} finally {
  await close(s3).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
