import { S3Client } from "@aws-sdk/client-s3";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAuthWriteBack } from "./codex-auth-sync.ts";

// Primary owner: worker write-back at the managed CODEX_HOME file and S3 HTTP
// boundary. Failure inventory: an unchanged boot login is re-uploaded; a renewed
// login overwrites a newer S3 token; a concurrent writer is regressed because the
// write is unconditional; a torn, API-key, mismatched, foreign-account, expired or
// near-expiry login is uploaded; the upload lacks SSE/owner pins; a denied S3
// request throws into the QA result; or diagnostics contain token material.
const account = "123456789012";

const key = `/factory-credentials-${account}-us-east-2/codex/auth.json`;

const now = () => Math.floor(Date.now() / 1000);

function login(exp: number, accountId = "account-a", tokenAccount = accountId) {
  const claims = {
    exp,
    "https://api.openai.com/auth": { chatgpt_account_id: tokenAccount, user_id: "user-a" },
  };

  return JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: "e30.e30.test-only",
      access_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test-only`,
      refresh_token: `test-only-refresh-${randomUUID()}`,
      account_id: accountId,
    },
    last_refresh: new Date().toISOString(),
  });
}

describe("CodexAuthWriteBack at the managed Codex file and S3 HTTP boundary", () => {
  let directory: string;
  let server: Server;
  let client: S3Client;
  let object: { body: string; etag: string } | undefined;
  let denied: string | undefined;
  let beforePut: (() => void) | undefined;
  let logs: string[];

  const requests: { method: string; headers: Record<string, string | undefined> }[] = [];

  const store = (body: string) => {
    object = { body, etag: `"${createHash("md5").update(body).digest("hex")}"` };
  };

  const environment = () => ({
    CODEX_HOME: directory,
    AWS_REGION: "us-east-2",
    FACTORY_CREDENTIALS_ACCOUNT_ID: account,
  });

  const renew = (body: string) => writeFile(join(directory, "auth.json"), body, { mode: 0o600 });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "factory-codex-auth-"));
    object = undefined;
    denied = undefined;
    beforePut = undefined;
    requests.length = 0;
    logs = [];
    vi.spyOn(console, "error").mockImplementation((...values: string[]) => {
      logs.push(values.join(" "));
    });
    server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];

        for await (const chunk of request) {
          if (!Buffer.isBuffer(chunk)) {
            throw new Error("Unexpected HTTP chunk");
          }

          chunks.push(chunk);
        }

        const path = decodeURIComponent(request.url?.split("?")[0] ?? "");
        requests.push({
          method: request.method ?? "",
          headers: {
            ifMatch: request.headers["if-match"]?.toString(),
            owner: request.headers["x-amz-expected-bucket-owner"]?.toString(),
            encryption: request.headers["x-amz-server-side-encryption"]?.toString(),
          },
        });

        if (denied === request.method || path !== key) {
          response
            .writeHead(403, { "Content-Type": "application/xml" })
            .end("<Error><Code>AccessDenied</Code><Message>Denied</Message></Error>");
        } else if (request.method === "GET") {
          if (!object) {
            response
              .writeHead(404, { "Content-Type": "application/xml" })
              .end("<Error><Code>NoSuchKey</Code><Message>Missing</Message></Error>");
          } else {
            response.writeHead(200, { ETag: object.etag }).end(object.body);
          }
        } else if (request.method === "PUT") {
          beforePut?.();

          if (request.headers["if-match"] !== object?.etag) {
            response
              .writeHead(412, { "Content-Type": "application/xml" })
              .end("<Error><Code>PreconditionFailed</Code><Message>Changed</Message></Error>");
          } else {
            store(Buffer.concat(chunks).toString("utf8"));
            response.writeHead(200, { ETag: object?.etag }).end();
          }
        } else {
          response.writeHead(405).end();
        }
      })().catch(() => response.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    // Node's address() contract returns a string for pipe sockets, but this test binds TCP.
    // eslint-disable-next-line anti-slop/no-runtime-typeof
    if (!address || typeof address === "string") {
      throw new Error("Missing HTTP address");
    }

    client = new S3Client({
      region: "us-east-2",
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      credentials: { accessKeyId: "test-only", secretAccessKey: "test-only" },
      maxAttempts: 1,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    client.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(directory, { recursive: true, force: true });
  });

  // Workers boot with an expired-but-refreshable login; Codex renews it on first use.
  it.each([
    ["valid at boot", 3600],
    ["expired at boot", -86_400],
  ])(
    "uploads a renewed login once, only when it outlives S3, conditionally on the read ETag: %s",
    async (_name, bootOffset) => {
      const downloaded = login(now() + bootOffset);
      store(downloaded);
      await renew(downloaded);
      const writeBack = await CodexAuthWriteBack.start(environment(), client);

      await expect(writeBack.sync()).resolves.toBe("unchanged");
      expect(requests).toEqual([]);

      const renewed = login(now() + 10 * 86_400);
      const read = object?.etag;
      await renew(renewed);
      await expect(writeBack.sync()).resolves.toBe("uploaded");
      expect(object?.body).toBe(renewed);
      expect(requests.map(({ method }) => method)).toEqual(["GET", "PUT"]);
      expect(requests[1]?.headers).toEqual({ ifMatch: read, owner: account, encryption: "AES256" });
      expect(requests[0]?.headers.owner).toBe(account);

      // The uploaded login becomes the new baseline; the next turn does not repeat it.
      await expect(writeBack.sync()).resolves.toBe("unchanged");
      expect(requests).toHaveLength(2);
      expect(logs.join("\n")).not.toMatch(/test-only|e30\./u);
    },
  );

  it.each(["newer-in-s3", "concurrent-writer"] as const)(
    "never regresses a newer S3 token: %s",
    async (mode) => {
      const downloaded = login(now() + 3600);
      const newest = login(now() + 20 * 86_400);
      store(mode === "newer-in-s3" ? newest : downloaded);
      await renew(downloaded);
      const writeBack = await CodexAuthWriteBack.start(environment(), client);
      await renew(login(now() + 10 * 86_400));

      if (mode === "concurrent-writer") {
        // Another consumer replaces the object between this worker's read and write.
        beforePut = () => store(newest);
      }

      await expect(writeBack.sync()).resolves.toBe(
        mode === "newer-in-s3" ? "not-newer" : "conflict",
      );
      expect(object?.body).toBe(newest);
      expect(requests.filter(({ method }) => method === "PUT")).toHaveLength(
        mode === "newer-in-s3" ? 0 : 1,
      );
    },
  );

  // The S3 copy is already expired, so only the local login can explain a refusal.
  it.each([
    ["torn write", () => login(now() + 10 * 86_400).slice(0, 80), "local-invalid"],
    [
      "API key",
      () => JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "test-only-key" }),
      "local-invalid",
    ],
    [
      "token account mismatch",
      () => login(now() + 10 * 86_400, "account-a", "account-b"),
      "local-invalid",
    ],
    ["foreign account", () => login(now() + 10 * 86_400, "account-b"), "account-changed"],
    ["expired", () => login(now() - 60), "local-invalid"],
    ["near expiry", () => login(now() + 30), "local-invalid"],
  ])("never uploads an invalid or unusable local login: %s", async (_name, local, outcome) => {
    const downloaded = login(now() - 3600);
    store(downloaded);
    await renew(downloaded);
    const writeBack = await CodexAuthWriteBack.start(environment(), client);
    await renew(local());

    await expect(writeBack.sync()).resolves.toBe(outcome);
    expect(object?.body).toBe(downloaded);
    expect(requests.filter(({ method }) => method === "PUT")).toEqual([]);
    expect(logs.join("\n")).not.toMatch(/test-only|e30\./u);
  });

  it.each(["GET", "PUT", "unconfigured"] as const)(
    "reports failures without throwing or exposing tokens: %s",
    async (mode) => {
      const downloaded = login(now() + 3600);
      store(downloaded);
      await renew(downloaded);
      denied = mode;

      const writeBack = await CodexAuthWriteBack.start(
        mode === "unconfigured"
          ? { CODEX_HOME: directory, AWS_REGION: "us-east-2" }
          : environment(),
        client,
      );

      await renew(login(now() + 10 * 86_400));
      await expect(writeBack.sync()).resolves.toBe(mode === "unconfigured" ? "disabled" : "failed");
      expect(object?.body).toBe(downloaded);
      expect(requests).toHaveLength({ GET: 1, PUT: 2, unconfigured: 0 }[mode]);
      expect(logs.join("\n")).toMatch(/^Codex auth write-back: (failed|disabled)$/mu);
      expect(logs.join("\n")).not.toMatch(/test-only|e30\.|AccessDenied/u);
    },
  );
});
