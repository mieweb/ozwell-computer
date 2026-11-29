import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    function run(prev: string, legacyLinks: string[] = [], legacyPid = 0, migration: { oldUnit?: boolean; active?: boolean; config?: string; migrated?: boolean } = {}) {
      const dir = mkdtempSync(join(tmpdir(), 'oz-postinst-'));
      try {
        mkdirSync(join(dir, 'bin'));
        mkdirSync(join(dir, 'wants'));
        writeFileSync(join(dir, 'config'), migration.config ?? 'OZWELL_COMPUTER_PORT=2069\n');
        if (migration.migrated) writeFileSync(join(dir, 'config.nebuchadnezzar-migrated'), '');
        for (const l of legacyLinks) spawnSync('ln', ['-s', '/nonexistent', join(dir, 'wants', l)]);
        const script = read('contrib/postinst')
          .replaceAll('/etc/systemd/system/multi-user.target.wants', `${dir}/wants`)
          .replaceAll('/run/systemd/system', dir)
          .replaceAll('/etc/default/ozwell-computer', `${dir}/config`);
        writeFileSync(join(dir, 'postinst'), script);
        writeFileSync(join(dir, 'bin/systemctl'), `#!/bin/sh
echo "systemctl $*" >> ${dir}/calls
case "$*" in
  "show -P Id "*) echo ${migration.oldUnit ? 'ozwell-computer.service' : 'nebuchadnezzar.service'} ;;
  "show -P MainPID "*) echo ${legacyPid} ;;
  "is-active "*) exit ${migration.active ? 0 : 3} ;;
esac
`, { mode: 0o755 });
        writeFileSync(join(dir, 'bin/runuser'), `#!/bin/sh\necho "runuser $*" >> ${dir}/calls\n`, { mode: 0o755 });
        writeFileSync(join(dir, 'bin/getent'), '#!/bin/sh\necho desktop\n', { mode: 0o755 });
        writeFileSync(join(dir, 'calls'), '');
        const r = spawnSync('sh', [join(dir, 'postinst'), 'configure', prev], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` } });
        expect(r.status).toBe(0);
        return {
          calls: readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n'),
          links: spawnSync('ls', [join(dir, 'wants')], { encoding: 'utf8' }).stdout.trim(),
          config: readFileSync(join(dir, 'config'), 'utf8'),
          migrated: existsSync(join(dir, 'config.nebuchadnezzar-migrated')),
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const legacy = 'ozwell-computer-session.service ozwell-computer-xvfb.service ozwell-computer-dbus.service';

    it('on upgrade restarts only the server', () => {
      expect(run('1.0.0').calls).toEqual([
        'systemctl show -P Id ozwell-computer.service',
        'systemctl show -P MainPID ozwell-computer-session.service',
        `systemctl stop ${legacy}`,
        'systemctl daemon-reload',
        'systemctl try-restart nebuchadnezzar.service',
        'systemctl try-restart ozwell-computer-upgrade.path',
      ]);
    });

    it('logs a running legacy session out on its bus (its stop helper is gone), then starts the desktop unit', () => {
      // A PID that isn't running, so the wait for the logout ends at once.
      const calls = run('1.0.0', [], 2 ** 22 - 1).calls;
      expect(calls[2]).toMatch(/^runuser -u desktop -- env DISPLAY=:0 DBUS_SESSION_BUS_ADDRESS=unix:path=\/run\/desktop-bus\/bus xfce4-session-logout --logout$/);
      expect(calls.slice(3)).toEqual([
        `systemctl stop ${legacy}`,
        'systemctl daemon-reload',
        'systemctl try-restart nebuchadnezzar.service',
        'systemctl start ozwell-computer-desktop.service',
        'systemctl try-restart ozwell-computer-upgrade.path',
      ]);
    });

    it('replaces the separate Xvfb, bus and session units of older versions, keeping them enabled', () => {
      const r = run('1.0.0', legacy.split(' '));
      expect(r.links).toBe('');
      expect(r.calls[1]).toBe('systemctl enable ozwell-computer-desktop.service');
    });

    it('migrates an enabled, running old daemon while preserving its desktop and implicit port', () => {
      const r = run('1.0.0', ['ozwell-computer.service'], 0, { oldUnit: true, active: true, config: '#OZWELL_COMPUTER_PORT=8080\n' });
      expect(r.links).toBe('');
      expect(r.calls.slice(0, 4)).toEqual([
        'systemctl show -P Id ozwell-computer.service',
        'systemctl is-active --quiet ozwell-computer.service',
        'systemctl stop ozwell-computer.service',
        'systemctl enable nebuchadnezzar.service',
      ]);
      expect(r.calls).toContain('systemctl start nebuchadnezzar.service');
      expect(r.calls).not.toContain('systemctl start ozwell-computer-desktop.service');
      expect(r.config).toMatch(/^OZWELL_COMPUTER_PORT=8080$/m);
      expect(r.migrated).toBe(true);
    });

    it('keeps a disabled and stopped old daemon disabled and stopped, preserving an explicit port', () => {
      const r = run('1.0.0', [], 0, { oldUnit: true, config: 'OZWELL_COMPUTER_PORT=9090\n' });
      expect(r.calls).not.toContain('systemctl stop ozwell-computer.service');
      expect(r.calls).not.toContain('systemctl enable nebuchadnezzar.service');
      expect(r.calls).not.toContain('systemctl start nebuchadnezzar.service');
      expect(r.calls).toContain('systemctl try-restart nebuchadnezzar.service');
      expect(r.config).toBe('OZWELL_COMPUTER_PORT=9090\n');
    });

    it.each([[true, false], [false, true]])('preserves enablement (%s) independently of running state (%s)', (enabled, active) => {
      const r = run('1.0.0', enabled ? ['ozwell-computer.service'] : [], 0, { oldUnit: true, active });
      expect(r.calls.includes('systemctl enable nebuchadnezzar.service')).toBe(enabled);
      expect(r.calls.includes('systemctl start nebuchadnezzar.service')).toBe(active);
      expect(r.calls.includes('systemctl stop ozwell-computer.service')).toBe(active);
    });

    it('fresh installs enable the canonical daemon on 2069 and later upgrades respect the migration marker', () => {
      const r = run('');
      expect(r.calls).toContain('systemctl enable ozwell-computer-desktop.service nebuchadnezzar.service ozwell-computer-upgrade.path');
      expect(r.config).toBe('OZWELL_COMPUTER_PORT=2069\n');
      expect(r.migrated).toBe(true);
      const upgraded = run('2.0.0', [], 0, { config: '# Use the daemon default.\n', migrated: true });
      expect(upgraded.config).toBe('# Use the daemon default.\n');
    });
  });

  it('make install replaces the legacy units of a git install', () => {
    const mk = read('Makefile');
    expect(mk).toMatch(/^LEGACY_UNITS := ozwell-computer-session\.service ozwell-computer-xvfb\.service ozwell-computer-dbus\.service$/m);
    expect(mk).toMatch(/systemctl disable --now \$\$u >\/dev\/null 2>&1; rm -f \$\(UNIT_DIR\)\/\$\$u/);
    expect(mk).toMatch(/then systemctl enable ozwell-computer-desktop\.service/);
    expect(mk).toContain('[ "$(DESTDIR)" != / ] || sh contrib/postinst configure git-install');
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
    const order = ['make -C "$SRC" deps build', 'systemctl stop nebuchadnezzar.service', 'install PREFIX=', 'systemctl start nebuchadnezzar.service && healthy'];
    const at = order.map((s) => git.indexOf(s));
    expect(at.every((i) => i > -1)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    const units = [...git.matchAll(/systemctl\s+(?:stop|start|try-restart|restart)\s+([\w.-]+)/g)].map((m) => m[1]);
    expect(new Set(units)).toEqual(new Set(['nebuchadnezzar.service', 'ozwell-computer-upgrade.path']));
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
      spawnSync('sh', [join(dir, 'upgrade')], { env: {
        ...process.env,
        PATH: `${dir}/bin:${process.env.PATH}`,
        FAIL_ON: failOn,
        OZWELL_COMPUTER_UPDATE_URL: 'git+https://example.invalid/repo#main',
        OZWELL_COMPUTER_HOST: '127.0.0.1',
        OZWELL_COMPUTER_PORT: '',
      }, stdio: 'ignore' });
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
      writeFileSync(join(dir, 'upgrade'), sh.replace(/^STATE=.*$/m, `STATE=${dir}/state`).replace('@PREFIX@', `${dir}/prefix`).replace(/^SRC=.*$/m, `SRC=${dir}/src`).replaceAll('/etc/default/ozwell-computer', `${dir}/config`));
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
        'systemctl stop nebuchadnezzar.service',
        `make -C /src -o build -o system-deps install PREFIX=${dir}/prefix`,
        'systemctl daemon-reload',
        'systemctl start nebuchadnezzar.service',
        'systemctl try-restart ozwell-computer-upgrade.path',
      ]);
      expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain('/health');
      expect(run(dir)).toMatchObject({ status: 'unchanged', revision: 'new', calls: [] });
    });

    it('a failed build leaves the server and the install alone', () => {
      const r = run(fresh(), 'make*deps*');
      expect(r).toMatchObject({ status: 'failed', revision: 'old', calls: [expect.stringContaining('deps build')] });
    });

    it('health probes use the port preserved by the migration while an updater is already running', () => {
      const dir = fresh();
      writeFileSync(join(dir, 'config'), 'OZWELL_COMPUTER_PORT=8080\n');
      expect(run(dir).status).toBe('succeeded');
      expect(readFileSync(join(dir, 'calls'), 'utf8')).toContain('http://127.0.0.1:8080/health');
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
        expect(r.calls.at(-1)).toBe('systemctl restart nebuchadnezzar.service');
        const retry = run(dir);
        expect(retry).toMatchObject({ status: 'succeeded', revision: 'new' });
        expect(retry.calls).toContain('systemctl stop nebuchadnezzar.service');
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
    expect(upgrade).toContain('install -m 0755 bin/ozwell-computer-browser-host bin/ozwell-computer-upgrade /tmp/oz-stage/x/bin/');
    expect(dry('-W', 'bin/ozwell-computer-upgrade.in', 'build')).toContain("sed 's|@PREFIX@|/opt/ozwell-computer|g' bin/ozwell-computer-upgrade.in");
    expect(read('.gitignore')).toMatch(/^\/bin\/\*\n!\/bin\/\*\.in\n!\/bin\/Makefile$/m);
  });
});

describe('desktop session', () => {
  const unit = (u: string) => read(`contrib/systemd/${u}.service`);

  const desktop = unit('ozwell-computer-desktop');
  const server = unit('nebuchadnezzar');

  it('installs the canonical daemon and command with compatibility aliases and EMP restart prevention', () => {
    expect(server).toMatch(/^Alias=ozwell-computer\.service neb\.service$/m);
    expect(server).toMatch(/^RestartPreventExitStatus=70 78$/m);
    const mk = read('Makefile');
    expect(mk).toContain('for name in neb nebuchadnezzar ozwell-computer; do ln -sf $(PREFIX)/dist/cli.js');
    expect(mk).toContain('for name in ozwell-computer neb; do ln -sfn nebuchadnezzar.service');
    expect(read('contrib/default/ozwell-computer')).toMatch(/^OZWELL_COMPUTER_PORT=2069$/m);
    expect(read('Dockerfile')).toContain('COPY docker/systemd/nebuchadnezzar.service.d/ /etc/systemd/system/nebuchadnezzar.service.d/');
  });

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
    // Apps it launches (Firefox: hundreds of threads) share its task limit.
    expect(server).toMatch(/^TasksMax=infinity$/m);
    expect(desktop).not.toMatch(/^(After|Wants|Requires|BindsTo|PartOf|Upholds)=.*(?:nebuchadnezzar|ozwell-computer|neb)\.service/m);
    // After= waits for the PAM session (and so the user's bus), not just the fork.
    expect(desktop).toMatch(/^Type=exec$/m);
    for (const u of [server, desktop]) expect(u).toMatch(/^Environment=.*\bDISPLAY=:0\b/m);
    // %U would be the service manager's UID: the server derives the bus itself (sessionEnv).
    expect(server).not.toMatch(/^Environment=.*\b(DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR)=/m);
    expect(read('src/cli.ts')).toMatch(/Object\.assign\(process\.env, sessionEnv\(process\.env\)\)/);
  });

  it('postinst restarts only the server on upgrade', () => {
    const restarts = [...read('contrib/postinst').matchAll(/systemctl (?:try-)?restart (.*)/g)].map((m) => m[1]);
    expect(restarts).toEqual(['nebuchadnezzar.service', 'ozwell-computer-upgrade.path']);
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

  it('Firefox restores the previous session', () => {
    expect(JSON.parse(read('docker/firefox/policies.json')).policies.Homepage.StartPage).toBe('previous-session');
  });

  // The package, not the image: in-app upgrades (apt or git) must bring the cookie API along.
  it('the package installs the cookie extension, its native messaging host, and the pref that starts it', () => {
    const mk = read('Makefile');
    const manifest = JSON.parse(read('contrib/firefox/extension/manifest.json'));
    const host = JSON.parse(read('contrib/firefox/native-messaging-host.json'));
    const id = manifest.browser_specific_settings.gecko.id;
    // Debian's Firefox loads (unsigned) extensions from the system scope, by id.
    expect(mk).toContain(`/usr/share/mozilla/extensions/{ec8030f7-c20a-464f-9b0e-13a3a9e97384}/${id}`);
    expect(manifest.permissions).toEqual(expect.arrayContaining(['cookies', 'nativeMessaging', 'storage', '<all_urls>']));
    expect(host.allowed_extensions).toEqual([id]);
    expect(read('contrib/firefox/extension/background.js')).toContain(`connectNative('${host.name}')`);
    expect(host.path).toBe('@PREFIX@/bin/ozwell-computer-browser-host');
    expect(mk).toContain(`> $(DESTDIR)/usr/lib/mozilla/native-messaging-hosts/${host.name}.json`);
    expect(read('bin/ozwell-computer-browser-host.in')).toContain('@PREFIX@/dist/browser/native-host.js');
    // Without it, an extension installed after the profile was created starts one Firefox restart late.
    expect(read('contrib/firefox/prefs.js')).toMatch(/^pref\("extensions\.startupScanScopes", 8\);$/m);
    expect(mk).toContain('contrib/firefox/prefs.js $(DESTDIR)/etc/firefox-esr/ozwell-computer.js');
  });
});
