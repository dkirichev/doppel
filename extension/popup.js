const $ = (id) => document.getElementById(id);
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
$('title').textContent = tab?.title || 'Untitled tab';
$('url').textContent = tab?.url || '';

const call = (msg) => chrome.runtime.sendMessage(msg);

function render(s) {
  const here = s.sharing && s.tabId === tab?.id;
  $('state').classList.toggle('on', s.sharing);
  $('stateText').textContent = !s.sharing
    ? 'Not sharing'
    : (here ? 'Sharing this tab' : 'Sharing another tab') + ` · ${s.viewers} viewer${s.viewers === 1 ? '' : 's'}`;
  $('go').textContent = here ? 'Stop sharing' : s.sharing ? 'Share this tab instead' : 'Share this tab';
  $('go').classList.toggle('stop', here);
  $('go').dataset.action = here ? 'stop' : 'start';
  $('open').hidden = !s.sharing;
  $('open').href = `http://localhost:${s.settings.port}/`;
  $('err').hidden = !s.error;
  $('err').textContent = s.error || '';
  if (document.activeElement !== $('port')) $('port').value = s.settings.port;
  $('control').checked = s.settings.control;
  $('matchSize').checked = s.settings.matchSize;
}

$('go').addEventListener('click', async () => {
  $('go').disabled = true;
  const action = $('go').dataset.action;
  render(await call(action === 'stop' ? { cmd: 'stop' } : { cmd: 'start', tabId: tab.id }));
  $('go').disabled = false;
});
for (const id of ['control', 'matchSize']) {
  $(id).addEventListener('change', async () => render(await call({ cmd: 'set', settings: { [id]: $(id).checked } })));
}
$('port').addEventListener('change', async () => {
  const port = Math.max(1, Math.min(65535, parseInt($('port').value, 10) || 8787));
  render(await call({ cmd: 'set', settings: { port } }));
});

render(await call({ cmd: 'status' }));
setInterval(async () => render(await call({ cmd: 'status' })), 1000);
