import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("publishes trusted main images independently without weakening the validation job", () => {
  const workflow = readFileSync(".github/workflows/coordinator-image.yml", "utf8");
  const matches = [...workflow.matchAll(/^  ([a-z_-]+):\s*$/gm)];

  const jobs = new Map(
    matches.map((match, index) => [
      match[1],
      workflow.slice(match.index, matches[index + 1]?.index),
    ]),
  );

  const publisher = jobs.get("publish");
  expect(publisher).toBeDefined();
  expect(publisher).toContain("docker build --platform linux/amd64");
  expect(publisher).toContain('docker push "$image"');
  expect(publisher).toContain("id-token: write");
  expect(publisher).toContain('--label "org.opencontainers.image.revision=$GITHUB_SHA"');
  expect(publisher).toContain("REVISION: ${{ github.sha }}");
  expect(publisher).toContain("RUN_ID: ${{ github.run_id }}");
  expect(publisher).toContain("RUN_ATTEMPT: ${{ github.run_attempt }}");
  expect(publisher).toContain('tag="${REVISION}-${RUN_ID}-${RUN_ATTEMPT}"');
  expect(publisher).toContain('image="${REGISTRY}/factory-coordinator:${tag}"');
  expect(publisher).toContain('docker tag "factory-coordinator:${REVISION}" "$image"');
  expect(publisher).toContain('--image-ids "imageTag=${tag}"');
  expect(publisher).toContain("--query 'imageDetails[0].imageDigest'");
  expect(publisher).toContain("^sha256:[0-9a-f]{64}$");
  expect(publisher).toContain("%s/factory-coordinator@%s");
  expect(publisher).toContain('"$REGISTRY" "$digest" >> "$GITHUB_STEP_SUMMARY"');
  expect(publisher).toContain("Published coordinator image:");
  expect(publisher).toContain("CI runs independently");
  expect(publisher).toContain("publication is not verification or deployment approval");
  expect(publisher).not.toContain("Verified coordinator image:");
  expect(publisher).not.toMatch(/^\s+needs:/m);
  expect(publisher).not.toContain("pnpm check");
  expect(publisher).not.toContain("playwright test");

  const checkouts = publisher
    ?.split(/^      - /m)
    .filter((step) => step.startsWith("uses: actions/checkout@"));

  expect(checkouts).toHaveLength(1);
  // Default checkout pins the event SHA. A moving branch or different repository
  // would make the published revision label and release digest untrustworthy.
  expect(checkouts?.[0]).not.toMatch(/^\s+(?:ref|repository):/m);

  const guard = publisher?.match(/^    if: (.+)$/m)?.[1];
  expect(guard).toBeDefined();

  for (const [event_name, ref, repository, allowed] of [
    ["push", "refs/heads/main", "example-org/factory", true],
    ["workflow_dispatch", "refs/heads/main", "example-org/factory", true],
    ["pull_request", "refs/pull/4/merge", "example-org/factory", false],
    ["pull_request_target", "refs/heads/main", "example-org/factory", false],
    ["push", "refs/heads/feature", "example-org/factory", false],
    ["push", "refs/tags/main", "example-org/factory", false],
    ["workflow_dispatch", "refs/heads/feature", "example-org/factory", false],
    ["push", "refs/heads/main", "someone/factory", false],
    ["workflow_dispatch", "refs/heads/main", "someone/factory", false],
  ]) {
    expect(runInNewContext(guard ?? "", { github: { event_name, ref, repository } })).toBe(allowed);
  }

  const validation = jobs.get("container");
  expect(validation).toContain("pnpm check");
  expect(validation).toContain("tests/api/coordinator-deploy.spec.ts");
  expect(validation).toContain("tests/api/worker-https.spec.ts");
  expect(validation).toContain("--workers=1 --retries=0");
  expect(validation).not.toContain("id-token: write");
  expect(validation).not.toContain("docker push");
});
