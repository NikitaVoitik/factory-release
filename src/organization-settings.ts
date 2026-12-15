// Settings that name the organization Factory works for. They were constants while Factory
// served one company; the defaults are placeholders and are documented in docs/configuration.md.
//
// Each value is read when it is used, not when this module loads: the API entry point loads
// .env after its imports have been evaluated.

type Environment = Readonly<Record<string, string | undefined>>;

const DEFAULT_GITHUB_ORGANIZATION = "example-org";

const DEFAULT_OPERATOR_EMAIL_DOMAIN = "example.com";

const DEFAULT_QA_REPAIR_REVIEWERS = "*=example-reviewer";

// GitHub logins and organization names: letters, digits and single inner hyphens.
const GITHUB_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u;

const EMAIL_DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u;

/** The GitHub organization that owns every approved product repository. */
export function githubOrganization(environment: Environment = process.env): string {
  const value = environment.FACTORY_GITHUB_ORGANIZATION || DEFAULT_GITHUB_ORGANIZATION;

  if (!GITHUB_NAME.test(value)) {
    throw new Error("FACTORY_GITHUB_ORGANIZATION must be a GitHub organization name");
  }

  return value;
}

/** `https://github.com/<organization>/`, the prefix of every approved repository URL. */
export function githubOrganizationUrl(environment: Environment = process.env): string {
  return `https://github.com/${githubOrganization(environment)}/`;
}

/** The email domain an operator must belong to before the control plane accepts an action. */
export function operatorEmailDomain(environment: Environment = process.env): string {
  const value = environment.FACTORY_OPERATOR_EMAIL_DOMAIN || DEFAULT_OPERATOR_EMAIL_DOMAIN;

  if (!EMAIL_DOMAIN.test(value)) {
    throw new Error("FACTORY_OPERATOR_EMAIL_DOMAIN must be an email domain");
  }

  return value.toLowerCase();
}

export function isOperatorEmail(email: string, environment: Environment = process.env): boolean {
  return email.toLowerCase().endsWith(`@${operatorEmailDomain(environment)}`);
}

/**
 * The GitHub login asked to review a repair PR in `repository`.
 * FACTORY_QA_REPAIR_REVIEWERS is a comma-separated list of `repository=login` pairs;
 * `*` names the reviewer for every repository that has no pair of its own.
 */
export function qaRepairReviewer(
  repository: string,
  environment: Environment = process.env,
): string {
  const reviewers = new Map<string, string>();

  for (const pair of (environment.FACTORY_QA_REPAIR_REVIEWERS || DEFAULT_QA_REPAIR_REVIEWERS).split(
    ",",
  )) {
    const [name, login, ...rest] = pair.split("=").map((part) => part.trim());

    if (!name || !login || rest.length > 0 || !GITHUB_NAME.test(login)) {
      throw new Error("FACTORY_QA_REPAIR_REVIEWERS must list repository=login pairs");
    }

    reviewers.set(name, login);
  }

  const reviewer = reviewers.get(repository) ?? reviewers.get("*");

  if (!reviewer) {
    throw new Error(`FACTORY_QA_REPAIR_REVIEWERS names no reviewer for ${repository}`);
  }

  return reviewer;
}
