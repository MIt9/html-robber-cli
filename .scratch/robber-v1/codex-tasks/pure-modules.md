# Task for Codex: three pure modules for `robber`

You are working in the repo `/Users/d.bilukcha/work/html-robber-cli` — `robber`, a Bun + TypeScript CLI that drives the user's Chrome through a local service and an MV3 extension to do fast, cheap reconnaissance of unknown websites. Read `SPEC.md` (sections "Actions and safety", "Network capture", "Secret redaction") for background. You do NOT need to understand the service, the extension or the queue.

Another agent is editing the main working tree right now. **Do not work in it.**

## Setup (do exactly this)
```
cd /Users/d.bilukcha/work/html-robber-cli
git worktree add ../html-robber-cli-codex -b codex/pure-modules
cd ../html-robber-cli-codex
bun install
bun test        # must be green before you start
```
All work happens in `../html-robber-cli-codex` on branch `codex/pure-modules`. Do not push, do not merge, do not touch `main`.

## Hard constraints
- Create ONLY these files (plus fixtures under `tests/fixtures/`). Do not modify any existing file:
  - `src/redact.ts`, `tests/redact.test.ts`
  - `src/rules.ts`, `tests/rules.test.ts`
  - `src/endpoints.ts`, `tests/endpoints.test.ts`
- Bun + TypeScript `strict`, ESM. Tests with `bun:test`. No new dependencies.
- Pure functions only: no I/O, no network, no globals, no `Date.now()` inside logic.
- Test-first: write the table-driven tests, see them fail, then implement.
- Short, boring code. No classes, no config objects, no abstractions for one use. Every exported function has a one-line comment.
- Done = `bun test` green and `bunx tsc --noEmit` clean.
- One commit per module, in this order: redact, rules, endpoints. Message `feat: <module> module (pure)`. End each commit message with the line:
  `Co-Authored-By: Codex <noreply@openai.com>`

---

## Module 1: `src/redact.ts` — secret redaction

Everything robber stores or prints passes through this module. A secret value must never survive it, unless `raw` is requested.

```ts
export type HttpRecord = {
  method: string;
  url: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  status?: number;
  responseHeaders?: Record<string, string>;
  responseBody?: string;
};
export type Needs = { cookies: string[]; headers: string[] }; // names only, sorted, unique

export const MASK = "***";
export function redactHeaders(h: Record<string, string>): { headers: Record<string, string>; needs: Needs };
export function redactUrl(url: string): string;                 // masks secret query params, keeps keys
export function redactJson(value: unknown): unknown;             // deep copy, masks secret keys and JWT-like strings
export function redactBody(body: string, contentType?: string): string; // JSON / x-www-form-urlencoded / other text
export function redactRecord(r: HttpRecord, opts?: { raw?: boolean }): { record: HttpRecord; needs: Needs };
```

