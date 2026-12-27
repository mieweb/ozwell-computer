# Windows and Linux Neb downloads

Each Windows console executable and Linux shell installer carries Node.js 24.24.0, the Neb CLI, its browser viewer and the platform's runtime dependencies. The build pins the official Node archive checksums and uses the repository's npm lockfile. The bundle includes Node's license and the packages' notices.

From the repository root, install the project dependencies and pack the CLI once. Use the project’s Node version (`.nvmrc`) for that step. To build a Windows executable you need Node.js with npm, system `tar`, and Go 1.22 or newer on the build machine. Go cross-compiles for either Windows architecture from macOS, Linux or Windows.

```sh
npm ci
npm run pack:neb -- 0.1.5
npm run pack:standalone -- windows x64
npm run pack:standalone -- windows arm64
```

The templates are written to `artifacts/standalone/`. Use `--cli <archive>` and `--output <directory>` to select other paths. The Node packager stages the locked dependencies. Go’s standard ZIP library packages the Windows runtime and writes the checksum that the launcher reads.

For Linux, run `npm run pack:standalone -- linux x64` or `linux arm64` on the matching glibc architecture using Node 24.24.0. Linux builds compile `node-pty` with node-gyp, which uses Python, make, and a C++ toolchain on the build host. These tools are only needed to produce the Linux binding.

Both platforms support `x64` and `arm64`. Orchestrator streams the selected template and appends the authenticated owner's invitation as data. The launcher extracts into a temporary directory under the current user's account. It shows the validated Orchestrator origin, starts the bundled CLI and removes the temporary runtime on normal exit. Keep the downloaded file to reconnect using the saved local device identity.

The Windows outer executable is unsigned. Windows can show a SmartScreen or unknown-publisher prompt. The bundled official Node executable retains its publisher signature. This format appends a per-invitation payload, so signing the outer template before personalization would invalidate its signature. A future signed Windows download needs an immutable outer executable and a separate enrollment handoff, or signing each final personalized file.

The standalone installer workflow runs on x64 and ARM64 runners for both operating systems. To rerun a package's smoke test locally, use a machine matching its OS and architecture.

```sh
node orchestrator/installers/standalone/smoke.mjs artifacts/standalone/neb-linux-arm64.sh
```

The smoke test runs the installer with no Node, npm or npx on PATH and sends a synthetic invitation to a loopback registry. It checks first-run sharing consent, the enrollment request, the expired-key message and temporary-file cleanup. Linux also exercises the default checked choices and Escape in a pseudoterminal.
