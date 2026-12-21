import {
    MAX_HTML_RESPONSE_BYTES,
    createPinnedLookup,
    isPublicIpAddress,
    parseArticle,
    resolvePublicAddresses,
} from "../articleParser.js";
import { parseArticleDocument } from "../articleParserWorker.js";
import parser from "../index.js";
import { Readability } from "@mozilla/readability";
import { DetachedWindowAPI } from "happy-dom";
import { createServer } from "node:http";
import { afterEach, beforeEach, expect, test, vi } from "vitest";


type UndiciFetchResponse = Awaited<ReturnType<typeof import("undici").fetch>>;

const { fetchMock, dnsLookupMock } = vi.hoisted(() => ({
    fetchMock: vi.fn(),
    dnsLookupMock: vi.fn(),
}));

vi.mock("undici", async (importOriginal) => {
    const actual = await importOriginal<typeof import("undici")>();
    return {
        ...actual,
        fetch: fetchMock,
    };
});

vi.mock("node:dns/promises", () => ({
    lookup: dnsLookupMock,
}));

let warnings: string[] = [];

function createResponse(
    body: string | ReadableStream<Uint8Array> | null,
    url: string,
    options: { status?: number; headers?: Record<string, string> } = {},
): UndiciFetchResponse {
    const response = new Response(body, {
        status: options.status ?? 200,
        headers: options.headers ?? {},
    });
    const hasContentType = Object.keys(options.headers ?? {})
        .some((name) => name.toLowerCase() === "content-type");
    if (!hasContentType && body !== null) {
        response.headers.delete("content-type");
    }
    Object.defineProperty(response, "url", { value: url });
    return response as unknown as UndiciFetchResponse;
}

function createHtmlResponse(
    html: string,
    url: string,
    headers: Record<string, string> = {},
): UndiciFetchResponse {
    return createResponse(html, url, { headers });
}

function longArticleBody(): string {
    const paragraphs = Array.from(
        { length: 8 },
        (_, index) => `<p>Paragraph ${index} ${"Lorem ipsum dolor sit amet consectetur adipiscing elit. ".repeat(12)}</p>`,
    ).join("");
    return `<article>${paragraphs}</article>`;
}

beforeEach(() => {
    fetchMock.mockReset();
    dnsLookupMock.mockReset();
    dnsLookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    warnings = [];
    vi.spyOn(console, "warn").mockImplementation((...args) => {
        warnings.push(args.map(String).join(" "));
    });
});

afterEach(() => {
    vi.restoreAllMocks();
});

test("maps scalar image and video metadata into the parser result", async () => {
    const pageUrl = "https://example.com/articles/story";
    const html = `<!doctype html><html><head>` +
        `<meta property="og:title" content="Example title">` +
        `<meta property="og:description" content="Example description">` +
        `<meta property="og:image" content="https://cdn.example.com/hero.jpg">` +
        `<meta property="og:video" content="https://cdn.example.com/video.mp4">` +
        `<meta property="og:video:type" content="video/mp4">` +
        `</head><body><main><p>Short text.</p></main></body></html>`;

    fetchMock.mockResolvedValue(createHtmlResponse(html, pageUrl, {
        "content-type": "text/html; charset = utf-8",
        "content-length": "2048",
    }));

    const result = await parseArticle(pageUrl, 5000);

    expect(result).toEqual({
        resolved_url: pageUrl,
        resolved_title: "Example title",
        excerpt: "Example description",
        word_count: 2,
        images: ["https://cdn.example.com/hero.jpg"],
        videos: ["https://cdn.example.com/video.mp4"],
        author: "",
        is_article: false,
        top_image_url: "https://cdn.example.com/hero.jpg",
        mime_type: "text/html",
        content_length: "2048",
        encoding: "utf-8",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(new URL(pageUrl));
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        method: "GET",
        redirect: "manual",
        dispatcher: expect.anything(),
        signal: expect.any(AbortSignal),
    });
    expect(dnsLookupMock).toHaveBeenCalledWith("example.com", {
        all: true,
        verbatim: true,
    });
});

test("uses empty defaults when optional metadata is missing", async () => {
    const pageUrl = "https://example.com/empty";
    fetchMock.mockResolvedValue(createHtmlResponse(
        "<html><head></head><body></body></html>",
        pageUrl,
    ));

    const result = await parseArticle(pageUrl, 5000);

    expect(result).toEqual({
        resolved_url: pageUrl,
        resolved_title: "",
        excerpt: "",
        word_count: 0,
        images: [],
        videos: [],
        author: "",
        is_article: false,
        top_image_url: "",
        mime_type: "",
        content_length: "",
        encoding: "",
    });
});

