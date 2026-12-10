import { z } from "zod/v4";
import net from "node:net";
import { defineValidatedHandler, getQuery, proxyRequest } from "../src/index.ts";
import { describeMatrix } from "./_setup.ts";

const callbackQuery = z.object({
  id: z.string(),
  amount: z.coerce.number().optional(),
  flag: z.string().default("on"),
  tag: z.union([z.string(), z.array(z.string())]).optional(),
});

const cases = [
  "?id=001&sig=duplicate&tag=a&mid=1&tag=b",
  "?id=002&sig=plus&plus=a%2Bb&space=a+b",
  "?id=003&sig=quote&quote=%22raw%22&mixed=q1!2%25%22%27",
  "?id=004&sig=numeric&2=two&1=one&10=ten",
];

describeMatrix("callback query preservation", (t, { it, expect }) => {
  it("keeps the raw search for signatures, cache keys and forwarding", async () => {
    const seen: { search: string; reqUrl: string; query: unknown }[] = [];

    t.app.get("/downstream", (event) => ({
      search: event.url.search,
      reqUrl: event.req.url,
    }));

    t.app.get(
      "/callback",
      defineValidatedHandler({
        validate: { query: callbackQuery },
        handler: (event) => {
          seen.push({
            search: event.url.search,
            reqUrl: event.req.url,
            query: getQuery(event),
          });
          return proxyRequest(event, `/downstream${event.url.search}`);
        },
      }),
    );

    for (const search of cases) {
      const res = await t.fetch(`/callback${search}`);
      expect(res.status).toBe(200);
      const downstream = await res.json();
      expect(downstream.search).toBe(search);
      expect(new URL(downstream.reqUrl).search).toBe(search);

      const record = seen.at(-1)!;
      expect(record.search).toBe(search);
      expect(new URL(record.reqUrl).search).toBe(search);
      expect(record.query).toMatchObject({ flag: "on" });
      expect(record.query).not.toHaveProperty("sig");
      expect(record.query).not.toHaveProperty("mid");
    }
  });

  it("records the same address and outcome across retries", async () => {
    const records: string[] = [];
    t.app.get(
      "/retry",
      defineValidatedHandler({
        validate: { query: callbackQuery },
        handler: (event) => {
          records.push(event.url.href);
          return { search: event.url.search, query: getQuery(event) };
        },
      }),
    );

    const search = "?id=005&sig=retry&tag=x&mid=2&tag=y&quote=%22q%22";
    for (let i = 0; i < 3; i++) {
      const res = await t.fetch(`/retry${search}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ search });
    }
    expect(records).toHaveLength(3);
    expect(new Set(records).size).toBe(1);
  });

  it("keeps validation errors unchanged", async () => {
    t.app.get(
      "/invalid",
      defineValidatedHandler({
        validate: { query: z.object({ id: z.string().min(3) }) },
        handler: () => "ok",
      }),
    );
    const res = await t.fetch("/invalid?id=x&sig=raw");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      status: 400,
      statusText: "Validation failed",
      data: { message: "Validation failed", issues: [{ path: ["id"] }] },
    });
  });

  it.skipIf(t.target === "web")("keeps literal raw query bytes from the wire", async () => {
    const search = `?id=006&sig=literal&q="a"&s='b'&plus=a+b&tag=x&tag=y`;
    t.app.get(
      "/literal",
      defineValidatedHandler({
        validate: { query: callbackQuery },
        handler: (event) => ({
          search: event.url.search,
          href: event.url.href,
          reqUrl: event.req.url,
          rawNodeUrl: event.runtime?.node?.req?.url,
          query: getQuery(event),
        }),
      }),
    );

    const port = Number(new URL(t.url!).port);
    const body = await new Promise<any>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1");
      const chunks: Buffer[] = [];
      socket.on("connect", () =>
        socket.write(`GET /literal${search} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`),
      );
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("close", () => {
        const raw = Buffer.concat(chunks);
        resolve(JSON.parse(raw.subarray(raw.indexOf("\r\n\r\n") + 4).toString()));
      });
      socket.on("error", reject);
    });

    expect(body.search).toBe(search);
    expect(body.href).toContain(search);
    expect(body.reqUrl).toContain(search);
    expect(body.rawNodeUrl).toBe(`/literal${search}`);
    expect(body.query).toMatchObject({ id: "006", flag: "on" });
  });

  it.skipIf(t.target === "web")("forwards literal raw bytes to an internal target", async () => {
    const search = `?id=007&sig=forward&q="a"&tag=x&tag=y`;
    t.app.get("/literal-downstream", (event) => ({
      search: event.url.search,
      reqUrl: event.req.url,
    }));
    t.app.get(
      "/literal-forward",
      defineValidatedHandler({
        validate: { query: callbackQuery },
        handler: (event) => proxyRequest(event, `/literal-downstream${event.url.search}`),
      }),
    );

    const port = Number(new URL(t.url!).port);
    const body = await new Promise<any>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1");
      const chunks: Buffer[] = [];
      socket.on("connect", () =>
        socket.write(
          `GET /literal-forward${search} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`,
        ),
      );
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("close", () => {
        const raw = Buffer.concat(chunks);
        resolve(JSON.parse(raw.subarray(raw.indexOf("\r\n\r\n") + 4).toString()));
      });
      socket.on("error", reject);
    });

    expect(body.search).toBe(search);
    expect(body.reqUrl).toContain(search);
  });
});
