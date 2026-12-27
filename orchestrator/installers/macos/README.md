# Connect Neb for macOS

Orchestrator serves a read-only HFS+ disk image containing a universal macOS
app. The app opens its bundled launcher in Terminal, displays the Orchestrator
origin, and asks the owner to confirm before starting Neb. It includes a fixed
`ozwell@0.1.3` npm archive and requires Node.js 24+ with npm. The app's version
and reviewed archive digest are recorded in `build.py`.

The Linux server fills the invitation file on the disk image and updates the
UDIF volume checksums. The signed app and its bundled CLI are identical for
every owner and every Orchestrator host. An Orchestrator npm version bump or
a new server-side Neb archive does not update the Mac app. To change the Mac
CLI, review the new archive, update its version and digest in the builder, and
release a new app. The .dmg.gz template ships in the Orchestrator npm package.

## Build a Mac release

Use Xcode command-line tools on a Mac. Supply the approved Developer ID
Application signing identity and a matching Apple notary profile. The builder
also accepts the default ad hoc identity for local tests.

```sh
python3 build.py --build-app "Connect Neb.app" --neb /path/to/reviewed/neb.tgz \
  --identity "$MAC_SIGNING_IDENTITY"
ditto -c -k --sequesterRsrc --keepParent "Connect Neb.app" "Connect Neb.zip"
xcrun notarytool submit "Connect Neb.zip" --keychain-profile "$MAC_NOTARY_PROFILE" --wait
xcrun stapler staple "Connect Neb.app"
xcrun stapler validate "Connect Neb.app"
spctl --assess --type execute --verbose=2 "Connect Neb.app"
python3 build.py --pack-app "Connect Neb.app"
```

Apple receives the fixed app before any device invitations exist. Verify a
generated image with `hdiutil verify`, mount it, and validate the app's
signature and staple. Commit the compressed template with the source changes.
