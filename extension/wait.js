// Self-contained wait condition checker injected via executeScript.
function checkWaitPage(opts = {}, win = window) {
  try {
    const CTRL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
    const clean = (s, max = 120) => String(s ?? '').replace(CTRL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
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

    // Linear two-pointer glob matcher (case-insensitive, * and ? wildcards; no ReDoS).
    const matchGlob = (pat, str) => {
      const p = String(pat).toLowerCase(), s = String(str).toLowerCase();
      let pi = 0, si = 0, star = -1, match = 0;
      while (si < s.length) {
        if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) { pi++; si++; }
        else if (pi < p.length && p[pi] === '*') { star = pi++; match = si; }
        else if (star !== -1) { pi = star + 1; si = ++match; }
        else return false;
      }
      while (pi < p.length && p[pi] === '*') pi++;
      return pi === p.length;
    };

    const doc = win.document;
    const rawUrl = String(win.location?.href || '');
    const safeUrl = redactUrl(rawUrl);
    const title = clean(doc.title || '', 80);
    const rootEl = doc.body || doc.documentElement;
    const rawText = rootEl ? (rootEl.innerText ?? rootEl.textContent ?? '') : '';

    const urlOk = opts.url ? matchGlob(opts.url, rawUrl) : true;
    const textOk = opts.text ? String(rawText).toLowerCase().includes(String(opts.text).toLowerCase()) : true;
    let elOk = true;
    if (opts.el) {
      const node = win.__robberRefs?.get?.(String(opts.el));
      elOk = !!(node && node.isConnected);
    }

    return {
      matched: urlOk && textOk && elOk,
      url: safeUrl,
      title,
      urlOk,
      textOk,
      elOk,
    };
  } catch (e) {
    return { matched: false, error: String(e?.message ?? e) };
  }
}

if (typeof module !== 'undefined') module.exports = { checkWaitPage };
