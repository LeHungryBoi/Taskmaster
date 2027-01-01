# Build performance (Gradle optimization)

How Android builds in this project (and projects created from this template) stay fast, and what must never be done to slow them down.

## Required `gradle.properties`

Create `gradle.properties` at the project root (next to `settings.gradle.kts`) with:

```properties
# Run independent modules and tasks on all available CPU cores in parallel.
org.gradle.parallel=true

# Reuse task outputs between builds and CI runs (build cache).
org.gradle.caching=true

# Reuse the configuration phase between builds (configuration cache).
org.gradle.configuration-cache=true

# Give the daemon enough heap; the JVM grows to the machine's limits otherwise.
org.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g -Dfile.encoding=UTF-8
```

This file is committed, so local builds and the CI workflow pick it up automatically — the workflow does not need extra flags.

## Core usage rules (never limit CPU)

- **Never set `org.gradle.workers.max`.** Gradle defaults it to the machine's CPU core count. Hardcoding it (especially to a small number) slows every build on both dev machines and CI runners.
- **Never pass `--max-workers=N` on the command line** (workflow files, run configurations, or scripts).
- **Never pass `--no-parallel` or `--no-build-cache`.**
- Do not set a fixed thread count for the Kotlin compiler or annotation processors. Let them inherit the Gradle worker defaults.

The only exception: a one-off diagnostic run on a personal machine to isolate a flaky task may temporarily override these values, and must not be committed.

## CI caching

- `.github/workflows/android-build.yml.example` uses `gradle/actions/setup-gradle`, which saves and restores the Gradle user home (wrapper distributions, dependency caches, build cache) between runs. No extra cache steps are needed.
- Keep the workflow's plain `gradle <task>` invocations; the committed `gradle.properties` already enables parallel execution and caching. Do not add per-step flags that duplicate or override them.
- The GitHub-hosted `ubuntu-24.04` runner has 4 cores; Gradle uses all of them automatically.

## Verification

When touching build configuration, confirm on at least one build that:

1. Gradle logs show parallel execution (`> Task :module:x` entries overlapping across modules is fine to trust the property instead).
2. The build cache directory grows and a second build reports `FROM-CACHE` for unchanged tasks.
3. `gradle.properties` contains none of the forbidden limiting properties listed above.
