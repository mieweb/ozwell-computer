function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function browserHome(
  displayName: string,
  devices: ReadonlyArray<{ name: string; online: boolean; revoked: boolean }>,
): string {
  const deviceRows = devices.map(device => {
    const status = device.revoked ? 'Revoked' : device.online ? 'Online' : 'Offline';
    return `<li><bdi>${escapeHtml(device.name)}</bdi><span class="status ${status.toLowerCase()}">${status}</span></li>`;
  }).join('\n');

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
    ul { margin: 1rem 0 0; padding: 0; list-style: none; }
    li { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; padding: .85rem 0; border-top: 1px solid #dde5e0; }
    li:last-child { padding-bottom: 0; }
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
      <p>Signed in as <strong><bdi>${escapeHtml(displayName)}</bdi></strong></p>
    </header>
    <section aria-labelledby="devices">
      <h2 id="devices">Your devices</h2>
      ${deviceRows ? `<ul role="list">${deviceRows}</ul>` : '<p class="empty">No devices enrolled yet. Devices appear here when you enroll Neb on a computer with this account.</p>'}
    </section>
  </main>
</body>
</html>`;
}
