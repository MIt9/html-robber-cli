import { expect, test } from "bun:test";
import { MASK, redactBody, redactHeaders, redactJson, redactRecord, redactUrl } from "../src/redact";

for (const key of ["password", "passwd", "pwd", "pass", "secret", "clientSecret", "privateKey", "jwt", "passwordConfirmation", "sessionToken", "authToken", "csrfToken", "googleMapsApiKey", "x-api-key", "accessKey", "awsAccessKeyId", "userSessionId", "PHPSESSID", "cookie", "cookies", "set-cookie", "cookieJar", "credentials", "authCode", "otpCode", "authKey", "encryptionKey", "signingKey", "NEXT_PUBLIC_STRIPE_KEY", "passphrase", "connect.sid", "token", "access_token", "refresh-token", "id_token", "api_key", "key", "csrf", "xsrf", "authenticity_token", "session", "session_id", "sid", "auth", "authorization", "card", "card_number", "cc_number", "cc", "pan", "cvv", "cvc", "cvv2", "ssn", "otp", "pin"]) {
  test(`secret field ${key}`, () => expect(redactJson({ [key.toUpperCase()]: "value" })).toEqual({ [key.toUpperCase()]: MASK }));
}
for (const key of ["keyword", "monkey", "passage", "author", "cardinal", "tokenizer_version", "cookieConsent"]) {
  test(`ordinary field ${key}`, () => expect(redactJson({ [key]: "value" })).toEqual({ [key]: "value" }));
}
test("exact key is always masked in network and embedded JSON", () => {
  const apiKey = "AIza-example-private";
  expect(redactUrl(`https://maps.test/?key=${apiKey}`)).toContain("key=***");
  expect(redactBody(`key=${apiKey}`, "application/x-www-form-urlencoded")).toBe("key=***");
  expect(redactJson({ key: "api-secret-value" })).toEqual({ key: MASK });
  expect(redactJson({ key: "react-list-key" })).toEqual({ key: MASK });
  expect(redactJson({ key: "ASIA123456EXAMPLE" })).toEqual({ key: MASK });
  expect(redactBody('{"key":"api-secret-value"}', "application/json")).toBe('{"key":"***"}');
});

test("tokens field names are redacted while tokenizer metadata is preserved", () => {
  expect(redactJson({ tokens: { access: "opaque" }, tokenizer: "sentencepiece" })).toEqual({ tokens: MASK, tokenizer: "sentencepiece" });
});

