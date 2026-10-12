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
  expect(publisher).toContain("python3 tools/publish-coordinator-image.py");
  expect(publisher).toContain("id-token: write");
  expect(publisher).toContain("REVISION: ${{ github.sha }}");
  expect(publisher).toContain("RUN_ID: ${{ github.run_id }}");
  expect(publisher).toContain("RUN_ATTEMPT: ${{ github.run_attempt }}");
  expect(publisher).toContain('tag="${REVISION}-${RUN_ID}-${RUN_ATTEMPT}"');
  expect(publisher).toContain('--source-image "factory-coordinator:${REVISION}"');
  expect(publisher).toContain('--revision "$REVISION" --registry "$REGISTRY"');
  expect(publisher).toContain('--tag "$tag" --region us-east-2');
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

  // Both required gates run independently; publishing never substitutes for either.
  const checks = jobs.get("checks");
  expect(checks).toContain("pnpm check");
  expect(checks).not.toMatch(/^\s+needs:/m);
  expect(checks).not.toContain("id-token: write");
  expect(checks).not.toContain("docker push");

  const validation = jobs.get("container-validation");
  expect(validation).not.toContain("pnpm check");
  expect(validation).not.toMatch(/^\s+needs:/m);
  expect(validation).toContain("tests/api/coordinator-deploy.spec.ts");
  expect(validation).toContain("tests/api/worker-https.spec.ts");
  expect(validation).toContain("--workers=1 --retries=0");
  expect(validation).toContain("FACTORY_RELEASE_NATIVE_SMOKE=1");
  expect(validation).toContain("test_release_validation_native.py");
  expect(validation).toContain("FACTORY_RELEASE_USER=");
  // The native proof must preserve Chromium's sandbox and the host-wide
  // namespace restriction, even when Ubuntu requires an executable profile.
  expect(validation).toContain("profile factory-ci-chromium");
  expect(validation).toContain("apparmor_parser -r /etc/apparmor.d/factory-ci-chromium");
  expect(validation).not.toMatch(/apparmor_restrict_unprivileged_userns\s*=\s*0/);
  expect(validation).not.toContain("--no-sandbox");
  expect(validation).not.toContain("id-token: write");
  expect(validation).not.toContain("docker push");

  // Preserve the existing required check even if either parallel job fails or is skipped.
  const gate = jobs.get("container");
  expect(gate).toContain("needs: [checks, container-validation]");
  expect(gate).toContain("if: always()");
  expect(gate).toContain("${{ needs.checks.result }}");
  expect(gate).toContain("${{ needs.container-validation.result }}");
  expect(gate).toContain('[[ "$CHECKS_RESULT" == success && "$VALIDATION_RESULT" == success ]]');

  for (const [jobName, cacheScope] of [
    ["publish", "coordinator-publish"],
    ["container-validation", "coordinator-container"],
  ]) {
    const job = jobs.get(jobName);
    expect(job).toMatch(/uses: docker\/setup-buildx-action@[0-9a-f]{40}/);

    const build = job
      ?.split(/^      - /m)
      .find((step) => step.startsWith("name: Build coordinator image\n"));

    expect(build).toMatch(/uses: docker\/build-push-action@[0-9a-f]{40}/);
    expect(build).toContain("context: .");
    expect(build).toContain("platforms: linux/amd64");
    expect(build).toContain("load: true");
    expect(build).toContain("push: false");
    expect(build).toContain("provenance: false");
    expect(build).toContain("sbom: false");
    expect(build).toContain("tags: factory-coordinator:${{ github.sha }}");
    expect(build).toContain("labels: org.opencontainers.image.revision=${{ github.sha }}");
    expect(build).toContain(`cache-from: type=gha,scope=${cacheScope}`);
    expect(build).toContain(`cache-to: type=gha,mode=max,scope=${cacheScope}`);
  }
});
