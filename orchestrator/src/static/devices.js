async function post(path, body = {}) {
  const response = await fetch(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!response.ok) throw Error('Request failed. Please sign in again with a new link.');
  return response;
}
const report = error => { document.querySelector('#error').textContent = error.message; };
if (location.hash.startsWith('#login=')) {
  const grant = location.hash.slice(7);
  history.replaceState(null, '', '/');
  post('/auth/session', { grant }).then(() => location.replace('/')).catch(report);
}
document.querySelector('#logout')?.addEventListener('click', () => {
  post('/auth/logout').then(() => location.replace('/')).catch(report);
});
document.querySelector('#pair')?.addEventListener('click', () => {
  post('/devices/pair').then(r => r.json()).then(({ link }) => {
    const input = document.querySelector('input');
    input.value = link;
    document.querySelector('section').hidden = false;
    input.select();
  }).catch(report);
});
