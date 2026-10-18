import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { openFactoryDatabase } from "../src/persistence/database.ts";
import { TaskStore } from "../src/persistence/task-store.ts";
import { DeploymentDrain } from "../src/coordinator/deployment-drain.ts";
import { createControlPlaneHandler } from "../src/control-plane/handler.ts";
import type { TaskInput } from "../src/tasks/task-input.ts";
import { digestAttemptCredential } from "../src/attempt-credential.ts";

const database = openFactoryDatabase(":memory:"),
  store = new TaskStore(database);

// Loopback only. Override the port when the default is already used by another preview.
const port = Number(process.env.FACTORY_DEMO_PORT ?? 3218),
  origin = `http://127.0.0.1:${port}`;

const now = new Date();

const samples = [
  { id: "3122", title: "Show a loading state on the save button", status: "in_qa", pr: 1717 },
  {
    id: "3136",
    title: "Move secondary form actions into a menu",
    status: "implementing",
    pr: 1835,
  },
  { id: "3163", title: "Add an activity tab", status: "qa_passed", pr: 1785 },
  { id: "3180", title: "Clarify the empty-state message", status: "blocked", pr: 1840 },
  {
    id: "3181",
    title: "Keep the toolbar aligned on tablets",
    status: "software_queued",
    pr: 1841,
  },
  {
    id: "3182",
    title: "Restore keyboard focus after closing a dialog",
    status: "qa_queued",
    pr: 1842,
  },
  { id: "3183", title: "Preserve uploaded file names", status: "qa_passed", pr: 1843 },
  { id: "3184", title: "Explain failed import results", status: "blocked", pr: 1844 },
];

for (const [index, sample] of samples.entries()) {
  const id = `00000000-0000-4000-8000-${sample.id.padStart(12, "0")}`,
    attemptId = randomUUID(),
    time = new Date(now.getTime() - index * 780_000).toISOString();

  database.$client
    .prepare(
      "INSERT INTO tasks(id,complexity,state,version,created_at,updated_at,source,source_id,title,task_types,external_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      id,
      "S",
      sample.status,
      3,
      time,
      time,
      "notion",
      id,
      sample.title,
      '["Improvement"]',
      "ECM-" + sample.id,
    );
  database.$client
    .prepare(
      "INSERT INTO pull_requests(task_id,kind,repository,branch,url,created_at) VALUES(?,?,?,?,?,?)",
    )
    .run(
      id,
      "reference",
      "client",
      "feature/demo-" + sample.id,
      `https://github.com/example-org/client/pull/${sample.pr}`,
      time,
    );

  const queued = ["software_queued", "qa_queued"].includes(sample.status),
    workType = ["in_qa", "qa_passed", "qa_queued", "blocked"].includes(sample.status)
      ? "qa"
      : "software",
    queueId = randomUUID();

  database.$client
    .prepare(
      "INSERT INTO queue_entries(id,task_id,work_type,status,created_at,claim_id,claimed_at,consumed_at,notion_trigger_status) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run(
      queueId,
      id,
      workType,
      queued ? "queued" : "consumed",
      time,
      queued ? null : randomUUID(),
      queued ? null : time,
      queued ? null : time,
      workType === "qa" ? "Prepped" : null,
    );

  if (!queued) {
    database.$client
      .prepare(
        "INSERT INTO attempts(id,task_id,queue_entry_id,work_type,status,started_at,finished_at,credential_digest) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(
        attemptId,
        id,
        queueId,
        workType,
        ["in_qa", "implementing"].includes(sample.status)
          ? "running"
          : sample.status === "qa_passed"
            ? "succeeded"
            : "blocked",
        time,
        ["in_qa", "implementing"].includes(sample.status) ? null : time,
        digestAttemptCredential("synthetic-demo-credential"),
      );
  }

  database.$client
    .prepare(
      "INSERT INTO transitions(task_id,task_version,event_type,from_state,to_state,queue_entry_id,attempt_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
    )
    .run(
      id,
      3,
      workType + ".started",
      queued ? "received" : workType + "_queued",
      sample.status,
      queueId,
      queued ? null : attemptId,
      time,
    );

  if (["qa_passed", "blocked"].includes(sample.status)) {
    const passed = sample.status === "qa_passed";

    const report = {
      outcome: passed ? "passed" : "blocked",
      summary: passed
        ? "Desktop and mobile checks passed. Candidate behavior, screenshots and the browser recording were independently verified."
        : "The selected staging deployment could not be tied to the requested candidate revision.",
      blockingReason: passed
        ? null
        : "Deployment identity requires review before the UI checks can begin.",
      checks: [
        {
          checkId: "desktop",
          name: "Desktop interaction",
          status: passed ? "passed" : "blocked",
          expected: "The selected control works and preserves the current board.",
          observed: passed
            ? "The interaction completed at 1440 × 1000 with no browser errors."
            : "The deployment revision is not confirmed.",
          evidence: passed ? ["screenshots/desktop.png", "videos/interaction.webm"] : [],
          startedAt: time,
          completedAt: time,
        },
        {
          checkId: "mobile",
          name: "Mobile layout",
          status: passed ? "passed" : "blocked",
          expected: "Controls remain visible and usable at 390 × 844.",
          observed: passed
            ? "The tab and actions remained usable with no overflow."
            : "Not evaluated until deployment identity is confirmed.",
          evidence: passed ? ["screenshots/mobile.png"] : [],
          startedAt: time,
          completedAt: time,
        },
      ],
      repositories: [
        {
          repository: "client",
          branch: "feature/demo-" + sample.id,
          commit: "ef699683e3e43be19697beb42a547063615d6e13",
        },
      ],
      evidencePackage: passed
        ? {
            status: "complete",
            warnings: [],
            directory: "demo",
            report: "report.json",
            manifest: "manifest.json",
          }
        : { status: "unavailable", warnings: ["No product checks were evaluated."] },
    };

    database.$client
      .prepare("INSERT INTO qa_reports(attempt_id,task_id,report_json,created_at) VALUES(?,?,?,?)")
      .run(attemptId, id, JSON.stringify(report), time);
    database.$client
      .prepare(
        "INSERT INTO notion_qa_evidence_comments(attempt_id,task_id,page_id,url,delivered_at) VALUES(?,?,?,?,?)",
      )
      .run(attemptId, id, id, `${origin}/report.html`, passed ? time : null);
  }
}

