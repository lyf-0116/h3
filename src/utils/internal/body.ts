import { EmptyObject } from "./obj.ts";
import { hasProp } from "./object.ts";

import type { HTTPEvent } from "../../event.ts";

// Private symbol slot holding the raw bytes of the first body read on an
// event. The key lives on the event instance (never `event.context`), stays
// stable when `assertBodySize()` swaps `event.req` for a size-limited proxy,
// and uses the global symbol registry so bundled/duplicate module copies
// share the same slot. The value is always a `Uint8Array` once the body has
// been read — including a zero-length one — so slot presence distinguishes
// "read and empty" from "never read".
const kRequestBodyBytes: unique symbol = /* @__PURE__ */ Symbol.for(
  "h3.internal.body.requestBytes",
);

/**
 * Return the exact request bytes captured by the first body read on this
 * event, or `undefined` when the body has not been read through the cached
 * reader.
 */
export function getCachedRequestBodyBytes(event: HTTPEvent): Uint8Array<ArrayBuffer> | undefined {
  const cached = (event as unknown as Record<symbol, unknown>)[kRequestBodyBytes];
  return cached instanceof Uint8Array ? (cached as Uint8Array<ArrayBuffer>) : undefined;
}

/**
 * Read the request body as raw bytes and cache them in the event's private
 * slot. The first read consumes the underlying request stream; every later
 * call (including a different `readBody` parser or `proxyRequest()`) reuses
 * the cached bytes instead of touching the consumed stream. Caching bytes —
 * not decoded text — keeps multipart payloads with binary file parts
 * byte-for-byte identical when replayed.
 */
export async function readCachedRequestBodyBytes(
  event: HTTPEvent,
): Promise<Uint8Array<ArrayBuffer>> {
  const cached = getCachedRequestBodyBytes(event);
  if (cached !== undefined) {
    return cached;
  }
  const bytes = new Uint8Array(await event.req.arrayBuffer());
  (event as unknown as Record<symbol, unknown>)[kRequestBodyBytes] = bytes;
  return bytes;
}

export function parseURLEncodedBody(body: string): unknown {
  return collectEntries(new URLSearchParams(body).entries());
}

export function parseFormData(form: FormData): unknown {
  return collectEntries(form.entries());
}

// Collect key/value entries into an object, keeping repeated keys as arrays
// (e.g. multi-selects or `foo=1&foo=2`) instead of dropping earlier values.
function collectEntries(entries: IterableIterator<[string, unknown]>): unknown {
  const parsed: Record<string, any> = new EmptyObject();
  for (const [key, value] of entries) {
    if (hasProp(parsed, key)) {
      if (!Array.isArray(parsed[key])) {
        parsed[key] = [parsed[key]];
      }
      parsed[key].push(value);
    } else {
      parsed[key] = value;
    }
  }
  return parsed as unknown;
}
