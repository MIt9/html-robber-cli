const $ = (id) => document.getElementById(id);
const VERSION = chrome.runtime.getManifest().version;

async function refresh() {
  const s = await chrome.storage.local.get(['robber_port', 'robber_connected', 'robber_serverVersion', 'robber_rejected', 'robber_url']);
  $('version').textContent = `v${VERSION}`;
  $('id').textContent = chrome.runtime.id;
  $('port').placeholder = String(parsePort(s.robber_port) ?? DEFAULT_PORT);
  const st = $('status');
  st.className = 'row';
  if (s.robber_rejected) {
    st.className = 'row err';
    st.textContent = `Rejected: service v${s.robber_rejected.serverVersion ?? '?'} needs the same major.minor as v${VERSION}. Run \`robber extension install\` and reload.`;
  } else st.textContent = s.robber_connected ? `Connected to ${s.robber_url} (service v${s.robber_serverVersion ?? '?'})` : `Not connected (${wsUrl(s.robber_port)}). Run \`robber service start\`.`;
}

$('portForm').onsubmit = async (e) => {
  e.preventDefault();
  const port = parsePort($('port').value);
  $('portErr').hidden = port !== null;
  if (port === null) return ($('portErr').textContent = 'Port must be an integer 1024-65535');
  await chrome.storage.local.set({ robber_port: port });
  $('port').value = '';
  chrome.runtime.sendMessage('reconnectNow').catch(() => {});
  setTimeout(refresh, 500);
};
chrome.storage.onChanged.addListener(refresh);
refresh();
