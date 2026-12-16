// Use the published guides for the connector version supported by this pilot.
const sourceRevision = '08a36edd5d0ea403ed18bd09bf3ea18ac694e7bb';
const repository = 'https://github.com/mieweb/ozwell-computer';
const guides = `${repository}/blob/${sourceRevision}/docs`;

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function browserHome(
  session: { user: string; displayName: string },
  devices: ReadonlyArray<{ name: string; online: boolean; revoked: boolean }>,
  publicOrigin: string,
  hasNebPackage: boolean,
  showSignOut = false,
): string {
  const deviceRows = devices.map(device => {
    const status = device.revoked ? 'Revoked' : device.online ? 'Online' : 'Offline';
    return `<li><bdi>${escapeHtml(device.name)}</bdi><span class="status ${status.toLowerCase()}">${status}</span></li>`;
  }).join('\n');
  // The configured URL is shared by POSIX shells and PowerShell. Percent-encode a literal
  // apostrophe before placing the origin inside single quotes for both.
  const connectorArgs = `--orchestrator '${escapeHtml(publicOrigin.replaceAll("'", '%27'))}' --enrollment-token-file ./neb-enrollment`;
  const runner = hasNebPackage ? 'npx ./neb.tgz' : 'neb';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Ozwell Orchestrator</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #f5f7f6; color: #182c27; font: 1rem/1.5 system-ui, sans-serif; }
    main { max-width: 48rem; margin: 0 auto; padding: clamp(2rem, 8vw, 6rem) 1.25rem; }
    h1, h2, p { margin: 0; }
    h1 { font-size: clamp(2rem, 6vw, 3.5rem); line-height: 1.1; letter-spacing: -.045em; }
    header p { margin-top: .75rem; color: #455a52; }
    section { margin-top: 2.5rem; padding: clamp(1.25rem, 4vw, 2rem); background: #fff; border: 1px solid #cdd8d2; border-radius: .75rem; }
    h2 { font-size: 1.35rem; line-height: 1.3; }
    .devices { margin: 1rem 0 0; padding: 0; list-style: none; }
    .devices li { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; padding: .85rem 0; border-top: 1px solid #dde5e0; }
    .devices li:last-child { padding-bottom: 0; }
    ol { padding-left: 1.5rem; margin: 1rem 0 0; }
    ol li + li { margin-top: 1.25rem; }
    ol p { margin-top: .3rem; }
    a { color: #075c46; text-underline-offset: .15em; }
    code { overflow-wrap: anywhere; }
    pre { margin: .6rem 0; padding: .75rem; background: #f1f5f3; border-radius: .4rem; white-space: pre-wrap; }
    summary { cursor: pointer; }
    nav { margin-top: 1.5rem; }
    nav ul { padding-left: 1.25rem; margin: .5rem 0; }
    bdi { overflow-wrap: anywhere; }
    .status { flex: none; font-size: .9rem; color: #526158; }
    .online { color: #096344; }
    .revoked { color: #963d30; }
    .empty { margin-top: .8rem; color: #455a52; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Ozwell Orchestrator</h1>
      <p>Signed in as <strong><bdi>${escapeHtml(session.displayName)}</bdi></strong></p>
      ${showSignOut ? '<form method="post" enctype="text/plain" action="/auth/logout"><button type="submit">Sign out</button></form>' : ''}
    </header>
    <section aria-labelledby="devices">
      <h2 id="devices">Your devices</h2>
      ${deviceRows ? `<ul class="devices" role="list">${deviceRows}</ul>` : '<p class="empty">No devices enrolled yet.</p>'}
    </section>
    <section aria-labelledby="add-device">
      <h2 id="add-device">Add a device</h2>
      <ol>
        <li><strong>Get Neb on the computer you want to share.</strong>
          ${hasNebPackage ? `<p><a href="/downloads/neb.tgz" download="neb.tgz">Download Neb</a>.
          Keep <code>neb.tgz</code> in the folder where you’ll run it. You’ll need Node.js 24 or newer.</p>` :
          `<p><a href="${repository}/archive/${sourceRevision}.zip">Download the source</a> and build Neb using the guide for your operating system.</p>`}
          <p>For desktop access, follow the prerequisites for
          <a href="${guides}/neb.md#macos">macOS</a>, <a href="${guides}/neb.md#windows">Windows</a>, or
          <a href="${guides}/neb.md#linux">Linux</a>.</p></li>
        <li><strong>Request a one-time enrollment file.</strong>
          <p>Give your Orchestrator operator the owner ID <code><bdi>${escapeHtml(session.user)}</bdi></code>.
          Ask them to confirm Neb can reach the enrollment and WebSocket routes before they
          <a href="${guides}/orchestrator.md#enroll-and-connect-a-device">issue the file</a>.
          A browser sign-in redirect on either route prevents Neb from connecting.</p>
          <p>Save the file privately ${hasNebPackage ? 'beside <code>neb.tgz</code>' : 'on the device'} as <code>neb-enrollment</code>.
          It expires after five minutes by default.</p></li>
        <li><strong>Start Neb and check that it appears online.</strong>
          <p>Run this command in a terminal from the folder containing the enrollment file.
          On first use, choose which resources to share. Desktop, shell, and files start selected.</p>
          <pre><code>${runner} ${connectorArgs}</code></pre>
          ${hasNebPackage ? '<p>To review sharing separately, run <code>npx ./neb.tgz configure</code>.</p>' :
          `<details><summary>Windows PowerShell from the source checkout</summary>
            <p>Run this from the checkout root. If the file is elsewhere, replace <code>./neb-enrollment</code> with its quoted full path.</p>
            <pre><code>.\\scripts\\neb.ps1 ${connectorArgs}</code></pre>
          </details>`}
          <p>Refresh this page to check the device status. On later starts, keep Neb’s saved
          device identity and omit <code>--enrollment-token-file</code> and its filename.</p></li>
      </ol>
    </section>
    <nav aria-labelledby="use-devices">
      <h2 id="use-devices">Using your devices</h2>
      <ul>
        <li><a href="${guides}/orchestrator.md#discover-targets-and-coordinate-agents">Check device status and coordinate desktop access</a></li>
        <li><a href="${guides}/orchestrator.md#use-mcp-device-and-virtual-computer-catalogs">Use Orchestrator with MCP clients</a></li>
        <li><a href="${guides}/neb.md#setup-and-owner-policy">Change what Neb shares</a></li>
      </ul>
    </nav>
  </main>
</body>
</html>`;
}
