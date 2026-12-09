import { html, HTTPResponse, noContent } from "../src/index.ts";
import { describeMatrix } from "./_setup.ts";

describeMatrix("event response", (t, { it, describe, expect }) => {
  async function webResponseToPlain(res: Response) {
    return {
      status: res.status,
      statusText: res.statusText,
      body: await res.text(),
      headers: Object.fromEntries(res.headers.entries()),
    };
  }

  describe("content response", () => {
    it("sets status 200 as default", async () => {
      t.app.all("/test", () => "text");

      const res = await t.fetch("/test", {
        method: "POST",
      });

      expect(await webResponseToPlain(res)).toMatchObject({
        status: 200,
        statusText: "",
        body: "text",
        headers:
          t.target === "web"
            ? {}
            : {
                connection: "keep-alive",
                // "content-length": "4",
                date: expect.any(String),
                "keep-alive": "timeout=5",
              },
      });
    });

    it("override status and statusText", async () => {
      t.app.all("/test", (event) => {
        event.res.status = 418;
        event.res.statusText = "custom-status";
        return "text";
      });

      const res = await t.fetch("/test", {
        method: "POST",
        body: "",
      });

      expect(await webResponseToPlain(res)).toMatchObject({
        status: 418,
        statusText: "custom-status",
        body: "text",
        headers:
          t.target === "web"
            ? {}
            : {
                connection: "keep-alive",
                // "content-length": "4",
                date: expect.any(String),
                "keep-alive": "timeout=5",
              },
      });
    });
  });

  describe("HTTPResponse", () => {
    it("keeps the status staged on event.res when the response has none", async () => {
      t.app.get("/test", (event) => {
        event.res.status = 201;
        event.res.statusText = "Created";
        return html`<p>hi</p>`;
      });

      const res = await t.fetch("/test");

      expect(await webResponseToPlain(res)).toMatchObject({
        status: 201,
        statusText: "Created",
        body: "<p>hi</p>",
      });
    });

    it("own status wins over the one staged on event.res", async () => {
      t.app.get("/test", (event) => {
        event.res.status = 201;
        return new HTTPResponse("hi", { status: 418, statusText: "teapot" });
      });

      const res = await t.fetch("/test");

      expect(await webResponseToPlain(res)).toMatchObject({
        status: 418,
        statusText: "teapot",
        body: "hi",
      });
    });
  });

  describe("no content response", () => {
    it("sets status 204 as default", async () => {
      t.app.all("/test", () => {
        return noContent();
      });

      const res = await t.fetch("/test", {
        method: "POST",
      });

      expect(await webResponseToPlain(res)).toMatchObject({
        status: 204,
        statusText: "No Content",
        body: "",
        headers: {},
      });
    });

    it("does not label a non-204 status as No Content", async () => {
      // e.g. `handleCors` with `preflight: { statusCode: 200 }`
      t.app.all("/test", () => noContent(200));

      const res = await t.fetch("/test", { method: "POST" });

      expect(res.status).toBe(200);
      expect(res.statusText).toBe("");
    });

    it("override status and statusText with setResponseStatus method", async () => {
      t.app.all("/test", (event) => {
        event.res.status = 418;
        event.res.statusText = "status-text";
        return "";
      });

      const res = await t.fetch("/test", {
        method: "POST",
        body: "",
      });

      expect(await webResponseToPlain(res)).toMatchObject({
        status: 418,
        statusText: "status-text",
        body: "",
        headers: {},
      });
    });

    it("does not sets content-type for 304", async () => {
      t.app.all("/test", (event) => {
        event.res.status = 304;
        event.res.statusText = "Not Modified";
        return "";
      });

      const res = await t.fetch("/test");

      expect(await webResponseToPlain(res)).toMatchObject({
        status: 304,
        statusText: "Not Modified",
        body: "",
        headers: {},
      });
    });
  });

  describe("no-content egress parity", () => {
    it("hand-built Response and noContent() serialize identically (GET and HEAD)", async () => {
      t.app.get("/self-204", () => new Response(null, { status: 204 }));
      t.app.get("/ready-204", () => noContent());

      for (const method of ["GET", "HEAD"] as const) {
        const [self, ready] = await Promise.all([
          t.fetch("/self-204", { method }),
          t.fetch("/ready-204", { method }),
        ]);

        expect(self.status).toBe(204);
        expect(ready.status).toBe(204);
        // The hand-built Response starts with an empty reason phrase; egress
        // canonicalization fills the standard phrase on both paths.
        expect(self.statusText).toBe("No Content");
        expect(ready.statusText).toBe("No Content");
        expect(await self.arrayBuffer()).toEqual(new ArrayBuffer(0));
        expect(await ready.arrayBuffer()).toEqual(new ArrayBuffer(0));
        expect(self.headers.get("content-length")).toBeNull();
        expect(ready.headers.get("content-length")).toBeNull();

        const stripDate = (res: Response) =>
          Object.fromEntries([...res.headers.entries()].filter(([name]) => name !== "date"));
        expect(stripDate(self)).toEqual(stripDate(ready));
      }
    });

    it("canonicalizes the staged-status + null return path for 204", async () => {
      t.app.get("/staged-204-null", (event) => {
        event.res.status = 204;
        return null;
      });

      const res = await t.fetch("/staged-204-null");
      expect(res.status).toBe(204);
      expect(res.statusText).toBe("No Content");
      // `null` used to route through the frozen `content-length: 0` headers;
      // RFC 9110 forbids Content-Length on 204 and the body is empty.
      expect(res.headers.get("content-length")).toBeNull();
      expect(await res.text()).toBe("");
    });

    it("keeps 304 reason and empty body on both construction paths", async () => {
      t.app.get("/self-304", () => new Response(null, { status: 304 }));
      t.app.get("/ready-304", () => noContent(304));

      const [self, ready] = await Promise.all([t.fetch("/self-304"), t.fetch("/ready-304")]);
      expect(self.status).toBe(304);
      expect(ready.status).toBe(304);
      expect(self.statusText).toBe("Not Modified");
      expect(ready.statusText).toBe("Not Modified");
      expect(await self.text()).toBe("");
      expect(await ready.text()).toBe("");
    });
  });
});