test("extracts a cleaned JSON-LD author byline through Readability", async () => {
    const pageUrl = "https://example.com/articles/author";
    const html = `<!doctype html>
        <html>
            <head>
                <title>Author test</title>
                <script type="application/ld+json">
                    {
                        "@context": "https://schema.org",
                        "@type": "Article",
                        "headline": "Author test",
                        "author": {
                            "@type": "Person",
                            "name": "  Ada   Lovelace  "
                        }
                    }
                </script>
            </head>
            <body>${longArticleBody()}</body>
        </html>`;

    fetchMock.mockResolvedValue(createHtmlResponse(html, pageUrl));

    const result = await parseArticle(pageUrl, 5000);

    expect(result?.author).toBe("Ada Lovelace");
    expect(result?.is_article).toBe(true);
});

test("counts words without counting repeated whitespace as empty tokens", async () => {
    const pageUrl = "https://example.com/articles/word-count";
    const paragraphs = Array.from(
        { length: 10 },
        () => "<p> alpha   beta   gamma   delta </p>",
    ).join("");
    const html = `<!doctype html><html><head><title>Word count</title></head>` +
        `<body><article>${paragraphs}</article></body></html>`;

    fetchMock.mockResolvedValue(createHtmlResponse(html, pageUrl));

    const result = await parseArticle(pageUrl, 5000);

    expect(result?.word_count).toBe(40);
});

test("uses manually validated redirects as the base for relative media URLs", async () => {
    const requestedUrl = "https://short.example.com/go";
    const resolvedUrl = "https://final.example.com/news/story/index.html";
    const html = `<!doctype html>
        <html>
            <head>
                <meta property="og:image" content="../media/hero.jpg">
            </head>
            <body></body>
        </html>`;

    fetchMock
        .mockResolvedValueOnce(createResponse(null, requestedUrl, {
            status: 302,
            headers: { location: resolvedUrl },
        }))
        .mockResolvedValueOnce(createHtmlResponse(html, resolvedUrl));

    const result = await parseArticle(requestedUrl, 5000);

    expect(result?.resolved_url).toBe(resolvedUrl);
    expect(result?.images).toEqual(["https://final.example.com/news/media/hero.jpg"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(new URL(requestedUrl));
    expect(fetchMock.mock.calls[1]?.[0]).toEqual(new URL(resolvedUrl));
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ redirect: "manual" });
    expect(dnsLookupMock.mock.calls.map(([hostname]) => hostname)).toEqual([
        "short.example.com",
        "final.example.com",
    ]);
});

test("re-validates each redirect target before fetching it", async () => {
    const requestedUrl = "https://short.example.com/go";
    fetchMock.mockResolvedValueOnce(createResponse(null, requestedUrl, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data" },
    }));

    await expect(parseArticle(requestedUrl, 5000)).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warnings.join("\n")).toContain("non-public address");
});

test("rejects non-http schemes and reserved IP literals before fetching", async () => {
    const unsafeUrls = [
        "file:///etc/passwd",
        "ftp://example.com/article",
        "javascript:alert(1)",
        "http://127.0.0.1/",
        "http://169.254.169.254/latest/meta-data",
        "http://10.0.0.1/",
        "http://172.16.0.1/",
        "http://192.168.1.1/",
        "http://100.64.0.1/",
        "http://[::1]/",
        "http://[fe80::1]/",
        "http://[fc00::1]/",
        "http://[::ffff:127.0.0.1]/",
    ];

    for (const unsafeUrl of unsafeUrls) {
        await expect(parseArticle(unsafeUrl, 5000)).resolves.toBeUndefined();
    }

    expect(fetchMock).not.toHaveBeenCalled();
    expect(dnsLookupMock).not.toHaveBeenCalled();
});

test("rejects DNS answers containing private or mixed addresses", async () => {
    dnsLookupMock.mockResolvedValueOnce([
        { address: "10.1.2.3", family: 4 },
    ]);

    await expect(parseArticle("https://intranet.example/article", 5000))
        .resolves.toBeUndefined();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnings.join("\n")).toContain("non-public address");

    await expect(resolvePublicAddresses("mixed.example", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
    ])).rejects.toThrow("non-public address");
});

