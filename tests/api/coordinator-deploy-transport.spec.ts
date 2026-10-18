import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import * as v from "valibot";

const execute = promisify(execFile);

const image = `123456789012.dkr.ecr.us-east-2.amazonaws.com/factory-coordinator@sha256:${"a".repeat(64)}`;

const commandId = "11111111-2222-3333-4444-555555555555";

test("deployment plan and rejected mutable images never contact SSM", async ({
  request: _request,
}, testInfo) => {
  const env = { ...process.env, AWS_ENDPOINT_URL_SSM: "http://127.0.0.1:1" };

  const args = [
    "src/cli/main.ts",
    "deploy",
    "coordinator",
    "--instance-id",
    "i-1234567890abcdef0",
    "--region",
    "us-east-2",
    "--first-install",
    "--image",
  ];

  const plan = await execute(process.execPath, [...args, image, "--plan"], { env });
  expect(JSON.parse(plan.stdout)).toMatchObject({
    plan: true,
    image,
    mode: "first-install",
    controlPanelConfig: "/etc/factory/control-panel.env",
  });

  const restoreArgs = args.map((argument) =>
    argument === "--first-install" ? "--restore-host" : argument,
  );

  const restorePlan = await execute(process.execPath, [...restoreArgs, image, "--plan"], { env });

  expect(JSON.parse(restorePlan.stdout)).toMatchObject({ plan: true, image, mode: "restore-host" });
  await Promise.all(
    ["--first-install", "--replace"].map((conflictingMode) =>
      expect(
        execute(process.execPath, [...restoreArgs, image, conflictingMode, "--plan"], { env }),
      ).rejects.toThrow("Choose exactly one"),
    ),
  );

  await Promise.all(
    ["factory:latest", `${image}\nsecret`].map((invalid) =>
      expect(execute(process.execPath, [...args, invalid], { env })).rejects.toThrow("immutable"),
    ),
  );

  await testInfo.attach("deploy-plan-receipt", {
    body: plan.stdout,
    contentType: "application/json",
  });
});

for (const outcome of ["success", "failed", "send-lost", "poll-lost", "pending"] as const) {
  test(`SSM deployment ${outcome} is sanitized and never resubmitted`, async ({
    request: _request,
  }, testInfo) => {
    let sends = 0;
    let polls = 0;

    const server = createServer((request, response) => {
      let body = "";

      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += v.parse(v.string(), chunk);
      });
      request.on("end", () => {
        if (String(request.headers["x-amz-target"]).endsWith(".SendCommand")) {
          const input = v.parse(
            v.object({
              DocumentName: v.string(),
              InstanceIds: v.array(v.string()),
              Parameters: v.object({ commands: v.array(v.string()) }),
            }),
            JSON.parse(body),
          );

          sends += 1;
          expect(input.DocumentName).toBe("AWS-RunShellScript");
          expect(input.InstanceIds).toEqual(["i-1234567890abcdef0"]);
          expect(input.Parameters.commands).toHaveLength(1);
          expect(input.Parameters.commands[0]).toContain(image);

          if (outcome === "send-lost") {
            response.writeHead(500).end(JSON.stringify({ message: "PRIVATE_PROVIDER_DETAIL" }));

            return;
          }

          response.end(JSON.stringify({ Command: { CommandId: commandId } }));
        } else {
          const input = v.parse(v.object({ CommandId: v.string() }), JSON.parse(body));

          polls += 1;
          expect(input.CommandId).toBe(commandId);

          if (outcome === "poll-lost") {
            response.writeHead(500).end(JSON.stringify({ message: "PRIVATE_PROVIDER_DETAIL" }));

            return;
          }

          if (polls === 1) {
            response
              .writeHead(400, { "x-amzn-errortype": "InvocationDoesNotExist" })
              .end(JSON.stringify({ __type: "InvocationDoesNotExist" }));

            return;
          }

          response.end(
            JSON.stringify({
              Status:
                outcome === "success" ? "Success" : outcome === "failed" ? "Failed" : "InProgress",
              StandardOutputContent: "PRIVATE_RUNTIME_ENV",
              StandardErrorContent: "PRIVATE_AUTH_MOUNT",
            }),
          );
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = v.parse(v.object({ port: v.number() }), server.address());

    try {
      const result = await execute(
        process.execPath,
        [
          "src/cli/main.ts",
          "deploy",
          "coordinator",
          "--instance-id",
          "i-1234567890abcdef0",
          "--region",
          "us-east-2",
          "--replace",
          "--image",
          image,
          "--wait-seconds",
          "3",
        ],
        {
          env: {
            ...process.env,
            AWS_ENDPOINT_URL_SSM: `http://127.0.0.1:${address.port}`,
            AWS_ACCESS_KEY_ID: "synthetic",
            AWS_SECRET_ACCESS_KEY: "synthetic",
            AWS_EC2_METADATA_DISABLED: "true",
          },
        },
      ).catch((error) => v.parse(v.object({ stdout: v.string(), stderr: v.string() }), error));

      expect(sends).toBe(1);
      expect(result.stdout + result.stderr).not.toContain("PRIVATE_");

      const receipts = result.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) =>
          v.parse(
            v.object({ status: v.string(), commandId: v.optional(v.string()) }),
            JSON.parse(line),
          ),
        );

      if (outcome === "send-lost") {
        expect(receipts.at(-1)).toMatchObject({ status: "submission-uncertain" });
        expect(polls).toBe(0);
      } else {
        expect(receipts[0]).toMatchObject({ commandId, status: "submitted" });
        expect(receipts.at(-1)).toMatchObject({
          commandId,
          status:
            outcome === "success"
              ? "Success"
              : outcome === "failed"
                ? "Failed"
                : outcome === "pending"
                  ? "wait-expired"
                  : "observation-uncertain",
        });
      }

      await testInfo.attach(`deploy-ssm-${outcome}-receipt`, {
        body: result.stdout,
        contentType: "application/x-ndjson",
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
}
