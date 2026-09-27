import { expect, test } from "@playwright/test";
import { runEc2ConversationSmoke } from "../../tools/ec2-conversation-smoke.ts";

test("a disposable EC2 worker restores and completes one synthetic turn @aws", async ({
  request: _request,
}, testInfo) => {
  test.skip(
    process.env.FACTORY_EC2_CONVERSATION_SMOKE !== "1",
    "Requires explicit AWS opt-in, product profile, and temporary EC2 resources",
  );
  test.setTimeout(60 * 60_000);

  let result: Awaited<ReturnType<typeof runEc2ConversationSmoke>>;

  try {
    result = await runEc2ConversationSmoke();
  } catch (error) {
    await testInfo.attach("ec2-conversation-recovery", {
      // The smoke tool reports only its own nonsecret run identifiers and
      // cleanup outcomes; subprocess output and session data are discarded.
      body: JSON.stringify({ summary: error instanceof Error ? error.message : "unknown failure" }),
      contentType: "application/json",
    });
    throw error;
  }

  expect(result).toMatchObject({
    sameThread: true,
    generation: 2,
    workerUsedInstanceRole: true,
    instanceTerminated: true,
    rootVolumeDeleted: true,
    temporarySecurityGroupDeleted: true,
    temporaryKeyPairDeleted: true,
    sessionObjectsDeleted: true,
  });
  expect(result.smokeId).toMatch(/^factory-smoke-[0-9a-f-]{36}$/u);
  expect(result.instanceId).toMatch(/^i-[0-9a-f]+$/u);
  expect(result.amiId).toMatch(/^ami-[0-9a-f]+$/u);
  expect(result.initialSha256).toMatch(/^[0-9a-f]{64}$/u);
  expect(result.finalSha256).toMatch(/^[0-9a-f]{64}$/u);
  expect(result.finalSha256).not.toBe(result.initialSha256);

  await testInfo.attach("ec2-conversation-smoke-receipt", {
    body: JSON.stringify(result),
    contentType: "application/json",
  });
});
