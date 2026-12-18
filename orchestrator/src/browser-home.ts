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
    pre, #pairing-key { margin: .55rem 0; padding: .8rem 1rem; border-radius: .35rem; background: #edf3ef; white-space: pre-wrap; overflow-wrap: anywhere; }
    #pairing-key { display: block; border-left: .25rem solid #147052; }
    pre code, #pairing-key { user-select: all; }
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
        <li>Log in to get a one-time key for your account.</li>
        <li>Run Neb on your Mac, Windows PC, or Linux machine. Enter the key and choose which desktop, shell, or files to share.</li>
        <li>When the device is online, agents can reach the resources you shared through Orchestrator.</li>
      </ol>
      <p class="virtual">On installations with a virtual desktop provider, agents can also request a Linux desktop running Ozwell Computer.</p>
    </section>
    <nav aria-label="Documentation"><a href="${guides}/orchestrator.md">Orchestrator guide</a> · <a href="${guides}/neb.md">Neb setup guide</a></nav>`);
}

export function browserHome(
  session: { user: string; displayName: string },
  devices: ReadonlyArray<{ name: string; online: boolean; revoked: boolean }>,
  publicOrigin: string,
  showSignOut: boolean,
  pairing?: { token: string; expires_at: number },
): string {
  const deviceRows = devices.map(device => {
    const status = device.revoked ? 'Revoked' : device.online ? 'Online' : 'Offline';
    return `<li><bdi>${escapeHtml(device.name)}</bdi><span class="status ${status.toLowerCase()}">${status}</span></li>`;
  }).join('\n');
  // The single-quoted argument works in POSIX shells and PowerShell.
  const command = `npx ozwell neb --orchestrator '${escapeHtml(publicOrigin.replaceAll("'", '%27'))}'`;
  const expiresAt = pairing && new Date(pairing.expires_at).toISOString();
  const enrollStep = pairing && expiresAt ? `
      <strong>Your one-time key</strong>
      <code id="pairing-key">${escapeHtml(pairing.token)}</code>
      <p>Paste this key at the Neb prompt. It can register one device to your account and expires at <time datetime="${expiresAt}">${expiresAt.slice(11, 19)} UTC</time>.</p>` :
    `<strong>Generate a one-time key.</strong>
      <p>Paste it at the Neb prompt to register the device to your account. The key is valid for five minutes.</p>
      <form method="post" action="/devices/pair" enctype="text/plain"><button class="button" type="submit">Generate one-time key</button></form>`;
  return page('Your devices · Ozwell Orchestrator', `
    <header>
      <h1>Ozwell Orchestrator</h1>
      <div class="account">
        <p>Signed in as <strong><bdi>${escapeHtml(session.displayName)}</bdi></strong></p>
        ${showSignOut ? '<form method="post" action="/auth/logout" enctype="text/plain"><button class="link-button" type="submit">Sign out</button></form>' : ''}
      </div>
    </header>
    <section class="panel" aria-labelledby="add-device">
      <h2 id="add-device">Add a device</h2>
      <ol>
        <li><strong>Run Neb on the device you want to add.</strong>
          <p>In a terminal with Node.js 24 or newer, run</p>
          <pre><code>${command}</code></pre>
          <p>Review what you want to share on this computer and follow the prompts.</p></li>
        <li>${enrollStep}</li>
        <li><strong>Check your device is online.</strong>
          <p>Keep Neb running and <a href="/#devices">refresh your device list</a>. On later starts, run the same command to reconnect.</p></li>
      </ol>
    </section>
    <section class="panel" aria-labelledby="devices">
      <h2 id="devices">Your devices</h2>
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
