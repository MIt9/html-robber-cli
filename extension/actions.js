// Self-contained action & diff helpers. actPage and afterActPage are injected via executeScript,
// so neither may reference module-level bindings outside its own body.
function actPage(opts = {}, win = window) {
  try {
    if (opts.expectedGen != null && win.__robberSnapGen !== opts.expectedGen) {
      return { error: 'Page snapshot changed since inspect.', code: 'STALE_REF' };
    }
    const refs = win.__robberRefs;
    const forms = win.__robberForms;
    const doc = win.document;
    const tag = (n) => (n.tagName || '').toUpperCase();
    const isDisabled = (n) => Boolean(n.disabled || n.closest?.('fieldset[disabled]') || n.getAttribute?.('aria-disabled') === 'true');
    const perfBefore = win.performance?.getEntriesByType ? win.performance.getEntriesByType('resource').length : 0;
    const urlBefore = win.location?.href ?? '';

    const fillOne = (target, tid, rawVal) => {
      const t = tag(target);
      const ty = t === 'INPUT' ? (target.type || 'text').toLowerCase() : '';
      if (isDisabled(target)) return { error: `Element ${tid} is disabled.`, code: 'CANNOT_ACT' };
      if (t === 'INPUT' && (ty === 'checkbox' || ty === 'radio')) {
        let want;
        if (typeof rawVal === 'boolean') want = rawVal;
        else {
          const low = String(rawVal ?? '').trim().toLowerCase();
          if (['true', '1', 'yes', 'on', 'checked'].includes(low)) want = true;
          else if (['false', '0', 'no', 'off', 'unchecked', ''].includes(low)) want = false;
          else return { error: `Invalid boolean value for ${ty} ${tid}.`, code: 'CANNOT_ACT' };
        }
        if (ty === 'radio') {
          if (!want) return { error: `Cannot uncheck radio button ${tid}.`, code: 'CANNOT_ACT' };
          if (!target.checked) target.click();
        } else if (Boolean(target.checked) !== want) {
          target.click();
        }
        return { ok: true };
      }
      const text = String(rawVal ?? '');
      if (target.readOnly) return { error: `Element ${tid} is read-only.`, code: 'CANNOT_ACT' };
      const ce = target.getAttribute?.('contenteditable')?.toLowerCase();
      const isCe = ce === '' || ce === 'true' || ce === 'plaintext-only';
      const nonFillInput = new Set(['hidden', 'file', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio']);
      const strictTypedInput = new Set(['number', 'date', 'datetime-local', 'month', 'week', 'time', 'color', 'range']);

      if (t === 'INPUT') {
        if (nonFillInput.has(ty)) return { error: `Cannot fill input of type ${ty}.`, code: 'CANNOT_ACT' };
        target.focus?.();
        const set = Object.getOwnPropertyDescriptor(win.HTMLInputElement?.prototype || {}, 'value')?.set;
        if (set) set.call(target, text); else target.value = text;
        if (strictTypedInput.has(ty) && text !== '' && target.value === '') {
          return { error: `Value rejected by ${ty} input ${tid}.`, code: 'CANNOT_ACT' };
        }
      } else if (t === 'TEXTAREA') {
        target.focus?.();
        const set = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement?.prototype || {}, 'value')?.set;
        if (set) set.call(target, text); else target.value = text;
      } else if (t === 'SELECT') {
        target.focus?.();
        const opt = [...target.options].find((o) => o.value === text || o.textContent?.trim() === text);
        if (!opt) return { error: `No matching option in ${tid}.`, code: 'CANNOT_ACT' };
        target.value = opt.value;
      } else if (isCe) {
        target.focus?.();
        let inserted = false;
        try {
          if (typeof doc.execCommand === 'function') {
            doc.execCommand('selectAll', false);
            inserted = !!doc.execCommand('insertText', false, text);
          }
        } catch { inserted = false; }
        if (!inserted) target.textContent = text;
      } else {
        return { error: `Element ${tid} (${t.toLowerCase()}) cannot be filled.`, code: 'CANNOT_ACT' };
      }
      const EventCtor = win.Event || Event;
      target.dispatchEvent(new EventCtor('input', { bubbles: true }));
      target.dispatchEvent(new EventCtor('change', { bubbles: true }));
      return { ok: true };
    };

    if (opts.action === 'fillForm') {
      if (!refs || typeof refs.get !== 'function') return { error: 'No active snapshot for this page.', code: 'STALE_REF' };
      const items = Array.isArray(opts.items) ? opts.items : [];
      const resolved = [];
      for (const item of items) {
        const fid = String(item?.id ?? '');
        const node = refs.get(fid);
        if (!node || !node.isConnected) return { error: node ? `Element ${fid} is no longer on the page.` : `Element ${fid} is not in the latest snapshot.`, code: 'STALE_REF' };
        resolved.push([node, fid, item.value]);
      }
      for (const [node, fid, val] of resolved) {
        const res = fillOne(node, fid, val);
        if (res.error) return res;
      }
      return { ok: true, perfBefore, urlBefore };
    }

    const id = String(opts.id ?? '');
    const isFormId = /^f\d+$/.test(id);
    let el = null;
    if (opts.action === 'submit' && isFormId) {
      if (!forms || typeof forms.get !== 'function') return { error: 'No active snapshot for this page.', code: 'STALE_REF' };
      el = forms.get(id);
      if (!el || !el.isConnected) return { error: el ? `Form ${id} is no longer on the page.` : `Form ${id} is not in the latest snapshot.`, code: 'STALE_REF' };
    } else {
      if (!refs || typeof refs.get !== 'function') return { error: 'No active snapshot for this page.', code: 'STALE_REF' };
      el = refs.get(id);
      if (!el || !el.isConnected) return { error: el ? `Element ${id} is no longer on the page.` : `Element ${id} is not in the latest snapshot.`, code: 'STALE_REF' };
    }

    if (opts.action === 'upload') {
      const files = Array.isArray(opts.files) ? opts.files : [];
      if (tag(el) !== 'INPUT' || (el.type || '').toLowerCase() !== 'file') {
        return { error: `Element ${id} is not a file input.`, code: 'CANNOT_ACT' };
      }
      if (isDisabled(el)) return { error: `Element ${id} is disabled.`, code: 'CANNOT_ACT' };
      if (files.length > 1 && !el.multiple) {
        return { error: `Element ${id} does not accept multiple files.`, code: 'CANNOT_ACT' };
      }
      const DTCtor = win.DataTransfer || DataTransfer;
      const FileCtor = win.File || File;
      const dt = new DTCtor();
      for (const f of files) {
        const bin = atob(String(f.b64 || ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new FileCtor([bytes], String(f.name || 'file'), { type: String(f.type || 'application/octet-stream') }));
      }
      el.files = dt.files;
      const EventCtor = win.Event || Event;
      el.dispatchEvent(new EventCtor('input', { bubbles: true }));
      el.dispatchEvent(new EventCtor('change', { bubbles: true }));
      return { ok: true, perfBefore, urlBefore };
    }

    if (opts.action === 'markUpload') {
      if (tag(el) !== 'INPUT' || (el.type || '').toLowerCase() !== 'file') {
        return { error: `Element ${id} is not a file input.`, code: 'CANNOT_ACT' };
      }
      if (isDisabled(el)) return { error: `Element ${id} is disabled.`, code: 'CANNOT_ACT' };
      if (Number(opts.fileCount) > 1 && !el.multiple) {
        return { error: `Element ${id} does not accept multiple files.`, code: 'CANNOT_ACT' };
      }
      if (opts.clear) { el.removeAttribute('data-robber-upload'); return { ok: true }; }
      el.setAttribute('data-robber-upload', String(opts.marker || ''));
      return { ok: true, perfBefore, urlBefore };
    }

    if (opts.action === 'submit') {
      const form = tag(el) === 'FORM' ? el : (el.form || el.closest?.('form'));
      if (!form || !form.isConnected) return { error: `Element ${id} is not inside a form.`, code: 'CANNOT_ACT' };
      const isSubmitter = el !== form && (tag(el) === 'BUTTON' || (tag(el) === 'INPUT' && ['submit', 'image'].includes((el.type || '').toLowerCase())));
      if (typeof form.requestSubmit === 'function') isSubmitter ? form.requestSubmit(el) : form.requestSubmit();
      else form.submit();
      return { ok: true, perfBefore, urlBefore };
    }

    if (opts.action === 'follow') {
      const link = tag(el) === 'A' || tag(el) === 'AREA' ? el : el.closest?.('a[href], area[href]');
      const raw = link?.getAttribute?.('href');
      const href = link?.href || '';
      if (!link || raw == null || !/^https?:\/\//i.test(href)) return { error: `Element ${id} is not an http(s) link.`, code: 'CANNOT_ACT' };
      if (isDisabled(el) || isDisabled(link)) return { error: `Element ${id} is disabled.`, code: 'CANNOT_ACT' };
      el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      el.click();
      return { ok: true, href, perfBefore, urlBefore };
    }

    if (opts.action === 'click') {
      if (isDisabled(el)) return { error: `Element ${id} is disabled.`, code: 'CANNOT_ACT' };
      el.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      el.click();
      return { ok: true, perfBefore, urlBefore };
    }

    if (opts.action === 'fill') {
      const t = tag(el);
      const text = String(opts.text ?? '');
      if (isDisabled(el)) return { error: `Element ${id} is disabled.`, code: 'CANNOT_ACT' };
      if (el.readOnly) return { error: `Element ${id} is read-only.`, code: 'CANNOT_ACT' };
      const ce = el.getAttribute?.('contenteditable')?.toLowerCase();
      const isCe = ce === '' || ce === 'true' || ce === 'plaintext-only';
      const nonFillInput = new Set(['hidden', 'file', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio']);
      const strictTypedInput = new Set(['number', 'date', 'datetime-local', 'month', 'week', 'time', 'color', 'range']);

      if (t === 'INPUT') {
        const ty = (el.type || 'text').toLowerCase();
        if (nonFillInput.has(ty)) return { error: `Cannot fill input of type ${ty}.`, code: 'CANNOT_ACT' };
        el.focus?.();
        const set = Object.getOwnPropertyDescriptor(win.HTMLInputElement?.prototype || {}, 'value')?.set;
        if (set) set.call(el, text); else el.value = text;
        if (strictTypedInput.has(ty) && text !== '' && el.value === '') {
          return { error: `Value rejected by ${ty} input ${id}.`, code: 'CANNOT_ACT' };
        }
      } else if (t === 'TEXTAREA') {
        el.focus?.();
        const set = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement?.prototype || {}, 'value')?.set;
        if (set) set.call(el, text); else el.value = text;
      } else if (t === 'SELECT') {
        el.focus?.();
        const opt = [...el.options].find((o) => o.value === text || o.textContent?.trim() === text);
        if (!opt) return { error: `No option matching ${JSON.stringify(text)} in ${id}.`, code: 'CANNOT_ACT' };
        el.value = opt.value;
      } else if (isCe) {
        el.focus?.();
        let inserted = false;
        try {
          if (typeof doc.execCommand === 'function') {
            doc.execCommand('selectAll', false);
            inserted = !!doc.execCommand('insertText', false, text);
          }
        } catch { inserted = false; }
        if (!inserted) el.textContent = text;
      } else {
        return { error: `Element ${id} (${t.toLowerCase()}) cannot be filled.`, code: 'CANNOT_ACT' };
      }

      const EventCtor = win.Event || Event;
      el.dispatchEvent(new EventCtor('input', { bubbles: true }));
      el.dispatchEvent(new EventCtor('change', { bubbles: true }));
      return { ok: true, perfBefore, urlBefore };
    }

    return { error: `Unknown action: ${opts.action}`, code: 'CANNOT_ACT' };
  } catch (e) {
    return { error: String(e?.message ?? e), code: 'CANNOT_ACT' };
  }
}

function afterActPage(opts = {}, win = window) {
  try {
    const nat = (proto, name) => {
      for (let p = proto; p; p = Object.getPrototypeOf(p)) {
        const d = Object.getOwnPropertyDescriptor(p, name);
        if (d?.get) return (o) => d.get.call(o);
        if (typeof d?.value === 'function') return (o, ...a) => d.value.apply(o, a);
      }
      return null;
    };
    const doc = win.document;
    const docProto = Object.getPrototypeOf(doc);
    const qsa = nat(win.Document?.prototype, 'querySelectorAll') || nat(docProto, 'querySelectorAll') || ((d, s) => d.querySelectorAll(s));
    const byId = nat(win.Document?.prototype, 'getElementById') || nat(docProto, 'getElementById') || ((d, id) => d.getElementById(id));
    const attr = nat(win.Element?.prototype, 'getAttribute') || ((el, k) => el.getAttribute(k));
    const textOf = nat(win.Element?.prototype, 'textContent') || ((n) => n.textContent);

    const CTRL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
    const clean = (s, max = 200) => String(s ?? '').replace(CTRL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

    // Exact same rules as snapshot.js
    const SECRET_KEY = /token|code|state|session|sid|sig|key|auth|pass|pwd|otp|jwt|secret|ticket|nonce|saml/i;
    const JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
    const maskParams = (sp) => { let hit = false; for (const [k, v] of [...sp]) if (SECRET_KEY.test(k) || JWT.test(v)) { sp.set(k, '***'); hit = true; } return hit; };
    const redactUrl = (u) => {
      let x;
      try { x = new URL(String(u)); } catch { return '[invalid URL]'; }
      if (x.password) x.password = '***';
      const sp = new URLSearchParams(x.search);
      if (maskParams(sp)) x.search = sp.toString();
      const h = x.hash.slice(1);
      if (JWT.test(h)) x.hash = '***';
      else if (h.includes('=')) { const hp = new URLSearchParams(h); if (maskParams(hp)) x.hash = hp.toString(); }
      return clean(x.href, 500);
    };

    const SECRET_FIELD = /(^|[^a-z])(pass(word|phrase)?|pwd|pin|cvv|cvc|csc|cc[-_]?(num|number|csc|cvv|cvc|exp)|card[-_]?(num|number)|credit[-_]?card|secret|token|api[-_]?key|auth|session|csrf|xsrf|pan)([^a-z]|$)|creditcard|apikey/i;
    const isSecretField = (el) => {
      const ty = String(el.type || '').toLowerCase();
      if (ty === 'password' || ty === 'hidden') return true;
      const ac = String(attr(el, 'autocomplete') || '').toLowerCase();
      if (/(^|\s)(current-password|new-password|one-time-code|cc-)/.test(ac)) return true;
      const label = [attr(el, 'name'), attr(el, 'id'), attr(el, 'aria-label')].filter(Boolean).join(' ');
      return SECRET_FIELD.test(label);
    };

    const refs = win.__robberRefs;
    const idOf = new Map();
    if (refs && typeof refs.entries === 'function') for (const [id, el] of refs.entries()) idOf.set(el, id);

    const validation = [];
    const seenMsg = new Set();
    const pushVal = (entry) => {
      const k = `${entry.id ?? ''}:${entry.message}`;
      if (!entry.message || seenMsg.has(k) || validation.length >= 20) return;
      seenMsg.add(k);
      validation.push(entry);
    };

    for (const el of qsa(doc, 'input, textarea, select')) {
      if (isSecretField(el)) continue;
      const msg = clean(el.validationMessage, 200);
      if (msg) pushVal({ ...(idOf.has(el) && { id: idOf.get(el) }), name: clean(attr(el, 'aria-label') || attr(el, 'name') || attr(el, 'id') || '', 80) || undefined, message: msg });
      if (attr(el, 'aria-invalid') === 'true') {
        const errId = attr(el, 'aria-errormessage');
        const errEl = errId ? byId(doc, errId) : null;
        const em = clean(errEl ? textOf(errEl) : '', 200);
        if (em) pushVal({ ...(idOf.has(el) && { id: idOf.get(el) }), message: em });
      }
    }
    for (const alert of qsa(doc, '[role="alert"]')) {
      const msg = clean(textOf(alert), 200);
      if (msg) pushVal({ message: msg });
    }

    const from = Number(opts.perfBefore) || 0;
    const entries = win.performance?.getEntriesByType ? win.performance.getEntriesByType('resource').slice(from) : [];
    const requests = [];
    for (const e of entries) {
      if (!e?.name || /^data:|^blob:|^chrome-extension:/i.test(e.name)) continue;
      requests.push({ url: redactUrl(e.name), type: clean(e.initiatorType || 'other', 20), durationMs: Math.max(0, Math.round(e.duration || 0)) });
      if (requests.length >= 30) break;
    }

    return { validation, requests };
  } catch {
    return { validation: [], requests: [] };
  }
}

function diffSnapshots(before, after, meta = {}) {
  const out = { url: after.url };
  if (before && before.url !== after.url) out.urlChanged = { from: before.url, to: after.url };
  if (before && before.title !== after.title) out.titleChanged = { from: before.title, to: after.title };

  const keyOf = (e) => (e.locators && e.locators[0]) || `${e.role ?? ''}|${e.name ?? ''}|${e.type ?? ''}`;
  const indexList = (list = []) => {
    const counts = new Map();
    const map = new Map();
    for (const item of list) {
      const base = keyOf(item);
      const n = (counts.get(base) ?? 0) + 1;
      counts.set(base, n);
      map.set(`${base}#${n}`, item);
    }
    return map;
  };

  const prev = indexList(before?.elements || []);
  const next = indexList(after?.elements || []);
  const appeared = [], disappeared = [], changed = [];

  for (const [k, b] of prev) if (!next.has(k)) disappeared.push(b);
  for (const [k, a] of next) {
    const b = prev.get(k);
    if (!b) { appeared.push(a); continue; }
    const from = {}, to = {};
    for (const field of ['value', 'checked', 'disabled', 'files']) {
      if (b[field] !== a[field]) { from[field] = b[field]; to[field] = a[field]; }
    }
    if (Object.keys(to).length) changed.push({ id: a.id, role: a.role, name: a.name, from, to });
  }

  out.appeared = appeared;
  out.disappeared = disappeared;
  out.changed = changed;
  out.validation = Array.isArray(meta.validation) ? meta.validation : [];
  out.requests = Array.isArray(meta.requests) ? meta.requests : [];
  return out;
}

function inspectPage(opts = {}, win = window) {
  try {
    const id = String(opts.id ?? '');
    const action = String(opts.action ?? 'click');
    const forms = win.__robberForms;
    const refs = win.__robberRefs;
    let el = null;
    if (action === 'submit' && /^f\d+$/.test(id)) {
      if (!forms || typeof forms.get !== 'function') return { error: 'No active snapshot for this page.', code: 'STALE_REF' };
      el = forms.get(id);
    } else {
      if (!refs || typeof refs.get !== 'function') return { error: 'No active snapshot for this page.', code: 'STALE_REF' };
      el = refs.get(id);
    }
    if (!el || !el.isConnected) return { error: el ? `Element ${id} is no longer on the page.` : `Element ${id} is not in the latest snapshot.`, code: 'STALE_REF' };

    const nat = (proto, name) => {
      for (let p = proto; p; p = Object.getPrototypeOf(p)) {
        const d = Object.getOwnPropertyDescriptor(p, name);
        if (d?.get) return (o) => d.get.call(o);
        if (typeof d?.value === 'function') return (o, ...a) => d.value.apply(o, a);
      }
      return null;
    };
    const attr = nat(win.Element?.prototype, 'getAttribute') || ((n, k) => n.getAttribute?.(k));
    const fAction = nat(win.HTMLFormElement?.prototype, 'action') || ((f) => attr(f, 'action') || '');
    const fMethod = nat(win.HTMLFormElement?.prototype, 'method') || ((f) => attr(f, 'method') || 'GET');

    const CTRL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
    const clean = (s, max = 200) => String(s ?? '').replace(CTRL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    const SECRET_KEY = /token|code|state|session|sid|sig|key|auth|pass|pwd|otp|jwt|secret|ticket|nonce|saml/i;
    const JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
    const maskParams = (sp) => { let hit = false; for (const [k, v] of [...sp]) if (SECRET_KEY.test(k) || JWT.test(v)) { sp.set(k, '***'); hit = true; } return hit; };
    const redactUrl = (u) => {
      let x;
      try { x = new URL(String(u), win.location?.href || undefined); } catch { return '[invalid URL]'; }
      if (x.password) x.password = '***';
      const sp = new URLSearchParams(x.search);
      if (maskParams(sp)) x.search = sp.toString();
      const h = x.hash.slice(1);
      if (JWT.test(h)) x.hash = '***';
      else if (h.includes('=')) { const hp = new URLSearchParams(h); if (maskParams(hp)) x.hash = hp.toString(); }
      return clean(x.href, 500);
    };

    const t = (el.tagName || '').toLowerCase();
    const formEl = t === 'form' ? el : (el.form || el.closest?.('form'));
    const type = t === 'input' || t === 'button' ? clean((attr(el, 'type') || el.type || (t === 'button' ? 'submit' : 'text')).toLowerCase(), 20) : undefined;
    const isSubmitter = t === 'button' || (t === 'input' && (type === 'submit' || type === 'image'));
    const ovMethod = isSubmitter ? attr(el, 'formmethod') : null;
    const ovAction = isSubmitter ? attr(el, 'formaction') : null;
    const fMethodVal = (formEl || ovMethod) ? clean((ovMethod || fMethod(formEl) || 'GET').toUpperCase(), 10) : undefined;
    const rawFAction = ovAction || (formEl ? (fAction(formEl) || win.location?.href || '') : '');
    const fActionVal = rawFAction ? redactUrl(rawFAction) : undefined;

    const role = clean(attr(el, 'role') || (t === 'a' ? 'link' : t === 'button' ? 'button' : ''), 40) || undefined;
    const rawName = attr(el, 'aria-label') || (t === 'input' && ['submit', 'reset', 'button'].includes(type) ? el.value : '') || (t !== 'input' && t !== 'textarea' && t !== 'select' && t !== 'form' ? el.textContent : '') || attr(el, 'alt') || attr(el, 'title') || (t === 'form' ? (attr(el, 'name') || attr(el, 'id') || id) : '') || '';
    const name = clean(rawName, 120) || undefined;
    const link = t === 'a' || t === 'area' ? el : el.closest?.('a[href], area[href]');
    const rawHref = (action === 'follow' || action === 'click') && link ? (link.href || attr(link, 'href') || '') : '';
    const href = rawHref ? redactUrl(rawHref) : undefined;
    return {
      action,
      tag: t,
      ...(type && { type }),
      ...(role && { role }),
      ...(name && { name }),
      ...(href && { href }),
      ...((formEl || ovMethod || ovAction) && { form: { method: fMethodVal, ...(fActionVal && { action: fActionVal }) } }),
      ...(win.__robberSnapGen != null && { snapGen: win.__robberSnapGen }),
    };
  } catch (e) {
    return { error: String(e?.message ?? e), code: 'CANNOT_ACT' };
  }
}

if (typeof module !== 'undefined') module.exports = { actPage, afterActPage, diffSnapshots, inspectPage };