Rules:
- Header names are case-insensitive. Fully masked: `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, any header containing `token`, `csrf`, `xsrf`, `secret`, `session`, `auth`.
- `cookie` / `set-cookie`: keep the cookie **names**, mask the values (`session=***; theme=***`). The names go into `needs.cookies`.
- Masked request headers that a caller has to send (auth, csrf/xsrf, api-key, custom token headers) go into `needs.headers` (lowercase names).
- Secret keys (JSON keys, form fields, query params), case-insensitive, matched on the key after `_`/`-` are stripped: `password`, `passwd`, `pwd`, `pass`, `secret`, `token`, `accesstoken`, `refreshtoken`, `idtoken`, `apikey`, `key` (exact only), `csrf`, `xsrf`, `authenticitytoken`, `session`, `sessionid`, `sid`, `auth`, `authorization`, `card`, `cardnumber`, `ccnumber`, `cc`, `pan`, `cvv`, `cvc`, `cvv2`, `ssn`, `otp`, `pin`.
- JWT-like string values, anywhere: `^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$`.
- Bearer-like values `Bearer <x>` / `Basic <x>` in any string: mask `<x>`.
- No false positives on ordinary data: `keyword`, `monkey`, `passage`, `author`, `cardinal`, `tokenizer_version` stay as they are (test these).
- `redactBody` with an unknown content type: try JSON, then form-urlencoded, otherwise apply only the JWT/Bearer rules to the text.
- `raw: true` returns the record unchanged but still computes `needs`.
- Inputs are never mutated (test this).

Tests: at least 40 table rows covering every rule above, the false-positive list, nested JSON (arrays of objects), malformed JSON, empty and undefined parts, mixed-case header names.

---

## Module 2: `src/rules.ts` — side-effect classifier

Decides whether an action on a page element might change remote state. If it might, robber shows a preview and requires `--confirm`. Deterministic, no ML.

```ts
export type Action = "follow" | "click" | "fill" | "submit" | "upload";
export type Target = {
  action: Action;
  tag: string;                       // lowercase, e.g. "button", "a", "input"
  type?: string;                     // input/button type, lowercase
  role?: string;
  name?: string;                     // accessible name / visible text
  href?: string;
  form?: { method?: string; action?: string };
};
export function classify(t: Target): { sideEffect: boolean; reasons: string[] };
```

Rules (any one true → `sideEffect: true`; `reasons` lists every rule that fired, e.g. `"form method POST"`, `"keyword: delete"`):
- `fill` → never a side effect (it only types; submit is separate).
- `upload` → always a side effect.
- `submit`, or `click` on `button`/`input` with `type=submit` (a `<button>` without a type inside a form counts as submit):
  - form method other than GET (missing method = GET) → side effect;
  - GET form → side effect only if a keyword rule fires (search forms must stay free).
- `click` on anything else → side effect only if a keyword rule fires.
- `follow` (link) → side effect only if `href` starts with `javascript:` or the name/href hits a keyword (logout links are side effects).
- Keyword rule: the name, or the href path/query, contains a risky word as a whole word, case-insensitive, Unicode-aware, in English, Ukrainian and Russian. At least:
  - buy, purchase, pay, checkout, order, place order, subscribe, unsubscribe, delete, remove, destroy, cancel, send, post, publish, submit, confirm, approve, accept, transfer, withdraw, donate, logout, log out, sign out, deactivate, close account;
  - купити, придбати, оплатити, сплатити, замовити, оформити, підписатися, відписатися, видалити, прибрати, скасувати, надіслати, відправити, опублікувати, підтвердити, погодитися, переказати, вийти, деактивувати;
  - купить, оплатить, заказать, оформить, подписаться, отписаться, удалить, отменить, отправить, опубликовать, подтвердить, перевести, выйти, деактивировать.
  Match inflections by stem where natural (e.g. `видал`, `удал`, `оплат`, `delet`), but keep word boundaries so English words do not match inside longer words. Must be true: `"Send"`, `"Send message"`, `"Надіслати"`, `"Видалити акаунт"`, `"Удалить"`, `"Place order"`. Must be false: `"Sender"`, `"Postal code"`, `"Ordered list"`.
- Read-only exceptions that must stay `false` (test them): link "Order history", link "Posts", button "Search", button "Show more", button "Next", button "Filter", link "Cancellation policy", link "Pay rates" (follow of a plain link with a noun phrase). Resolve the noun-vs-verb ambiguity with a short, explicit rule (e.g. keywords only fire for `follow` when they are the first word or the whole name) and document it in a comment.

Tests: at least 60 table rows: every action type, every keyword language, the exception list, GET vs POST forms, missing method, `<button>` without type inside and outside a form, `javascript:` links, mixed case, extra whitespace.

---

## Module 3: `src/endpoints.ts` — group recorded requests into endpoints

Turns a list of recorded network requests into a short list of API endpoints that an agent can use to write a new CLI.

```ts
import type { HttpRecord, Needs } from "./redact";
export type Endpoint = {
  method: string;
  host: string;
  path: string;                       // template, e.g. /api/users/{id}/posts
  graphql?: string;                   // operation name, when it is a GraphQL call
  count: number;
  query: string[];                    // query param names, sorted, unique
  body: string[];                     // top-level body field names (JSON or form), sorted, unique
  statuses: number[];                 // sorted, unique
  needs: Needs;                       // union over the group
  sample?: { status?: number; body: string }; // redacted, truncated to 500 chars, from the first 2xx record
};
export function templatePath(path: string): string;
export function groupEndpoints(records: HttpRecord[]): Endpoint[]; // sorted by count desc, then path
```

Rules:
- Every record passes through `redactRecord` (module 1) before anything is read from it.
- Path segment templating: all digits → `{id}`; UUID → `{uuid}`; hex of 16 or more chars → `{hash}`; ISO date `YYYY-MM-DD` → `{date}`; a segment of 20 or more chars that mixes letters and digits → `{token}`; anything else stays as it is. Trailing slash is ignored; the query is not part of the path.
- GraphQL: a POST whose JSON body has `query` (and optionally `operationName`), or a GET with a `query` param, is grouped by operation name. Take `operationName`, otherwise parse the first `query|mutation|subscription <Name>` from the query text, otherwise `"anonymous"`. GraphQL calls on the same URL with different operations are separate endpoints.
- Group key: method + host + templated path (+ GraphQL operation).
- Body field names: JSON top-level keys, or form-urlencoded keys. For GraphQL, use the keys of `variables` instead.
- Ignore static assets by extension (`.js .css .png .jpg .jpeg .gif .svg .webp .woff .woff2 .ttf .ico .map`) and `data:` / `blob:` URLs.

Tests: fixtures with a realistic mix (a REST list + detail with numeric ids, UUID routes, a GraphQL endpoint with 3 operations, a form POST login with a password (must come out masked), static assets that are dropped), plus unit tests for `templatePath` covering every segment rule.

---

## Report when done (in the chat)
- Branch, the 3 commit shas, test count, `tsc` result.
- Any rule where you had to make a judgement call (especially the noun-vs-verb rule in module 2), in one line each.
- Anything in this task you think is wrong or missing.
