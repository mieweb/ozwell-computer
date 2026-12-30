async function post(path, body = {}) {
  const response = await fetch(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw Error('Request failed. Please sign in again with a new link.');
  return response;
}
const report = error => { document.querySelector('#error').textContent = error.message; };
function redeemLogin() {
  if (!location.hash.startsWith('#login=')) return;
  const grant = location.hash.slice(7);
  history.replaceState(null, '', '/');
  post('/auth/session', { grant }).then(() => location.replace('/')).catch(report);
}
window.addEventListener('hashchange', redeemLogin);
redeemLogin();
document.querySelector('#logout')?.addEventListener('click', () => {
  post('/auth/logout').then(() => location.replace('/')).catch(report);
});
const command = document.querySelector('#command');
document.querySelector('#pair')?.addEventListener('click', () => {
  post('/devices/pair').then(r => r.json()).then(({ link }) => {
    document.querySelector('section').hidden = false;
    if (command) {
      command.textContent = `npx "${link}/neb.tgz" "${link}"`;
      document.querySelector('#curl').textContent = `curl -fsS '${link}' | sh`;
      document.querySelector('#copied').textContent = '';
      document.querySelectorAll('[data-installer]').forEach(a => { a.href = link + '/' + a.dataset.installer; });
    } else {
      const input = document.querySelector('input');
      input.value = link;
      input.select();
    }
  }).catch(report);
});
document.querySelector('#copy')?.addEventListener('click', async () => {
  const status = document.querySelector('#copied');
  try {
    await navigator.clipboard.writeText(command.textContent);
    status.textContent = 'Copied';
  } catch {
    window.getSelection().selectAllChildren(command);
    status.textContent = 'Command selected. Copy with your keyboard.';
  }
});
