# Agent operations

## Files and loading

- `<name>/config.json`: runtime definition—model, tools, workspace and invocation modes.
- `shared.md` and `<name>/playbook.md`: optional QA/software guidance.
- `skills/`: global skills; `<name>/skills/`: agent-specific skills. Test-design is QA-only.

QA/software refresh guidance before every invocation, including resume; saved runtime settings stay pinned. Native agents read skill files on demand; Cloud receives their content inline. Refreshing guidance does not erase conversation history.

## Publish guidance

Merge Markdown changes to `main`; the **Agent guidance** workflow replaces the single `guidance/current.json` S3 object without rebuilding the app. Runtime JSON and this README are excluded.

Configure these GitHub repository variables:

- `AWS_FACTORY_GUIDANCE_PUBLISH_ROLE_ARN`
- `FACTORY_GUIDANCE_S3_BUCKET`
- `FACTORY_GUIDANCE_S3_REGION`

Set the bucket and region in both coordinator and QA-worker runtime environments. The publisher needs `s3:PutObject`; readers need `s3:GetObject`, scoped to that exact private object. Without S3 settings, guidance comes from packaged `agents/` (or development override `FACTORY_GUIDANCE_ROOT`). A failed configured download stops the invocation; no stale fallback.

## Deploy runtime changes

Use the verified coordinator image digest from CI. Preview before deploying:

```sh
pnpm factory deploy coordinator --instance-id "$INSTANCE_ID" --region "$REGION" \
  --image "$IMAGE" --replace --plan
```

Remove `--plan` only for an approved deployment. Update native QA source separately while the worker is idle with no active lease. Verify health and guidance loading afterward. Keep credentials outside agent files and Git.
