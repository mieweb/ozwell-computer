# Candidate runtime packages

These `npm pack` archives let a clean appliance checkout build before the scoped packages reach npm. Source: [mieweb/ozwell at 58b067df](https://github.com/mieweb/ozwell/commit/58b067df551a58704660312640917bc5b54af00c). The appliance and deployment lockfiles also pin the archive integrity.

| Package archive | SHA-256 |
|---|---|
| neb-0.2.0.tgz | `733452e6f49904f8724395f04f43e507d1138255b1215dad8f0622a159125051` |
| orchestrator-0.2.0.tgz | `854aced9968728798a3f70f3ba27a9a75efcc2ed22e674624636c06342c56163` |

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
