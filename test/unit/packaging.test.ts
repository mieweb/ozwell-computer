import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readInstalled } from '../../src/update.js';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

describe('maintainer scripts', () => {
  // In-app upgrades run dpkg inside ozwell-computer-upgrade.service; stopping or
  // restarting it from a maintainer script would kill the upgrade halfway.
  it.each(['contrib/postinst', 'contrib/prerm', 'contrib/postrm'])('%s never stops or restarts the upgrade service', (f) => {
    const code = read(f).split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    const units = /^UNITS="([^"]*)"/m.exec(code)?.[1] ?? '';
    expect(units).not.toContain('ozwell-computer-upgrade.service');
    expect(code).not.toMatch(/systemctl[^\n]*(stop|restart|kill|disable)[^\n]*ozwell-computer-upgrade\.service/);
  });

  it('postinst restarts the upgrade watcher on upgrade so a new .path takes effect', () => {
    expect(read('contrib/postinst')).toMatch(/try-restart ozwell-computer-upgrade\.path/);
  });

  describe('postinst in a sandbox (fake systemctl and getent)', () => {
    // [$2 (the previous version), legacy enable links, MainPID of a running legacy session] -> systemctl calls, remaining links
    function run(prev: string, legacyLinks: string[] = [], legacyPid = 0) {
      const dir = mkdtempSync(join(tmpdir(), 'oz-postinst-'));
      try {
        mkdirSync(join(dir, 'bin'));
        mkdirSync(join(dir, 'wants'));
        for (const l of legacyLinks) spawnSync('ln', ['-s', '/nonexistent', join(dir, 'wants', l)]);
        const script = read('contrib/postinst').replaceAll('/etc/systemd/system/multi-user.target.wants', `${dir}/wants`).replaceAll('/run/systemd/system', dir)
          .replaceAll('/etc/xdg/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml', `${dir}/xfce4-panel.xml`);
        writeFileSync(join(dir, 'postinst'), script);
        writeFileSync(join(dir, 'bin/systemctl'), `#!/bin/sh\necho "systemctl $*" >> ${dir}/calls\n[ "$1" != show ] || echo ${legacyPid}\n`, { mode: 0o755 });
        writeFileSync(join(dir, 'bin/runuser'), `#!/bin/sh\necho "runuser $*" >> ${dir}/calls\n`, { mode: 0o755 });
        writeFileSync(join(dir, 'bin/getent'), '#!/bin/sh\necho desktop\n', { mode: 0o755 });
        writeFileSync(join(dir, 'calls'), '');
        const r = spawnSync('sh', [join(dir, 'postinst'), 'configure', prev], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` } });
        expect(r.status).toBe(0);
        return { calls: readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n'), links: spawnSync('ls', [join(dir, 'wants')], { encoding: 'utf8' }).stdout.trim() };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const legacy = 'ozwell-computer-session.service ozwell-computer-xvfb.service ozwell-computer-dbus.service';

    it('on upgrade restarts only the server', () => {
      expect(run('1.0.0').calls).toEqual([
        'systemctl show -P MainPID ozwell-computer-session.service',
        `systemctl stop ${legacy}`,
        'systemctl daemon-reload',
        'systemctl try-restart ozwell-computer.service',
        'systemctl try-restart ozwell-computer-upgrade.path',
      ]);
    });

    it('logs a running legacy session out on its bus (its stop helper is gone), then starts the desktop unit', () => {
      // A PID that isn't running, so the wait for the logout ends at once.
      const calls = run('1.0.0', [], 2 ** 22 - 1).calls;
      expect(calls[1]).toMatch(/^runuser -u desktop -- env DISPLAY=:0 DBUS_SESSION_BUS_ADDRESS=unix:path=\/run\/desktop-bus\/bus xfce4-session-logout --logout$/);
      expect(calls.slice(2)).toEqual([
        `systemctl stop ${legacy}`,
        'systemctl daemon-reload',
        'systemctl try-restart ozwell-computer.service',
        'systemctl start ozwell-computer-desktop.service',
        'systemctl try-restart ozwell-computer-upgrade.path',
      ]);
    });

    it('replaces the separate Xvfb, bus and session units of older versions, keeping them enabled', () => {
      const r = run('1.0.0', legacy.split(' '));
      expect(r.links).toBe('');
      expect(r.calls[0]).toBe('systemctl enable ozwell-computer-desktop.service');
    });
  });

  it('make install replaces the legacy units of a git install', () => {
    const mk = read('Makefile');
    expect(mk).toMatch(/^LEGACY_UNITS := ozwell-computer-session\.service ozwell-computer-xvfb\.service ozwell-computer-dbus\.service$/m);
    expect(mk).toMatch(/systemctl disable --now \$\$u >\/dev\/null 2>&1; rm -f \$\(UNIT_DIR\)\/\$\$u/);
    expect(mk).toMatch(/then systemctl enable ozwell-computer-desktop\.service/);
  });

  it('the upgrade service cannot time out mid-transaction, and the script recovers and waits for locks', () => {
    expect(read('contrib/systemd/ozwell-computer-upgrade.service')).toMatch(/^TimeoutStartSec=infinity$/m);
    const sh = read('bin/ozwell-computer-upgrade.in');
    expect(sh).toContain('dpkg --configure -a');
    expect(sh).toContain('DPkg::Lock::Timeout');
  });
});

describe('git update channel', () => {
  const sh = read('bin/ozwell-computer-upgrade.in');
  const git = /^from_git\(\) \{\n([\s\S]*?)\n\}$/m.exec(sh)?.[1] ?? '';

  it('upgrade.sh builds, then stops only the server while installing and starts it again', () => {
    const order = ['make -C "$SRC" deps build', 'systemctl stop ozwell-computer.service', 'install PREFIX=', 'systemctl start ozwell-computer.service && healthy'];
    const at = order.map((s) => git.indexOf(s));
    expect(at.every((i) => i > -1)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    const units = [...git.matchAll(/systemctl\s+(?:stop|start|try-restart|restart)\s+([\w.-]+)/g)].map((m) => m[1]);
    expect(new Set(units)).toEqual(new Set(['ozwell-computer.service', 'ozwell-computer-upgrade.path']));
    expect(git.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')).not.toMatch(/xvfb|session|dbus/);
  });

  it('upgrade.sh compares against the installed REVISION and skips unchanged builds', () => {
    expect(git).toContain('before=$(cat "$PREFIX/REVISION"');
    expect(git).toMatch(/if \[ "\$after" = "\$before" \]; then status unchanged; exit 0; fi/);
  });

  describe('upgrade.sh in a sandbox (fake git, make, systemctl and node)', () => {
    // Runs the script with FAIL_ON (a `case` pattern over "<command> <args>") failing; returns the outcome.
    function run(dir: string, failOn = '__none__') {
      writeFileSync(join(dir, 'calls'), '');
      spawnSync('sh', [join(dir, 'upgrade')], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, FAIL_ON: failOn, OZWELL_COMPUTER_UPDATE_URL: 'git+https://example.invalid/repo#main' }, stdio: 'ignore' });
      return {
        status: readFileSync(join(dir, 'state/upgrade.status'), 'utf8').split(' ')[0],
        revision: readFileSync(join(dir, 'prefix/REVISION'), 'utf8').trim(),
        calls: readFileSync(join(dir, 'calls'), 'utf8').split('\n').filter((l) => /^(make|systemctl)/.test(l)),
      };
    }
    function sandbox() {
      const dir = mkdtempSync(join(tmpdir(), 'oz-upgrade-'));
      for (const d of ['state', 'prefix', 'src/.git', 'bin']) mkdirSync(join(dir, d), { recursive: true });
      writeFileSync(join(dir, 'prefix/REVISION'), 'old\n');
      writeFileSync(join(dir, 'prefix/package.json'), '{"version":"1.0.0"}');
      writeFileSync(join(dir, 'upgrade'), sh.replace(/^STATE=.*$/m, `STATE=${dir}/state`).replace('@PREFIX@', `${dir}/prefix`).replace(/^SRC=.*$/m, `SRC=${dir}/src`));
      for (const c of ['git', 'make', 'systemctl', 'node', 'sleep']) {
        writeFileSync(join(dir, 'bin', c), `#!/bin/sh
echo "${c} $*" >> ${dir}/calls
case "${c} $*" in $FAIL_ON) exit 1 ;; esac
case "${c} $*" in "git -C ${dir}/src rev-parse"*) echo new ;; "make -C ${dir}/src -o build -o system-deps install"*) echo new > ${dir}/prefix/REVISION ;; esac
`, { mode: 0o755 });
      }
      return dir;
    }
    const dirs: string[] = [];
    afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
    const fresh = () => { const d = sandbox(); dirs.push(d); return d; };

    it('installs with the server stopped, checks it came back, and then reports unchanged', () => {
      const dir = fresh();
      const r = run(dir);
      expect(r).toMatchObject({ status: 'succeeded', revision: 'new' });
      expect(r.calls.map((l) => l.replace(dir, ''))).toEqual([
        'make -C /src deps build',
        'make -C /src system-deps',
        'systemctl stop ozwell-computer.service',
        `make -C /src -o build -o system-deps install PREFIX=${dir}/prefix`,
        'systemctl daemon-reload',
        'systemctl start ozwell-computer.service',
        'systemctl try-restart ozwell-computer-upgrade.path',
      ]);
      expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain('/health');
      expect(run(dir)).toMatchObject({ status: 'unchanged', revision: 'new', calls: [] });
    });

    it('a failed build leaves the server and the install alone', () => {
      const r = run(fresh(), 'make*deps*');
      expect(r).toMatchObject({ status: 'failed', revision: 'old', calls: [expect.stringContaining('deps build')] });
    });

    it('a failed system package install leaves the server and the install alone', () => {
      const r = run(fresh(), 'make*system-deps');
      expect(r).toMatchObject({ status: 'failed', revision: 'old' });
      expect(r.calls.some((l) => l.startsWith('systemctl'))).toBe(false);
    });

    it.each(['make*install*', 'systemctl daemon-reload', 'systemctl start*', 'node*', 'systemctl try-restart*'])(
      'when %s fails it reports failed, restarts the server onto the marker, and a retry reinstalls',
      async (failOn) => {
        const dir = fresh();
        const r = run(dir, failOn);
        expect(r.status).toBe('failed');
        expect(r.revision).toBe('0'.repeat(40));
        // Still a valid install to the server, so it keeps offering the update.
        expect(await readInstalled(join(dir, 'prefix'))).toEqual({ version: '1.0.0', revision: '0'.repeat(40) });
        expect(r.calls.at(-1)).toBe('systemctl restart ozwell-computer.service');
        const retry = run(dir);
        expect(retry).toMatchObject({ status: 'succeeded', revision: 'new' });
        expect(retry.calls).toContain('systemctl stop ozwell-computer.service');
      },
    );
  });

  it('make installs the .fpm packages for a real install (older updaters run it), not for a staged one', () => {
    const dry = (...args: string[]) => spawnSync('make', ['-n', ...args], { cwd: new URL('../..', import.meta.url), encoding: 'utf8' }).stdout;
    expect(dry('system-deps')).toMatch(/apt-get .*install -y --no-install-recommends/);
    expect(dry('-o', 'build', 'install', 'DESTDIR=/')).toContain('apt-get');
    expect(dry('-o', 'build', 'install', 'DESTDIR=/tmp/oz-stage')).not.toContain('apt-get');
  });

  it('the upgrade unit takes its channel from root-owned config, not the request file', () => {
    expect(read('contrib/systemd/ozwell-computer-upgrade.service')).toMatch(/^EnvironmentFile=-\/etc\/default\/ozwell-computer$/m);
    expect(sh).not.toMatch(/(cat|\.|source)\s+"?\$STATE\/upgrade-request/);
  });

  it('make install records the source commit last and keeps existing config files', () => {
    const mk = read('Makefile');
    const recipe = /^install: .*\n((?:\t.*\n)+)/m.exec(mk)?.[1].trimEnd().split('\n') ?? [];
    expect(recipe.at(-1)).toMatch(/^\trev=\$\$\(git rev-parse --verify -q HEAD .*then echo "\$\$rev" > \$\(DESTAPP\)\/REVISION; else rm -f/);
    // From the source checkout: the installed tree (e.g. /opt) has no git history.
    expect(mk).toContain('npm pkg set version="$$(cd "$(CURDIR)" && ./package-version node)"');
    expect(mk).toContain('$(call conffile,contrib/default/ozwell-computer,');
  });

  // bin/X.in becomes bin/X in the checkout (mirroring $(PREFIX)), then is installed as is.
  it('make generates bin/ from bin/*.in, also when upgrades skip build, and installs it', () => {
    const dry = (...args: string[]) => spawnSync('make', ['-n', ...args], { cwd: new URL('../..', import.meta.url), encoding: 'utf8' }).stdout;
    const gen = "sed 's|@PREFIX@|/x|g' bin/ozwell-computer-upgrade.in > bin/ozwell-computer-upgrade.tmp";
    // As bin/ozwell-computer-upgrade runs it: build is skipped, a changed template is still regenerated.
    const upgrade = dry('-W', 'bin/ozwell-computer-upgrade.in', '-o', 'build', '-o', 'system-deps', 'install', 'PREFIX=/x', 'DESTDIR=/tmp/oz-stage');
    expect(upgrade).toContain(gen);
    expect(upgrade).toContain('install -m 0755 bin/ozwell-computer-browser-host bin/ozwell-computer-migrate-browser bin/ozwell-computer-upgrade /tmp/oz-stage/x/bin/');
    expect(dry('-W', 'bin/ozwell-computer-upgrade.in', 'build')).toContain("sed 's|@PREFIX@|/opt/ozwell-computer|g' bin/ozwell-computer-upgrade.in");
    expect(read('.gitignore')).toMatch(/^\/bin\/\*\n!\/bin\/\*\.in\n!\/bin\/Makefile$/m);
  });
});

describe('desktop session', () => {
  const unit = (u: string) => read(`contrib/systemd/${u}.service`);

  const desktop = unit('ozwell-computer-desktop');
  const server = unit('ozwell-computer');

  it('one system unit runs Xvfb and the Xfce session through xinit and Xsession, in a PAM login session', () => {
    expect(desktop).toMatch(/^User=desktop$/m);
    expect(desktop).toMatch(/^PAMName=ozwell-computer$/m);
    expect(desktop).toMatch(/^ExecStart=\/usr\/bin\/xinit \/etc\/X11\/Xsession startxfce4 -- \/usr\/bin\/Xvfb :0 -screen 0 \$\{OZWELL_COMPUTER_SCREEN\} /m);
    expect(desktop).toMatch(/^WantedBy=multi-user\.target$/m);
    // pam_systemd (from common-session) starts the user manager and its session bus.
    expect(read('contrib/pam/ozwell-computer').split('\n').filter((l) => l && !l.startsWith('#'))).toEqual(['@include common-account', '@include common-session']);
    expect(read('Makefile')).toContain('$(call conffile,contrib/pam/ozwell-computer,$(DESTDIR)/etc/pam.d/ozwell-computer)');
    for (const p of ['xinit', 'x11-common', 'libpam-systemd', 'dbus-user-session']) expect(read('.fpm')).toMatch(new RegExp(`^--depends ${p}$`, 'm'));
    expect(read('.fpm')).toMatch(/^--config-files \/etc\/pam\.d\/ozwell-computer$/m);
  });

  // Restarting the server (upgrades, crashes, `systemctl restart`) must not take the desktop down with it.
  it('the server is a system unit of desktop that requires the desktop, not the other way round', () => {
    expect(server).toMatch(/^User=desktop$/m);
    expect(server).toMatch(/^Requires=ozwell-computer-desktop\.service$/m);
    expect(server).toMatch(/^After=ozwell-computer-desktop\.service /m);
    expect(server).toMatch(/^KillMode=process$/m);
    // Apps it launches (a browser: hundreds of threads) share its task limit.
    expect(server).toMatch(/^TasksMax=infinity$/m);
    expect(desktop).not.toMatch(/^(After|Wants|Requires|BindsTo|PartOf|Upholds)=.*ozwell-computer\.service/m);
    // After= waits for the PAM session (and so the user's bus), not just the fork.
    expect(desktop).toMatch(/^Type=exec$/m);
    for (const u of [server, desktop]) expect(u).toMatch(/^Environment=.*\bDISPLAY=:0\b/m);
    // %U would be the service manager's UID: the server derives the bus itself (sessionEnv).
    expect(server).not.toMatch(/^Environment=.*\b(DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR)=/m);
    expect(read('src/cli.ts')).toMatch(/Object\.assign\(process\.env, sessionEnv\(process\.env\)\)/);
  });

  it('postinst restarts only the server on upgrade', () => {
    const restarts = [...read('contrib/postinst').matchAll(/systemctl (?:try-)?restart (.*)/g)].map((m) => m[1]);
    expect(restarts).toEqual(['ozwell-computer.service', 'ozwell-computer-upgrade.path']);
  });

  it('xfce4-session uses Debian\'s defaults and saves the session on logout', () => {
    expect(desktop).not.toMatch(/xfwm4|xfce4-panel|xfce4-terminal|XDG_CONFIG_DIRS/);
    expect(read('Makefile')).not.toMatch(/xfce4-session\.xml|xsettings\.xml/);
    expect(read('.fpm')).toMatch(/^--depends xfce4-session$/m);
    // xfce4-session doesn't save on SIGTERM, and Debian leaves SaveOnExit off: stopping
    // enables it, logs out and waits for it.
    expect(desktop).toMatch(/^ExecStop=\/bin\/sh -c 'xfconf-query -c xfce4-session -p \/general\/SaveOnExit -n -t bool -s true; xfce4-session-logout --logout \|\| exit; while kill -0 "\$MAINPID"/m);
    expect(read('.fpm')).toMatch(/^--depends xfconf$/m);
  });

  it('make install removes the session overrides of older versions', () => {
    expect(read('Makefile')).toMatch(/^\trm -rf \$\(DESTAPP\)\/xdg$/m);
  });

  it('xfdesktop draws the backdrop from xfconf defaults, also in sessions saved without it', () => {
    const xml = read('contrib/xfce/xfconf/xfce4-desktop.xml');
    // Xvfb's only RandR output is "screen"; xfwm4.xml keeps one workspace.
    expect(xml).toMatch(/<property name="backdrop" type="empty">\s*<property name="screen0" type="empty">\s*<property name="monitorscreen" type="empty">\s*<property name="workspace0" type="empty">/);
    expect(read('contrib/xfce/xfconf/xfwm4.xml')).toMatch(/name="workspace_count" type="int" value="1"/);
    expect(read('.fpm')).toMatch(/^--depends xfdesktop4$/m);
    expect(read('.fpm')).toMatch(/^--config-files \/etc\/xdg\/xfce4\/xfconf\/xfce-perchannel-xml\/xfce4-desktop\.xml$/m);
    // xfce4-session runs autostart entries on restored sessions too.
    expect(read('contrib/xfce/autostart/xfdesktop.desktop')).toMatch(/^Exec=xfdesktop$/m);
    expect(read('Makefile')).toMatch(/conffile,contrib\/xfce\/autostart\/xfdesktop\.desktop,\$\(DESTDIR\)\/etc\/xdg\/autostart\/xfdesktop\.desktop\)/);
    expect(read('.fpm')).toMatch(/^--config-files \/etc\/xdg\/autostart\/xfdesktop\.desktop$/m);
  });

  it('the default themes are installed and light: Greybird borders, light panel', () => {
    expect(read('.fpm')).toMatch(/^--depends greybird-gtk-theme$/m);
    expect(read('.fpm')).toMatch(/^--depends gnome-themes-extra-data$/m);
    expect(read('.fpm')).not.toMatch(/xsettingsd/);
    expect(read('contrib/xfce/xfconf/xfwm4.xml')).toMatch(/<property name="theme" type="string" value="Greybird"\/>/);
    expect(read('contrib/xfce/xfconf/xfce4-panel.xml')).toMatch(/<property name="dark-mode" type="bool" value="false"\/>/);
  });

  // The package, not the image: upgrades of existing machines (apt or git) need them too.
  it('the package configures Chromium: reopen the previous session, no first-run pages or keyring prompts', () => {
    const mk = read('Makefile');
    expect(JSON.parse(read('contrib/chromium/policies.json')).RestoreOnStartup).toBe(1);
    expect(mk).toContain('$(INSTALL_DATA) contrib/chromium/policies.json $(DESTDIR)/etc/chromium/policies/managed/ozwell-computer.json\n');
    // /usr/bin/chromium sources every file in /etc/chromium.d.
    expect(mk).toContain('$(INSTALL_DATA) contrib/chromium/flags $(DESTDIR)/etc/chromium.d/ozwell-computer\n');
    expect(read('contrib/chromium/flags')).toMatch(/^export CHROMIUM_FLAGS="\$CHROMIUM_FLAGS --no-first-run --password-store=basic --hide-crash-restore-bubble"$/m);
    expect(read('Dockerfile')).not.toMatch(/chromium/i);
    // The extension carries a hash of itself, so the server and the start hook can tell a
    // cached older copy from the installed one.
    expect(read('contrib/chromium/extension/background.js')).toContain("const BUILD = '@BUILD@';");
    expect(read('contrib/chromium/extension/manifest.json')).toContain('"version_name": "@BUILD@"');
    expect(mk).toContain('sed -i "s|@BUILD@|$$(cat contrib/chromium/extension/* | sha256sum | cut -c1-12)|" $(CR_EXT)/background.js $(CR_EXT)/manifest.json\n');
  });

  it('the Chromium start hook drops cached service workers on a cold start after the extension changed', () => {
    const home = mkdtempSync(join(tmpdir(), 'oz-crhook-'));
    try {
      const ext = join(home, 'manifest.json');
      const sw = join(home, '.config/chromium/Default/Service Worker');
      const hook = (binary = '/usr/lib/chromium/chromium') => {
        mkdirSync(sw, { recursive: true });
        writeFileSync(join(home, 'hook'), read('contrib/chromium/flags').replace('/usr/share/chromium/extensions/ozwell-computer/manifest.json', ext).replace('/usr/lib/chromium/chromium', binary));
        const r = spawnSync('sh', ['-c', `. "$HOME/hook"; [ -d "${sw}" ] && echo kept || echo dropped`], { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
        return r.stdout.trim() + r.stderr;
      };
      writeFileSync(ext, '{"version_name":"a"}');
      expect(hook()).toBe('dropped'); // first start with this hook, e.g. stuck on 2.0
      expect(hook()).toBe('kept'); // unchanged
      writeFileSync(ext, '{"version_name":"b"}');
      expect(hook(realpathSync(process.execPath))).toBe('kept'); // changed, but "Chromium" (this process) runs
      expect(hook()).toBe('dropped'); // changed, cold start
      expect(hook()).toBe('kept');
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it('Chromium is the browser: a package dependency, in the dock, and exposing AT-SPI', () => {
    expect(read('.fpm')).toMatch(/^--depends chromium$/m);
    expect(read('.fpm')).not.toMatch(/firefox/);
    expect(read('Dockerfile')).not.toMatch(/firefox/i);
    expect(read('contrib/xfce/xfconf/xfce4-panel.xml')).toContain('<value type="string" value="chromium.desktop"/>');
    // Chromium turns its AT-SPI support on for ACCESSIBILITY_ENABLED=1 (GNOME_ACCESSIBILITY is GTK's).
    // From /etc/chromium.d, not the units: an upgrade restarts only the server, and a panel
    // started by the old desktop unit would launch Chromium without it.
    expect(read('contrib/chromium/flags')).toMatch(/^export ACCESSIBILITY_ENABLED=1$/m);
  });

  describe('moving the dock from Firefox to Chromium', () => {
    const firefox = '<property name="items" type="array"><value type="string" value="firefox-esr.desktop"/></property>';
    const chromium = '<property name="items" type="array"><value type="string" value="chromium.desktop"/></property>';

    it('the stock panel config docks Chromium; make install and postinst move a kept older copy', () => {
      expect(read('contrib/xfce/xfconf/xfce4-panel.xml')).toContain(chromium);
      const mk = read('Makefile');
      expect(mk).toContain(`FIREFOX_LAUNCHER  := ${firefox}\n`);
      expect(mk).toContain(`CHROMIUM_LAUNCHER := ${chromium}\n`);
      expect(mk).toContain("sed -i 's|$(FIREFOX_LAUNCHER)|$(CHROMIUM_LAUNCHER)|' $(XFCONF)/xfce4-panel.xml");
      // ...after the conffile copy, which keeps an existing file.
      expect(mk.indexOf('$(FIREFOX_LAUNCHER)|')).toBeGreaterThan(mk.indexOf('for f in contrib/xfce/xfconf/*.xml'));
      expect(read('contrib/postinst')).toContain(`sed -i 's|${firefox}|${chromium}|' "$panel"`);
    });

    it('the server unit runs the user migration before each start, never failing it', () => {
      expect(read('contrib/systemd/ozwell-computer.service')).toMatch(/^ExecStartPre=-@PREFIX@\/bin\/ozwell-computer-migrate-browser$/m);
    });

    describe('ozwell-computer-migrate-browser in a sandbox (fake HOME and xfconf-query)', () => {
      const stock = '[Desktop Entry]\nName=Firefox ESR\nExec=/usr/lib/firefox-esr/firefox-esr %u\nIcon=firefox-esr\n' +
        'X-XFCE-Source=file:///usr/share/applications/firefox-esr.desktop\n';
      const chromiumEntry = '[Desktop Entry]\nName=Chromium\nExec=/usr/bin/chromium %U\n\n[Desktop Action new-window]\nExec=/usr/bin/chromium\n';
      // launcher files (dir/name -> content) and xfconf items (property -> value) -> resulting files and xfconf-query sets
      function run(files: Record<string, string>, items: Record<string, string> = {}) {
        const dir = mkdtempSync(join(tmpdir(), 'oz-migrate-'));
        try {
          mkdirSync(join(dir, 'bin'));
          writeFileSync(join(dir, 'chromium.desktop'), chromiumEntry);
          for (const [f, content] of Object.entries(files)) {
            mkdirSync(join(dir, 'home/.config/xfce4/panel', f, '..'), { recursive: true });
            writeFileSync(join(dir, 'home/.config/xfce4/panel', f), content);
          }
          // xfconf-query, with the channel's properties as files (path with / as _).
          mkdirSync(join(dir, 'xfconf'));
          for (const [prop, v] of Object.entries(items)) writeFileSync(join(dir, 'xfconf', prop.replaceAll('/', '_')), v);
          writeFileSync(join(dir, 'bin/xfconf-query'), `#!/bin/sh
d=${dir}/xfconf
case "$*" in
  "-c xfce4-panel -l") ls "$d" | tr _ /; exit 0 ;;
  *" -s "*) echo "$*" >> ${dir}/sets; printf %s "$8" > "$d/$(echo "$4" | tr / _)"; exit 0 ;;
