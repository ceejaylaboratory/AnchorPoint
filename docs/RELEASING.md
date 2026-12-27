# Release Process

Releases are created automatically from `main` by
[`.github/workflows/release.yml`](../.github/workflows/release.yml) using the
policy in [`.releaserc.json`](../.releaserc.json). The workflow creates a
version tag and GitHub release and commits the generated `CHANGELOG.md`.

## Versioning and changelog

Commit messages and squash-merge PR titles use
[Conventional Commits](../CONTRIBUTING.md#commit-message-convention). The
semantic-release analyzer applies these rules:

- `feat`: minor release
- `fix`, `perf`, `refactor`, or `revert`: patch release
- a `!`/breaking-change marker: major release
- docs, tests, styles, and ordinary chores do not trigger a release

Release notes are grouped into the configured changelog sections. A release
commit is marked `[skip ci]` to avoid starting another release run. Do not edit
the generated changelog by hand; correct the source PR/commit title instead.

## Pull request checks

Pull requests to `main` load the semantic-release configuration in PR mode.
semantic-release exits before release analysis or publishing on PR events, so
this check is limited to loading the configured release toolchain; it does not
generate release notes. The release job on `main` performs the actual version
analysis and changelog generation. Keep this PR check read-only, especially for
forked contributions.

## Maintainer release checklist

1. Confirm required CI and code-owner reviews pass on the pull request.
2. Use a Conventional Commit PR title that accurately describes the change;
   mark incompatible changes as breaking.
3. Merge to `main`. Do not create a version tag manually.
4. Confirm the **Semantic Release** job succeeds and creates the expected
   `vX.Y.Z` tag, GitHub release, and changelog commit.
5. Verify release assets and notes, then run the post-release smoke checks
   documented in the deployment runbook.
6. If the workflow fails, inspect the failing step and current GitHub release
   state before retrying; do not rerun blindly if a tag or release may already
   have been created.

## Permissions and credentials

The release job runs only for pushes to `main` and uses the repository-provided
`GITHUB_TOKEN` with `contents`, `issues`, and `pull-requests` write permissions.
The pull-request dry-run has read-only `contents` permission. Checkout retains
the job token so semantic-release can push its changelog commit; the token is
ephemeral, least-privileged for this job, and must never be copied into logs or
scripts. No personal access token or long-lived release secret is required.

## Local dry run

Use a clone with the complete Git history and the repository's supported Node
version. Install the same release tooling used in CI, then run:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm install --no-save --package-lock=false --ignore-scripts --no-audit --no-fund --legacy-peer-deps \
  semantic-release@23 \
  @semantic-release/commit-analyzer@13 \
  @semantic-release/release-notes-generator@14 \
  @semantic-release/changelog@6 \
  @semantic-release/git@10 \
  @semantic-release/github@10
npx semantic-release --dry-run
```

The local dry run requires GitHub read access for repository metadata and
release history (for example, authenticate with `gh auth login`). It does not
publish a release or modify the Git history.
