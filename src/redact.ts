export type HttpRecord = { method: string; url: string; requestHeaders?: Record<string, string>; requestBody?: string; requestBodyTruncated?: boolean; status?: number; responseHeaders?: Record<string, string>; responseBody?: string; responseBodyTruncated?: boolean };
export type Needs = { cookies: string[]; headers: string[] };
export const MASK = "***";

const keys = new Set("password passwd pwd pass secret token accesstoken refreshtoken idtoken apikey key csrf xsrf authenticitytoken session sessionid sid auth authorization card cardnumber ccnumber cc pan cvv cvc cvv2 ssn otp pin cookie code signature sig codeverifier postlogin".split(" "));
const secretKey = (key: string) => {
  const normalized = key.toLowerCase().replaceAll("_", "").replaceAll("-", "").replaceAll(".", "");
  return keys.has(normalized) ||
    /(?:password|passwd|pwd|passphrase|secret|privatekey|csrf|xsrf|jwt|apikey|accesskey|sessionid|sessid|credential|bearer|auth(?:token|code|key)s?|(?:encrypt|encryption|sign|signing|stripe)key|otpcode|cookie(?!consent))/.test(normalized) ||
    /token(?!izer)/.test(normalized) || /sid$/.test(normalized);
};
const maskString = (value: string) => /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(value) ? MASK : value.replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, "$1 ***");
const sorted = (values: string[]) => [...new Set(values)].sort();

/** Mask sensitive headers and collect credential names. */
export function redactHeaders(h: Record<string, string>): { headers: Record<string, string>; needs: Needs } {
  const headers: Record<string, string> = {};
  const cookies: string[] = [], needed: string[] = [];
  for (const [name, value] of Object.entries(h)) {
    const lower = name.toLowerCase();
    const sensitive = secretKey(lower) || /authorization|token|csrf|xsrf|secret|session|auth/.test(lower) || /(?:^|-)(?:api-?)?key$/.test(lower);
    if (value.length > 512) {
      headers[name] = MASK;
      if (sensitive) needed.push(lower);
      continue;
    }
    if (lower === "cookie" || lower === "set-cookie") {
      const redactCookieLine = (line: string, setCookie: boolean) => line.split(";").map((part, index) => {
        const match = part.match(/^(\s*)([^=\s]+)=(.*)$/);
        if (!match || (setCookie && index > 0)) return part;
        cookies.push(match[2]!);
        return `${match[1]}${match[2]}=${MASK}`;
      }).join(";");
      headers[name] = lower === "set-cookie"
        ? value.split(/\r?\n/).map((line) => redactCookieLine(line, true)).join("\n")
        : redactCookieLine(value, false);
    } else if (sensitive) {
      headers[name] = MASK;
      needed.push(lower);
    } else headers[name] = maskString(value);
  }
  return { headers, needs: { cookies: sorted(cookies), headers: sorted(needed) } };
}

/** Mask sensitive query parameters in a URL. */
export function redactUrl(url: string): string {
  const hashIndex = url.indexOf("#");
  const fragment = hashIndex < 0 ? "" : url.slice(hashIndex);
  // cPanel embeds a live session id in the path (cpsess<digits>); never persist or summarize it.
  const base = (hashIndex < 0 ? url : url.slice(0, hashIndex)).replace(/\/cpsess\d+/gi, "/{session}");
  const index = base.indexOf("?");
  if (index < 0) return maskString(base + fragment);
  return base.slice(0, index + 1) + redactForm(base.slice(index + 1)) + maskString(fragment);
}

/** Deep-copy JSON-like values while masking secrets. */
export function redactJson(value: unknown): unknown {
  if (typeof value === "string") return maskString(value);
  if (Array.isArray(value)) return value.map((item) => redactJson(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    return [key, secretKey(key) ? MASK : redactJson(item)];
  }));
  return value;
}

function redactForm(body: string): string {
  return body.split("&").map(part => {
    const index = part.indexOf("=");
    if (index < 0) return maskString(part);
    const key = part.slice(0, index);
    let decoded = key;
    try { decoded = decodeURIComponent(key.replace(/\+/g, " ")); } catch { /* keep original */ }
    const value = part.slice(index + 1);
    let decodedValue = value;
    try { decodedValue = decodeURIComponent(value.replace(/\+/g, " ")); } catch { /* keep original */ }
    const masked = maskString(decodedValue);
    return key + "=" + (secretKey(decoded) || decoded.toLowerCase() === "key" ? MASK : masked === decodedValue ? value : encodeURIComponent(masked).replace(/%2A/gi, "*"));
  }).join("&");
}

/** Mask secrets in JSON, form data, or plain text. */
export function redactBody(body: string, contentType?: string): string {
  const type = contentType?.toLowerCase() ?? "";
  const form = type.includes("x-www-form-urlencoded");
  const json = type.includes("json");
  if (type.includes("html")) return MASK;
  if (/(?:csrf|xsrf|authenticity[ _-]?token)/i.test(body)) return MASK;
  if (type.includes("multipart/form-data")) return MASK;
  if (!form) {
    try { return JSON.stringify(redactJson(JSON.parse(body))); } catch { if (json) return MASK; }
  }
  if (form || (!json && /^[^\s=&]+=[^&]*(?:&[^\s=&]+=[^&]*)*$/.test(body))) return redactForm(body);
  return maskString(body);
}

/** Redact a record and report request credential names. */
export function redactRecord(r: HttpRecord, opts?: { raw?: boolean }): { record: HttpRecord; needs: Needs } {
  const request = redactHeaders(r.requestHeaders ?? {});
  if (opts?.raw) return { record: r, needs: request.needs };
  const response = redactHeaders(r.responseHeaders ?? {});
  const contentType = (headers?: Record<string, string>) => Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === "content-type")?.[1];
  const record: HttpRecord = { ...r, url: redactUrl(r.url), ...(r.requestHeaders && { requestHeaders: request.headers }), ...(r.responseHeaders && { responseHeaders: response.headers }) };
  if (r.requestBodyTruncated) delete record.requestBody;
  else if (r.requestBody !== undefined) record.requestBody = redactBody(r.requestBody, contentType(r.requestHeaders));
  if (r.responseBodyTruncated) delete record.responseBody;
  else if (r.responseBody !== undefined) record.responseBody = redactBody(r.responseBody, contentType(r.responseHeaders));
  return { record, needs: request.needs };
}