database.$client
  .prepare(
    "INSERT INTO reusable_workers(worker_id,instance_id,state,generation,updated_at) VALUES(?,?,?,?,?)",
  )
  .run("slot-1", "i-demo-worker", "quarantined", 68, now.toISOString());

const drain = new DeploymentDrain(database, undefined, () => 1);

const handler = createControlPlaneHandler({
  database,
  store,
  drain,
  preview: true,
  token: process.env.FACTORY_CONTROL_PLANE_TOKEN ?? "synthetic-demo-management-token-1234567890",
  agents: async () => [
    {
      name: "software",
      label: "Software",
      description: "Implements tasks and publishes pull requests.",
      available: true,
      model: "gpt-6.1-sol",
      reasoningEffort: "high",
      workspace: "product-software",
      invocations: ["structured-software", "conversation"],
      mcps: [],
      plugins: [],
    },
    {
      name: "qa",
      label: "Quality assurance",
      description: "Tests candidates and publishes verified evidence.",
      available: true,
      model: "gpt-6-luna",
      reasoningEffort: "high",
      workspace: "product-qa",
      invocations: ["structured-qa", "conversation"],
      mcps: ["playwright"],
      plugins: [],
    },
    {
      name: "analyst",
      label: "Analyst",
      description: "Investigates requests and prepares implementation tasks.",
      available: true,
      model: "gpt-6.1-sol",
      reasoningEffort: "medium",
      workspace: "scratch",
      invocations: ["conversation"],
      mcps: [],
      plugins: [],
    },
  ],
  connections: () => ({ slack: true, notion: true, github: "Demo bot identity", evidence: true }),
  changed: () => undefined,
  notion: {
    fetchTask: async (url: string): Promise<TaskInput> => ({
      source: "notion",
      sourceId: url.split("/").at(-1),
      title: "Imported preview task",
      description: "This is an isolated preview fixture.",
      complexity: "S",
      taskTypes: ["Improvement"],
    }),
  },
  syncEvidence: async () => {},
});

const server = createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://fixture").pathname;

  if (path === "/report.html") {
    response
      .writeHead(200, { "content-type": "text/html" })
      .end(
        '<!doctype html><html lang="en"><title>Factory preview evidence</title><body><h1>Preview evidence report</h1><p>This fixture is isolated from live Factory. No real QA run is represented here.</p></body></html>',
      );

    return;
  }

  void handler(request, response, path).then((handled) => {
    if (!handled) {
      response.writeHead(404).end();
    }

    return null;
  });
});

server.listen(port, "127.0.0.1", () =>
  console.info(
    `Isolated Factory preview backend at ${origin}. Data is synthetic; no cloud workers or provider APIs are used.`,
  ),
);

function shutdown() {
  server.close(() => {
    database.$client.close();
    process.exit(0);
  });
}

process.on("SIGTERM", shutdown);

process.on("SIGINT", shutdown);
