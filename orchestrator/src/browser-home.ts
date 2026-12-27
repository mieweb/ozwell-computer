import { createHash } from 'node:crypto';

// Keep links to published guides for the connector supported by this pilot.
const guides = 'https://github.com/mieweb/ozwell-computer/blob/08a36edd5d0ea403ed18bd09bf3ea18ac694e7bb/docs';

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function page(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #f5f7f6; color: #182c27; font: 1rem/1.55 system-ui, sans-serif; }
    main { max-width: 49rem; margin: 0 auto; padding: clamp(2rem, 7vw, 5rem) 1.25rem; }
    h1, h2, p, form { margin: 0; }
    h1 { font-size: clamp(2.4rem, 6vw, 3.6rem); line-height: 1.08; letter-spacing: -.045em; }
    h2 { font-size: 1.35rem; line-height: 1.25; }
    header p, h2 + p { margin-top: .65rem; }
    .lead { max-width: 39rem; margin: 1rem 0 1.4rem; color: #364f47; font-size: 1.2rem; }
    .account { display: flex; align-items: baseline; flex-wrap: wrap; gap: .2rem 1rem; margin-top: .7rem; }
    .account p { margin: 0; }
    .panel { margin-top: 1.5rem; padding: clamp(1.1rem, 4vw, 1.8rem); background: #fff; border: 1px solid #cdd8d2; border-radius: .75rem; }
    .devices { margin: 1rem 0 0; padding: 0; list-style: none; }
    .devices li { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; padding: .75rem 0; border-top: 1px solid #dde5e0; }
    .devices li:last-child { padding-bottom: 0; }
    ol { padding-left: 1.5rem; margin: 1.1rem 0 0; }
    ol li + li { margin-top: 1.1rem; }
    ol p, form, details { margin-top: .4rem; }
    a, .link-button { color: #075c46; text-underline-offset: .15em; }
    button, .button { font: inherit; cursor: pointer; }
    .button { display: inline-flex; padding: .55rem 1rem; border: 1px solid #075c46; border-radius: .45rem; background: #075c46; color: #fff; font-weight: 650; text-decoration: none; }
    .button:hover { background: #064a39; }
    .link-button { padding: 0; border: 0; background: none; text-decoration: underline; }
    :focus-visible { outline: 3px solid #2b6cba; outline-offset: 3px; }
    pre { margin: .55rem 0; padding: .8rem 1rem; border-radius: .35rem; background: #edf3ef; white-space: pre-wrap; overflow-wrap: anywhere; }
    pre code { user-select: all; }
    .downloads { display: flex; gap: .5rem; flex-wrap: wrap; margin: .8rem 0; }
    .command { margin: 1rem 0; }
    .copy { display: none; }
    .can-copy .copy { display: inline; }
    code, bdi { overflow-wrap: anywhere; }
    .status { flex: none; font-size: .9rem; color: #526158; }
    .online { color: #096344; }
    .revoked { color: #963d30; }
    .note { color: #455a52; }
    .virtual { margin-top: 1rem; }
    nav { margin-top: 1.5rem; }
    nav ul { margin: .5rem 0 0; padding-left: 1.25rem; }
    summary { cursor: pointer; }
  </style>
</head>
<body><main>${content}</main></body>
</html>`;
}

export function browserLanding(loginPath: string | null): string {
  return page('Ozwell Orchestrator', `
    <header>
      <h1>Ozwell Orchestrator</h1>
      <p class="lead">Connect your agents to the computers you choose to share. Orchestrator keeps track of your devices and coordinates access when agents need the same desktop.</p>
      ${loginPath ? `<a class="button" href="${escapeHtml(loginPath)}">Log in</a>` :
        '<p class="note">Contact the operator of this Orchestrator to enable browser sign-in.</p>'}
    </header>
    <section class="panel" aria-labelledby="how">
      <h2 id="how">How device access works</h2>
      <ol>
        <li>Log in and choose Add device to create a one-time setup link.</li>
        <li>Open the installer on your Mac, Windows PC, or Linux machine. Choose which desktop, shell, or files to share.</li>
        <li>When the device is online, agents can reach the resources you shared through Orchestrator.</li>
      </ol>
      <p class="virtual">On installations with a virtual desktop provider, agents can also request a Linux desktop running Ozwell Computer.</p>
    </section>
    <nav aria-label="Documentation"><a href="${guides}/orchestrator.md">Orchestrator guide</a> · <a href="${guides}/neb.md">Neb setup guide</a></nav>`);
}

// Hash the static clipboard script so pairing pages can enable it without granting
// execution to any other inline content. Commands are read from escaped text nodes.
const copyScript = `if (navigator.clipboard) {
  document.documentElement.classList.add('can-copy');
  for (const button of document.querySelectorAll('button[data-copy]')) {
    button.addEventListener('click', async () => {
      const command = document.getElementById(button.dataset.copy);
      try {
        await navigator.clipboard.writeText(command.textContent);
        document.getElementById('copy-status').textContent = 'Command copied.';
      } catch {
        const range = document.createRange();
        range.selectNodeContents(command);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.getElementById('copy-status').textContent = 'Command selected. Copy it with your keyboard.';
      }
    });
  }
}`;
export const pairingScriptHash = createHash('sha256').update(copyScript).digest('base64');

export function browserPairing(
  origin: string, pairing: { token: string; expires_at: number }, hasBundle: boolean, registryCli: boolean,
): string {
  const path = `/pair/${pairing.token}`;
  const url = origin.replaceAll("'", '%27') + path;
  const expires = new Date(pairing.expires_at).toISOString();
  function command(id: string, label: string, value: string) {
    return `<div class="command"><strong>${label}</strong><pre><code id="${id}">${escapeHtml(value)}</code></pre>
      <button type="button" class="link-button copy" data-copy="${id}" aria-label="Copy ${label} command">Copy command</button></div>`;
  }
  const npx = registryCli ? "npx ozwell neb" : `npx --package='${url}/neb.tgz' ozwell neb`;
  return page('Add device · Ozwell Orchestrator', `
    <header><h1>Add device</h1>
      <p class="lead">Use one option on the computer you want to share. This private link pairs one device to your account. It expires in three minutes, at <time datetime="${expires}">${expires.slice(11, 19)} UTC</time>.</p>
    </header>
    ${hasBundle ? `<section class="panel"><h2>Download Neb</h2>
      <div class="downloads"><a class="button" href="${path}/windows" download="ozwell-neb-windows.zip">Windows</a><a class="button" href="${path}/macos" download="ozwell-neb-macos.zip">macOS</a><a class="button" href="${path}/linux" download="ozwell-neb-linux.zip">Linux</a></div>
      <p>Extract the ZIP. Open <code>Connect Neb.cmd</code> on Windows or <code>Connect Neb.command</code> on macOS. On Linux, run <code>sh ./connect-neb.sh</code> inside the extracted Ozwell Neb folder.</p>
      <p>You’ll need Node.js 24 or newer with npm. Choose what to share when Neb opens.</p>
    </section>` : ''}
    <section class="panel"><h2>${hasBundle ? 'Or use a terminal' : 'Use a terminal'}</h2>
      ${hasBundle ? command('curl-command', 'curl (macOS and Linux)', `curl -fsS '${url}' | sh`) : ''}
      ${command('npx-command', 'npx', `${npx} '${url}'`)}
      <p>Run the command with Node.js 24 or newer installed. Keep Neb running to stay online.</p>
      <p id="copy-status" role="status"></p>
    </section>
    <p class="virtual"><a class="button" href="/#devices">OK</a></p>
    <p>Return to your device list to check its connection.</p>
    <script>${copyScript}</script>`);
}

export function browserHome(
  session: { user: string; displayName: string },
  devices: ReadonlyArray<{ name: string; online: boolean; revoked: boolean }>,
  showSignOut: boolean,
  canAddDevice: boolean,
): string {
  const deviceRows = devices.map(device => {
    const status = device.revoked ? 'Revoked' : device.online ? 'Online' : 'Offline';
    return `<li><bdi>${escapeHtml(device.name)}</bdi><span class="status ${status.toLowerCase()}">${status}</span></li>`;
  }).join('\n');
  return page('Your devices · Ozwell Orchestrator', `
    <header>
      <h1>Ozwell Orchestrator</h1>
      <div class="account">
        <p>Signed in as <strong><bdi>${escapeHtml(session.displayName)}</bdi></strong></p>
        ${showSignOut ? '<form method="post" action="/auth/logout" enctype="text/plain"><button class="link-button" type="submit">Sign out</button></form>' : ''}
      </div>
    </header>
    <section class="panel" aria-labelledby="devices">
      <h2 id="devices">Your devices</h2>
      ${canAddDevice ? '<form method="post" action="/devices/pair" enctype="text/plain"><button class="button" type="submit">Add device</button></form>' :
        '<p class="note">Contact your Orchestrator operator to enable device setup.</p>'}
      ${deviceRows ? `<ul class="devices" role="list">${deviceRows}</ul>` : '<p class="note">No devices enrolled yet.</p>'}
      <details><summary>Account details</summary><p>Owner ID <code><bdi>${escapeHtml(session.user)}</bdi></code></p></details>
    </section>
    <nav aria-labelledby="guides">
      <h2 id="guides">Device guides</h2>
      <ul>
        <li>Set up desktop sharing on <a href="${guides}/neb.md#macos">macOS</a>, <a href="${guides}/neb.md#windows">Windows</a>, or <a href="${guides}/neb.md#linux">Linux</a></li>
        <li><a href="${guides}/neb.md#setup-and-owner-policy">Change what Neb shares</a></li>
        <li><a href="${guides}/orchestrator.md#discover-targets-and-coordinate-agents">Check device status and coordinate desktop access</a></li>
        <li><a href="${guides}/orchestrator.md#use-mcp-device-and-virtual-computer-catalogs">Use Orchestrator with MCP clients</a></li>
      </ul>
    </nav>`);
}
