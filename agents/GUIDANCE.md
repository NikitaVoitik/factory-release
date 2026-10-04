# Editable agent guidance

QA and software read current shared/role guidance on every invocation, including resumed
conversations. Model, tool and invocation configuration still comes from the saved agent
configuration. Historical conversation text remains in context; refreshing files does not
erase it. Other custom named agents retain their existing `instructions` configuration.
QA/software JSON configurations contain only runtime settings. The optional legacy
`instructions` field remains readable for saved configurations and custom named agents.

## Editable files

```text
guidance/
  shared.md
  skills/                         # Global skills for all supported factory agents
    <skill-name>/SKILL.md
  qa/
    playbook.md
    skills/test-design/
      SKILL.md
      references/authorization.md
      references/sources.md
  software/
    playbook.md
    skills/
      <skill-name>/SKILL.md
```

Shared instructions and the selected role playbook are supplied directly in the current prompt.
Both files are optional: an absent file supplies no additional instructions and does not
prevent publishing or loading skills. There is no required inventory of guidance files.
The skill catalog combines global skills with only the selected agent's skills. Test-design
is QA-only. Names must be unique in that combined catalog: global/agent collisions are rejected,
not overridden. QA and software may reuse a skill name when neither conflicts with a global
skill. These scopes control delivery, not filesystem permissions for local packaged guidance.
Native invocations receive a skill catalog with exact file paths; skill bodies/references are
read on demand. This is explicit pointer delivery, not an assumption about native Codex
discovering child repositories or an installation into a global plugin directory.
Cloud invocations receive the Markdown reference contents in their submitted prompt, since
our worker's local paths are not available in Codex Cloud.

The existing QA test-design skill and `diagnostics/qa-plan.md` workflow are preserved.
Moving delivery does not demonstrate that an agent used the skill or chose sufficient coverage;
inspect its transcript and report for that evidence.

## Publishing without an app deployment

1. Edit the files in Git and review the change.
2. Merge to `main`. The **Agent guidance** workflow validates and publishes them.
3. The next invocation downloads the updated content.

The publisher replaces one `guidance/current.json` S3 object containing the Markdown files.
This avoids a partly updated multi-file directory. There are no release numbers, active-version
pointers, per-run guidance pins, or new database tables. Git history supports rollback: revert
the unwanted guidance change and publish again. A manual workflow run on `main` can republish.
Changes limited to `guidance/**` do not build/publish the coordinator image.

First-time setup requires an application/worker deployment for the loader and an initial
guidance publication. This implementation does not provision IAM, set repository variables,
publish to live S3, or deploy hosts.

### GitHub Actions configuration

Set these repository variables:

- `AWS_FACTORY_GUIDANCE_PUBLISH_ROLE_ARN`: a GitHub OIDC role trusted for
  `repo:example-org/factory:ref:refs/heads/main`.
- `FACTORY_GUIDANCE_S3_BUCKET`: the private target bucket.
- `FACTORY_GUIDANCE_S3_REGION`: its AWS region.

The publisher needs only `s3:PutObject` on
`arn:aws:s3:::<bucket>/guidance/current.json`. It needs no credentials embedded in GitHub
secrets and no ECR or deployment permissions. If the bucket uses a customer-managed KMS key,
grant the required encryption permissions separately.

### Runtime configuration

Set both `FACTORY_GUIDANCE_S3_BUCKET` and `FACTORY_GUIDANCE_S3_REGION` in the coordinator
and native worker runtime configuration. Their execution identities need `s3:GetObject`
on that one object (and KMS decryption if applicable). The coordinator loads Cloud guidance;
the native worker loads its own guidance after fetching work.

A missing, denied, invalid or oversized configured S3 object stops the invocation before
launching the agent. It does not silently reuse an old download or packaged copy. Downloads
have a bounded timeout. Skills removed from the source do not survive in a later downloaded
directory. Files already loaded into an active agent's context are not retroactively replaced.

For local development only, omit both S3 settings to use packaged `guidance/`, or set
`FACTORY_GUIDANCE_ROOT` to another local guidance directory. Combining a local override with
S3 settings is rejected.

## Format and scope

- Markdown only; no executable scripts, dependencies, credentials or symlinks.
- `shared.md` and the selected agent's `playbook.md` are loaded when present.
  Published Markdown files must contain nonempty text.
- At most 256 files and a 1 MiB serialized object.
- Each skill has `skills/<folder>/SKILL.md` (global) or
  `<agent>/skills/<folder>/SKILL.md` (QA/software only), with a lowercase `name` unique
  within each agent's combined catalog and a nonempty single-line `description` in
  frontmatter. Descriptions may be plain text or JSON-quoted strings. Keep references beside
  the skill and update pointers when renaming/removing files.
- Tool implementations, sandbox permissions, credential bridges, output schemas,
  evidence validation and publication ownership remain code-controlled.
- Project-specific conventions and product knowledge stay in product repositories.
  Shared guidance instructs agents to select relevant projects and read their applicable
  `AGENTS.md` and referenced documentation.
