import { test as base, expect } from "@playwright/test";

type RuntimeIssue = {
  source: "page" | "console" | "request";
  message: string;
};

function isFirstParty(url: string, baseURL: string | undefined): boolean {
  if (!baseURL) {
    return false;
  }

  const requestUrl = new URL(url);

  return (
    requestUrl.origin === new URL(baseURL).origin &&
    requestUrl.pathname !== "/.well-known/vercel/jwe"
  );
}

export const test = base.extend<{ runtimeIssues: RuntimeIssue[] }>({
  runtimeIssues: async ({ page, baseURL }, use) => {
    const issues: RuntimeIssue[] = [];

    page.on("pageerror", (error) => {
      issues.push({ source: "page", message: error.message });
    });

    page.on("console", (message) => {
      if (message.type() === "error") {
        issues.push({ source: "console", message: message.text() });
      }
    });

    page.on("requestfailed", (request) => {
      if (isFirstParty(request.url(), baseURL)) {
        issues.push({
          source: "request",
          message: `${request.method()} ${request.url()}: ${request.failure()?.errorText ?? "failed"}`,
        });
      }
    });

    await use(issues);

    await test.info().attach("runtime-issues", {
      body: Buffer.from(JSON.stringify(issues, null, 2)),
      contentType: "application/json",
    });
  },
});

export { expect };
