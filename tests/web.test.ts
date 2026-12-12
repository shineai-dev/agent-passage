import { Readable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { createWebTools } from "../src/tools/web.js";

const mock = vi.hoisted(() => ({ lookup: vi.fn(), get: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mock.lookup }));
vi.mock("node:http", () => ({ get: mock.get }));
vi.mock("node:https", () => ({ get: mock.get }));

const [fetch, extract] = createWebTools();
const ctx = { requestId: "r", sessionId: "s" };
beforeEach(() => {
  vi.resetAllMocks();
  mock.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
});
function reply(statusCode: number, headers: object, content = "") {
  mock.get.mockImplementationOnce((_options, cb) => {
    cb(Object.assign(Readable.from([Buffer.from(content)]), { statusCode, headers }));
    return new Readable();
  });
}
it("returns raw text and connects directly to the validated IP", async () => {
  reply(200, { "content-type": "text/plain" }, "hello");
  expect(await fetch.execute({ url: "https://example.org:8443/a?q=1" }, ctx))
    .toMatchObject({ content: "hello", status: 200, bytes: 5 });
  expect(mock.get.mock.calls[0][0]).toMatchObject({
    hostname: "8.8.8.8", servername: "example.org", port: "8443",
    headers: { host: "example.org:8443" }, path: "/a?q=1", agent: false,
  });
});
it("checks all DNS answers again after a relative redirect", async () => {
  reply(302, { location: "/else" });
  mock.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
    .mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }]);
  await expect(fetch.execute({ url: "http://example.org" }, ctx)).rejects.toThrow();
  expect(mock.get).toHaveBeenCalledTimes(1);
});
it.each(["file:///x", "http://u:p@example.org", "http://127.1", "http://[::ffff:127.0.0.1]", "http://[2002::1]", "http://192.0.2.1"])("blocks %s", async url => {
  await expect(fetch.execute({ url }, ctx)).rejects.toThrow();
  expect(mock.get).not.toHaveBeenCalled();
});
it("extracts inert title and body for both inputs", async () => {
  const html = "<head><title>A &amp; B</title></head><body><script>bad()</script><p>Hello <b>world</b></p></body>";
  reply(200, {}, html);
  for (const input of [{ html }, { url: "https://example.org" }]) {
    expect(await extract.execute(input, ctx)).toMatchObject({ title: "A & B", text: "Hello world" });
  }
});
it("rejects unknown properties and ambiguous inputs", async () => {
  for (const input of [{}, { html: "", url: "http://example.org" }, { html: "a", extra: true }]) {
    await expect(extract.execute(input, ctx)).rejects.toThrow();
  }
});
it("limits streamed bytes and redirects", async () => {
  reply(200, {}, "x".repeat(1024 * 1024 + 1));
  await expect(fetch.execute({ url: "https://example.org" }, ctx)).rejects.toThrow();
  for (let i = 0; i < 8; i++) reply(302, { location: "/" });
  await expect(fetch.execute({ url: "https://example.org" }, ctx)).rejects.toThrow(/redirect/i);
});
it("cancels during DNS", async () => {
  mock.lookup.mockReturnValue(new Promise(() => {}));
  const controller = new AbortController();
  const pending = fetch.execute({ url: "https://example.org" }, { ...ctx, signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(mock.get).not.toHaveBeenCalled();
});

it("applies the total deadline even while DNS is pending", async () => {
  const timeout = new AbortController();
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  try {
    mock.lookup.mockReturnValue(new Promise(() => {}));
    const pending = fetch.execute({ url: "https://example.org" }, ctx);
    expect(deadline).toHaveBeenCalledWith(10_000);
    timeout.abort(new Error("deadline exceeded"));
    await expect(pending).rejects.toThrow("deadline exceeded");
    expect(mock.get).not.toHaveBeenCalled();
  } finally {
    deadline.mockRestore();
  }
});
