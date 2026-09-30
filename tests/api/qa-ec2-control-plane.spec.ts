import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";
import { Ec2WorkerControlPlane } from "../../src/dispatcher/ec2-worker-control-plane.ts";

const pinnedInstanceId = "i-0123456789abcdef0";

const otherInstanceId = "i-0fedcba9876543210";

interface ControlReceipt {
  scenario: string;
  actions: string[];
  outcome?: string;
}

// EC2 is a separate, unreliable control plane. A lost Start response must
// never be retried within the SDK, a mismatched returned identity must never
// be accepted, and only a fresh Describe may establish that Stop finished.
test("pins the QA host through start, stop, and independent stopped observation", async ({
  request: _request,
}, testInfo) => {
  const receipt: ControlReceipt = { scenario: "one-pinned-host", actions: [] };

  await withFakeEc2(receipt, "success", async (control) => {
    expect(await control.startInstance(pinnedInstanceId)).toEqual({
      instanceId: pinnedInstanceId,
    });
    expect(await control.stopInstance(pinnedInstanceId)).toEqual({
      instanceId: pinnedInstanceId,
      state: "stopping",
    });
    expect(await control.describeInstance(pinnedInstanceId)).toEqual({
      instanceId: pinnedInstanceId,
      state: "stopped",
    });
    await expect(control.startInstance(otherInstanceId)).rejects.toThrow();
    expect(receipt.actions).toEqual(["StartInstances", "StopInstances", "DescribeInstances"]);
    receipt.outcome = "stopped-observed";
  });
  await attachReceipt(testInfo, receipt);
});

test("never trusts a Start response for another instance", async ({
  request: _request,
}, testInfo) => {
  const receipt: ControlReceipt = { scenario: "wrong-provider-identity", actions: [] };

  await withFakeEc2(receipt, "wrong-id", async (control) => {
    await expect(control.startInstance(pinnedInstanceId)).rejects.toThrow();
    expect(receipt.actions).toEqual(["StartInstances"]);
    receipt.outcome = "rejected";
  });
  await attachReceipt(testInfo, receipt);
});

test("does not repeat a Start after a possibly committed lost response", async ({
  request: _request,
}, testInfo) => {
  const receipt: ControlReceipt = { scenario: "lost-start-response", actions: [] };

  await withFakeEc2(receipt, "lost-start", async (control) => {
    await expect(control.startInstance(pinnedInstanceId)).rejects.toThrow();
    expect(receipt.actions).toEqual(["StartInstances"]);
    receipt.outcome = "uncertain-held";
  });
  await attachReceipt(testInfo, receipt);
});

type Scenario = "success" | "wrong-id" | "lost-start";

async function withFakeEc2(
  receipt: ControlReceipt,
  scenario: Scenario,
  check: (control: Ec2WorkerControlPlane) => Promise<void>,
): Promise<void> {
  const server = fakeEc2(receipt, scenario);

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();

    if (!address || !(address instanceof Object)) {
      throw new Error("No fake EC2 endpoint");
    }

    const control = new Ec2WorkerControlPlane(pinnedInstanceId, {
      region: "eu-west-1",
      endpoint: `http://127.0.0.1:${address.port}`,
      credentials: { accessKeyId: "SYNTHETIC", secretAccessKey: "SYNTHETIC" },
    });

    try {
      await check(control);
    } finally {
      control.destroy();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function fakeEc2(receipt: ControlReceipt, scenario: Scenario): Server {
  return createServer((request, response) => {
    void (async () => {
      let body = "";

      for await (const chunk of request) {
        body += String(chunk);
      }

      const input = new URLSearchParams(body);
      const action = input.get("Action");
      receipt.actions.push(action ?? "unknown");
      response.setHeader("content-type", "text/xml");

      if (input.get("InstanceId.1") !== pinnedInstanceId) {
        response
          .writeHead(400)
          .end(
            "<Response><Errors><Error><Code>InvalidInstanceID</Code></Error></Errors></Response>",
          );

        return;
      }

      if (action === "StartInstances" && scenario === "lost-start") {
        response
          .writeHead(503)
          .end(
            "<Response><Errors><Error><Code>ServiceUnavailable</Code></Error></Errors></Response>",
          );

        return;
      }

      const id =
        action === "StartInstances" && scenario === "wrong-id" ? otherInstanceId : pinnedInstanceId;

      if (action === "StartInstances" || action === "StopInstances") {
        const state = action === "StartInstances" ? "pending" : "stopping";
        response.end(
          `<${action}Response><instancesSet><item><instanceId>${id}</instanceId><currentState><name>${state}</name></currentState></item></instancesSet></${action}Response>`,
        );

        return;
      }

      if (action === "DescribeInstances") {
        response.end(
          `<DescribeInstancesResponse><reservationSet><item><instancesSet><item><instanceId>${id}</instanceId><instanceState><name>stopped</name></instanceState></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`,
        );

        return;
      }

      response
        .writeHead(400)
        .end("<Response><Errors><Error><Code>UnsupportedAction</Code></Error></Errors></Response>");
    })().catch(() => response.writeHead(500).end());
  });
}

async function attachReceipt(
  testInfo: {
    attach: (name: string, options: { body: string; contentType: string }) => Promise<void>;
  },
  receipt: ControlReceipt,
): Promise<void> {
  await testInfo.attach("qa-ec2-control-receipt", {
    body: JSON.stringify(receipt),
    contentType: "application/json",
  });
}