test("nested values and credentials", () => {
  const input = { items: [{ token: "abc", nested: ["eyJabc.def.ghi", "Bearer abc", "Basic xyz"] }] };
  expect(redactJson(input)).toEqual({ items: [{ token: MASK, nested: [MASK, "Bearer ***", "Basic ***"] }] });
  expect(input.items[0]!.token).toBe("abc");
});
test("headers and cookie names", () => {
  expect(redactHeaders({ Cookie: "session=abc; theme=dark", "Set-Cookie": "sid=xyz; Path=/; HttpOnly", Authorization: "Bearer abc", "X-Csrf-Token": "x", Accept: "json" })).toEqual({ headers: { Cookie: "session=***; theme=***", "Set-Cookie": "sid=***; Path=/; HttpOnly", Authorization: MASK, "X-Csrf-Token": MASK, Accept: "json" }, needs: { cookies: ["session", "sid", "theme"], headers: ["authorization", "x-csrf-token"] } });
});
test("URL and bodies", () => {
  expect(redactUrl("https://example.com/?token=abc&keyword=ok")).toContain("token=***");
  const cpanel = redactUrl("https://host.test:2083/cpsess7350760186/frontend/index.html?login=1&post_login=44532102096195");
  expect(cpanel).toContain("/{session}/frontend/index.html");
  expect(cpanel).toContain("post_login=***");
  expect(cpanel).not.toContain("7350760186");
  expect(cpanel).not.toContain("44532102096195");
  expect(redactBody('{"password":"abc"}', "application/json")).toBe('{"password":"***"}');
  expect(redactBody("password=abc&name=joe", "application/x-www-form-urlencoded")).toBe("password=***&name=joe");
  expect(redactBody("Bearer abc", "text/plain")).toBe("Bearer ***");
  expect(redactBody('{broken Bearer abc', "application/json")).toBe(MASK);
  expect(redactBody("")).toBe("");
});
test("record raw and immutable", () => {
  const input = { method: "GET", url: "https://example.com/?token=a", requestHeaders: { Cookie: "sid=a", Authorization: "secret" } };
  const copy = structuredClone(input);
  expect(redactRecord(input, { raw: true })).toEqual({ record: input, needs: { cookies: ["sid"], headers: ["authorization"] } });
  expect(redactRecord(input).record.url).toContain("token=***");
  expect(input).toEqual(copy);
});
test("unknown content types and encoded credentials", () => {
  expect(redactBody('{"password":"secret"}', "text/plain")).toBe('{"password":"***"}');
  expect(redactBody("password=secret&x=1", "application/octet-stream")).toBe("password=***&x=1");
  expect(redactUrl("https://example.com/?value=Bearer%20secret&other=eyJabc.def.ghi")).not.toContain("secret");
  expect(redactUrl("https://example.com/?value=Bearer%20secret&other=eyJabc.def.ghi")).not.toContain("eyJabc");
});
test("proxy authorization and cookie attributes", () => {
  const result = redactHeaders({ "Proxy-Authorization": "secret", "Set-Cookie": "sid=secret; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Path=/" });
  expect(result.headers["Proxy-Authorization"]).toBe(MASK);
  expect(result.headers["Set-Cookie"]).not.toContain("secret");
});
test("malformed or truncated JSON bodies fail closed and multipart fields are masked", () => {
  const truncated = '{"profile":"' + "x".repeat(5000) + '","password":"plain-secret';
  expect(redactBody(truncated, "application/json")).toBe(MASK);
  expect(redactBody('name="password"\r\n\r\nplain-secret', "multipart/form-data; boundary=abc")).toBe(MASK);
});
test("truncated request and response bodies are omitted from redacted records", () => {
  const result = redactRecord({
    method: "POST", url: "https://x.test", requestBody: '{"password":"secret',
    requestBodyTruncated: true, responseBody: '{"access_token":"secret',
    responseBodyTruncated: true,
  } as any).record as any;
  expect(result.requestBody).toBeUndefined();
  expect(result.responseBody).toBeUndefined();
  expect(result.requestBodyTruncated).toBe(true);
  expect(result.responseBodyTruncated).toBe(true);
});
test("Set-Cookie values on separate lines are each redacted", () => {
  const result = redactHeaders({ "Set-Cookie": "a=secretA; Path=/\nb=secretB; Path=/" });
  expect(result.headers["Set-Cookie"]).not.toContain("secretA");
  expect(result.headers["Set-Cookie"]).not.toContain("secretB");
  expect(result.needs.cookies).toEqual(["a", "b"]);
});
test("API key headers and OAuth or signed URL query values are redacted", () => {
  const protectedHeaders = ["api-key", "x-api-key", "x-goog-api-key", "ocp-apim-subscription-key", "x-functions-key"];
  const headers = Object.fromEntries(protectedHeaders.map((name) => [name, "plain-api-secret"]));
  const redacted = redactHeaders(headers);
  for (const name of protectedHeaders) expect(redacted.headers[name]).toBe(MASK);
  for (const key of ["code", "signature", "sig", "code_verifier"]) {
    expect(redactUrl(`https://auth.test/callback?${key}=private-value`)).toContain(`${key}=***`);
  }
});
test("HTML and text bodies fail closed when they may contain CSRF tokens", () => {
  expect(redactBody('<meta name="csrf-token" content="private-csrf">', "text/html")).toBe(MASK);
  expect(redactBody("Rails CSRF token: private-csrf", "text/plain")).toBe(MASK);
});
test("oversized headers are replaced whole instead of exposing a partial token", () => {
  const result = redactHeaders({ "X-Custom": `eyJ${"a".repeat(700)}` });
  expect(result.headers["X-Custom"]).toBe(MASK);
});
