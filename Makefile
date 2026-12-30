.DEFAULT_GOAL := help

PREFIX  ?= /opt/ozwell-computer
DESTDIR ?= /

# `make deb` stages into this directory; pass DESTDIR=... to use another one.
STAGE := $(if $(filter command line,$(origin DESTDIR)),$(DESTDIR),$(CURDIR)/.pkg/buildroot)

DESTAPP  := $(DESTDIR)$(PREFIX)
UNIT_DIR := $(DESTDIR)/usr/lib/systemd/system
XFCONF   := $(DESTDIR)/etc/xdg/xfce4/xfconf/xfce-perchannel-xml
# Debian's chromium starts with every extension in /usr/share/chromium/extensions loaded.
CR_EXT   := $(DESTDIR)/usr/share/chromium/extensions/ozwell-computer
# The dock's browser launcher, as earlier versions shipped it and as this one does.
FIREFOX_LAUNCHER  := <property name="items" type="array"><value type="string" value="firefox-esr.desktop"/></property>
CHROMIUM_LAUNCHER := <property name="items" type="array"><value type="string" value="chromium.desktop"/></property>
UNITS    := ozwell-computer.service ozwell-computer-desktop.service ozwell-computer-upgrade.service ozwell-computer-upgrade.path
# Replaced by ozwell-computer-desktop.service.
LEGACY_UNITS := ozwell-computer-session.service ozwell-computer-xvfb.service ozwell-computer-dbus.service

include bin/Makefile

INSTALL      := install
INSTALL_DATA := $(INSTALL) -m 0644
# Config files (dpkg conffiles): keep an existing copy, like apt's --force-confold.
conffile = [ -e $(2) ] || $(INSTALL_DATA) $(1) $(2)

.PHONY: help deps system-deps build test install deb image-deb ami clean

help:
	@echo "ozwell-computer"
	@echo ""
	@echo "Targets:"
	@echo "  deps     install dependencies (npm ci)"
	@echo "  system-deps  apt-get install the runtime packages listed in .fpm (root)"
	@echo "  build    generate bin/ from bin/*.in, compile the server and build the viewer (npm run build)"
	@echo "  test     run the full test suite (npm test; uses the compose dev container)"
	@echo "  install  stage the application, units and config into DESTDIR (default /)"
	@echo "  deb      build ozwell-computer_<version>_amd64.deb with fpm"
	@echo "  image-deb  build the .deb in a container into image/out/deb (no local fpm needed)"
	@echo "  ami      build an EC2 AMI with Packer (image/; needs AWS credentials)"
	@echo "  clean    remove build output, the staging directory and built packages"
	@echo ""
	@echo "Variables: PREFIX (default /opt/ozwell-computer), DESTDIR (default /;"
	@echo "for deb, default .pkg/buildroot). The version comes from git: ./package-version deb"

deps:
	npm ci

# The same list the image installs. A real install (DESTDIR=/) runs it too, so updaters
# older than this target still get packages a new commit adds.
system-deps:
	DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 update || echo "apt-get update reported errors; continuing"
	DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 install -y --no-install-recommends \
		$$(sed -n 's/^--depends "\{0,1\}\([^ "]*\).*/\1/p' .fpm | grep -vx nodejs)

build: $(BIN)
	npm run build

test:
	npm test