esac
f="$d/$(echo "$4" | tr / _)"
[ -f "$f" ] || exit 1
printf 'Value is an array with 1 items:\\n\\n%s\\n' "$(cat "$f")"
`, { mode: 0o755 });
          const script = read('bin/ozwell-computer-migrate-browser.in').replaceAll('/usr/share/applications/chromium.desktop', join(dir, 'chromium.desktop'));
          writeFileSync(join(dir, 'migrate'), script);
          const env = { PATH: `${dir}/bin:/usr/bin:/bin`, HOME: join(dir, 'home') };
          for (let i = 0; i < 2; i++) expect(spawnSync('sh', [join(dir, 'migrate')], { env }).status).toBe(0);
          const out: Record<string, string> = {};
          for (const f of Object.keys(files)) out[f] = readFileSync(join(dir, 'home/.config/xfce4/panel', f), 'utf8');
          let sets: string[] = [];
          try { sets = readFileSync(join(dir, 'sets'), 'utf8').trim().split('\n'); } catch { /* none */ }
          return { files: out, sets };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }

      it('replaces the panel\'s copy of the stock Firefox ESR launcher with Chromium\'s, under the same name', () => {
        const r = run({ 'launcher-11/17948588922.desktop': stock, 'launcher-10/1.desktop': '[Desktop Entry]\nName=Terminal\nExec=xfce4-terminal\n' });
        expect(r.files['launcher-11/17948588922.desktop']).toBe(chromiumEntry + '\n');
        expect(r.files['launcher-10/1.desktop']).toContain('Exec=xfce4-terminal');
      });

      it('leaves an edited Firefox launcher alone', () => {
        const edited = stock.replace('%u', 'https://intranet.example/ %u');
        expect(run({ 'launcher-11/2.desktop': edited }).files['launcher-11/2.desktop']).toBe(edited);
        const renamed = stock.replace('Name=Firefox ESR', 'Name=Intranet');
        expect(run({ 'launcher-11/2.desktop': renamed }).files['launcher-11/2.desktop']).toBe(renamed);
      });

      it('points a launcher that still names firefox-esr.desktop at chromium.desktop, and nothing else', () => {
        const r = run({}, { '/plugins/plugin-11/items': 'firefox-esr.desktop', '/plugins/plugin-10/items': '/usr/share/applications/xfce4-terminal.desktop' });
        // Once: the second run finds it done.
        expect(r.sets).toEqual(['-c xfce4-panel -p /plugins/plugin-11/items -t string -s chromium.desktop --force-array']);
      });
    });
  });

  // The package, not the image: in-app upgrades (apt or git) must bring the cookie API along.
  it('the package installs the cookie extension and its native messaging host', () => {
    const mk = read('Makefile');
    const manifest = JSON.parse(read('contrib/chromium/extension/manifest.json'));
    const host = JSON.parse(read('contrib/chromium/native-messaging-host.json'));
    // The extension's id is fixed by its public key: the first 128 bits of its SHA-256, as a-p.
    const id = [...createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32)]
      .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(expect.arrayContaining(['cookies', 'nativeMessaging', 'storage', 'alarms']));
    expect(manifest.host_permissions).toEqual(['<all_urls>']);
    expect(host.allowed_origins).toEqual([`chrome-extension://${id}/`]);
    expect(read('contrib/chromium/extension/background.js')).toContain(`connectNative('${host.name}')`);
    expect(host.path).toBe('@PREFIX@/bin/ozwell-computer-browser-host');
    // Debian's /usr/bin/chromium loads every extension in /usr/share/chromium/extensions.
    expect(mk).toMatch(/^CR_EXT\s+:= \$\(DESTDIR\)\/usr\/share\/chromium\/extensions\/ozwell-computer$/m);
    expect(mk).toContain('$(INSTALL_DATA) contrib/chromium/extension/* $(CR_EXT)/');
    expect(mk).toContain(`> $(DESTDIR)/etc/chromium/native-messaging-hosts/${host.name}.json`);
    expect(read('bin/ozwell-computer-browser-host.in')).toContain('@PREFIX@/dist/browser/native-host.js');
    // A git install that used to drive Firefox drops its extension, host and pref.
    expect(mk).toContain('$(DESTDIR)/usr/lib/mozilla/native-messaging-hosts/ozwell_computer.json $(DESTDIR)/etc/firefox-esr/ozwell-computer.js');
  });
});
