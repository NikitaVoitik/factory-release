# anti-slop provenance

- Source repository: <https://github.com/dmmulroy/anti-slop>
- Source revision: `c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b`
- Source path: `skills/install-anti-slop/assets/anti-slop/`
- Installed path: `tools/oxlint/anti-slop/`
- Registered generic entry point: `tools/oxlint/anti-slop/index.ts`
- Nested third-party provenance and license:
  `tools/oxlint/anti-slop/vendor/eslint-stylistic/UPSTREAM.md` and
  `tools/oxlint/anti-slop/vendor/eslint-stylistic/LICENSE`

## Intentional deviations

- No vendored source files were modified.
- The bundled Effect plugin source is retained to keep the upstream asset intact, but its entry
  point and rules are not registered because this repository does not depend on Effect.
- `anti-slop/no-shape-in-symbol-names` is not enabled because it enforces a vocabulary preference
  rather than a safety or correctness property.
- This local provenance record was added; it is not part of the upstream asset directory.
