import "server-only";

// The organization this console serves. The coordinator reads the same two settings
// (src/organization-settings.ts); the defaults are placeholders. See docs/configuration.md.

/** The GitHub organization whose shared GitHub App installation the console shows. */
export function githubOrganization() {
  const value = process.env.FACTORY_GITHUB_ORGANIZATION || "example-org";

  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u.test(value)) {
    throw new Error("FACTORY_GITHUB_ORGANIZATION must be a GitHub organization name");
  }

  return value;
}

/** The Google Workspace domain whose verified accounts may sign in. */
export function operatorEmailDomain() {
  const value = process.env.FACTORY_OPERATOR_EMAIL_DOMAIN || "example.com";

  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/u.test(value)) {
    throw new Error("FACTORY_OPERATOR_EMAIL_DOMAIN must be an email domain");
  }

  return value.toLowerCase();
}

export function isOperatorEmail(email: string) {
  return email.toLowerCase().endsWith(`@${operatorEmailDomain()}`);
}
