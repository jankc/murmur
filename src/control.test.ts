// Control API request guards (DNS rebinding / CSRF) — rejected before any dependency is touched.
import { test, expect, describe } from "bun:test";
import { connect } from "node:net";
import { isLocalHost, startControl } from "./control.ts";
import type { Config } from "./config.ts";

describe("isLocalHost", () => {
  test("accepts loopback names with or without a port", () => {
    for (const h of ["localhost", "localhost:7461", "127.0.0.1", "127.0.0.1:7461", "[::1]", "[::1]:7461", "LocalHost:80"]) {
      expect(isLocalHost(h)).toBe(true);
    }
  });

  test("rejects anything else, including lookalikes and a missing header", () => {
    for (const h of ["evil.example", "evil.example:7461", "127.0.0.1.evil.example", "localhost.evil.example", "localhostx", "127.0.0.1:", "::1", "127.0.0.1@evil.example", ""]) {
      expect(isLocalHost(h)).toBe(false);
    }
    expect(isLocalHost(null)).toBe(false);
  });
});

/** Raw HTTP/1.1 GET with an arbitrary Host header (fetch() won't reliably let us spoof it). */
function rawGet(port: number, host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    const sock = connect(port, "127.0.0.1", () => sock.write(`GET /nope HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
    sock.on("data", (d) => (out += d));
    sock.on("end", () => resolve(out));
    sock.on("error", reject);
  });
}

test("the server answers 403 to a foreign Host and passes a loopback Host through to routing", async () => {
  const server = startControl({ cfg: { port: 0 } as unknown as Config } as unknown as Parameters<typeof startControl>[0]);
  const port = server.port!;
  try {
    expect((await rawGet(port, "evil.example")).startsWith("HTTP/1.1 403")).toBe(true);
    expect((await rawGet(port, `127.0.0.1:${port}`)).startsWith("HTTP/1.1 404")).toBe(true); // unknown route → reached the router
  } finally {
    server.stop(true);
  }
});