test("pins validated addresses in the connector lookup", async () => {
    expect(isPublicIpAddress("93.184.216.34")).toBe(true);
    expect(isPublicIpAddress("169.254.169.254")).toBe(false);
    expect(isPublicIpAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
    expect(isPublicIpAddress("fe80::1")).toBe(false);
    expect(isPublicIpAddress("3fff::1")).toBe(false);
    expect(isPublicIpAddress("5f00::1")).toBe(false);
    expect(isPublicIpAddress("100:0:0:1::1")).toBe(false);
    expect(isPublicIpAddress("fec0::1")).toBe(false);
    expect(isPublicIpAddress("::ffff:0:0:1")).toBe(false);

    const addresses = await resolvePublicAddresses("public.example", async () => [
        { address: "93.184.216.34", family: 4 },
    ]);
    const pinnedLookup = createPinnedLookup(addresses);

    const allResult = await new Promise<unknown>((resolve) => {
        pinnedLookup("rebound.example", { all: true }, (error, result) => {
            resolve({ error, result });
        });
    });
    expect(allResult).toEqual({
        error: null,
        result: [{ address: "93.184.216.34", family: 4 }],
    });

    const singleResult = await new Promise<unknown>((resolve) => {
        pinnedLookup("rebound.example", {}, (error, address, family) => {
            resolve({ error, address, family });
        });
    });
    expect(singleResult).toEqual({
        error: null,
        address: "93.184.216.34",
        family: 4,
    });
});

test("stops consuming oversized HTML bodies even when content-length lies", async () => {
    const pageUrl = "https://example.com/huge";
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            pulls += 1;
            if (pulls > 20) {
                controller.close();
                return;
            }
            controller.enqueue(new Uint8Array(1024 * 1024));
        },
    });

    fetchMock.mockResolvedValue(createResponse(stream, pageUrl, {
        headers: {
            "content-type": "text/html",
            "content-length": "12",
        },
    }));

    await expect(parseArticle(pageUrl, 5000)).resolves.toBeUndefined();

    expect(pulls).toBeLessThanOrEqual(
        Math.ceil(MAX_HTML_RESPONSE_BYTES / (1024 * 1024)) + 2,
    );
    expect(warnings.join("\n")).toContain("exceeds");
});

test("rejects non-HTML content types before consuming the body", async () => {
    const pageUrl = "https://example.com/document.pdf";
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(1024));
        },
        cancel() {
            cancelled = true;
        },
    });

    fetchMock.mockResolvedValue(createResponse(stream, pageUrl, {
        headers: { "content-type": "application/pdf" },
    }));

    await expect(parseArticle(pageUrl, 5000)).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(1);
    expect(warnings.join("\n")).toContain("not HTML");
});

test.each([404, 500])("returns undefined for HTTP %i HTML error pages", async (status) => {
    const pageUrl = "https://example.com/error";
    fetchMock.mockResolvedValue(createResponse(
        "<html><head><title>Error</title></head><body>Not found</body></html>",
        pageUrl,
        {
            status,
            headers: { "content-type": "text/html" },
        },
    ));

    await expect(parseArticle(pageUrl, 5000)).resolves.toBeUndefined();

    expect(warnings.join("\n")).toContain(`HTTP ${status}`);
});

test("aborts an in-flight fetch when the parse timeout expires", async () => {
    let aborted = false;
    fetchMock.mockImplementation((_input: unknown, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
                aborted = true;
                reject(new DOMException("The operation was aborted.", "AbortError"));
            }, { once: true });
        }));

    await expect(parseArticle("https://example.com/timeout", 10))
        .resolves.toBeUndefined();

    expect(aborted).toBe(true);
});

test("bounds DNS resolution with the parse timeout", async () => {
    dnsLookupMock.mockImplementation(() => new Promise(() => undefined));

    const startedAt = Date.now();
    await expect(parseArticle("https://dns-timeout.example/article", 10))
        .resolves.toBeUndefined();

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(warnings.join("\n")).toContain("timed out");
});

test("checks the deadline after fetch before parsing attacker-controlled HTML", async () => {
    const pageUrl = "https://example.com/late-response";
    fetchMock.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return createHtmlResponse(
            "<html><head><title>Too late</title></head><body>late</body></html>",
            pageUrl,
            { "content-type": "text/html" },
        );
    });

    await expect(parseArticle(pageUrl, 5)).resolves.toBeUndefined();

    expect(warnings.join("\n")).toContain("timed out");
});

