import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { digestAttemptCredential } from "../../src/attempt-credential.ts";
import { openFactoryDatabase } from "../../src/persistence/database.ts";
import { TaskStore } from "../../src/persistence/task-store.ts";
import {
  WorkerBootstrapMailbox,
  workerBootstrapParameterName,
} from "../../src/worker/ssm-bootstrap.ts";

const ssmInputSchema = v.object({
  Name: v.string(),
  Value: v.optional(v.string()),
  Type: v.optional(v.string()),
  KeyId: v.optional(v.string()),
  Overwrite: v.optional(v.boolean()),
  WithDecryption: v.optional(v.boolean()),
});

interface SsmRequest {
  readonly target: string;
  readonly input: v.InferOutput<typeof ssmInputSchema>;
}

interface BootstrapReceipt {
  published?: number;
  cleared?: number;
  result?: string;
}

test("a fixed encrypted mailbox bootstraps one leased attempt and must be cleared before reuse", async ({
  request: _request,
}, testInfo) => {
  const root = await mkdtemp(join(tmpdir(), "factory-bootstrap-"));
  const requests: SsmRequest[] = [];
  const mailbox = new Map<string, { value: string; type: string; version: number }>();
  const server = createFakeSsmServer(requests, mailbox);
  const receipt: BootstrapReceipt = {};
  let client: WorkerBootstrapMailbox | undefined;

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("No local SSM endpoint");
    }

    client = new WorkerBootstrapMailbox({
      endpoint: `http://127.0.0.1:${address.port}`,
      region: "us-east-1",
      credentials: { accessKeyId: "SYNTHETIC", secretAccessKey: "SYNTHETIC" },
    });
    const database = openFactoryDatabase(join(root, "factory.sqlite"));

    try {
      const store = new TaskStore(database);
      const token = "synthetic-bootstrap-token";
      const keyArn = "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555";
      const name = workerBootstrapParameterName("worker-1");

      store.registerReusableWorker("worker-1", "i-synthetic-1");
      store.createTask("task-1", {
        source: "cli",
        title: "Synthetic work",
        description: "A snapshot must be fetched over HTTPS, not from the mailbox",
        complexity: "S",
        taskTypes: [],
      });
      store.reserveNextReusableWorkOrder("worker-1", "attempt-1", digestAttemptCredential(token));

      await expect(
        client.publish("worker-1", "alias/aws/ssm", "attempt-1", token),
      ).rejects.toThrow();
      expect(requests).toHaveLength(0);
      await expect(
        client.publish("worker-1", keyArn, "attempt-1", "synthetic.bad-token"),
      ).rejects.toThrow("Invalid worker bootstrap identifiers");
      expect(requests).toHaveLength(0);

      const published = await client.publish("worker-1", keyArn, "attempt-1", token);

      expect(published).toBe(1);
      expect(
        store.recordReusableWorkerBootstrapVersion("worker-1", "attempt-1", 1, published),
      ).toBe(true);
      const sent = requests[0]?.input;

      expect(sent).toMatchObject({
        Name: name,
        Type: "SecureString",
        KeyId: keyArn,
        Overwrite: true,
      });
      expect(JSON.parse(String(sent?.Value))).toEqual({
        attemptId: "attempt-1",
        bearerToken: token,
      });
      expect(String(sent?.Value)).not.toContain("A snapshot must be fetched");

      const boot = await client.read("worker-1");

      expect(boot).toEqual({ attemptId: "attempt-1", bearerToken: token, version: published });
      expect(requests[1]).toMatchObject({
        target: "AmazonSSM.GetParameter",
        input: { Name: name, WithDecryption: true },
      });
      expect(store.getWorkOrder(boot.attemptId, boot.bearerToken)?.task.id).toBe("task-1");
      expect(
        store.acknowledgeReusableWorkerBoot("worker-1", boot.attemptId, 1, "boot-1", boot.version),
      ).toBe(true);
      expect(
        store.finishSoftwareAttempt("task-1", "attempt-1", { outcome: "failed" }).accepted,
      ).toBe(true);
      expect(store.acknowledgeReusableWorkerCleanup("worker-1", "attempt-1", 1, "boot-1")).toBe(
        true,
      );
      expect(store.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "i-synthetic-1")).toBe(
        false,
      );

      const cleared = await client.clear("worker-1", keyArn);

      expect(cleared).toBeGreaterThan(published);
      await expect(client.read("worker-1")).rejects.toThrow("Worker bootstrap is not active");
      expect(
        store.confirmReusableWorkerStopped("worker-1", "attempt-1", 1, "i-synthetic-1", cleared),
      ).toBe(true);
      expect(store.getReusableWorker("worker-1")?.state).toBe("stopped");
      receipt.published = published;
      receipt.cleared = cleared;
      receipt.result = "inactive-before-reuse";
    } finally {
      database.$client.close();
    }
  } finally {
    try {
      await testInfo.attach("worker-bootstrap-receipt", {
        body: JSON.stringify(receipt),
        contentType: "application/json",
      });
    } finally {
      client?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("a lost write response does not submit the same bootstrap twice", async ({
  request: _request,
}, testInfo) => {
  const requests: SsmRequest[] = [];
  const mailbox = new Map<string, { value: string; type: string; version: number }>();
  const server = createFakeSsmServer(requests, mailbox, { failFirstPutAfterCommit: true });
  let client: WorkerBootstrapMailbox | undefined;

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("No local SSM endpoint");
    }

    client = new WorkerBootstrapMailbox({
      endpoint: `http://127.0.0.1:${address.port}`,
      region: "us-east-1",
      credentials: { accessKeyId: "SYNTHETIC", secretAccessKey: "SYNTHETIC" },
      // A caller-supplied strategy must not be able to retry a committed
      // non-idempotent PutParameter after its first response is lost.
      retryStrategy: {
        mode: "standard",
        retry: async (next, args) => {
          try {
            await next(args);
          } catch {
            // The synthetic endpoint commits, then returns a transient error.
          }

          return next(args);
        },
      },
    });
    await expect(
      client.publish(
        "worker-1",
        "arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555",
        "attempt-1",
        "synthetic-bootstrap-token",
      ),
    ).rejects.toThrow("Worker bootstrap write failed; lease ownership is uncertain");
    expect(requests.filter(({ target }) => target === "AmazonSSM.PutParameter")).toHaveLength(1);
    expect(mailbox.get(workerBootstrapParameterName("worker-1"))?.version).toBe(1);
  } finally {
    client?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await testInfo.attach("worker-bootstrap-lost-response-receipt", {
      body: JSON.stringify({
        putRequests: requests.filter(({ target }) => target === "AmazonSSM.PutParameter").length,
        committedVersion: mailbox.get(workerBootstrapParameterName("worker-1"))?.version ?? null,
      }),
      contentType: "application/json",
    });
  }
});

