// Compact page snapshot. Injected into the page with chrome.scripting.executeScript({ func: snapshotPage }), so it must be
// self-contained (no outer helpers). It runs in the extension's isolated world: page scripts cannot see __robberRefs.
// Unit-tested under happy-dom (extension/test/snapshot.test.js): `win` and `ext` are parameters for that.
// Never returns values of password/card/hidden fields, cookies or storage.
function snapshotPage(opts = {}, win = window, ext = typeof chrome !== 'undefined' ? chrome : undefined) {
  const TEXT_MAX = 2000, MAX_ELEMENTS = 300, MAX_LINKS = 100, NAME_MAX = 80, VALUE_MAX = 200;
  const full = !!opts.full;
  const doc = win.document;
  const clean = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return n && t.length > n ? t.slice(0, n - 1) + '…' : t; };
  const esc = (s) => (win.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/["\\#.:\[\]()>+~*^$|=\s]/g, '\\$&'));
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD']);
  const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch', 'textbox', 'searchbox', 'combobox', 'option', 'slider', 'spinbutton', 'listbox', 'treeitem']);
  const INPUT_ROLE = { checkbox: 'checkbox', radio: 'radio', submit: 'button', reset: 'button', button: 'button', image: 'button', search: 'searchbox', number: 'spinbutton', range: 'slider' };

  function roleOf(el) {
    const r = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (ROLES.has(r)) return r;
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'INPUT') { const t = (el.type || 'text').toLowerCase(); return t === 'hidden' ? null : INPUT_ROLE[t] || 'textbox'; }
    if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') return 'textbox';
    return null;
  }
  const visible = (el) => !el.hidden && (el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : true);
  function nameOf(el, role) {
    const root = el.getRootNode();
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    if (ids.length) { const t = clean(ids.map((id) => root.getElementById?.(id)?.textContent ?? doc.getElementById(id)?.textContent ?? '').join(' ')); if (t) return t; }
    const a = clean(el.getAttribute('aria-label')); if (a) return a;
    if (el.labels?.length) { const t = clean([...el.labels].map((l) => (l.contains(el) ? l.textContent.replace(el.textContent, '') : l.textContent)).join(' ')); if (t) return t; }
    if (el.tagName === 'INPUT' && ['submit', 'reset', 'button'].includes(el.type)) return clean(el.value || (el.type === 'reset' ? 'Reset' : el.type === 'submit' ? 'Submit' : ''));
    const alt = clean(el.getAttribute('alt') || el.querySelector?.('img[alt]')?.getAttribute('alt'));
    if (el.tagName === 'INPUT' && alt) return alt;
    if (!['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider'].includes(role)) { const t = clean(el.textContent); if (t || alt) return t || alt; }
    return clean(el.getAttribute('title') || el.getAttribute('placeholder'));
  }
  const secret = (el) => el.type === 'password' || /^(cc-|one-time-code)/.test(el.getAttribute('autocomplete') || '') || /passw|cvv|cvc|card.?num|secret/i.test(`${el.name} ${el.id}`);
  function valueOf(el, role) {
    if (role === 'checkbox' || role === 'radio' || role === 'switch') return undefined;
    let v;
    if (el.tagName === 'SELECT') v = [...el.selectedOptions].map((o) => clean(o.textContent)).join(', ');
    else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') { if (['submit', 'reset', 'button', 'image'].includes(el.type)) return undefined; v = el.value; }
    else return undefined;
    return secret(el) ? (v ? '***' : '') : clean(v, VALUE_MAX);
  }
  // CSS path inside the element's own root (document or shadow root); stops at an ancestor with a unique id.
  function cssPath(el) {
    const root = el.getRootNode(), parts = [];
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      if (e.id && e !== el && root.querySelectorAll(`#${esc(e.id)}`).length === 1) { parts.unshift(`#${esc(e.id)}`); break; }
      const tag = e.tagName.toLowerCase();
      if (tag === 'body' || tag === 'html') { parts.unshift(tag); break; }
      const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e.tagName) : [];
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(e) + 1})` : tag);
    }
    return parts.join(' > ');
  }
  // `scope` = locator prefix of the shadow host / iframe chain, joined with " >> ".
  function locatorOf(el, role, name, scope) {
    const pre = scope ? scope + ' >> ' : '', root = el.getRootNode();
    if (role && name && roleNames.get(`${role}|${name}`) === 1) return `role=${role}[name=${JSON.stringify(name)}]`;
    const tid = el.getAttribute('data-testid');
    if (tid && root.querySelectorAll(`[data-testid="${esc(tid)}"]`).length === 1) return `${pre}[data-testid="${esc(tid)}"]`;
    if (el.id && root.querySelectorAll(`#${esc(el.id)}`).length === 1) return `${pre}#${esc(el.id)}`;
    return pre + cssPath(el);
  }

  // ---- walk: document order, into open shadow roots and same-origin iframes ----
  const found = [], unsupported = [], hiddenByForm = new Map(), forms = [];
  const roleNames = new Map();
  function walk(parent, scope) {
    for (const el of parent.children) {
      if (SKIP.has(el.tagName)) continue;
      visit(el, scope);
      if (el.tagName.toLowerCase() === 'svg') continue; // icons: the svg itself may be a control, its shapes never are
      const sr = el.shadowRoot || null;
      if (sr) walk(sr, (scope ? scope + ' >> ' : '') + cssPath(el));
      else if (ext?.dom?.openOrClosedShadowRoot) { try { if (ext.dom.openOrClosedShadowRoot(el)) unsupported.push({ kind: 'closed shadow root', locator: (scope ? scope + ' >> ' : '') + cssPath(el) }); } catch { /* not an element it accepts */ } }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let d = null;
        try { d = el.contentDocument; } catch { /* cross-origin */ }
        if (d?.documentElement) walk(d.documentElement, (scope ? scope + ' >> ' : '') + cssPath(el));
        else unsupported.push({ kind: 'cross-origin iframe', src: el.src || el.getAttribute('src') || '' });
        continue;
      }
      if (el.tagName === 'CANVAS') unsupported.push({ kind: 'canvas', size: `${el.width}x${el.height}` });
      walk(el, scope);
    }
  }
  function visit(el, scope) {
    if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') {
      if (el.form && el.name) hiddenByForm.set(el.form, [...(hiddenByForm.get(el.form) || []), el.name]);
      return;
    }
    if (el.tagName === 'FORM') forms.push(el);
    const role = roleOf(el);
    if (!role || !visible(el)) return;
    const name = nameOf(el, role);
    found.push({ el, role, name, scope });
    roleNames.set(`${role}|${name}`, (roleNames.get(`${role}|${name}`) || 0) + 1);
  }
  walk(doc.documentElement, '');

  // ---- assign ids e1.. in document order; plain links go to `links` (deduped by href) ----
  const refs = new Map(), elements = [], links = [], seenHref = new Set();
  let n = 0, linksTotal = 0, elementsTotal = 0;
  for (const f of found) {
    const { el, role, name } = f;
    const href = el.tagName === 'A' && role === 'link' && /^(https?|mailto|tel):/i.test(el.href || '') ? el.href : null;
    if (href) {
      if (seenHref.has(href)) continue;
      seenHref.add(href);
      if (++linksTotal > MAX_LINKS && !full) continue;
      const id = `e${++n}`;
      refs.set(id, el);
      links.push({ id, text: clean(name, NAME_MAX), href });
      continue;
    }
    if (++elementsTotal > MAX_ELEMENTS && !full) continue;
    const id = `e${++n}`;
    refs.set(id, el);
    const e = { id, role, name: clean(name, NAME_MAX) };
    const type = el.tagName === 'INPUT' ? (el.type || 'text').toLowerCase() : el.tagName === 'BUTTON' ? (el.getAttribute('type') || 'submit').toLowerCase() : undefined;
    if (type && type !== 'text') e.type = type;
    const v = valueOf(el, role);
    if (v !== undefined) e.value = v;
    if (role === 'checkbox' || role === 'radio' || role === 'switch') e.checked = el.checked ?? el.getAttribute('aria-checked') === 'true';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') e.disabled = true;
    e.locator = locatorOf(el, role, name, f.scope);
    elements.push(e);
  }
  win.__robberRefs = refs; // id -> node for the latest snapshot (actions, ticket 04)

  const idOf = new Map([...refs].map(([id, el]) => [el, id]));
  const formsOut = forms.map((f, i) => {
    const out = { id: `f${i + 1}`, action: f.action || doc.URL, method: (f.getAttribute('method') || 'get').toLowerCase(), fields: [...f.elements].map((el) => idOf.get(el)).filter(Boolean) };
    if (hiddenByForm.has(f)) out.hidden = hiddenByForm.get(f);
    return out;
  });

  const main = doc.querySelector('main, [role="main"]') || doc.body;
  const text = clean(main ? main.innerText ?? main.textContent : '');
  const snap = { title: clean(doc.title), url: doc.URL, text: full ? text : text.slice(0, TEXT_MAX), textLength: text.length };
  if (!full && text.length > TEXT_MAX) snap.truncated = true;
  Object.assign(snap, { elements, links, forms: formsOut, unsupported });
  if (!full && (elementsTotal > MAX_ELEMENTS || linksTotal > MAX_LINKS)) snap.omitted = { elements: Math.max(0, elementsTotal - MAX_ELEMENTS), links: Math.max(0, linksTotal - MAX_LINKS) };
  return snap;
}

if (typeof module !== 'undefined') module.exports = { snapshotPage };
