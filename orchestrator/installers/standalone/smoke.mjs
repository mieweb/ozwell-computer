// Exercise a personalized release download with only OS tools on the launcher's PATH.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, existsSync, readFileSync } from 'node:fs';
import { access, appendFile, chmod, copyFile, mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const windows = process.platform === 'win32';

async function launcherPath(root) {
  if (windows) {
    const system = process.env.SystemRoot;
    const directories = [join(system, 'System32'), system, join(system, 'System32', 'WindowsPowerShell', 'v1.0')];
    for (const directory of directories) {
      for (const name of ['node', 'npm', 'npx']) {
        for (const ext of ['', '.exe', '.cmd', '.bat', '.com']) {
          assert(!existsSync(join(directory, name + ext)), 'The smoke test needs a PATH without Node/npm/npx');
        }
      }
    }
    return directories.join(delimiter);
  }
  const bin = join(root, 'system tools');
  await mkdir(bin);
  for (const name of ['sh', 'uname', 'mktemp', 'rm', 'tail', 'head', 'sha256sum', 'tar', 'gzip']) {
    const file = join('/usr/bin', name);
    await access(file, constants.X_OK);
    await symlink(file, join(bin, name));
  }
  return bin;
}

// script(1) creates a separate session for its pseudoterminal. Reap that tree
// as well as the console launcher if a regression strands a sharing prompt.
function stopTree(pid) {
  if (!pid) return;
  if (windows) {
    spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
      { timeout: 10000, windowsHide: true, stdio: 'ignore' });
  } else {
    let children;
    try { children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'ascii').trim(); } catch { return; }
    for (const child of children.split(' ').filter(Boolean)) stopTree(Number(child));
  }
  try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}

function runLauncher(command, args, cwd, env, terminal = false, stdio = 'pipe') {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio });
    let output = '', escaped = false, failure, timer;
    function armTimeout(ms) {
      clearTimeout(timer);
      timer = setTimeout(() => { failure = new Error('Timed out waiting for the standalone installer'); stopTree(child.pid); }, ms);
    }
    armTimeout(terminal ? 90000 : 120000);
    function collect(part) {
      output += part;
      if (terminal && !escaped && ['Desktop', 'Shells', 'Files'].every(name => output.includes('[x] ' + name))) {
        escaped = true;
        armTimeout(10000);
        child.stdin.write('\x1b');
      }
    }
    child.stdout?.setEncoding('utf8').on('data', collect);
    child.stderr?.setEncoding('utf8').on('data', collect);
    child.stdin?.on('error', error => {
      if (error.code !== 'EPIPE') { failure = error; stopTree(child.pid); }
    });
    if (!terminal) child.stdin?.end(); // Not a console. Also prevents a Windows failure prompt from hanging.
    child.on('error', error => { failure = error; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      if (signal || code === null) return reject(new Error('The installer terminated abnormally'));
      resolve({ code, output: output.replaceAll('\r\n', '\n'), escaped });
    });
  });
}

// Give the native Windows parent and its Node child regular Win32 file
// handles as in cmd.exe redirection. An empty input file exercises EOF.
async function runNoninteractive(command, args, cwd, env) {
  if (!windows) return runLauncher(command, args, cwd, env);
  const input = await open(join(cwd, 'stdin.txt'), 'w+');
  try {
    const path = join(cwd, 'output.txt');
    const output = await open(path, 'w');
    try {
      const result = await runLauncher(command, args, cwd, env, false, [input.fd, output.fd, output.fd]);
      return { ...result, output: (await readFile(path, 'utf8')).replaceAll('\r\n', '\n') };
    } finally { await output.close(); }
  } finally { await input.close(); }
}

async function smoke(template) {
  const token = randomBytes(32).toString('base64url');
  const enrollments = [];
  const registry = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      enrollments.push(req.method === 'POST' && req.url === '/device/v1/enroll' && body.token === token && !!body.public_key);
    } catch { enrollments.push(false); }
    res.writeHead(401).end();
  });
  const root = await mkdtemp(join(tmpdir(), 'Ozwell Test & '));
  try {
    await new Promise((resolve, reject) => registry.once('error', reject).listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + registry.address().port;
    const exe = join(root, windows ? 'Ozwell Test.exe' : 'Ozwell Test.sh');
    await copyFile(template, exe);
    await appendFile(exe, '\n' + origin + '/pair/' + token + '\n');
    await chmod(exe, 0o700);
    const temp = join(root, 'temporary files'), policy = join(root, 'sharing.json');
    await mkdir(temp);
    // Windows environment keys are case-insensitive (in particular Path/PATH).
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(PATH|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|TMPDIR|TMP|TEMP|SHELL|NEB_.*|OZWELL_.*|NODE_.*|NPM_.*)$/i.test(key)));
    Object.assign(env, { PATH: await launcherPath(root), HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
      TMPDIR: temp, TMP: temp, TEMP: temp, NEB_SHARING_FILE: policy, NEB_TOKEN_FILE: join(root, 'token'),
      NEB_CONNECTOR_STATE_FILE: join(root, 'identity.json'), NEB_PORT: '0', NEB_OPEN: 'false' });
    const command = windows ? exe : '/bin/sh';
    const args = windows ? [] : [exe];
    if (!windows) {
      env.SHELL = '/bin/sh';
      const cancel = await runLauncher('/usr/bin/script', ['-qefc', 'exec sh "./Ozwell Test.sh"', '/dev/null'], root, env, true);
      assert(cancel.escaped && cancel.code !== 0, 'Expected all shares checked, followed by Escape cancelling setup');
      assert(!existsSync(policy) && !enrollments.length, 'Cancelling must leave the device unpaired');
    }
    const diagnostics = output => output.replaceAll(token, '[redacted]').slice(-1200);
    const fresh = await runNoninteractive(command, args, root, env);
    assert(fresh.output.includes('Connecting Neb to ' + origin + '\n') && !fresh.output.includes(token),
      'The installer must show the validated destination and keep the token private. ' + diagnostics(fresh.output));
    assert(fresh.code !== 0 && !enrollments.length && fresh.output.includes('choose what to share'),
      'Fresh noninteractive setup must require owner consent before enrollment. ' + diagnostics(fresh.output));
    await writeFile(policy, JSON.stringify({ version: 1, assets: [], fs_root: root }));
    const rejected = await runNoninteractive(command, args, root, env);
    assert(rejected.code !== 0 && rejected.output.includes('key is invalid, expired') && !rejected.output.includes(token),
      'The bundled CLI must report the rejected invitation without disclosing it. ' + diagnostics(rejected.output));
    assert.deepEqual(enrollments, [true], 'Expected exactly one valid synthetic enrollment request');
    assert(!(await readdir(temp)).some(name => /^ozwell-neb[-.]/.test(name)), 'The installer left temporary runtime files');
    console.log('Passed standalone consent, origin display, loopback enrollment, expired key handling and cleanup with no Node/npm/npx on PATH.');
  } finally {
    if (registry.listening) await new Promise(resolve => { registry.close(resolve); registry.closeAllConnections(); });
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (process.argv.length !== 3 || !['win32', 'linux'].includes(process.platform)) {
  throw new Error('Usage on Windows or Linux: node smoke.mjs <installer template>');
}
await smoke(process.argv[2]);
