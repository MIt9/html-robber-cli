import { redactRecord, type HttpRecord, type Needs } from "./redact";

export type Endpoint = { method: string; host: string; path: string; graphql?: string; count: number; query: string[]; body: string[]; statuses: number[]; needs: Needs; sample?: { status?: number; body: string } };
const unique = <T>(values: T[]) => [...new Set(values)].sort();

/** Replace variable path segments with stable placeholders. */
export function templatePath(path: string): string {
  return path.split("?")[0]!.replace(/\/+$/, "").split("/").map(raw => {
    // Numeric account ids embedded in a segment (e.g. user=user_id:42) are identifiers too.
    const segment = raw.replace(/\b(user_?id|userid|uid|user|account_?id|customer_?id|profile_?id)([:=/-])([0-9]{4,})\b/gi, "$1$2{id}");
    if (/^cpsess\d+$/i.test(segment)) return "{session}";
    if (/^\d+$/.test(segment)) return "{id}";
    if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(segment)) return "{uuid}";
    if (/^\d{4}-\d{2}-\d{2}$/.test(segment)) return "{date}";
    if (/^[\da-f]{16,}$/i.test(segment)) return "{hash}";
    if (segment.length >= 20 && /^[\w-]+$/i.test(segment) && /[a-z]/i.test(segment) && /\d/.test(segment)) return "{token}";
    return segment;
  }).join("/") || "/";
}

/** Group redacted network records into endpoint summaries. */
export function groupEndpoints(records: HttpRecord[]): Endpoint[] {
  const groups = new Map<string, Endpoint>();
  for (const original of records) {
    const { record, needs } = redactRecord(original);
    let url: URL;
    try { url = new URL(record.url); } catch { continue; }
    if (!/^https?:$/.test(url.protocol) || /\.(?:js|css|png|jpe?g|gif|svg|webp|woff2?|ttf|ico|map)$/i.test(url.pathname)) continue;
    const method = record.method.toUpperCase(), path = templatePath(url.pathname);
    let body: Record<string, unknown> = {};
    let isJson = false;
    if (record.requestBody) {
      try { const parsed: unknown = JSON.parse(record.requestBody); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) { body = parsed as Record<string, unknown>; isJson = true; } } catch { /* try form data */ }
      if (!isJson && /^[^\s=&]+=[^&]*/.test(record.requestBody)) body = Object.fromEntries(new URLSearchParams(record.requestBody));
    }
    const queryText = method === "POST" && isJson && typeof body.query === "string" ? body.query : method === "GET" ? url.searchParams.get("query") : null;
    const operationName = method === "GET" ? url.searchParams.get("operationName") : body.operationName;
    const graphql = queryText !== null && queryText !== undefined ? (typeof operationName === "string" && operationName ? operationName : /\b(?:query|mutation|subscription)\s+([_A-Za-z][_0-9A-Za-z]*)/.exec(queryText)?.[1] ?? "anonymous") : undefined;
    let variables = body.variables;
    if (graphql && method === "GET") {
      try { variables = JSON.parse(url.searchParams.get("variables") ?? "null"); } catch { variables = null; }
    }
    const fields = graphql ? (variables && typeof variables === "object" && !Array.isArray(variables) ? Object.keys(variables) : []) : Object.keys(body);
    const key = JSON.stringify([method, url.host, path, graphql]);
    let endpoint = groups.get(key);
    if (!endpoint) { endpoint = { method, host: url.host, path, ...(graphql !== undefined && { graphql }), count: 0, query: [], body: [], statuses: [], needs: { cookies: [], headers: [] } }; groups.set(key, endpoint); }
    endpoint.count++;
    endpoint.query = unique([...endpoint.query, ...url.searchParams.keys()]);
    endpoint.body = unique([...endpoint.body, ...fields]);
    if (record.status !== undefined) endpoint.statuses = [...new Set([...endpoint.statuses, record.status])].sort((a, b) => a - b);
    endpoint.needs = { cookies: unique([...endpoint.needs.cookies, ...needs.cookies]), headers: unique([...endpoint.needs.headers, ...needs.headers]) };
    if (record.status !== undefined && record.status >= 200 && record.status < 300) {
      const sample = { status: record.status, body: (record.responseBody ?? "").slice(0, 500) };
      if (!endpoint.sample || (!endpoint.sample.body.trim() && sample.body.trim())) endpoint.sample = sample;
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
}
