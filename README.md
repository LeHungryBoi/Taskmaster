# Taskmaster

Taskmaster is an AI chatbot with code-implemented tool calling — starting with rolling dice (1 die, 10 dice averaged, or polyhedral dice). It talks to an **abliterated IBM Granite 4.0 H Tiny** model served by **LM Studio** on a Windows GPU box.

You can use it as a **web chat app** (`web/`) on the `cuteboi` Linux box with **Pocket ID passkey login** (OIDC Authorization Code + PKCE) and a small zero-dependency token-verifying gateway (`server/`) that reaches LM Studio on Windows directly over LAN mDNS (`http://8G.local:1234/v1`) with `LMSTUDIO_API_KEY` kept server-side — no Tailscale, no DDNS-Go on Windows, no manual token pairing.

- **Pocket ID setup, testing, go-live & rollback (current setup):** [`docs/POCKET_ID.md`](docs/POCKET_ID.md)
- **Alternative auth comparison (`feat/auth-alternatives` branch: ZITADEL + Logto + Pocket ID):** [`docs/AUTH_ALTERNATIVES.md`](docs/AUTH_ALTERNATIVES.md)
- Architecture and navigation: [`ARCHITECTURE.md`](ARCHITECTURE.md)
- LM Studio backend & verified model/tool setup: [`docs/LLM_BACKEND.md`](docs/LLM_BACKEND.md)
- Direct-IP networking & cuteboi Caddy remote access: [`docs/NETWORKING.md`](docs/NETWORKING.md)
- Tool contract & `roll_dice` spec: [`docs/TOOLS.md`](docs/TOOLS.md)
- Web app guide, deployment layout (`~/data/taskmaster`) & verification: [`docs/WEB_APP.md`](docs/WEB_APP.md)
- Complete Taskmaster + cuteboi environment / `~/data` documentation: [`SETUP.md`](SETUP.md)
- Verify live tool calling: `python3 scripts/verify_dice_tools.py http://127.0.0.1:1234`

## Android Agent Template notes (inherited)

## Use

First enable **Settings → General → Template repository** for this repository. Then create new repositories with GitHub's **Use this template** button. Keep `AGENTS.md` and `ARCHITECTURE.md` at the repository root.

Copy `.github/workflows/android-build.yml.example` to `.github/workflows/build.yml` after adding an Android Gradle project. Then configure the Gradle signing setup and adjust the tasks and APK output path. The workflow automatically assigns Android version numbers and maintains one stable `latest` Release for the repository's default branch plus a separate rolling Pre-release for each other branch. Release titles and APK asset filenames both include the same `versionName` for Obtainium update detection. See `docs/RELEASE_WORKFLOW.md` for the exact behavior and Gradle setup.

## Included

- Agent instructions focused on small modules, tests, and current-state architecture docs.
- An architecture document structure.
- An example GitHub Actions workflow using JDK 21 and Gradle 9.9.3, with automatic Android versioning and rolling Releases.
- A stable APK Release for the configured default branch and a separate rolling Pre-release APK for each feature branch.
- A branch, release, and versioning guide for coding agents, including the Obtainium-compatible versioned Release title and APK filename contract.
- Release-signing guidance. Never commit a private release keystore.
