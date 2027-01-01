# Starting a project from this template

1. Create a new repository using GitHub's **Use this template** action.
2. Keep `AGENTS.md`, `ARCHITECTURE.md`, and the signing guidance.
3. Copy `.github/workflows/android-build.yml.example` to `.github/workflows/build.yml` once the Android Gradle project exists.
4. Create `gradle.properties` at the project root with the parallel/caching configuration from `docs/BUILD_PERFORMANCE.md`. Do not set `org.gradle.workers.max` or pass `--max-workers` anywhere; Gradle must use every available CPU core.
5. Configure the release signing environment variables in Gradle and add the four GitHub Actions secrets listed in `docs/RELEASE_SIGNING.md`.
6. Keep the copied rolling-release workflow: pushes to the repository's configured default branch update the stable `latest` Release; pushes to other branches update their own branch-specific Pre-releases. PRs validate without publishing. Preserve the versioned Release title and APK filename format required by Obtainium (`Android App v<versionName> - ...` and `app-v<versionName>.apk`).
7. Set the actual Gradle tasks, application ID, package layout, and APK output path in the workflow.
8. Replace the architecture starter text with the real module map and data flow. Add a short navigation index at the top of `ARCHITECTURE.md`: task area → which doc to read → which code directory, plus the directories agents should not read by default (demo/prototype, vendored or upstream reference, build output). Fill the Orientation and Context discipline sections in `AGENTS.md` for the actual repository layout.

The template intentionally stays small. Add dependencies and abstractions only when a project needs them.
