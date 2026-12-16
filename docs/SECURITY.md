# Dependency security checks

[Dependency security](../.github/workflows/security.yml) checks both Cargo lockfiles
against RustSec and OSV on pull requests, pushes to `main` and `master`, weekly,
and before a release. Both checks cover all platforms in the lockfiles. No
advisories are excluded. RustSec warnings, scanner errors, and findings block
the release.

[Release](../.github/workflows/release.yml) resolves an existing tag to its
commit. For a new tag, a manual run uses the selected commit. The scanners and
both installer builds use that same commit. Only the job that uploads the
installers to a draft release can write to the repository.

CI and release builds use `--locked`. The workflows pin external actions by
commit and verify downloaded scanner and Tauri CLI binaries with SHA-256.
Dependabot checks Cargo dependencies and Actions weekly. When updating the
tools, verify their release checksums and update the workflow pins together.

## Run the checks locally

From the repository root, run the same checks with `cargo-audit` 0.23.0 and
`osv-scanner` 2.7.1.

```sh
cargo audit --file engine/Cargo.lock --deny warnings
cargo audit --file app/src-tauri/Cargo.lock --deny warnings
osv-scanner scan source --lockfile=engine/Cargo.lock \
  --lockfile=app/src-tauri/Cargo.lock
```
