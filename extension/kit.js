// Page-side primitives shared by the generic CLI commands. Injected with chrome.scripting.executeScript.
// Every function is self-contained (no closure over worker state) and bounded/redacted before returning.
(function (root) {
  const CTRL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
  const clean = (v, max = 200) => String(v ?? '').replace(CTRL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const SECRET_KEY = /token|code|state|session|sid|sig|key|auth|pass|pwd|otp|jwt|secret|ticket|nonce|saml|post_login/i;
  const JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
  function redact(u, pattern, win) {
    try {
      const x = new URL(String(u), win.location.href);
      const sp = new URLSearchParams(x.search);
      for (const [k, v] of [...sp]) if (SECRET_KEY.test(k) || JWT.test(v)) sp.set(k, '***');
      x.search = sp.toString();
      if (pattern) { try { x.pathname = x.pathname.replace(new RegExp(pattern, 'gi'), '{session}'); } catch {} }
      if (x.password) x.password = '***';
      return clean(x.href, 500).replace(/%7Bsession%7D/gi, '{session}');
    } catch { return '[invalid URL]'; }
  }
  function hostOf(win) { return String(win.location.host || ''); }
  function sessionOf(win, pattern) { try { return (String(win.location.href).match(new RegExp(pattern, 'i')) || [])[0] || ''; } catch { return ''; } }
  function visible(el) { const s = win0.getComputedStyle(el); return !!el.getClientRects().length && s.visibility !== 'hidden' && s.display !== 'none'; }
  let win0 = typeof window !== 'undefined' ? window : {};

  function selectPage(args = {}, win = window) {
    win0 = win;
    const host = hostOf(win);
    const title = clean(win.document.title, 300);
    const text = clean(win.document.body?.innerText || '', 2000);
    const expectedPage = clean(args.expectPage, 120).toLowerCase();
    const expectedText = clean(args.expectText, 120).toLowerCase();
    return {
      host,
      title,
      url: redact(win.location.href, args.sessionPattern, win),
      pageMatched: !expectedPage || title.toLowerCase().includes(expectedPage) || text.toLowerCase().includes(expectedPage),
      textMatched: !expectedText || text.toLowerCase().includes(expectedText),
    };
  }

  async function sessionProbe(args = {}, win = window) {
    const pattern = String(args.sessionPattern || 'cpsess\\d+');
    const token = sessionOf(win, pattern);
    const probe = String(args.probePath || '').replace(/[^/?=&%_-]/g, '').slice(0, 200);
    const target = new URL('/' + token + probe, win.location.origin);
    const timeout = Math.max(500, Math.min(10_000, Number(args.timeoutMs) || 4000));
    let status = null, body = '', final = '';
    try {
      const res = await win.fetch(target.href, { credentials: 'same-origin', redirect: 'manual', signal: AbortSignal.timeout(timeout) });
      status = Number(res.status) || null;
      final = res.url || target.href;
      if (res.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
        return { host: hostOf(win), session: '***', state: 'expired', status, reason: 'session probe redirected', url: redact(final, pattern, win) };
      }
      body = clean(await res.text(), 2000);
    } catch (e) {
      return { host: hostOf(win), session: '***', state: 'unknown', status, reason: clean(e?.message || e, 200), url: redact(target.href, pattern, win) };
    }
    const markers = (Array.isArray(args.loginMarkers) ? args.loginMarkers : []).map((m) => clean(m, 120).toLowerCase()).filter(Boolean);
    if (status === 401 || markers.some((m) => body.toLowerCase().includes(m))) return { host: hostOf(win), session: '***', state: 'expired', status, reason: 'login marker in probe response', url: redact(final, pattern, win) };
    if (status === 403) return { host: hostOf(win), session: '***', state: 'blocked_by_host_policy', status, reason: 'hosting policy refused the probe', url: redact(final, pattern, win) };
    if (status >= 200 && status < 300) return { host: hostOf(win), session: '***', state: token ? 'active' : 'unknown', status, reason: token ? 'probe succeeded inside a session path' : 'no session token in tab URL', url: redact(final, pattern, win) };
    return { host: hostOf(win), session: '***', state: 'unknown', status, reason: 'unexpected probe status', url: redact(final, pattern, win) };
  }

  function inventory(args = {}, win = window) {
    win0 = win;
    const allow = Array.isArray(args.allowlist) ? args.allowlist.slice(0, 500) : [];
    const byName = new Map();
    for (const t of allow) {
      const name = clean(t?.name, 120).toLowerCase();
      if (name) byName.set(name, { name: clean(t.name, 120), category: clean(t.category, 120), interface: clean(t.interface, 40) });
      for (const a of Array.isArray(t?.aliases) ? t.aliases : []) { const k = clean(a, 120).toLowerCase(); if (k) byName.set(k, { name: clean(t.name, 120), category: clean(t.category, 120), interface: clean(t.interface, 40) }); }
    }
    const selector = clean(args.toolSelector, 200) || 'a[href]';
    let nodes = [];
    try { nodes = [...win.document.querySelectorAll(selector)]; } catch { return { tools: [], error: 'invalid tool selector' }; }
    const out = [], seen = new Set();
    let omitted = 0;
    for (const el of nodes) {
      if (out.length >= 200) { omitted++; continue; }
      if (!visible(el)) continue;
      const name = clean(el.getAttribute?.('aria-label') || el.getAttribute?.('title') || el.textContent || '', 120);
      const key = name.toLowerCase();
      const hit = byName.get(key);
      if (!hit || seen.has(hit.name)) continue;
      seen.add(hit.name);
      out.push({ ...hit, available: true, href: redact(el.href || el.getAttribute?.('href') || '', args.sessionPattern, win) });
    }
    const categories = [...new Set(out.map((t) => t.category))].sort();
    return { host: hostOf(win), tools: out, categories, omitted };
  }

  function refElement(win, id) {
    const refs = win.__robberRefs;
    return refs && typeof refs.get === 'function' ? refs.get(String(id)) : null;
  }

  function tableRead(args = {}, win = window) {
    win0 = win;
    const el = refElement(win, args.id);
    const table = el && (el.closest?.('table') || (String(el.tagName || '').toLowerCase() === 'table' ? el : null));
    if (!table) return { error: 'Element is not in a table in the latest snapshot.', code: 'STALE_REF' };
    const head = [...(table.querySelectorAll?.('thead th, thead td') || [])].map((c) => clean(c.textContent, 120));
    const first = [...(table.querySelectorAll?.('tbody tr:first-child td, tr:first-child td') || [])].map((c) => clean(c.textContent, 120));
    const headers = head.length ? head : first;
    const rows = [];
    let omitted = 0;
    const bodyRows = table.tBodies?.length ? Array.from(table.tBodies[0].querySelectorAll('tr') || []) : Array.from(table.querySelectorAll('tr') || []).filter((tr) => !tr.closest('thead'));
    for (const tr of bodyRows) {
      if (rows.length >= 200) { omitted++; continue; }
      const cells = [...tr.querySelectorAll('td, th')].map((c, i) => {
        const v = clean(c.textContent, 200);
        return headers[i] && SECRET_KEY.test(headers[i]) ? '***' : v;
      });
      if (cells.length) rows.push(cells);
    }
    const pagination = clean([...win.document.querySelectorAll('a,button')].map((a) => clean(a.textContent, 80)).filter((t) => /next|prev|page|\d+\s*-\s*\d+\s*of\s*\d+/i.test(t)).slice(0, 5).join(' | '), 300);
    return { headers, rows, rowCount: rows.length, truncated: omitted > 0, pagination, incomplete: omitted > 0 || !!pagination };
  }

  function formInspect(args = {}, win = window) {
    win0 = win;
    const el = refElement(win, args.id);
    const form = el && (el.closest?.('form') || (String(el.tagName || '').toLowerCase() === 'form' ? el : null));
    if (!form) return { error: 'Element is not in a form in the latest snapshot.', code: 'STALE_REF' };
    const refs = win.__robberRefs;
    const fields = [];
    if (refs && typeof refs.entries === 'function') for (const [id, node] of refs.entries()) {
      if (!form.contains(node)) continue;
      const tag = String(node.tagName || '').toLowerCase();
      if (!['input', 'textarea', 'select', 'button'].includes(tag)) continue;
      const type = clean(node.type || node.getAttribute?.('type') || (tag === 'button' ? 'submit' : 'text'), 20).toLowerCase();
      const hidden = type === 'hidden';
      fields.push({ id, tag, type, name: clean(node.name || node.id || node.getAttribute?.('aria-label'), 120), hidden, hasValue: !!clean(node.value, 1) });
      if (fields.length >= 200) break;
    }
    const validation = [...win.document.querySelectorAll('[role="alert"],.error,.validation-message')].map((n) => clean(n.textContent, 200)).filter(Boolean).slice(0, 20);
    return {
      id: clean(args.id, 40), action: redact(form.action || win.location.href, args.sessionPattern, win),
      method: clean(form.method || 'get', 10).toUpperCase(), fields, hidden: fields.filter((f) => f.hidden).map((f) => f.name),
      validation,
    };
  }

  function verify(args = {}, win = window) {
    win0 = win;
    const text = clean(win.document.body?.innerText || '', 5000).toLowerCase();
    const url = redact(win.location.href, args.sessionPattern, win);
    const checks = [];
    if (args.text) checks.push(['text', text.includes(clean(args.text, 200).toLowerCase())]);
    if (args.absentText) checks.push(['absentText', !text.includes(clean(args.absentText, 200).toLowerCase())]);
    if (args.url) {
      const glob = new RegExp('^' + clean(args.url, 200).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
      checks.push(['url', glob.test(url) || glob.test(win.location.href)]);
    }
    if (args.el) checks.push(['el', !!refElement(win, args.el)?.isConnected]);
    return { ok: checks.length > 0 && checks.every(([, v]) => v), matched: checks.filter(([, v]) => v).map(([k]) => k), checks: Object.fromEntries(checks), url };
  }

  const api = { selectPage, sessionProbe, inventory, tableRead, formInspect, verify, redact };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.robberKitPage = api;
})(typeof self !== 'undefined' ? self : globalThis);
