import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { detectBlocker } from "../halt.js";

function dom(html, url = "https://example.com/") {
  const w = new Window({ url });
  w.document.write(html);
  return w;
}

describe("detectBlocker (ticket 06)", () => {
  test("detects reCAPTCHA, hCaptcha, and Cloudflare Turnstile", () => {
    expect(detectBlocker(dom(`<iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe>`))?.kind).toBe("captcha");
    expect(detectBlocker(dom(`<div class="h-captcha" data-sitekey="abc"></div>`))?.kind).toBe("captcha");
    expect(detectBlocker(dom(`<title>Just a moment...</title><div id="cf-challenge-running">Checking your browser</div>`))?.kind).toBe("captcha");
    expect(detectBlocker(dom(`<iframe src="https://challenges.cloudflare.com/turnstile/v0/x"></iframe>`))?.kind).toBe("captcha");
  });

  test("detects checkpoint / 2FA verification", () => {
    expect(detectBlocker(dom(`<h1>Security check</h1><p>Enter verification code sent to your phone</p><input name="code" /><button>Continue</button>`, "https://app.test/checkpoint"))?.kind).toBe("checkpoint");
    expect(detectBlocker(dom(`<h1>Two-factor authentication</h1><input name="otp" /><button>Verify</button>`))?.kind).toBe("checkpoint");
  });

  test("detects login wall (login URL or prompt + password field)", () => {
    expect(detectBlocker(dom(`<form><input type="email"/><input type="password"/></form>`, "https://app.test/login"))?.kind).toBe("login_wall");
    expect(detectBlocker(dom(`<h1>Sign in to continue</h1><form><input type="text"/><input type="password"/></form>`, "https://app.test/dashboard"))?.kind).toBe("login_wall");
  });

  test("does NOT false-positive on normal pages with a Log in link or form without password", () => {
    expect(detectBlocker(dom(`<header><a href="/login">Log in</a></header><main><h1>HTTP</h1><p>Article text...</p></main>`, "https://en.wikipedia.org/wiki/HTTP"))).toBeNull();
    expect(detectBlocker(dom(`<form action="/post"><input name="custname"/><button>Submit</button></form>`, "https://httpbin.org/forms/post"))).toBeNull();
    expect(detectBlocker(dom(`<article><h1>About reCAPTCHA</h1><p>How reCAPTCHA works in theory.</p></article>`, "https://docs.test/captcha"))).toBeNull();
    // Invisible reCAPTCHA v3 badge and help articles must not trigger HALT
    expect(detectBlocker(dom(`<div class="grecaptcha-badge"><iframe src="https://www.google.com/recaptcha/api2/anchor?size=invisible"></iframe></div><main>Shop</main>`, "https://shop.test/"))).toBeNull();
    expect(detectBlocker(dom(`<article><h1>Two-factor authentication guide</h1><p>Security check overview.</p><button>Copy</button></article>`, "https://docs.test/two-factor-authentication"))).toBeNull();
    // Inline <script> JSON containing blocker phrases must not trigger HALT
    expect(detectBlocker(dom(`<script>window.__MSG={"err":"verify you are human"}</script><main>Hello</main>`, "https://app.test/"))).toBeNull();
  });
});
