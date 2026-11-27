// Compact page snapshot. Injected into the page with chrome.scripting.executeScript({ func: snapshotPage }), so it must be
// self-contained (no outer helpers). It runs in the extension's isolated world: page scripts cannot see __robberRefs.
// Unit-tested under happy-dom (extension/test/snapshot.test.js): `win` and `ext` are parameters for that.
// Never returns values of password/card/OTP/hidden/file fields, secret URL parameters, cookies or storage.
// Any failure comes back as {error} (executeScript would otherwise report an empty result).
function snapshotPage(opts = {}, win = window, ext = typeof chrome !== 'undefined' ? chrome : undefined) {
  try { return snap(); } catch (e) { return { error: String((e && e.message) || e) }; }

  function snap() {
    const TEXT_MAX = 2000, MAX_ELEMENTS = 300, MAX_LINKS = 100, NAME_MAX = 80, VALUE_MAX = 200, URL_MAX = 500;
    const full = !!opts.full; // keep bounded independent pools so link-heavy pages cannot starve controls

    // Native accessors from the prototypes: a page can shadow own properties of <form> and document (named-property
    // clobbering, e.g. <input name="action"> turns the form's action property into that input) and that also works in the isolated world.
    const nat = (proto, name) => {
      for (let p = proto; p; p = Object.getPrototypeOf(p)) {
        const d = Object.getOwnPropertyDescriptor(p, name);
        if (d) return d.get ? (o) => d.get.call(o) : (o, ...a) => d.value.apply(o, a);
      }
      throw new Error(`no native ${name}`);
    };
    const E = win.Element.prototype, N = win.Node.prototype, D = win.Document.prototype, DF = win.DocumentFragment.prototype, F = win.HTMLFormElement.prototype;
    const nodeType = nat(N, 'nodeType'), parentNode = nat(N, 'parentNode'), firstChild = nat(N, 'firstChild'), nextSibling = nat(N, 'nextSibling'), textData = nat(win.CharacterData.prototype, 'data'), ownerDocument = nat(N, 'ownerDocument'), rootOf = nat(N, 'getRootNode'), textOf = nat(E, 'textContent'), contains = nat(N, 'contains');
    const closest = nat(E, 'closest'), tagName = nat(E, 'tagName'), localName = nat(E, 'localName'), attr = nat(E, 'getAttribute'), hasAttr = nat(E, 'hasAttribute'), shadow = nat(E, 'shadowRoot'), matches = nat(E, 'matches');
    const tag = (el) => tagName(el).toUpperCase(); // XHTML documents report lowercase
    const by = (fe, fd, ff) => (n, ...a) => { const t = nodeType(n); return (t === 1 ? fe : t === 9 ? fd : ff)(n, ...a); };
    const kids = by(nat(E, 'children'), nat(D, 'children'), nat(DF, 'children'));
    const qsa = by(nat(E, 'querySelectorAll'), nat(D, 'querySelectorAll'), nat(DF, 'querySelectorAll'));
    const byId = by(() => null, nat(D, 'getElementById'), nat(DF, 'getElementById'));
    const fAction = nat(F, 'action'), fMethod = nat(F, 'method'), fElements = nat(F, 'elements');
    let checkVisibility = null;
    try { checkVisibility = nat(E, 'checkVisibility'); } catch { /* older engine: everything counts as visible */ }
    const doc = win.document, docEl = nat(D, 'documentElement'), docUrl = nat(D, 'URL'), docTitle = nat(D, 'title'), body = nat(D, 'body');

    // C0/C1 controls and bidi overrides would reach a terminal (escape sequences, spoofed text): stripped from every string.
    const CTRL = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;
    const clean = (s, n) => { const t = String(s ?? '').replace(CTRL, ' ').replace(/\s+/g, ' ').trim(); return n && t.length > n ? t.slice(0, n - 1) + '…' : t; };
    const strip = (s) => String(s).replace(CTRL, '');
    const esc = (s) => (typeof win.CSS?.escape === 'function' ? win.CSS.escape(s) : String(s).replace(/[^\w-]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `));
    const count = (root, sel) => qsa(root, sel).length;

    // Secret-looking query/fragment values (OAuth code/token, session, signatures, JWTs) and userinfo passwords are masked.
    const SECRET_KEY = /token|code|state|session|sid|sig|key|auth|pass|pwd|otp|jwt|secret|ticket|nonce|saml/i;
    const JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
    const maskParams = (sp) => { let hit = false; for (const [k, v] of [...sp]) if (SECRET_KEY.test(k) || JWT.test(v)) { sp.set(k, '***'); hit = true; } return hit; };
    function redactUrl(u) {
      let x;
      try { x = new URL(String(u)); } catch { return '[invalid URL]'; }
      if (x.password) x.password = '***';
      const sp = new URLSearchParams(x.search);
      if (maskParams(sp)) x.search = sp.toString();
      const h = x.hash.slice(1);
      if (JWT.test(h)) x.hash = '***';
      else if (h.includes('=')) { const hp = new URLSearchParams(h); if (maskParams(hp)) x.hash = hp.toString(); }
      return clean(x.href, URL_MAX);
    }

    const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD']);
    const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch', 'textbox', 'searchbox', 'combobox', 'option', 'slider', 'spinbutton', 'listbox', 'treeitem']);
    const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider']);
    const INPUT_ROLE = { checkbox: 'checkbox', radio: 'radio', submit: 'button', reset: 'button', button: 'button', image: 'button', search: 'searchbox', number: 'spinbutton', range: 'slider' };
    const CONTROLS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA']);
    const isSvgLink = (el) => tagName(el) === 'a' && (hasAttr(el, 'href') || hasAttr(el, 'xlink:href'));

    function roleOf(el) {
      const r = (attr(el, 'role') || '').trim().split(/\s+/)[0];
      if (ROLES.has(r)) return r;
      const t = tag(el);
      if (t === 'A') return hasAttr(el, 'href') || hasAttr(el, 'xlink:href') ? 'link' : null;
      if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
      if (t === 'INPUT') { const ty = (el.type || 'text').toLowerCase(); return ty === 'hidden' ? null : INPUT_ROLE[ty] || 'textbox'; }
      if (t === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      if (t === 'TEXTAREA') return 'textbox';
      const ce = attr(el, 'contenteditable')?.toLowerCase(); // the editing host only, not every node inside it
      if (ce === '' || ce === 'true' || ce === 'plaintext-only') return 'textbox';
      return null;
    }
    const visible = (el) => {
      if (hasAttr(el, 'hidden')) return false;
      try { return !checkVisibility || checkVisibility(el, { visibilityProperty: true }); } catch { return true; } // e.g. an engine that recurses per ancestor
    };
    function nameOf(el, role) {
      const root = rootOf(el);
      const ids = (attr(el, 'aria-labelledby') || '').split(/\s+/).filter(Boolean);
      if (ids.length) { const t = clean(ids.map((id) => { const n = byId(root, id) || byId(doc, id); return n ? safeText(n) : ''; }).join(' '), 200); if (t) return t; }
      const a = clean(attr(el, 'aria-label'), 200); if (a) return a;
      if (el.labels?.length) { const t = clean([...el.labels].map((l) => (contains(l, el) ? safeText(l, false, el) : safeText(l))).join(' '), 200); if (t) return t; }
      if (tag(el) === 'INPUT' && ['submit', 'reset', 'button'].includes(el.type)) return secret(el) ? '' : clean(el.value || (el.type === 'reset' ? 'Reset' : el.type === 'submit' ? 'Submit' : ''), 200);
      const img = qsa(el, 'img[alt]')[0];
      const alt = clean(attr(el, 'alt') || (img ? attr(img, 'alt') : ''), 200);
      if (tag(el) === 'INPUT' && alt) return alt;
      if (!FIELD_ROLES.has(role)) { const t = clean(safeText(el), 200); if (t || alt) return t || alt; }
      return clean(attr(el, 'title') || attr(el, 'placeholder'), 200);
    }
    const SECRET_AC = /^(cc-|one-time-code$|current-password$|new-password$)/;
    const SECRET_WORDS = new Set(['otp', 'pin', 'ssn', 'csc', 'cvv', 'cvv2', 'cvc', 'cvc2', 'cvn', 'pwd', 'pass', 'passwd', 'password', 'passcode', 'secret', 'token', 'ccnum', 'key', 'csrf', 'xsrf', 'session', 'sid', 'auth', 'authorization', 'card', 'pan']);
    const SECRET_KEYS = new Set('password passwd pwd pass secret token accesstoken refreshtoken idtoken apikey key csrf xsrf authenticitytoken session sessionid sid auth authorization card creditcard cardnumber ccnumber cc pan cvv cvc cvv2 ssn otp pin'.split(' '));
    function secret(el) {
      if ((el.type || '').toLowerCase() === 'password') return true;
      if ((attr(el, 'autocomplete') || '').toLowerCase().split(/\s+/).some((t) => SECRET_AC.test(t))) return true;
      const s = `${attr(el, 'name') || ''} ${attr(el, 'id') || ''}`;
      return [attr(el, 'name'), attr(el, 'id')].some((key) => key && SECRET_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''))) || s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).some((w) => SECRET_WORDS.has(w)) || /passw|pwd|secret|token|security.?code|card.?num|ccnum|api[_ -]?key|credit[_ -]?card/i.test(s);
    }
    function sensitiveTextRoot(el) {
      const ce = (attr(el, 'contenteditable') || '').toLowerCase();
      return (CONTROLS.has(tag(el)) || FIELD_ROLES.has(roleOf(el)) || (hasAttr(el, 'contenteditable') && (ce === '' || ce === 'true' || ce === 'plaintext-only'))) && secret(el);
    }
    // Extract text without sensitive form controls. This also protects labels and aria-labelledby
    // references, which can contain a textarea's default value as a descendant text node.
    function safeText(root, visibleOnly = false, exclude = null) {
      const chunks = [], stack = [root];
      let removed = false;
      for (let p = root; p && nodeType(p) === 1; p = parentNode(p)) if (sensitiveTextRoot(p)) return '';
      while (stack.length) {
        const n = stack.pop();
        if (n === null) { chunks.push(' '); continue; }
        if (n === exclude) { removed = true; continue; }
        const type = nodeType(n);
        if (type === 3) {
          let value = textData(n) || '';
          if (!value) continue;
          if (visibleOnly) {
            const style = win.getComputedStyle(parentNode(n));
            if (style.visibility === 'hidden' || style.visibility === 'collapse') continue;
            if (style.textTransform === 'uppercase') value = value.toUpperCase();
            else if (style.textTransform === 'lowercase') value = value.toLowerCase();
            else if (style.textTransform === 'capitalize') {
              // Inline markup does not introduce a word boundary: "hel<span>lo</span>" is one word.
              const prev = chunks.length ? chunks[chunks.length - 1].slice(-1) : '';
              value = (prev + value).replace(/(^|[^\p{L}\p{N}_])(\p{L})/gu, (_, boundary, letter) => boundary + letter.toUpperCase()).slice(prev.length);
            }
          }
          chunks.push(value);
          continue;
        }
        if (type !== 1) continue;
        const t = tag(n);
        if (sensitiveTextRoot(n)) { removed = true; chunks.push(' '); continue; }
        if (visibleOnly) {
          if (SKIP.has(t) || hasAttr(n, 'hidden')) continue;
          const style = win.getComputedStyle(n);
          if (style.display === 'none') continue;
          if (t === 'BR' || /^(block|list-item|table|table-row|table-cell|flex|grid|flow-root)$/.test(style.display) || (!style.display && (t === 'TD' || t === 'TH'))) { chunks.push(' '); stack.push(null); }
        }
        const children = [];
        for (let child = firstChild(n); child; child = nextSibling(child)) children.push(child);
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      }
      return removed || visibleOnly ? chunks.join('') : textOf(root);
    }
    function valueOf(el, role) {
      if (role === 'checkbox' || role === 'radio' || role === 'switch') return undefined;
      let v;
      const t = tag(el);
      if (t === 'SELECT') v = [...el.selectedOptions].map((o) => clean(textOf(o))).join(', ');
      else if (t === 'INPUT' || t === 'TEXTAREA') { if (['submit', 'reset', 'button', 'image', 'file'].includes(el.type)) return undefined; v = el.value; }
      else return undefined;
      return secret(el) ? (v ? '***' : '') : clean(v, VALUE_MAX);
    }
    // CSS path inside the element's own root (document or shadow root); stops at an ancestor with a unique id.
    function cssPath(el) {
      const root = rootOf(el), parts = [];
      for (let e = el; e && nodeType(e) === 1;) {
        const ln = localName(e), p = parentNode(e), id = attr(e, 'id');
        if (id && e !== el && count(root, `#${esc(id)}`) === 1) { parts.unshift(`#${esc(id)}`); break; }
        if (ln === 'body' || ln === 'html') { parts.unshift(ln); break; }
        const same = p ? [...kids(p)].filter((c) => localName(c) === ln) : [];
        parts.unshift(same.length > 1 ? `${ln}:nth-of-type(${same.indexOf(e) + 1})` : ln);
        e = p; // a shadow root (nodeType 11) ends the loop: the path is relative to it
      }
      return parts.join(' > ');
    }
    const join = (scope, p) => (scope ? scope + ' >> ' : '') + p;
    // Best first: role+name (unique in this snapshot, untruncated) -> data-testid -> id -> CSS path (always last).
    // `scope` = path of the shadow host / iframe chain; the role form needs none (a resolver searches all roots).
    function locatorsOf(el, role, name, scope) {
      const root = rootOf(el), out = [];
      if (!skippedEls && (role !== 'link' || !skippedLinks) && role && name && name.length <= NAME_MAX && roleNames.get(`${role}|${name}`) === 1) out.push(`role=${role}[name=${JSON.stringify(name)}]`);
      const tid = attr(el, 'data-testid');
      if (tid && count(root, `[data-testid="${esc(tid)}"]`) === 1) out.push(join(scope, `[data-testid="${esc(tid)}"]`));
      const id = attr(el, 'id');
      if (id && count(root, `#${esc(id)}`) === 1) out.push(join(scope, `#${esc(id)}`));
      out.push(join(scope, cssPath(el)));
      return out.map(strip);
    }

    function linkHref(el, role) {
      if (role !== 'link') return null;
      let href = null;
      if (typeof el.href === 'string' && /^(https?|mailto|tel):/i.test(el.href)) href = el.href;
      else if (isSvgLink(el)) { try { href = new URL(attr(el, 'href') || attr(el, 'xlink:href'), ownerDocument(el).baseURI).href; } catch { /* bad url */ } }
      return href && /^(https?|mailto|tel):/i.test(href) ? href : null;
    }

    // ---- walk: document order, into open shadow roots and same-origin iframes; explicit stack (no recursion limit) ----
    const found = [], unsupported = [], hiddenByForm = new Map(), forms = [], roleNames = new Map(), secretTextControls = [], collectedHrefs = new Set();
    let skippedEls = 0, skippedLinks = 0, collectedEls = 0, collectedLinks = 0, main = null;
    function visit(el, scope) {
      const t = tag(el);
      if (!scope && !main && (t === 'MAIN' || attr(el, 'role') === 'main')) main = el;
      if (!scope && sensitiveTextRoot(el)) secretTextControls.push(el);
      if (t === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') {
        const n = attr(el, 'name');
        if (el.form && n) hiddenByForm.set(el.form, [...(hiddenByForm.get(el.form) || []), clean(n, NAME_MAX)]);
        return;
      }
      if (t === 'FORM') forms.push(el);
      const role = roleOf(el);
      if (!role) return;
      const href = linkHref(el, role), isLink = !!href;
      if (isLink && collectedHrefs.has(href)) {
        if (visible(el)) {
          const name = nameOf(el, role), key = `${role}|${name}`;
          roleNames.set(key, (roleNames.get(key) || 0) + 1);
        }
        return;
      }
      if (!full && (isLink ? collectedLinks >= MAX_LINKS * 2 : collectedEls >= MAX_ELEMENTS * 2)) { if (isLink) skippedLinks++; else skippedEls++; return; }
      if (!visible(el)) return;
      const name = nameOf(el, role);
      found.push({ el, role, name, scope, href });
      if (isLink) collectedHrefs.add(href);
      if (isLink) collectedLinks++; else collectedEls++;
      roleNames.set(`${role}|${name}`, (roleNames.get(`${role}|${name}`) || 0) + 1);
    }
    const stack = [[docEl(doc), '']];
    while (stack.length) {
      const [el, scope] = stack.pop(), t = tag(el), next = [];
      if (SKIP.has(t)) continue;
      visit(el, scope);
      let light = true;
      if (t === 'IFRAME' || t === 'FRAME') {
        light = false;
        let d = null;
        try { d = el.contentDocument; } catch { /* cross-origin */ }
        const de = d && docEl(d);
        if (de) next.push([de, join(scope, cssPath(el))]);
        else unsupported.push({ kind: 'cross-origin iframe', src: redactUrl(el.src || attr(el, 'src') || '') });
      } else if (t === 'CANVAS') unsupported.push({ kind: 'canvas', size: `${el.width}x${el.height}` });
      const sr = shadow(el);
      if (sr) for (const c of kids(sr)) next.push([c, join(scope, cssPath(el))]);
      else if (ext?.dom?.openOrClosedShadowRoot) { try { if (ext.dom.openOrClosedShadowRoot(el)) unsupported.push({ kind: 'closed shadow root', locator: strip(join(scope, cssPath(el))) }); } catch { /* not an element it accepts */ } }
      if (light) for (const c of kids(el)) next.push([c, scope]);
      for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
    }

    // ---- ids e1.. in document order; plain links go to `links` (deduped by href) ----
    const preserveIds = !!opts.preserveIds;
    const prevIdOf = preserveIds && win.__robberRefs ? new Map([...win.__robberRefs].map(([id, el]) => [el, id])) : null;
    const usedIds = new Set();
    let n = preserveIds ? (win.__robberNextId || 0) : 0;
    if (prevIdOf) for (const id of prevIdOf.values()) { const m = /^e(\d+)$/.exec(id); if (m) n = Math.max(n, Number(m[1])); }
    const allocId = (el) => {
      const prev = prevIdOf?.get(el);
      if (prev && !usedIds.has(prev)) { usedIds.add(prev); return prev; }
      let id;
      do { id = `e${++n}`; } while (usedIds.has(id));
      usedIds.add(id);
      return id;
    };
    const refs = new Map(), elements = [], links = [], seenHref = new Set();
    let linksTotal = 0, elementsTotal = 0;
    for (const f of found) {
      const { el, role, name, href } = f, t = tag(el);
      if (href) {
        if (seenHref.has(href)) continue;
        seenHref.add(href);
        if (++linksTotal > MAX_LINKS && !full) continue;
        const id = allocId(el);
        refs.set(id, el);
        links.push({ id, text: clean(name, NAME_MAX), href: redactUrl(href), locators: locatorsOf(el, role, name, f.scope) });
        continue;
      }
      if (++elementsTotal > MAX_ELEMENTS && !full) continue;
      const id = allocId(el);
      refs.set(id, el);
      const e = { id, role, name: clean(name, NAME_MAX) };
      const type = t === 'INPUT' ? (el.type || 'text').toLowerCase() : t === 'BUTTON' ? (attr(el, 'type') || 'submit').toLowerCase() : undefined;
      if (type && type !== 'text') e.type = clean(type, 20);
      const v = valueOf(el, role);
      if (v !== undefined) e.value = v;
      if (t === 'INPUT' && type === 'file') e.files = el.files ? el.files.length : 0; // presence only: no file names
      if (role === 'checkbox' || role === 'radio' || role === 'switch') e.checked = typeof el.checked === 'boolean' ? el.checked : attr(el, 'aria-checked') === 'true';
      if (matches(el, ':disabled') || (CONTROLS.has(t) && closest(el, 'fieldset[disabled]')) || attr(el, 'aria-disabled') === 'true') e.disabled = true; // ponytail: ignores the first-<legend> exception
      e.locators = locatorsOf(el, role, name, f.scope);
      elements.push(e);
    }
    win.__robberRefs = refs; // id -> node for the latest snapshot (actions, ticket 04)
    win.__robberNextId = n;
    win.__robberSnapGen = (win.__robberSnapGen || 0) + 1;
    win.__robberForms = new Map(forms.map((f, i) => [`f${i + 1}`, f]));

    const idOf = new Map([...refs].map(([id, el]) => [el, id]));
    const formsOut = forms.map((f, i) => {
      const out = { id: `f${i + 1}`, action: redactUrl(fAction(f) || docUrl(doc)), method: clean(fMethod(f) || 'get', 10).toLowerCase(), fields: [...fElements(f)].map((el) => idOf.get(el)).filter(Boolean) };
      if (hiddenByForm.has(f)) out.hidden = hiddenByForm.get(f);
      return out;
    });

    main ||= body(doc);
    // Do not rely on string replacement: CSS can transform rendered sensitive text.
    const hasSecretText = main && secretTextControls.some((el) => contains(main, el));
    const text = clean(main ? (hasSecretText ? safeText(main, true) : main.innerText ?? textOf(main)) : '');
    const snap = { title: clean(docTitle(doc), 300), url: redactUrl(docUrl(doc)), text: full ? text : text.slice(0, TEXT_MAX), textLength: text.length, snapGen: win.__robberSnapGen };
    if (!full && text.length > TEXT_MAX) snap.truncated = true;
    Object.assign(snap, { elements, links, forms: formsOut, unsupported });
    const omEls = Math.max(0, elementsTotal - MAX_ELEMENTS) + skippedEls, omLinks = Math.max(0, linksTotal - MAX_LINKS) + skippedLinks;
    if (!full && (omEls || omLinks)) snap.omitted = { elements: omEls, links: omLinks }; // skipped candidates are counted before visibility/dedup: an upper bound
    return snap;
  }
}

if (typeof module !== 'undefined') module.exports = { snapshotPage };