test("hard-terminates synchronous parsing at the parse deadline", async () => {
    const pageUrl = "https://example.com/heavy";
    const paragraph = "<p>Lorem ipsum dolor sit amet consectetur adipiscing elit.</p>";
    const startedAt = Date.now();
    fetchMock.mockResolvedValue(createHtmlResponse(
        `<html><body>${paragraph.repeat(50_000)}</body></html>`,
        pageUrl,
        { "content-type": "text/html" },
    ));

    await expect(parseArticle(pageUrl, 1000)).resolves.toBeUndefined();

    expect(Date.now() - startedAt).toBeLessThan(2500);
    expect(warnings.join("\n")).toContain("timed out");
});

test("does not let happy-dom cleanup failures override parser degradation", async () => {
    const pageUrl = "https://example.com/cleanup";
    vi.spyOn(DetachedWindowAPI.prototype, "close")
        .mockRejectedValueOnce(new Error("close failed"));
    vi.spyOn(Readability.prototype, "parse")
        .mockImplementationOnce(() => {
            throw new Error("readability failed");
        });

    const outcome = await parseArticleDocument({
        html: "<html><head><title>Cleanup</title></head><body><p>Text</p></body></html>",
        resolvedUrl: pageUrl,
        mimeType: "text/html",
        contentLength: "",
        encoding: "",
    });

    expect(outcome.error?.message).toBe("readability failed");
    expect(outcome.closeError?.message).toBe("close failed");
});

test("logs sanitized parser failures", async () => {
    fetchMock.mockRejectedValue(
        new Error("request to https://secret.example.com/path?token=top-secret failed"),
    );

    await expect(parseArticle("https://example.com/failure", 5000))
        .resolves.toBeUndefined();

    const logged = warnings.join("\n");
    expect(logged).toContain("[redacted-url]");
    expect(logged).not.toContain("top-secret");
    expect(logged).not.toContain("secret.example.com");
});

test("suppresses iframe and twitter player video probing", async () => {
    const pageUrl = "https://example.com/watch";
    const iframeUrl = "https://iframe.example.com/embed/123";
    const playerUrl = "https://player.example.com/embed/123";
    const html = `<!doctype html>
        <html>
            <head>
                <meta name="twitter:player" content="${playerUrl}">
            </head>
            <body>
                <iframe src="${iframeUrl}"></iframe>
            </body>
        </html>`;

    fetchMock.mockResolvedValue(createHtmlResponse(html, pageUrl));

    const result = await parseArticle(pageUrl, 5000);

    expect(result?.videos).toEqual([]);
    expect(result?.images).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(new URL(pageUrl));
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect(fetchMock).not.toHaveBeenCalledWith(new URL(iframeUrl), expect.anything());
    expect(fetchMock).not.toHaveBeenCalledWith(new URL(playerUrl), expect.anything());
});

test("does not execute scripts or load page subresources while parsing", async () => {
    const requestedPaths: string[] = [];
    const server = createServer((request, response) => {
        requestedPaths.push(request.url ?? "");
        response.writeHead(200, {
            "content-type": "text/plain",
            connection: "close",
        });
        response.end("unexpected resource request");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
        throw new Error("Expected an ephemeral TCP port");
    }

    const baseUrl = `http://127.0.0.1:${address.port}`;
    const pageUrl = "https://example.com/article";
    const html = `<!doctype html>
        <html>
            <head>
                <meta property="og:title" content="Original title">
                <link rel="stylesheet" href="${baseUrl}/style.css">
                <link rel="preload" as="fetch" href="${baseUrl}/preload.txt">
                <script src="${baseUrl}/script.js"></script>
                <script>
                    document.querySelector('meta[property="og:title"]')
                        .setAttribute('content', 'Injected title');
                </script>
            </head>
            <body>
                <iframe src="${baseUrl}/frame.html"></iframe>
                <p>Body text.</p>
            </body>
        </html>`;
    fetchMock.mockResolvedValue(createHtmlResponse(html, pageUrl));

    try {
        const result = await parseArticle(pageUrl, 5000);
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(result?.resolved_title).toBe("Original title");
        expect(requestedPaths).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => {
            if (error) reject(error);
            else resolve();
        }));
    }
});

test("exports parseArticle as the default export", () => {
    expect(parser).toBe(parseArticle);
});