function createFakeSsmServer(
  requests: SsmRequest[],
  mailbox: Map<string, { value: string; type: string; version: number }>,
  options: { readonly failFirstPutAfterCommit?: boolean } = {},
): Server {
  let failedPut = false;

  return createServer((request, response) => {
    void (async () => {
      let body = "";

      request.setEncoding("utf8");

      for await (const chunk of request) {
        body += v.parse(v.string(), chunk);
      }

      const target = String(request.headers["x-amz-target"] ?? "");
      const input = v.parse(ssmInputSchema, JSON.parse(body));

      requests.push({ target, input });
      response.setHeader("content-type", "application/x-amz-json-1.1");

      if (target === "AmazonSSM.PutParameter") {
        const previous = mailbox.get(input.Name);
        const version = (previous?.version ?? 0) + 1;

        mailbox.set(input.Name, { value: String(input.Value), type: String(input.Type), version });

        if (options.failFirstPutAfterCommit && !failedPut) {
          failedPut = true;
          response.statusCode = 503;
          response.end(JSON.stringify({ __type: "InternalServerError" }));

          return;
        }

        response.end(JSON.stringify({ Version: version }));

        return;
      }

      if (target === "AmazonSSM.GetParameter") {
        const value = mailbox.get(input.Name);

        if (value) {
          response.end(
            JSON.stringify({
              Parameter: {
                Name: input.Name,
                Type: value.type,
                Version: value.version,
                Value: value.value,
              },
            }),
          );
        } else {
          response.statusCode = 400;
          response.end(JSON.stringify({ __type: "ParameterNotFound", Message: "Unavailable" }));
        }

        return;
      }

      response.statusCode = 400;
      response.end(JSON.stringify({ __type: "UnknownOperationException" }));
    })().catch(() => {
      response.statusCode = 500;
      response.end();
    });
  });
}
