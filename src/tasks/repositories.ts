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
