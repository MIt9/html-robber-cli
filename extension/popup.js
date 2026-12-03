const $ = (id) => document.getElementById(id);
const VERSION = chrome.runtime.getManifest().version;

const AUTH_TEXT = {
  ok: ['Paired, service verified', ''],
  proving: ['Verifying the service…', ''],
  pairing: ['Pairing…', ''],
  not_paired: ['Not paired. Run `robber extension pair` and paste the code below.', 'err'],
  service_unpaired: ['Service is not paired (unpaired?). Run `robber extension pair` and paste the code below.', 'err'],
  bad_service: ['Service failed its proof: NOT trusted, nothing runs. Another program on this port? Check `robber service status`, or pair again.', 'err'],
  rejected: ['Service rejected this extension (secret revoked?). Pair again.', 'err'],
  pair_failed: ['Pairing failed (wrong, used or expired code). Run `robber extension pair` for a new code.', 'err'],
  no_proof: ['Service sent no proof: NOT trusted, nothing runs.', 'err'],
  mismatch: ['Service verified, but versions differ (see above): nothing runs until the extension is updated.', 'err'],
};

async function refresh() {
  const s = await chrome.storage.local.get(['robber_port', 'robber_connected', 'robber_serverVersion', 'robber_rejected', 'robber_url', 'robber_auth']);
  $('version').textContent = `v${VERSION}`;
  $('id').textContent = chrome.runtime.id;
  $('port').placeholder = String(parsePort(s.robber_port) ?? DEFAULT_PORT);
  const st = $('status');
  st.className = 'row';
  if (s.robber_rejected) {
    st.className = 'row err';
    st.textContent = `Rejected: service v${s.robber_rejected.serverVersion ?? '?'} needs the same major.minor as v${VERSION}. Run \`robber extension install\` and reload.`;
  } else st.textContent = s.robber_connected ? `Connected to ${s.robber_url} (service v${s.robber_serverVersion ?? '?'})` : `Not connected (${wsUrl(s.robber_port)}). Run \`robber service start\`.`;
  const [text, cls] = AUTH_TEXT[s.robber_auth] ?? ['', ''];
  $('auth').textContent = s.robber_connected ? text : '';
  $('auth').className = `row ${cls}`;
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

$('pairForm').onsubmit = (e) => {
  e.preventDefault();
  const code = normCode($('code').value);
  $('codeErr').hidden = code !== null;
  if (code === null) return ($('codeErr').textContent = 'Code looks like XXXX-XXXX-XXXX-XXXX (from `robber extension pair`)');
  $('code').value = '';
  chrome.runtime.sendMessage({ type: 'pair', code }).catch(() => {});
};
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text; // textContent: titles and errors hold page text, never render as HTML
  return e;
}

// Tabs of every "robber" group, plus the current one when it was attached outside a group (`open --tab active`).
async function renderTabs() {
  const { robber_tabId: current } = await chrome.storage.session.get('robber_tabId');
  const groups = await chrome.tabGroups.query({ title: 'robber' });
  const tabs = (await Promise.all(groups.map((g) => chrome.tabs.query({ groupId: g.id })))).flat();
  if (current != null && !tabs.some((t) => t.id === current)) {
    const t = await chrome.tabs.get(current).catch(() => null);
    if (t) tabs.push(t);
  }
  const items = tabs.map((t) => {
    const li = el('li', t.id === current ? 'sel' : '');
    const title = el('span', 'title', t.title || t.url || `tab ${t.id}`);
    title.title = t.url || '';
    const focus = focusButton(t.id);
    const use = el('button', '', 'Use here');
    use.disabled = t.id === current;
    use.onclick = async () => {
      await chrome.storage.session.remove('robber_selectedTab');
      await chrome.storage.session.set({ robber_tabId: t.id, ...(t.groupId !== -1 && { robber_ownedTabId: t.id }) });
      await renderTabs();
    };
    li.append(title, focus, use);
    return li;
  });
  $('tabs').replaceChildren(...(items.length ? items : [el('li', '', 'No robber tabs yet; `robber open` creates one')]));
}

async function renderProblems() {
  const { robber_problems: list = [] } = await chrome.storage.local.get('robber_problems');
  const items = list.map((p) => el('li', 'err', `${new Date(p.at).toLocaleString()} ${p.tool}: ${p.code ? `${p.code}: ` : ''}${p.message}`));
  $('problems').replaceChildren(...(items.length ? items : [el('li', '', 'None')]));
}

function focusButton(tabId) {
  const b = el('button', '', 'Focus');
  b.onclick = async () => {
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
  };
  return b;
}

// Sites stopped by a captcha / login wall: only that site waits, robber keeps working on the others.
async function renderBlocked() {
  const { robber_blocked: blocked = {} } = await chrome.storage.local.get('robber_blocked');
  const items = Object.entries(blocked).map(([host, b]) => {
    const li = el('li');
    const title = el('span', 'title', `${host}: ${b.reason}`);
    title.title = title.textContent;
    const resume = el('button', '', 'Solved, resume');
    resume.onclick = () => chrome.runtime.sendMessage({ type: 'resume', host }).catch(() => {});
    li.append(title, focusButton(b.tabId), resume);
    return li;
  });
  $('blockedRow').hidden = !items.length;
  $('blocked').replaceChildren(...items);
}

$('clearProblems').onclick = () => chrome.storage.local.remove('robber_problems');

const refreshAll = () => Promise.all([refresh(), renderBlocked(), renderTabs(), renderProblems()]);
chrome.storage.onChanged.addListener(refreshAll);
refreshAll();
