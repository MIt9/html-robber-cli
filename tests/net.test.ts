import { expect, test } from "bun:test";
import { pairedExt, startSvc } from "./helpers";

const RECORD = {
  method: "POST", url: "https://api.example.test/login?sessionToken=private-query", status: 200,
  requestHeaders: { Authorization: "Bearer private-auth", Cookie: "session=private-cookie", "X-CSRF-Token": "private-csrf", "Content-Type": "application/x-www-form-urlencoded" },
  requestBody: "email=alice%40example.test&password=private-password",
  responseHeaders: { "Set-Cookie": "sid=private-set-cookie; Path=/" },
  responseBody: '{"token":"private-response-token","ok":true}',
};

test("net show redacts by default and never stores raw records, while --raw is ephemeral", async () => {
  const svc = await startSvc();
  try {
    await pairedExt(svc, { tools: { netShow: () => ({ recordingId: "rec-test", requests: [RECORD] }) } });
    const safe = await svc.run("net", "show");
    expect(safe.code).toBe(0);
    const safeText = JSON.stringify(safe.json);
    expect(safe.json.requests[0].needs).toEqual({ cookies: ["session"], headers: ["authorization", "x-csrf-token"] });
    for (const secret of ["private-query", "private-auth", "private-cookie", "private-csrf", "private-password", "private-set-cookie", "private-response-token"]) expect(safeText).not.toContain(secret);
    expect(safeText).toContain("***");

    const job = (await svc.run("queue", "list")).json.jobs.find((j: any) => j.tool === "netShow");
    const stored = JSON.stringify((await svc.run("queue", "show", String(job.id))).json);
    for (const secret of ["private-query", "private-auth", "private-cookie", "private-csrf", "private-password", "private-set-cookie", "private-response-token", "alice@example.test"]) expect(stored).not.toContain(secret);
    expect(stored).not.toContain('"requests"');

    const raw = await svc.run("net", "show", "--raw");
    expect(JSON.stringify(raw.json)).toContain("private-auth");
    const rawJob = (await svc.run("queue", "list")).json.jobs.find((j: any) => j.tool === "netShow");
    const rawStored = JSON.stringify((await svc.run("queue", "show", String(rawJob.id))).json);
    expect(rawStored).not.toContain("private-auth");
    expect(rawStored).not.toContain('"requests"');
  } finally { await svc.stop(); }
});

test("net show --summary groups records into redacted endpoint facts", async () => {
  const svc = await startSvc();
  try {
    await pairedExt(svc, { tools: { netShow: () => ({ recordingId: "rec-test", requests: [RECORD] }) } });
    const result = await svc.run("net", "show", "--summary");
    expect(result.code).toBe(0);
    expect(result.json.endpoints).toMatchObject([{ method: "POST", path: "/login", body: ["email", "password"], needs: { cookies: ["session"], headers: ["authorization", "x-csrf-token"] } }]);
    expect(JSON.stringify(result.json)).not.toContain("private-");
  } finally { await svc.stop(); }
});

test("net show --summary --text includes grouped parameters, statuses, GraphQL name, and redacted sample", async () => {
  const svc = await startSvc();
  const records = [
    {
      method: "GET", url: "https://api.example.test/users/17?page=2", status: 200,
      requestHeaders: { Cookie: "session=private-cookie", "X-CSRF-Token": "private-csrf" },
      responseBody: '{"access_token":"private-token","items":[1]}',
    },
    {
      method: "POST", url: "https://api.example.test/graphql", status: 201,
      requestBody: JSON.stringify({ operationName: "Viewer", query: "query Viewer { viewer { id } }", variables: { userId: 17 } }),
      responseBody: '{"data":{"viewer":{"id":17}}}',
    },
  ];
  try {
    await pairedExt(svc, { tools: { netShow: () => ({ recordingId: "rec-text", requests: records }) } });
    const result = await svc.run("net", "show", "--summary", "--text");
    expect(result.code).toBe(0);
    expect(result.out).toContain("GET api.example.test/users/{id}");
    expect(result.out).toContain("Query params: page");
    expect(result.out).toContain("Needs: cookies session; headers x-csrf-token");
    expect(result.out).toContain("Statuses: 200");
    expect(result.out).toContain('Sample response (200): {"access_token":"***","items":[1]}');
    expect(result.out).toContain("GraphQL: Viewer");
    for (const secret of ["private-cookie", "private-csrf", "private-token"]) expect(result.out).not.toContain(secret);
  } finally { await svc.stop(); }
});

test("truncated captured bodies are absent from normal output, summary, and queue storage", async () => {
  const svc = await startSvc();
  const truncated = {
    method: "POST", url: "https://api.example.test/login", status: 200,
    requestHeaders: { "Content-Type": "application/json" },
    requestBody: '{"profile":"' + "x".repeat(4096) + '","password":"plain-secret',
    requestBodyTruncated: true,
    responseHeaders: { "Content-Type": "application/json" },
    responseBody: '{"access_token":"plain-response-secret',
    responseBodyTruncated: true,
  };
  try {
    await pairedExt(svc, { tools: { netShow: () => ({ recordingId: "rec-truncated", requests: [truncated] }) } });
    const result = await svc.run("net", "show");
    const json = JSON.stringify(result.json);
    expect(json).not.toContain("plain-secret");
    expect(json).not.toContain("plain-response-secret");
    expect(result.json.requests[0]).toMatchObject({ requestBodyTruncated: true, responseBodyTruncated: true });
    expect(result.json.requests[0].requestBody).toBeUndefined();
    expect(result.json.requests[0].responseBody).toBeUndefined();
    const summary = await svc.run("net", "show", "--summary");
    expect(JSON.stringify(summary.json)).not.toContain("plain-secret");
    const job = (await svc.run("queue", "list")).json.jobs.find((j: any) => j.tool === "netShow");
    const stored = JSON.stringify((await svc.run("queue", "show", String(job.id))).json);
    expect(stored).not.toContain("plain-secret");
    expect(stored).not.toContain("plain-response-secret");
  } finally { await svc.stop(); }
});

test("record start forwards its validated filter and stop returns count", async () => {
  const svc = await startSvc();
  try {
    const seen: any[] = [];
    await pairedExt(svc, { tools: {
      netRecordStart: (args: any) => { seen.push(["start", args]); return { recordingId: "rec-2", filter: args.filter }; },
      netRecordStop: (args: any) => { seen.push(["stop", args]); return { recordingId: "rec-2", requests: 3 }; },
    } });
    expect((await svc.run("net", "record", "start", "--filter", "xhr,doc")).json).toEqual({ recordingId: "rec-2", filter: ["xhr", "doc"] });
    expect((await svc.run("net", "record", "stop", "rec-2")).json).toEqual({ recordingId: "rec-2", requests: 3 });
    expect(seen).toEqual([["start", { filter: ["xhr", "doc"] }], ["stop", { id: "rec-2" }]]);
    const jobs = (await svc.run("queue", "list")).json.jobs.filter((j: any) => j.tool.startsWith("netRecord"));
    expect(jobs.map((j: any) => j.kind)).toEqual(["write", "write"]);
  } finally { await svc.stop(); }
});
