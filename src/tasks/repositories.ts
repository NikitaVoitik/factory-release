import { githubOrganization } from "../organization-settings.ts";

// The product repositories Factory may work on. The same list is a CHECK constraint in
// src/persistence/migrations, so changing it needs a migration. See docs/configuration.md.
export const SOFTWARE_REPOSITORIES = [
  "client",
  "server",
  "parser",
  "social-data-package",
  "admin_pannel",
  "extension",
  "signaling",
  "lambdas",
  "viral_scraper",
  "product-landing",
] as const;

export type SoftwareRepositoryName = (typeof SOFTWARE_REPOSITORIES)[number];

export function pullRequestUrlMatchesRepository(
  repository: SoftwareRepositoryName,
  url: string,
): boolean {
  const match = new RegExp(
    `^https://github\\.com/${githubOrganization()}/([^/]+)/pull/[1-9]\\d*/?$`,
    "u",
  ).exec(url);

  return match?.[1] === repository;
}

export function normalizePullRequestUrl(repository: SoftwareRepositoryName, url: string): string {
  if (!pullRequestUrlMatchesRepository(repository, url)) {
    throw new Error(`Pull request URL does not match approved repository: ${repository}`);
  }

  return url.replace(/\/$/u, "");
}
