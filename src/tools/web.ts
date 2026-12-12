import { lookup } from "node:dns/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import type { LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { compile } from "html-to-text";
import ipaddr from "ipaddr.js";
import type { CatalogTool } from "./catalog.js";
import { validateJsonSchema } from "./executor.js";

const maxBytes = 256 * 1024;
const maxUrlLength = 8192;
const maxRedirects = 5;
const urlInput = { type: "string", minLength: 1, maxLength: maxUrlLength };
const fetchSchema = {
  type: "object", required: ["url"], properties: { url: urlInput }, additionalProperties: false,
};
const extractSchema = {
  type: "object", minProperties: 1, maxProperties: 1, additionalProperties: false,
  properties: { url: urlInput, html: { type: "string", maxLength: maxBytes } },
};

function requirePublic(address: string) {
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") throw new Error("Public IP address required.");
  // Limit IPv6 to the globally allocated unicast block after excluding special ranges.
  if (ip instanceof ipaddr.IPv6 && (ip.parts[0]! >> 13) !== 1) {
    throw new Error("Public IPv6 address required.");
  }
}

async function resolvePublic(host: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (isIP(host)) {
    requirePublic(host);
    return host;
  }
  const answers = await new Promise<LookupAddress[]>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    lookup(host, { all: true }).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", cancel));
  });
  if (!answers.length) throw new Error("DNS returned no addresses.");
  for (const answer of answers) requirePublic(answer.address);
  return answers[0]!.address;
}

async function fetchPage(raw: string, caller?: AbortSignal) {
  const deadline = AbortSignal.timeout(10_000);
  const signal = caller ? AbortSignal.any([deadline, caller]) : deadline;
  let url = new URL(raw);
  for (let redirects = 0; ; redirects++) {
    if (url.href.length > maxUrlLength || !["http:", "https:"].includes(url.protocol)
      || url.username || url.password) throw new Error("Expected HTTP(S) URL without credentials.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const address = await resolvePublic(host, signal);
    signal.throwIfAborted();
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({
        hostname: address, port: url.port || undefined, path: url.pathname + url.search,
        headers: { host: url.host, "accept-encoding": "identity" },
        ...(isIP(host) ? {} : { servername: host }),
        agent: false, signal, maxHeaderSize: 16 * 1024, rejectUnauthorized: true,
      }, resolve).once("error", reject);
    });
    try {
      const status = response.statusCode!;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        if (redirects >= maxRedirects) throw new Error("Too many redirects.");
        url = new URL(response.headers.location, url);
        continue;
      }
      if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
        throw new Error("Compressed responses are unsupported.");
      }
      if (Number(response.headers["content-length"]) > maxBytes) throw new Error("Response too large.");
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response) {
        signal.throwIfAborted();
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error("Response too large.");
        chunks.push(chunk);
      }
      signal.throwIfAborted();
      return { url: url.href, status, contentType: response.headers["content-type"] ?? null,
        bytes, content: Buffer.concat(chunks).toString("utf8") };
    } finally {
      response.destroy();
    }
  }
}

const titleText = compile({
  baseElements: { selectors: ["title"], returnDomByDefault: false },
  wordwrap: false,
});
const bodyText = compile({
  wordwrap: false,
  selectors: [
    ...["head", "title", "script", "style", "template", "noscript", "iframe", "img"]
      .map(selector => ({ selector, format: "skip" })),
    { selector: "a", options: { ignoreHref: true } },
  ],
});

export function createWebTools(): readonly CatalogTool[] {
  return [
    {
      name: "fetch_url", description: "GET a public URL and return its bounded UTF-8 source and response metadata.",
      minimumAccess: "read", inputSchema: fetchSchema,
      async execute(input, { signal }) {
        validateJsonSchema("fetch_url", fetchSchema, input);
        return fetchPage((input as { url: string }).url, signal);
      },
    },
    {
      name: "extract_content", description: "Extract the title and visible body text from a public URL or supplied HTML.",
      minimumAccess: "read", inputSchema: extractSchema,
      async execute(input, { signal }) {
        signal?.throwIfAborted();
        validateJsonSchema("extract_content", extractSchema, input);
        const source = input as { html: string } | { url: string };
        const html = "html" in source ? source.html : (await fetchPage(source.url, signal)).content;
        if (Buffer.byteLength(html) > maxBytes) throw new Error("HTML too large.");
        return { title: titleText(html), text: bodyText(html) };
      },
    },
  ];
}
