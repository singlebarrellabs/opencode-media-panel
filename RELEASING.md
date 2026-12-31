# Releasing

Continuous integration (CI) in `.github/workflows/ci.yml` owns publishing.

- Merge to `main` publishes the next patch to npm `latest`, pushes a
  `vX.Y.Z` tag, and creates a GitHub release.
- A `v*-beta*` tag publishes the version in the tag name to the `beta`
  dist-tag; a manual workflow dispatch publishes the next `-beta.X`.
- Every pull request publishes `<version>-beta.<run_number>` to `beta` once it
  is out of draft, so each PR is installable.
- Publishing is skipped when every changed path is non-shipping:
  `package-lock.json`, `.github/**`, `CHANGELOG.md`, `.gitignore`, `test/**`,
  `tsconfig.json`, `biome.json`, `.markdownlint-cli2.jsonc`, and a
  `package.json` whose only diffs are the version or a toolchain devDependency.
  Any other path publishes.
- Auth is npm trusted publishing over OpenID Connect (OIDC). The trusted
  publisher names this repository and the workflow file `ci.yml`; renaming the
  file breaks it. The first publish of a new package cannot use OIDC and is
  done interactively.
