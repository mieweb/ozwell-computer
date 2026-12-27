# Candidate runtime packages

These `npm pack` archives let a clean appliance checkout build before the scoped packages reach npm. Source: [mieweb/ozwell at c1b2d154](https://github.com/mieweb/ozwell/commit/c1b2d154f422aca980cdbec88d5b736fdf78b6a9). The appliance and deployment lockfiles also pin the archive integrity.

| Package archive | SHA-256 |
|---|---|
| neb-0.2.0.tgz | `1c1e20ba428c6f96202a5afc76994b40b3d7e3bd215c3123ac476a9082679192` |
| orchestrator-0.2.0.tgz | `45b7307442856699dc362e127ac96379e6b01044cd3f5911d34fb7afeab3ecfb` |

To reproduce from that source commit, run the following in the ozwell checkout on Node 26. The Neb pack step embeds its dependency notices.

```sh
npm ci
npm run pack:neb --workspace @mieweb/neb
npm ci --prefix packages/orchestrator --workspaces=false
mkdir -p packages/orchestrator/downloads
cp packages/neb/artifacts/standalone/neb-cli.tgz packages/orchestrator/downloads/neb.tgz
npm pack ./packages/orchestrator
```

After independent scoped publication, replace both file dependencies with the matching registry versions, regenerate their lockfiles, and remove these archives and the corresponding Dockerfile and Makefile copy steps.
