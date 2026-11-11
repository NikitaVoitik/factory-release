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
] as const;

// Repositories the software agent may land from Slack but never receives new work in.
export const LAND_ONLY_REPOSITORIES = ["product-landing"] as const;

export type SoftwareRepositoryName = (typeof SOFTWARE_REPOSITORIES)[number];

export function pullRequestUrlMatchesRepository(
  repository: SoftwareRepositoryName,
  url: string,
): boolean {
  const match = /^https:\/\/github\.com\/example-org\/([^/]+)\/pull\/[1-9]\d*\/?$/u.exec(url);

  return match?.[1] === repository;
}

export function normalizePullRequestUrl(repository: SoftwareRepositoryName, url: string): string {
  if (!pullRequestUrlMatchesRepository(repository, url)) {
    throw new Error(`Pull request URL does not match approved repository: ${repository}`);
  }

  return url.replace(/\/$/u, "");
}
