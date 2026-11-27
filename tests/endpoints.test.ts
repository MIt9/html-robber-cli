import { expect, test } from "bun:test";
import { groupEndpoints, templatePath } from "../src/endpoints";

for (const [input, expected] of [["/users/123/", "/users/{id}"], ["/users/550e8400-e29b-41d4-a716-446655440000", "/users/{uuid}"], ["/file/abcdef1234567890", "/file/{hash}"], ["/day/2025-01-03", "/day/{date}"], ["/t/xyz123xyz123xyz123xyz", "/t/{token}"], ["/metrics/JTV3tnxy7Bx6Pb-GkpwxBLITtbrokhKiGGPaxsAQCpZ3oXKqKTei", "/metrics/{token}"], ["/cpsess7350760186/frontend/jupiter/index.html", "/{session}/frontend/jupiter/index.html"], ["/recent_goods/user=user_id:163710774", "/recent_goods/user=user_id:{id}"], ["/profile/uid-424242/orders/12", "/profile/uid-{id}/orders/{id}"], ["/hello/world", "/hello/world"], ["/", "/"]]) {
  test(`template ${input}`, () => expect(templatePath(input!)).toBe(expected));
}
test("grouped endpoints never expose numeric user ids embedded in paths", () => {
  const result = groupEndpoints([{ method: "GET", url: "https://rg.example.test/recent_goods/user=user_id:163710774?country=ua", status: 200 }]);
  expect(result[0]).toMatchObject({ path: "/recent_goods/user=user_id:{id}", query: ["country"] });
  expect(JSON.stringify(result)).not.toContain("163710774");
});
test("groups REST, GraphQL, form and excludes assets", () => {
  const records = [
    { method: "GET", url: "https://example.com/api/users?limit=3", status: 200, responseBody: '{"token":"secret","ok":true}' },
    { method: "GET", url: "https://example.com/api/users/1", status: 200, responseBody: "ok" },
    { method: "GET", url: "https://example.com/api/users/2", status: 404 },
    { method: "GET", url: "https://example.com/api/users/550e8400-e29b-41d4-a716-446655440000", status: 200 },
    ...["First", "Second", "Third"].map(name => ({ method: "POST", url: "https://example.com/graphql", requestBody: JSON.stringify({ query: `query ${name} { viewer }`, variables: { id: 1 } }), status: 200 })),
    { method: "POST", url: "https://example.com/login", requestHeaders: { "Content-Type": "application/x-www-form-urlencoded", Cookie: "sid=secret" }, requestBody: "username=alice&password=secret", status: 200, responseBody: '{"password":"secret"}' },
    { method: "GET", url: "https://example.com/app.js" }, { method: "GET", url: "data:image/png,abc" }, { method: "GET", url: "blob:https://example.com/abc" }
  ];
  const result = groupEndpoints(records);
  expect(result).toHaveLength(7);
  expect(result[0]).toMatchObject({ path: "/api/users/{id}", count: 2, statuses: [200, 404] });
  expect(result.filter(e => e.graphql).map(e => e.graphql).sort()).toEqual(["First", "Second", "Third"]);
  expect(result.find(e => e.graphql === "First")?.body).toEqual(["id"]);
  expect(result.find(e => e.path === "/login")).toMatchObject({ body: ["password", "username"], needs: { cookies: ["sid"], headers: [] }, sample: { body: '{"password":"***"}' } });
  expect(JSON.stringify(result)).not.toContain("secret");
});
test("GET GraphQL operations and samples", () => {
  const records = [
    { method: "GET", url: "https://example.com/graphql?query=query%20Viewer%20%7Bviewer%7D&variables=%7B%22id%22%3A1%7D", status: 204 },
    { method: "GET", url: "https://example.com/graphql?query=%7Bviewer%7D&operationName=Named", status: 200, responseBody: "x".repeat(600) },
    { method: "GET", url: "https://example.com/graphql?query=%7Bviewer%7D", status: 200, responseBody: "ok" },
  ];
  const result = groupEndpoints(records);
  expect(result.map(e => e.graphql).sort()).toEqual(["Named", "Viewer", "anonymous"]);
  expect(result.find(e => e.graphql === "Viewer")?.body).toEqual(["id"]);
  expect(result.find(e => e.graphql === "Viewer")?.sample).toEqual({ status: 204, body: "" });
  expect(result.find(e => e.graphql === "Named")?.sample?.body.length).toBe(500);
});

test("groups repeated GraphQL operations and merges variable names and statuses", () => {
  const result = groupEndpoints([
    { method: "POST", url: "https://api.example.test/graphql", requestBody: JSON.stringify({ query: "query Viewer($id: ID!) { viewer(id: $id) { name } }", variables: { id: 1 } }), status: 200, responseBody: "first" },
    { method: "POST", url: "https://api.example.test/graphql", requestBody: JSON.stringify({ query: "query Viewer($cursor: String) { viewer { name } }", variables: { cursor: "private-cursor" } }), status: 503, responseBody: "second" },
  ]);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ graphql: "Viewer", count: 2, body: ["cursor", "id"], statuses: [200, 503] });
  expect(JSON.stringify(result)).not.toContain("private-cursor");
});

test("prefers a nonempty successful response sample after an empty response", () => {
  const result = groupEndpoints([
    { method: "GET", url: "https://api.example.test/items", status: 204, responseBody: "" },
    { method: "GET", url: "https://api.example.test/items", status: 200, responseBody: '{"items":[1]}' },
    { method: "GET", url: "https://api.example.test/items", status: 200, responseBody: "x".repeat(600) },
  ]);
  expect(result).toHaveLength(1);
  expect(result[0]?.count).toBe(3);
  expect(result[0]?.sample).toEqual({ status: 200, body: '{"items":[1]}' });
  expect(result[0]?.sample?.body.length).toBeLessThanOrEqual(500);
});
