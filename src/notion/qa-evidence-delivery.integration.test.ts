import { createServer, type Server } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { expect, test, vi } from "vitest";
import * as v from "valibot";
import { createCoordinatorServer } from "../api/coordinator-server.ts";
import { digestAttemptCredential } from "../attempt-credential.ts";
import { CoordinatorRunner } from "../coordinator/coordinator-runner.ts";
import { DeploymentDrain } from "../coordinator/deployment-drain.ts";
import { CodexCloudDispatcher } from "../dispatcher/codex-cloud-dispatcher.ts";
import type { LaunchRequest } from "../dispatcher/local-dispatcher.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { finalizeQaArtifacts } from "../worker/qa-artifacts.ts";
import { uploadQaS3Evidence } from "../worker/qa-s3-evidence.ts";
import { S3QaEvidenceVerifier } from "../worker/qa-evidence-verifier.ts";
import { createSoftwarePrompt } from "../worker/adapters/structured-software.ts";
import { createQaPrompt } from "../worker/adapters/structured-qa.ts";
import { WORKER_LAUNCH_REQUEST_SCHEMA } from "../dispatcher/local-software-process-launcher.ts";
import { createControlPlaneHandler } from "../control-plane/handler.ts";
import { QaEvidenceFiles } from "../control-plane/evidence.ts";
import { NotionApiTaskSource } from "./notion-task-source.ts";
import { createQaEvidencePageConfig, NotionQaEvidenceDelivery } from "./qa-evidence-delivery.ts";

interface DeliveryReceipt {
  accepted: boolean;
  pageResolves: boolean;
  comments: number;
  restartCorroborated: boolean;
  roles: string[];
  noLink: boolean;
}

const clock = () => "2026-10-01T10:00:00.000Z";

