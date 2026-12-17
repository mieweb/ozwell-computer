#!/bin/sh
# Hibernation for VM images: EC2 StopInstances --hibernate (and libvirt's ACPI sleep
# button) press the sleep key; logind hibernates instead of suspending. The swap file
# and resume= kernel arguments come from ozwell-computer-hibernate-setup, at build time
# (sized by OZC_SWAP_GIB) and again at every boot.
set -eu
SRC=${OZC_SRC:-/tmp/ozwell-computer}
install -m 0755 "$SRC/files/vm/ozwell-computer-hibernate-setup" /usr/local/sbin/
install -m 0644 "$SRC/files/vm/ozwell-computer-hibernate-setup.service" /etc/systemd/system/
install -d /etc/systemd/logind.conf.d
cat > /etc/systemd/logind.conf.d/ozwell-computer-hibernate.conf <<'EOF'
# VM image only: the sleep button (EC2 hibernation) hibernates.
[Login]
HandleSuspendKey=hibernate
HandleSuspendKeyLongPress=hibernate
EOF
systemctl daemon-reload
systemctl enable ozwell-computer-hibernate-setup.service
/usr/local/sbin/ozwell-computer-hibernate-setup
