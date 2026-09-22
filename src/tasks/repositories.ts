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

export type SoftwareRepositoryName = (typeof SOFTWARE_REPOSITORIES)[number];

export function pullRequestUrlMatchesRepository(
  repository: SoftwareRepositoryName,
  url: string,
): boolean {
  const match = /^https:\/\/github\.com\/example-org\/([^/]+)\/pull\/[1-9]\d*\/?$/u.exec(url);

  return match?.[1] === repository;
}