# $(BIN) directly too: upgrades from git skip build (`make -o build install`).
install: build $(BIN) $(if $(filter /,$(DESTDIR)),system-deps)
	$(INSTALL) -d $(DESTAPP) $(DESTAPP)/bin
	cp -a dist package.json package-lock.json node_modules $(DESTAPP)/
	chmod 0755 $(DESTAPP)/dist/cli.js
	# Runtime dependencies only, and the release version (the installed app has no git checkout).
	cd $(DESTAPP) && npm prune --omit=dev --no-audit --no-fund >/dev/null \
		&& npm pkg set version="$$(cd "$(CURDIR)" && ./package-version node)"
	$(INSTALL) -m 0755 $(BIN) $(DESTAPP)/bin/
	$(INSTALL) -d $(DESTDIR)/usr/bin
	ln -sf $(PREFIX)/dist/cli.js $(DESTDIR)/usr/bin/ozwell-computer
	$(INSTALL) -d $(UNIT_DIR)
	for u in $(UNITS); do \
		sed 's|@PREFIX@|$(PREFIX)|g' contrib/systemd/$$u > $(UNIT_DIR)/$$u && chmod 0644 $(UNIT_DIR)/$$u || exit 1; \
	done
	# Updating a real install from before ozwell-computer-desktop.service (the .deb does this in postinst).
	[ "$(DESTDIR)" != / ] || { enabled=; for u in $(LEGACY_UNITS); do \
		[ -e $(UNIT_DIR)/$$u ] || continue; \
		if systemctl is-enabled --quiet $$u; then enabled=1; fi; \
		systemctl disable --now $$u >/dev/null 2>&1; rm -f $(UNIT_DIR)/$$u; \
	done; rm -f $(DESTAPP)/bin/ozwell-computer-session; \
	if [ -n "$$enabled" ]; then systemctl enable ozwell-computer-desktop.service >/dev/null; fi; }
	$(INSTALL) -d $(DESTDIR)/etc/default $(DESTDIR)/etc/pam.d $(DESTDIR)/etc/xdg/autostart $(XFCONF) $(DESTDIR)/usr/share/applications
	$(call conffile,contrib/default/ozwell-computer,$(DESTDIR)/etc/default/ozwell-computer)
	$(call conffile,contrib/pam/ozwell-computer,$(DESTDIR)/etc/pam.d/ozwell-computer)
	$(call conffile,contrib/xfce/mimeapps.list,$(DESTDIR)/etc/xdg/mimeapps.list)
	$(call conffile,contrib/xfce/autostart/xfdesktop.desktop,$(DESTDIR)/etc/xdg/autostart/xfdesktop.desktop)
	for f in contrib/xfce/xfconf/*.xml; do $(call conffile,$$f,$(XFCONF)/$${f##*/}) || exit 1; done
	# Earlier versions' stock dock launched Firefox. An existing copy is kept (a conffile): move
	# just that launcher to Chromium (the .deb's postinst does the same; the desktop user's
	# own copy is moved by bin/ozwell-computer-migrate-browser).
	sed -i 's|$(FIREFOX_LAUNCHER)|$(CHROMIUM_LAUNCHER)|' $(XFCONF)/xfce4-panel.xml
	# Older versions overrode xfce4-session and xsettings defaults here; Debian's now apply.
	rm -rf $(DESTAPP)/xdg
	$(INSTALL_DATA) contrib/xfce/applications/*.desktop $(DESTDIR)/usr/share/applications/
	# Chromium: the extension behind the cookie API and its native messaging host manifest (the
	# host itself is bin/ozwell-computer-browser-host); policies (reopen the previous session,
	# no password manager or sign-in) and flags (no first run or keyring, AT-SPI on). Not
	# conffiles: replaced on upgrade, like the extension.
	$(INSTALL) -d $(CR_EXT) $(DESTDIR)/etc/chromium/native-messaging-hosts $(DESTDIR)/etc/chromium/policies/managed $(DESTDIR)/etc/chromium.d
	$(INSTALL_DATA) contrib/chromium/extension/* $(CR_EXT)/
	sed 's|@PREFIX@|$(PREFIX)|g' contrib/chromium/native-messaging-host.json > $(DESTDIR)/etc/chromium/native-messaging-hosts/ozwell_computer.json
	$(INSTALL_DATA) contrib/chromium/policies.json $(DESTDIR)/etc/chromium/policies/managed/ozwell-computer.json
	$(INSTALL_DATA) contrib/chromium/flags $(DESTDIR)/etc/chromium.d/ozwell-computer
	# Older versions drove Firefox instead (the .deb removes these itself; a git install doesn't).
	rm -rf '$(DESTDIR)/usr/share/mozilla/extensions/{ec8030f7-c20a-464f-9b0e-13a3a9e97384}/ozwell-computer@mieweb.com' \
		$(DESTDIR)/usr/lib/mozilla/native-messaging-hosts/ozwell_computer.json $(DESTDIR)/etc/firefox-esr/ozwell-computer.js
	# Last: the source commit marks a complete install for in-app updates from git (bin/ozwell-computer-upgrade).
	rev=$$(git rev-parse --verify -q HEAD 2>/dev/null); if [ -n "$$rev" ]; then echo "$$rev" > $(DESTAPP)/REVISION; else rm -f $(DESTAPP)/REVISION; fi

deb:
	@case "$(STAGE)" in /|"") echo "refusing to package from DESTDIR=$(STAGE)" >&2; exit 1;; esac
	rm -rf $(STAGE)
	$(MAKE) install DESTDIR=$(STAGE) PREFIX=$(PREFIX)
	fpm -s dir -t deb -v "$$(./package-version deb)" -C $(STAGE) -p $(CURDIR) -f .

# Images (image/): the .deb is built in the Dockerfile's build stage, on the same base as
# the container, so its native modules match Debian 13 and Node 24.
DOCKER ?= docker
PACKER ?= packer
IMAGE_OUT := image/out

image-deb:
	rm -rf $(IMAGE_OUT)/deb
	$(DOCKER) build --target deb --output type=local,dest=$(IMAGE_OUT)/deb .

ami: image-deb
	$(PACKER) init image
	$(PACKER) build -only='*.amazon-ebs.debian' \
		-var "version=$$(./package-version deb)" \
		-var "deb=$$(ls $(IMAGE_OUT)/deb/ozwell-computer_*.deb)" image

clean:
	rm -rf dist .pkg $(IMAGE_OUT)
	rm -f *.deb $(BIN)
