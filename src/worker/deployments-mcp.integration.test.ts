import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import * as v from "valibot";
import { DeploymentCatalog, DEPLOYMENT_CONFIGURATION_SCHEMA } from "../../tools/qa-deployments.ts";

// Real subprocess + Unix-socket contract: only named metadata GET operations,
// no provider credentials in the child, durable sanitized evidence, invalid or
// unconfigured helper calls cannot look successful, no caller paths/verbs/keys.
test("deployment MCP reads through the private helper and captures sanitized receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-deployments-"));
  const socketPath = join(root, "helper.sock");
  const artifactRoot = join(root, "artifacts");
  const secret = "synthetic-provider-secret-do-not-publish";
  const queries: object[] = [];
  const responses: string[] = [];
  const providerRequests: string[] = [];
  let stderr = "";

  const catalog = new DeploymentCatalog(
    v.parse(DEPLOYMENT_CONFIGURATION_SCHEMA, {
      vercelToken: secret,
      renderToken: secret,
      targets: [
        {
          repository: "client",
          provider: "vercel",
          projectId: "prj_product",
          hostname: "staging.example.com",
          gitRepository: "example-org/client",
        },
        {
          repository: "signaling",
          provider: "render",
          serviceId: "srv_signaling",
          hostname: "signaling.staging.example.com",
          gitRepository: "example-org/signaling",
        },
      ],
    }),
    async (input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
      expect(init?.method).toBe("GET");

      const url = input instanceof Request ? new URL(input.url) : new URL(input);
      providerRequests.push(url.toString());

      if (url.hostname === "api.render.com") {
        if (url.pathname === "/v1/services/srv_signaling") {
          return Response.json({
            id: "srv_signaling",
            repo: "https://github.com/example-org/signaling",
            branch: "staging",
            suspended: "not_suspended",
            serviceDetails: { url: "https://signaling.staging.example.com" },
          });
        }

        return Response.json([
          { deploy: { id: "dep_signaling", status: "live", commit: { id: "b".repeat(40) } } },
        ]);
      }

      return Response.json(
        url.pathname.startsWith("/v4/")
          ? { alias: "staging.example.com", projectId: "prj_product", deploymentId: "dpl_active" }
          : {
              id: "dpl_active",
              projectId: "prj_product",
              readyState: "READY",
              gitSource: {
                type: "github",
                org: "example-org",
                repo: "client",
                sha: "a".repeat(40),
                ref: "staging",
              },
              env: { PRIVATE: secret },
            },
      );
    },
  );

  const server = createServer((socket) => {
    socket.once("data", (data) => {
      const query = v.parse(
        v.object({ action: v.string(), repository: v.string() }),
        JSON.parse(data.toString()),
      );

      queries.push(query);
      void catalog
        .lookup(query)
        .then((result) => socket.end(JSON.stringify({ ok: true, result }) + "\n"));
    });
  });

  await new Promise<void>((resolveServer) => server.listen(socketPath, resolveServer));

  const child = spawn(process.execPath, [resolve("src/worker/deployments-mcp.ts")], {
    env: {
      PATH: process.env.PATH,
      FACTORY_QA_APP_RUNTIME_SOCKET: socketPath,
      FACTORY_QA_ARTIFACT_DIR: artifactRoot,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map<number, (response: string) => void>();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    responses.push(line);
    const response = v.parse(v.object({ id: v.optional(v.number()) }), JSON.parse(line));

    if (response.id !== undefined) {
      pending.get(response.id)?.(line);
    }
  });
  child.stderr.on("data", (data) => {
    stderr += String(data);
  });
  let sequence = 0;

  function call(
    method: string,
    params: {
      name?: string;
      arguments?: { repository: string; method?: string; url?: string; apiKey?: string };
      _meta?: { "openai/readOnly"?: boolean; traceparent?: string };
    },
  ): Promise<string> {
    const id = ++sequence;

    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => reject(new Error("Deployment MCP did not acknowledge")), 5000);
      pending.set(id, (line) => {
        clearTimeout(timer);
        resolveCall(line);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  try {
    const tools = await call("tools/list", {});
    expect(tools).toContain("get_active_deployment");
    expect(tools).toContain("list_recent_deployments");
    expect(tools).toContain('"signaling"');

    // Codex adds protocol metadata to every tool call; it must not invalidate the lookup.
    const proof = await call("tools/call", {
      name: "get_active_deployment",
      arguments: { repository: "client" },
      _meta: {
        "openai/readOnly": true,
        traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      },
    });

    expect(proof).toContain("dpl_active");
    expect(proof).not.toContain(secret);

    for (const args of [
      { repository: "client", method: "POST" },
      { repository: "client", url: "https://attacker.example" },
      { repository: "client", apiKey: secret },
    ]) {
      // eslint-disable-next-line no-await-in-loop -- Invalid calls must be refused before a following valid request.
      const response = await call("tools/call", { name: "get_active_deployment", arguments: args });
      expect(response).toContain('"isError":true');
    }

    expect(queries).toHaveLength(1);

    const signaling = await call("tools/call", {
      name: "get_active_deployment",
      arguments: { repository: "signaling" },
    });

    expect(signaling).toContain("dep_signaling");
    expect(signaling).toContain("b".repeat(40));
    expect(signaling).not.toContain(secret);
    expect(providerRequests.filter((url) => new URL(url).hostname === "api.render.com")).toEqual([
      "https://api.render.com/v1/services/srv_signaling",
      "https://api.render.com/v1/services/srv_signaling/deploys?status=live&limit=2",
    ]);

    const unconfigured = await call("tools/call", {
      name: "get_active_deployment",
      arguments: { repository: "parser" },
    });

    expect(unconfigured).toContain("unconfigured");

    const evidence = await readFile(
      join(artifactRoot, "diagnostics/deployment-lookups.jsonl"),
      "utf8",
    );

    expect(evidence).toContain("dpl_active");
    expect(evidence).toContain("dep_signaling");
    expect(evidence).toContain("unconfigured");
    expect(evidence).toContain('{"error":"invalid_call"}');
    expect(evidence).not.toContain(secret);
    expect(responses.join("\n") + stderr).not.toContain(secret);

    const proofDirectory = resolve("test-results/deployment-tools");
    await mkdir(proofDirectory, { recursive: true });
    await writeFile(join(proofDirectory, "mcp-lookups.jsonl"), evidence);
  } finally {
    child.stdin.end();

    if (child.exitCode === null) {
      await once(child, "exit");
    }

    lines.close();
    await new Promise<void>((resolveClose, reject) =>
      server.close((error) => (error ? reject(error) : resolveClose())),
    );
    await rm(root, { recursive: true, force: true });
  }
});
