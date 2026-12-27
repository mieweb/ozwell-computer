# Windows and Linux Neb downloads

Each Windows console executable and Linux shell installer carries Node.js 24.24.0, the Neb CLI, its browser viewer and the platform's runtime dependencies. The build pins the official Node archive checksums and uses the repository's npm lockfile. The bundle includes Node's license and the packages' notices.

Use Python 3.10 or later, npm and the CLI archive produced by `npm run pack:neb`. Windows builds also use Go 1.22 or newer. Linux builds need a matching glibc Linux host and a C++ toolchain for the node-pty binding. An architecture-matched Debian container works for cross-host builds.

```sh
python3 orchestrator/installers/standalone/build.py windows x64 --cli orchestrator/downloads/neb.tgz --output artifacts/standalone
python3 orchestrator/installers/standalone/build.py linux arm64 --cli orchestrator/downloads/neb.tgz --output artifacts/standalone
```

Both platforms support `x64` and `arm64`. Orchestrator streams the selected template and appends the authenticated owner's invitation as data. The launcher extracts into a temporary directory under the current user's account. It shows the validated Orchestrator origin, starts the bundled CLI and removes the temporary runtime on normal exit. Keep the downloaded file to reconnect using the saved local device identity.

The Windows outer executable is unsigned. Windows can show a SmartScreen or unknown-publisher prompt. The bundled official Node executable retains its publisher signature. This format appends a per-invitation payload, so signing the outer template before personalization would invalidate its signature. A future signed Windows download needs an immutable outer executable and a separate enrollment handoff, or signing each final personalized file.

The standalone installer workflow runs on x64 and ARM64 runners for both operating systems. To rerun a package's smoke test locally, use a machine matching its OS and architecture.

```sh
python3 orchestrator/installers/standalone/smoke.py artifacts/standalone/neb-linux-arm64.sh
```

The smoke test runs the installer with no Node, npm or npx on PATH and sends a synthetic invitation to a loopback registry. It checks first-run sharing consent, the enrollment request, the expired-key message and temporary-file cleanup. Linux also exercises the default checked choices and Escape in a pseudoterminal.
