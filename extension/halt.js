// Self-contained blocker detector injected via executeScript.
// Detects captcha, security checkpoints / 2FA, and login walls while avoiding false positives on normal pages.
function detectBlocker(win = window) {
  try {
    const doc = win.document;
    const title = String(doc.title || '').toLowerCase();
    const url = String(win.location?.href || '').toLowerCase();
    const rootEl = doc.body || doc.documentElement;
    // Prefer innerText so inline <script>/<style> JSON bundles never trigger text rules.
    const rawText = rootEl ? (rootEl.innerText ?? rootEl.textContent ?? '') : '';
    const bodyText = String(rawText).replace(/\s+/g, ' ').trim().slice(0, 4000).toLowerCase();

    // 1. Captcha / Bot challenge (ignore invisible reCAPTCHA v3 badges)
    const captchaSel = [
      'iframe[src*="recaptcha"]:not([src*="size=invisible"])',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="turnstile"]',
      '.g-recaptcha:not([data-size="invisible"])',
      '.h-captcha:not([data-size="invisible"])',
      '.cf-turnstile',
      '#cf-challenge-running',
    ].join(',');
    for (const node of doc.querySelectorAll(captchaSel)) {
      if (node.closest?.('.grecaptcha-badge')) continue;
      return { kind: 'captcha', reason: 'captcha widget detected' };
    }
    if (/just a moment\.\.\.|attention required! \| cloudflare|verify you are human|checking if the site connection is secure/i.test(title + ' ' + bodyText)) {
      return { kind: 'captcha', reason: 'bot challenge page detected' };
    }

    // 2. Checkpoint / 2FA (require verification/OTP input or dedicated checkpoint/challenge path + short page)
    const hasOtpInput = doc.querySelectorAll('input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name*="otp" i], input[name*="code" i], input[name*="pin" i]').length > 0;
    if (/\/(checkpoint|challenge)(\/|\?|$)/i.test(url) && doc.querySelectorAll('input, button').length > 0) {
      return { kind: 'checkpoint', reason: `checkpoint URL (${win.location?.pathname || url})` };
    }
    if (hasOtpInput && bodyText.length < 2500
      && /\b(two-factor authentication|enter verification code|unusual activity|account (?:locked|suspended)|security check)/i.test(title + ' ' + bodyText)) {
      return { kind: 'checkpoint', reason: 'verification checkpoint detected' };
    }

    // 3. Login wall (must have a password field AND login URL or explicit login-wall prompt)
    const hasPassword = doc.querySelectorAll('input[type="password"]').length > 0;
    if (hasPassword) {
      const loginUrl = /(\/|^)(login|signin|sign-in|auth)(\/|\?|$)|^https?:\/\/(accounts\.google\.|login\.)/i.test(url);
      const loginPrompt = /\b(sign in to continue|log in to continue|session expired|please log in|please sign in)\b/i.test(title + ' ' + bodyText);
      if (loginUrl || loginPrompt) {
        return { kind: 'login_wall', reason: 'login wall detected (password form)' };
      }
    }

    return null;
  } catch {
    return null;
  }
}

if (typeof module !== 'undefined') module.exports = { detectBlocker };
