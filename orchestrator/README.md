# Ozwell Orchestrator

Ozwell Orchestrator is a standalone control plane for agents using Neb on actual
devices and `ozwell-computer` virtual Linux/X11 desktops. Device connections and
managed-computer provisioning are independent; a local device installation can
run without a provisioning provider.

The `@mieweb/ozwell-orchestrator` package provides the `ozwell-orchestrator`
server and admin commands. On Linux with systemd and Node.js 24+, `setup`
installs and starts the device service behind your HTTPS proxy.

The browser dashboard shows each signed-in user their enrolled devices. Register
Orchestrator as a web client with Authentik or another OpenID Connect provider
and use `https://<your-orchestrator-host>/auth/callback` as the redirect URI.
Orchestrator handles the login behind your HTTPS reverse proxy. The guide covers
client settings, session lifetime and how to keep existing device ownership
when moving from oauth2-proxy. [Configure browser sign-in](../docs/orchestrator.md#browser-sign-in-with-openid-connect)

CI builds a precompiled Neb download alongside Orchestrator. To include it in
a local build, run `npm ci` and `npm run pack:neb` at the repository root before
packing Orchestrator. Signed-in users download `neb.tgz` and run
`npx ./neb.tgz` on the device. [Neb quickstart](../docs/neb.md#run-with-npx)

Once the package is published to npm, use your public hostname in this command.

```bash
sudo npx --yes @mieweb/ozwell-orchestrator setup --public-url https://orchestrator.example.com
```

To try this branch before publication, use the CI tarball or pack the checkout.
[Linux installation and verification](../docs/orchestrator.md#install-the-linux-system-service)

- [Orchestrator guide](../docs/orchestrator.md): architecture, standalone setup,
  device enrollment, mixed-device/VM workflows, MCP tools, providers and operations.
- [Neb guide](../docs/neb.md): install and configure the actual-device agent on
  macOS, Windows or Linux and choose which assets to share.
- [Implementation plan](plan.md): device-specific WebAuthn approval, MCP OAuth, cluster and
  coordination work, plus current verification gates.

Run examples from the working directory stated in the guide. The current device
pilot uses trusted operator credentials; the guide distinguishes it from the
planned authorization model.

## Publishing a release to npm

The release workflow builds `ozwell-orchestrator.tgz` with the version from
the GitHub release tag and attaches it to the release. An npm maintainer can
publish the downloaded release asset directly.

```bash
npm publish ./ozwell-orchestrator.tgz --access public
```
