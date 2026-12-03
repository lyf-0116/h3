import { readBody } from "../src/index.ts";
import { proxyRequest } from "../src/utils/proxy.ts";
import { describeMatrix } from "./_setup.ts";

describeMatrix("request body byte cache", (t, { it, expect }) => {
  // Node mode proxies to the real loopback server (`t.url`) so the forwarded
  // request crosses the actual HTTP framing path; web mode uses an internal
  // sub-request. Same helper as `proxy-response.test.ts`.
  const upstream = () => (t.target === "node" ? `${t.url}/upstream` : "/upstream");

  function multipartPayload(boundary: string, fileBytes: Uint8Array): Uint8Array<ArrayBuffer> {
    const encode = new TextEncoder();
    const head = encode.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="field"\r\n\r\nvalue\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = encode.encode(`\r\n--${boundary}--\r\n`);
    const payload = new Uint8Array(head.length + fileBytes.length + tail.length);
    payload.set(head, 0);
    payload.set(fileBytes, head.length);
    payload.set(tail, head.length + fileBytes.length);
    return payload;
  }

  it("allows a logging middleware and the handler to read the same JSON body", async () => {
    let logged: unknown;
    let contextHasBody = false;
    t.app.use(async (event, next) => {
      if (event.url.pathname === "/api") {
        logged = await readBody(event);
        contextHasBody = "body" in event.context || "bodyBytes" in event.context;
      }
      await next();
    });
    t.app.post("/api", async (event) => {
      const body = await readBody(event);
      return { logged, body };
    });

    const payload = { hello: "world", n: 42, nested: { ok: true } };
    const res = await t.fetch("/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.body).toEqual(payload);
    expect(json.logged).toEqual(payload);
    // The cache lives in a private event slot, never in `event.context`.
    expect(contextHasBody).toBe(false);
  });

  it("returns the same parsed body on repeated readBody calls with mixed parsers", async () => {
    t.app.post("/repeat", async (event) => {
      const first = await readBody(event);
      const second = await readBody(event);
      const asText = await readBody(event, { type: "text" });
      const asJson = await readBody(event, { type: "json" });
      return { first, second, asText, asJson };
    });

    const text = '{"a":1,"b":"中文"}';
    const res = await t.fetch("/repeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: text,
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.first).toEqual({ a: 1, b: "中文" });
    expect(json.second).toEqual({ a: 1, b: "中文" });
    expect(json.asText).toBe(text);
    expect(json.asJson).toEqual({ a: 1, b: "中文" });
  });

  it("survives middleware read, handler re-read, and proxy in one request", async () => {
    t.app.all("/upstream", async (event) => {
      const bytes = new Uint8Array(await event.req.arrayBuffer());
      return new Response(bytes, {
        headers: { "content-type": "application/json" },
      });
    });
    t.app.use(async (event, next) => {
      if (event.url.pathname === "/chain") {
        await readBody(event); // logging middleware
      }
      await next();
    });
    t.app.all("/chain", async (event) => {
      const body = await readBody(event); // handler reads again
      expect(body).toMatchObject({ ok: true, n: 7 });
      return proxyRequest(event, upstream()); // must replay cached bytes
    });

    const payload = JSON.stringify({ ok: true, n: 7, note: "chain" });
    const res = await t.fetch("/chain", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(payload);
  });

  it("shares the byte cache between repeated formData reads", async () => {
    const boundary = "----h3bodycacheform";
    const payload = multipartPayload(boundary, new Uint8Array([1, 2, 3]));
    let middlewareForm: unknown;
    t.app.use(async (event, next) => {
      if (event.url.pathname === "/form") {
        middlewareForm = await readBody(event, { type: "formData" });
      }
      await next();
    });
    t.app.post("/form", async (event) => {
      const handlerForm = await readBody(event, { type: "formData" });
      return { middlewareForm, handlerForm };
    });

    const res = await t.fetch("/form", {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: payload,
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.middlewareForm).toMatchObject({ field: "value" });
    expect(json.handlerForm).toMatchObject({ field: "value" });
    expect(json.handlerForm.file).toBeTruthy();
  });

  it("forwards the cached JSON body to the upstream after a middleware read", async () => {
    t.app.all("/upstream", async (event) => {
      return {
        contentLength: event.req.headers.get("content-length"),
        body: await event.req.text(),
      };
    });
    t.app.use(async (event, next) => {
      if (event.url.pathname === "/proxy-json") {
        await readBody(event);
      }
      await next();
    });
    t.app.all("/proxy-json", (event) => proxyRequest(event, upstream()));

    const payload = JSON.stringify({ a: 1, b: "中文", c: [1, 2, 3] });
    const payloadBytes = new TextEncoder().encode(payload);
    const res = await t.fetch("/proxy-json", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
    });

    expect(res.status).toBe(200);
    const upstreamBody = await res.json();
    expect(upstreamBody.body).toBe(payload);
    // On a real socket (node matrix) the rebuilt byte body is framed with the
    // correct length even though the inbound content-length was dropped.
    if (t.target === "node") {
      expect(upstreamBody.contentLength).toBe(String(payloadBytes.length));
    }
  });

  it("replays a multipart body with binary file parts byte-for-byte", async () => {
    const boundary = "----h3bodycachebinary";
    // Arbitrary bytes that are not valid UTF-8: a text()/re-encode round trip
    // would change their length and corrupt the uploaded file.
    const fileBytes = new Uint8Array([
      0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x80, 0x7f, 0x41, 0x0a, 0x0d, 0x09,
    ]);
    const payload = multipartPayload(boundary, fileBytes);

    t.app.all("/upstream", async (event) => {
      const bytes = new Uint8Array(await event.req.arrayBuffer());
      return new Response(bytes);
    });
    t.app.all("/proxy-multipart", async (event) => {
      const form = (await readBody(event, { type: "formData" })) as Record<string, unknown>;
      expect(form.field).toBe("value");
      expect(form.file).toBeTruthy();
      return proxyRequest(event, upstream());
    });

    const res = await t.fetch("/proxy-multipart", {
      method: "POST",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: payload,
    });

    expect(res.status).toBe(200);
    const forwarded = new Uint8Array(await res.arrayBuffer());
    expect(forwarded).toEqual(payload);
  });

  it("forwards an empty body that was read (and cached) as empty", async () => {
    t.app.all("/upstream", async (event) => ({
      contentLength: event.req.headers.get("content-length"),
      body: await event.req.text(),
    }));
    t.app.all("/proxy-empty", async (event) => {
      const parsed = await readBody(event);
      expect(parsed).toBeUndefined();
      const text = await readBody(event, { type: "text" });
      expect(text).toBe("");
      return proxyRequest(event, upstream());
    });

    const res = await t.fetch("/proxy-empty", { method: "POST" });
    expect(res.status).toBe(200);
    const upstreamBody = await res.json();
    expect(upstreamBody.body).toBe("");
  });

  it("still streams the original body when nothing was read beforehand", async () => {
    t.app.all("/upstream", async (event) => ({ body: await event.req.text() }));
    t.app.all("/proxy-stream", (event) => proxyRequest(event, upstream()));

    const res = await t.fetch("/proxy-stream", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "streamed without a prior read",
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      body: "streamed without a prior read",
    });
  });
});
