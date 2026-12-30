#!/bin/sh
# VM images (the AMI; later qcow2 for libvirt): what a container gets from `docker run -e`
# and its drop-ins in docker/systemd, as systemd drop-ins.
# Per-instance settings, above all the access token, go in /etc/ozwell-computer/instance.env,
# written by whoever creates the VM (e.g. cloud-init write_files in EC2 user data):
#   OZWELL_COMPUTER_TOKEN=...
set -eu
install -d -m 0755 /etc/ozwell-computer
for unit in ozwell-computer ozwell-computer-desktop ozwell-computer-upgrade; do
  install -d "/etc/systemd/system/$unit.service.d"
done
cat > /etc/systemd/system/ozwell-computer.service.d/vm.conf <<'EOF'
# VM image only (not in the .deb).
[Service]
# Listen on the VM's network (outside a container the default is loopback), and keep a
# generated token with the server's state rather than in the desktop user's home.
Environment=OZWELL_COMPUTER_HOST=0.0.0.0 OZWELL_COMPUTER_TOKEN_FILE=/var/lib/ozwell-computer/token
# The image grants the desktop user passwordless sudo; allow it for processes the server
# starts too (/exec, the PTY, MCP run_command, apps launched through the API).
NoNewPrivileges=no
# Per-instance settings; read last, so they win.
EnvironmentFile=-/etc/ozwell-computer/instance.env
EOF
for unit in ozwell-computer-desktop ozwell-computer-upgrade; do
  cat > "/etc/systemd/system/$unit.service.d/vm.conf" <<'EOF'
# VM image only: per-instance settings (e.g. OZWELL_COMPUTER_SCREEN, OZWELL_COMPUTER_UPDATE_URL).
[Service]
EnvironmentFile=-/etc/ozwell-computer/instance.env
EOF
done
systemctl daemon-reload
