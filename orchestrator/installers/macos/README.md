# Connect Neb for macOS

Connect Neb is a universal AppKit application for macOS 14 and newer. Owners download the disk image from **Add device**, double-click **Connect Neb**, review the Orchestrator origin and sharing choices, and click **Connect**. The application includes its own runtime and installed Neb dependencies. Desktop sharing uses Apple’s standard permission prompts for Cua Driver. Shell and files can be shared independently.

## Release inputs

The build uses Python 3.12+, Xcode command-line tools and Node.js 24 with npm on the build Mac. Downloaded devices need only macOS and a connection to their Orchestrator. The builder pins the CLI archive, project lockfile, official universal Node installer and Cua universal release with SHA-256 digests. npm verifies package integrity against the project lockfile during the build. Review and update these inputs for each new release.

| Contents | Installed location |
| --- | --- |
| AppKit launcher | `Contents/MacOS/ConnectNeb` |
| Node.js universal executable | `Contents/Helpers/node` |
| Cua’s signed universal helper | `.ozwell-helpers/CuaDriver.app` on the disk image |
| Neb CLI, UI and dependencies for Intel and Apple silicon | `Contents/Resources/neb` |
| Runtime and desktop helper licenses | `Contents/Resources/Licenses` |

The builder signs Neb’s native dependencies and Node with the release identity. Node uses the hardened runtime with the JIT entitlement. The disk image carries the separately notarized Cua helper next to the app. Connect Neb validates its vendor signature and version before requesting a desktop session.

## Build and notarize

From the repository root, obtain the exact CLI archive from the standalone release. The builder checks its pinned SHA-256. The CLI archive includes documentation and compiled assets, so packaging a later checkout can produce different bytes.

```sh
mkdir -p artifacts/standalone
gh release download neb-standalone-v0.1.5 --repo mieweb/ozwell-computer \
  --pattern neb-cli.tgz --dir artifacts/standalone
python3 orchestrator/installers/macos/build.py --build-app 'Connect Neb.app' \
  --identity "$MAC_SIGNING_IDENTITY"
ditto -c -k --sequesterRsrc --keepParent 'Connect Neb.app' 'Connect Neb.zip'
xcrun notarytool submit 'Connect Neb.zip' --keychain-profile "$MAC_NOTARY_PROFILE" --wait
xcrun stapler staple 'Connect Neb.app'
xcrun stapler validate 'Connect Neb.app'
spctl --assess --type execute --verbose=2 'Connect Neb.app'
python3 orchestrator/installers/macos/build.py --pack-app 'Connect Neb.app' --output artifacts/standalone
```

For Xcode Developer ID distribution, use **Export Notarized App** after acceptance and supply the exported, stapled copy to `--pack-app`. Apple receives the fixed app before any invitation exists. The builder also supports ad hoc signing for local development by omitting `--identity`.

Publish `neb-macos.dmg` and `neb-macos-layout.json` together as external release assets. Install that pair in the Orchestrator artifact directory. The sidecar belongs to one specific image and includes its SHA-256. Orchestrator streams the compressed disk sectors, fills a fixed-size invitation file on the mounted volume and updates the three UDIF checksums. Every personalized download contains the same signed app.

## Verify pairing on macOS

From the repository root on a Mac with the Orchestrator development dependencies
installed and Node 24, point the test at the release directory containing
`neb-macos.dmg` and `neb-macos-layout.json`.

```sh
node --experimental-transform-types orchestrator/test/manual/mac-pairing.mjs /path/to/release
```

The test starts a loopback Orchestrator with a temporary registry, creates a
fresh invitation and mounts the personalized image read-only. It checks Gatekeeper,
the app signature and the vendor-signed CuaDriver helper on the image. It then
runs the bundled Node and Neb with a temporary home and only
macOS system directories on PATH. It confirms that the registry sees exactly
one device, that the device offers only session status, and that stopping Neb
disconnects it. This check works while the Mac is locked.

To exercise the Connect and Stop buttons against the same isolated server, run
the command with `--gui` on an unlocked Mac. The test runner needs existing
Accessibility access. The test turns off all three sharing options before it
connects. It leaves desktop capture and control disabled.

To check Gatekeeper as a user would encounter it, download a fresh DMG in a
browser from **Add device** on the target Orchestrator and open it in Finder.
Double-click **Connect Neb**, confirm the displayed origin and sharing choices,
then click **Cancel**. If macOS asks you to confirm opening the downloaded app,
review the first-open dialog. If Connect Neb asks for the disk containing the
invitation, select the mounted **Connect Neb** volume. You can automate the window check on a previously
authorized, unlocked developer Mac with the mounted app and the expected origin.

```sh
QA_HOME=$(mktemp -d)
swift orchestrator/test/manual/mac-launch.swift '/Volumes/Connect Neb/Connect Neb.app' "$QA_HOME" 'https://orchestrator.example.com'
rmdir "$QA_HOME"
```
