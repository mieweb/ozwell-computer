# Ozwell Orchestrator

Ozwell Orchestrator is a standalone control plane for agents using Neb on actual
devices and `ozwell-computer` virtual Linux/X11 desktops. Device connections and
managed-computer provisioning are independent; a local device installation can
run without a provisioning provider.

- [Orchestrator guide](../docs/orchestrator.md): architecture, standalone setup,
  device enrollment, mixed-device/VM workflows, MCP tools, providers and operations.
- [Neb guide](../docs/neb.md): install and configure the actual-device agent on
  macOS, Windows or Linux and choose which assets to share.
- [Implementation plan](plan.md): unfinished identity, WebAuthn/OIDC, cluster and
  coordination work, plus current verification gates.

Run examples from the working directory stated in the guide. The current device
pilot uses trusted operator credentials; the guide distinguishes it from the
planned authorization model.