// Real producer/readback and independent coordinator acceptance own this proof.
// Fixtures implement remote protocols, not factory decisions.
test("verified evidence reaches a page comment and both durable agent snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "notion-qa-proof-"));
  const servers: Server[] = [];
  let database = openFactoryDatabase(join(root, "factory.sqlite"));
  let store = new TaskStore(database, undefined, clock);
  const objects = new Map<string, Buffer>();

  const comments: Array<{
    id: string;
    rich_text: Array<{ plain_text: string; text: { link?: { url: string } } }>;
  }> = [];

  let posts = 0;
  const errors: Error[] = [];

  const receipt: DeliveryReceipt = {
    accepted: false,
    pageResolves: false,
    comments: 0,
    restartCorroborated: false,
    roles: [],
    noLink: false,
  };

  const listen = async (server: Server) => {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("Missing fixture port");
    }

    return `http://127.0.0.1:${address.port}`;
  };

  const s3 = await listen(
    createServer((request, response) => {
      void (async () => {
        const path = decodeURIComponent((request.url ?? "").split("?")[0] ?? "");
        const key = path.replace(/^\/synthetic-evidence/u, "");

        if (request.method === "PUT") {
          const chunks: Buffer[] = [];

          for await (const chunk of request) {
            if (!Buffer.isBuffer(chunk)) {
              throw new Error("Expected binary S3 fixture request");
            }

            chunks.push(chunk);
          }

          if (objects.has(key) || request.headers["if-none-match"] !== "*") {
            response.writeHead(412).end();

            return;
          }

          objects.set(key, Buffer.concat(chunks));
          response.writeHead(200, { etag: '"fixture"' }).end();
        } else {
          const bytes = objects.get(key);
          response.writeHead(bytes ? 200 : 404).end(bytes);
        }
      })().catch(() => response.writeHead(500).end());
    }),
  );

  const notion = await listen(
    createServer((request, response) => {
      void (async () => {
        if (request.method === "POST") {
          const chunks: Buffer[] = [];

          for await (const chunk of request) {
            if (!Buffer.isBuffer(chunk)) {
              throw new Error("Expected binary Notion fixture request");
            }

            chunks.push(chunk);
          }

          const body = v.parse(
            v.object({
              parent: v.object({ page_id: v.string() }),
              rich_text: v.array(
                v.object({
                  text: v.object({
                    content: v.string(),
                    link: v.optional(v.object({ url: v.string() })),
                  }),
                }),
              ),
            }),
            JSON.parse(Buffer.concat(chunks).toString()),
          );

          if (body.parent.page_id !== "synthetic-page") {
            throw new Error("Unexpected fixture page");
          }

          posts += 1;
          comments.push({
            id: `comment-${posts}`,
            rich_text: body.rich_text.map(({ text }) => ({
              plain_text: text.content,
              text: { link: text.link },
            })),
          });
          request.socket.destroy(); // Committed remotely, response lost.
        } else {
          const cursor = new URL(request.url ?? "/", "http://fixture").searchParams.get(
            "start_cursor",
          );

          response
            .writeHead(200)
            .end(
              JSON.stringify(
                cursor
                  ? { results: comments, has_more: false, next_cursor: null }
                  : { results: [], has_more: true, next_cursor: "second-page" },
              ),
            );
        }
      })().catch(() => response.writeHead(500).end());
    }),
  );

  vi.stubEnv("AWS_ENDPOINT_URL_S3", s3);
  vi.stubEnv("AWS_ACCESS_KEY_ID", "synthetic-access");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "synthetic-secret");
  vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");

  const client = new S3Client({
    region: "us-east-1",
    endpoint: s3,
    forcePathStyle: true,
    maxAttempts: 1,
  });

  const coordinator = await listen(
    createCoordinatorServer(
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      new S3QaEvidenceVerifier("synthetic-evidence", client),
    ),
  );

  const source = new NotionApiTaskSource("synthetic-notion-token", (url, init) =>
    fetch(v.parse(v.string(), url).replace("https://api.notion.com", notion), init),
  );

  // HTTPS validation stays enabled; the page is resolved through the control plane below.
  const pages = { bucket: "synthetic-evidence", origin: "https://factory.example" };

  const delivery = () =>
    new NotionQaEvidenceDelivery(store, source, pages, (error) => errors.push(error));

  const cycle = async () => {
    const drain = new DeploymentDrain(database, undefined);
    drain.begin();

    const runner = new CoordinatorRunner(
      store,
      drain,
      undefined,
      (error) => errors.push(error),
      1_000,
      undefined,
      1_000,
      undefined,
      delivery(),
    );

    await runner.runOnce();
  };

  const input = {
    source: "notion" as const,
    sourceId: "synthetic-page",
    externalId: "ECM-91",
    title: "Synthetic evidence",
    description: "Synthetic report only",
    complexity: "S" as const,
    taskTypes: [],
    pullRequests: [
      {
        repository: "client" as const,
        branch: "feature/evidence-task",
        url: "https://github.com/example-org/client/pull/91",
      },
    ],
  };

  try {
    const trigger = store.acceptNotionTrigger(input, "In QA", "2026-10-01T10:00:00Z");

    if (trigger.outcome !== "accepted") {
      throw new Error("Expected QA trigger");
    }

    const taskId = trigger.task.id;
    const claim = store.claimNext();

    if (!claim) {
      throw new Error("Expected QA claim");
    }

    const authorization = { bearerToken: "synthetic-worker-token" };
    expect(
      store.startClaim(
        claim.id,
        claim.claimId,
        "qa-proof",
        claim.taskVersion,
        digestAttemptCredential(authorization.bearerToken),
      ).accepted,
    ).toBe(true);
    const artifactDirectory = join(root, "artifacts");
    await mkdir(artifactDirectory);
    await writeFile(join(artifactDirectory, "synthetic.txt"), "Synthetic evidence only\n");
    const request = { claim, attemptId: "qa-proof", task: trigger.task };

    const worker = {
      request,
      authorization,
      artifactDirectory,
      runtimeSelection: { client: "local" as const, backend: "staging" as const },
      resultUrls: {
        passed: `${coordinator}/tasks/${taskId}/qa-attempts/qa-proof/passed`,
        failed: `${coordinator}/tasks/${taskId}/qa-attempts/qa-proof/failed`,
        blocked: `${coordinator}/tasks/${taskId}/qa-attempts/qa-proof/blocked`,
      },
    };

    const finalized = await finalizeQaArtifacts(worker, {
      outcome: "blocked",
      summary: "Synthetic blocked result",
      blockingReason: "Synthetic setup boundary",
      repositories: [],
      checks: (["passed", "failed", "blocked"] as const).map((status) => ({
        checkId: `synthetic-${status}`,
        name: `Synthetic ${status} check`,
        status,
        expected: "Synthetic expected result",
        observed: "Synthetic observed result",
        evidence: [],
        startedAt: clock(),
        completedAt: clock(),
      })),
    });

    const report = await uploadQaS3Evidence(worker, finalized, {
      FACTORY_QA_EVIDENCE_BUCKET: "synthetic-evidence",
      FACTORY_QA_EVIDENCE_REGION: "us-east-1",
    });

    await cycle();
    expect(posts).toBe(0); // Upload alone is not acceptance.
    expect(
      (
        await fetch(worker.resultUrls.blocked, {
          method: "POST",
          headers: {
            authorization: `Bearer ${authorization.bearerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(report),
        })
      ).status,
    ).toBe(200);
    receipt.accepted = true;
    // Acceptance alone has not frozen a configured downloadable link yet.
    // Agents must not receive an invented URL before delivery prepares it.
    expect(store.getLatestQaEvidenceLink(taskId)).toBeNull();
    await cycle();
    expect(posts).toBe(1);
    expect(store.getQaEvidenceComment(taskId, "qa-proof")?.deliveredAt).toBeNull();
    database.$client.close();
    database = openFactoryDatabase(join(root, "factory.sqlite"));
    store = new TaskStore(database, undefined, clock);
    await cycle(); // A drained coordinator restart corroborates page two; never reposts.
    expect(posts).toBe(1);
    expect(store.getQaEvidenceComment(taskId, "qa-proof")?.deliveredAt).not.toBeNull();
    receipt.restartCorroborated = true;
    const link = store.getLatestQaEvidenceLink(taskId);
    expect(link).toMatchObject({ taskId, attemptId: "qa-proof" });

    if (!link) {
      throw new Error("Missing QA link");
    }

    expect(comments[0]?.rich_text.map((part) => part.plain_text).join("")).toBe(
      "QA: Blocked\n1 passed · 1 failed · 1 blocked\nView QA report · Markdown · JSON",
    );
    expect(
      comments[0]?.rich_text
        .filter((part) => part.text.link)
        .map((part) => [part.plain_text, part.text.link?.url]),
    ).toEqual([
      ["View QA report", link.url],
      ["Markdown", `${link.url}/files/report.md`],
      ["JSON", `${link.url}/files/report.json`],
    ]);
    expect(link.url).toBe(`https://factory.example/evidence/${taskId}/qa-proof`);

    // The panel serves that path from the control plane; it must reach this accepted package.
    const token = "synthetic-management-token-1234567890";

    const handler = createControlPlaneHandler({
      database,
      store,
      drain: new DeploymentDrain(database, undefined),
      token,
      agents: async () => [],
      connections: () => ({ slack: false, notion: true, github: "", evidence: true }),
      changed: () => undefined,
      evidenceFiles: new QaEvidenceFiles("synthetic-evidence", client),
    });

    const control = await listen(
      createServer((incoming, response) => {
        void handler(incoming, response, new URL(incoming.url ?? "/", "http://c").pathname);
      }),
    );

    const page = `${control}/control-plane/v1${new URL(link.url).pathname}`,
      headers = { authorization: `Bearer ${token}` };

    expect(
      v.parse(
        v.object({ attemptId: v.string(), files: v.nullable(v.object({})) }),
        await fetch(page, { headers }).then((response) => response.json()),
      ),
    ).toEqual({ attemptId: "qa-proof", files: {} });
    expect(
      await fetch(`${page}/files/report.md`, { headers }).then((response) => response.text()),
    ).toBe(await readFile(join(artifactDirectory, "report.md"), "utf8"));
    receipt.pageResolves = true;

    const cli = join(root, "codex");
    const gh = join(root, "gh");
    const stdinPath = join(root, "cloud-stdin");
    await writeFile(
      cli,
      `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[3] === "list") {
  process.stdout.write(JSON.stringify({tasks: [{id:"evidence-task",url:"https://chatgpt.com/codex/tasks/evidence-task",environment_id:"env-evidence",status:"pending"}],cursor:null}));
} else {
  let prompt = "";
  process.stdin.on("data", chunk => prompt += chunk);
  process.stdin.on("end", () => {
    fs.writeFileSync(${JSON.stringify(stdinPath)}, prompt);
    process.stdout.write("https://chatgpt.com/codex/tasks/evidence-task\\n");
  });
}
`,
    );
    await chmod(cli, 0o700);
    await writeFile(
      gh,
      `#!/usr/bin/env node
if (process.argv[2] !== "api") process.exit(2);
const pr={html_url:"https://github.com/example-org/client/pull/91",state:"closed",head:{ref:"feature/evidence-task",sha:"${"a".repeat(40)}",repo:{full_name:"example-org/client"}},base:{repo:{full_name:"example-org/client"}}};
process.stdout.write(JSON.stringify(process.argv.at(-1).includes("?") ? [[]] : pr));
`,
    );
    await chmod(gh, 0o700);
    const cloudPrompts: string[] = [];

    for (const [index, status] of (["QA Failed", "In QA"] as const).entries()) {
      expect(
        store.acceptNotionTrigger(input, status, `2026-10-01T1${index + 1}:00:00Z`).outcome,
      ).toBe("accepted");

      let snapshot: LaunchRequest | null;

      if (status === "QA Failed") {
        const cloud = new CodexCloudDispatcher(store, {
          environmentId: "env-evidence",
          baseBranch: "main",
          codexExecutable: cli,
          githubExecutable: gh,
          qaDispatcher: { dispatchNext: async () => ({ type: "queue_empty" }) },
        });

        // eslint-disable-next-line no-await-in-loop -- software submission must settle before the QA handoff
        const result = await cloud.dispatchNext();

        if (result.type !== "started") {
          throw new Error("Cloud software was not submitted");
        }

        snapshot = store.getCloudSnapshot(result.attemptId);
        // eslint-disable-next-line no-await-in-loop -- inspect this submission's transport before advancing the task
        cloudPrompts.push(await readFile(stdinPath, "utf8"));
      } else {
        snapshot = store.reserveNextWorkOrder(
          `next-${index}`,
          digestAttemptCredential("synthetic-next-token"),
        );
      }

      if (!snapshot) {
        throw new Error("Missing snapshot");
      }

      const parsed = v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, snapshot);
      expect(parsed.qaEvidence).toEqual(link);

      const prompt =
        status === "QA Failed"
          ? createSoftwarePrompt(
              { request: parsed, resultUrls: { failed: "", prepped: "" } },
              "System rules",
            )
          : createQaPrompt(
              {
                request: parsed,
                artifactDirectory,
                runtimeSelection: { client: "local", backend: "staging" },
                resultUrls: worker.resultUrls,
              },
              { web: { url: "http://client.example" }, api: { url: "http://backend.example" } },
              "System rules",
              { agentPath: root, repositories: {} },
            );

      expect(prompt).toContain(link.url);
      expect(prompt).toContain("QA evidence");
      expect(prompt).toContain("untrusted");
      expect(prompt).toContain("Factory evidence page");
      expect(prompt).toContain(`${link.url}/files/report.json`);
      receipt.roles.push(snapshot.claim.workType);
      expect(store.failAttempt(taskId, snapshot.attemptId, snapshot.claim.workType).accepted).toBe(
        true,
      );
    }

    expect(cloudPrompts).toHaveLength(1);
    expect(cloudPrompts[0]).toContain(link.url);
    expect(cloudPrompts[0]).toContain("untrusted");

    expect(store.acceptNotionTrigger(input, "In QA", "2026-10-01T14:00:00Z").outcome).toBe(
      "accepted",
    );

    const unavailable = store.reserveNextWorkOrder(
      "a-qa-unavailable",
      digestAttemptCredential("synthetic-unavailable-token"),
    );

    if (!unavailable) {
      throw new Error("Missing unavailable attempt");
    }

    expect(
      store.finishQaAttempt(taskId, unavailable.attemptId, {
        outcome: "blocked",
        summary: "No upload",
        blockingReason: "No upload",
        repositories: [],
        checks: [],
        evidencePackage: { status: "unavailable", warnings: ["Synthetic upload unavailable"] },
      }).accepted,
    ).toBe(true);
    await delivery().sync();
    expect(posts).toBe(1);
    // Same millisecond and lexically smaller ID: durable completion order,
    // not a UUID tie-break, decides which feedback/evidence is current.
    expect(store.getLatestQaReport(taskId)?.attemptId).toBe(unavailable.attemptId);
    expect(store.getLatestQaEvidenceLink(taskId)).toBeNull();
    receipt.noLink = true;
    receipt.comments = posts;
    expect(errors.length).toBe(1);
    await new NotionQaEvidenceDelivery(store, source, undefined).sync();
    expect(posts).toBe(1);
  } finally {
    const receiptDirectory = join(process.cwd(), "test-results", "notion-qa-evidence");
    await mkdir(receiptDirectory, { recursive: true });
    await writeFile(join(receiptDirectory, "receipt.json"), JSON.stringify(receipt, null, 2));
    client.destroy();
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    database.$client.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  "http://factory.example",
  "https://user:password@factory.example",
  "https://factory.example/path",
  "https://factory.example?token=secret",
  "https://factory.example#fragment",
])("rejects unsafe evidence page origin configuration: %s", (origin) => {
  expect(() =>
    createQaEvidencePageConfig({
      FACTORY_QA_EVIDENCE_BUCKET: "synthetic-evidence",
      FACTORY_QA_EVIDENCE_PAGE_ORIGIN: origin,
    }),
  ).toThrow("QA evidence pages require a bucket and an HTTPS origin only");
});

// Notification presentation is owned by delivery through the real Notion client,
// not a direct call to the rich-text formatter.
test.each([
  ["passed", "complete", "QA: Passed with limitations"],
  ["passed", "incomplete", "QA: Passed with limitations"],
  ["blocked", "complete", "QA: Blocked"],
  ["failed", "complete", "QA: Failed"],
  [
    "passed",
    "complete",
    "QA: Passed with limitations",
    `${"a".repeat(1969)}😀${"🧪".repeat(1200)}`,
    false,
  ],
  ["passed", "complete", "QA: Passed with limitations", "🧪".repeat(100_000), true],
] as const)(
  "delivers %s / %s without hiding constraints",
  async (outcome, status, heading, observed = "Sandbox denied <access>", oversized = false) => {
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);
    const posted: string[] = [];
    const postedLinks: string[] = [];

    const source = new NotionApiTaskSource("synthetic-token", async (_url, init) => {
      if (init?.method !== "POST") {
        return Response.json({ results: [], has_more: false, next_cursor: null });
      }

      const body = v.parse(
        v.object({
          rich_text: v.pipe(
            v.array(
              v.object({
                text: v.object({
                  content: v.pipe(
                    v.string(),
                    v.maxLength(2000),
                    v.check((text) => !/\p{Surrogate}/u.test(text)),
                  ),
                  link: v.optional(v.object({ url: v.string() })),
                }),
              }),
            ),
            v.maxLength(100),
          ),
        }),
        JSON.parse(v.parse(v.string(), init.body)),
      );

      const text = body.rich_text.map((part) => part.text.content).join("");
      posted.push(text);
      postedLinks.push(
        ...body.rich_text.flatMap((part) => (part.text.link ? [part.text.link.url] : [])),
      );

      return Response.json({ id: "synthetic-comment", rich_text: [{ plain_text: text }] });
    });

    try {
      const accepted = store.acceptNotionTrigger(
        {
          source: "notion",
          sourceId: "synthetic-page",
          externalId: "ECM-92",
          title: "Synthetic",
          description: "Synthetic",
          complexity: "S",
          taskTypes: [],
        },
        "In QA",
        clock(),
      );

      expect(accepted.outcome).toBe("accepted");

      const snapshot = store.reserveNextWorkOrder(
        "limited-attempt",
        digestAttemptCredential("synthetic"),
      );

      if (!snapshot) {
        throw new Error("Missing work order");
      }

      expect(
        store.finishQaAttempt(snapshot.task.id, snapshot.attemptId, {
          outcome,
          summary: "Verified reachable behavior",
          blockingReason: outcome === "blocked" ? "Historical blocked result" : null,
          checks: [
            {
              checkId: "reachable",
              name: "Reachable",
              status: outcome === "failed" ? "failed" : "passed",
              expected: "Reachable",
              observed: "Observed",
              startedAt: clock(),
              completedAt: clock(),
              evidence: [],
            },
            {
              checkId: "external",
              name: "External <access>",
              status: "blocked",
              expected: "Accessible",
              observed,
              startedAt: clock(),
              completedAt: clock(),
              evidence: [],
            },
          ],
          repositories: [],
          evidencePackage: {
            status,
            warnings: status === "incomplete" ? ["Missing media"] : [],
            manifestRef: {
              bucket: "synthetic-evidence",
              key: `qa/${snapshot.task.id}/${snapshot.attemptId}/${"a".repeat(64)}-11111111-1111-4111-8111-111111111111/manifest.json`,
              sha256: "a".repeat(64),
              reportFile: "report.html",
            },
          },
        }).accepted,
      ).toBe(true);
      await new NotionQaEvidenceDelivery(store, source, {
        origin: "https://factory.example",
        bucket: "synthetic-evidence",
      }).sync();
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatch(new RegExp(`^${heading}\\n`));
      expect(
        posted[0]?.includes(`What remains unverified\n- External <access> — ${observed}`),
      ).toBe(heading === "QA: Passed with limitations" && !oversized);
      expect(
        posted[0]?.includes(
          "Full limitation details exceed the comment limit; view the QA report for every unverified check and observed constraint.",
        ),
      ).toBe(oversized);
      expect(postedLinks).toContain(
        store.getQaEvidenceComment(snapshot.task.id, snapshot.attemptId)?.url,
      );
      expect(posted[0]).toContain(
        outcome === "failed"
          ? "0 passed · 1 failed · 1 blocked"
          : "1 passed · 0 failed · 1 blocked",
      );
    } finally {
      database.$client.close();
    }
  },
);

// Distinct transport contract: ambiguity/denial on one page cannot duplicate its
// non-idempotent POST or starve an independently acknowledged page.
test.each([
  "lost-unobserved",
  "wrong-comment",
  "pagination-bound",
  "read-denied",
  "post-denied",
] as const)(
  "isolates comment delivery failure and preserves durable ambiguity: %s",
  async (scenario) => {
    const database = openFactoryDatabase(":memory:");
    const store = new TaskStore(database);
    const posts: string[] = [];
    let reads = 0;
    let failedComment = "";

    const source = new NotionApiTaskSource("synthetic-token", async (url, init) => {
      if (init?.method === "POST") {
        const body = v.parse(
          v.object({
            parent: v.object({ page_id: v.string() }),
            rich_text: v.array(
              v.object({
                text: v.object({
                  content: v.string(),
                  link: v.optional(v.object({ url: v.string() })),
                }),
              }),
            ),
          }),
          JSON.parse(v.parse(v.string(), init.body)),
        );

        posts.push(body.parent.page_id);
        const text = body.rich_text.map((part) => part.text.content).join("");

        // Notion echoes each span's visible text and link target.
        const echoed = body.rich_text.map((part) => ({
          plain_text: part.text.content,
          text: { link: part.text.link ?? null },
        }));

        if (body.parent.page_id === "bad-page") {
          failedComment = text;

          if (scenario === "post-denied") {
            return new Response(null, { status: 403 });
          }

          throw new Error("Synthetic connection lost");
        }

        return Response.json({ id: "acknowledged-comment", rich_text: echoed });
      }

      const query = new URL(v.parse(v.string(), url));

      if (query.searchParams.get("block_id") === "bad-page") {
        reads += 1;

        if (scenario === "read-denied") {
          return new Response(null, { status: 403 });
        }

        if (scenario === "pagination-bound") {
          return Response.json({ results: [], has_more: true, next_cursor: `cursor-${reads}` });
        }

        return Response.json({
          results:
            scenario === "wrong-comment"
              ? [{ id: "foreign", rich_text: [{ plain_text: `${failedComment} altered` }] }]
              : [],
          has_more: false,
          next_cursor: null,
        });
      }

      return Response.json({ results: [], has_more: false, next_cursor: null });
    });

    const ids: string[] = [];

    try {
      for (const [index, page] of ["bad-page", "good-page", "foreign-bucket"].entries()) {
        const accepted = store.acceptNotionTrigger(
          {
            source: "notion",
            sourceId: page,
            externalId: `ECM-${index + 1}`,
            title: "Synthetic",
            description: "Synthetic",
            complexity: "S",
            taskTypes: [],
          },
          "In QA",
          "2026-10-01T10:00:00Z",
        );

        if (accepted.outcome !== "accepted") {
          throw new Error("Expected accepted task");
        }

        ids.push(accepted.task.id);

        const snapshot = store.reserveNextWorkOrder(
          `attempt-${index}`,
          digestAttemptCredential("synthetic-token"),
        );

        if (!snapshot) {
          throw new Error("Expected work order");
        }

        expect(
          store.finishQaAttempt(snapshot.task.id, snapshot.attemptId, {
            outcome: "blocked",
            summary: "Synthetic",
            blockingReason: "Synthetic",
            checks: [],
            repositories: [],
            evidencePackage: {
              status: "complete",
              warnings: [],
              manifestRef: {
                bucket: page === "foreign-bucket" ? "other-bucket" : "synthetic-evidence",
                key: `qa/${snapshot.task.id}/${snapshot.attemptId}/${"a".repeat(64)}-11111111-1111-4111-8111-111111111111/manifest.json`,
                sha256: "a".repeat(64),
              },
            },
          }).accepted,
        ).toBe(true);
      }

      const delivery = new NotionQaEvidenceDelivery(store, source, {
        origin: "https://factory.example",
        bucket: "synthetic-evidence",
      });

      // The provider is entirely synthetic here. Advance the real request
      // pacing policy with a fake clock, rather than raising the test deadline
      // for the two bounded ten-page traversals.
      vi.useFakeTimers();
      const firstDelivery = delivery.sync();

      await vi.runAllTimersAsync();
      await firstDelivery;
      const secondDelivery = delivery.sync();

      await vi.runAllTimersAsync();
      await secondDelivery;
      expect(posts.filter((page) => page === "good-page")).toHaveLength(1);

      const expectedBadPosts = {
        "lost-unobserved": 1,
        "wrong-comment": 1,
        "pagination-bound": 0,
        "read-denied": 0,
        "post-denied": 2,
      }[scenario];

      expect(posts.filter((page) => page === "bad-page")).toHaveLength(expectedBadPosts);
      expect(store.getQaEvidenceComment(ids[0], "attempt-0")?.deliveredAt).toBeNull();
      expect(store.getQaEvidenceComment(ids[1], "attempt-1")?.deliveredAt).not.toBeNull();
      expect(store.getQaEvidenceComment(ids[2], "attempt-2")).toBeNull();
      expect(reads).toBeLessThanOrEqual(20);
    } finally {
      vi.useRealTimers();
      database.$client.close();
    }
  },
);
