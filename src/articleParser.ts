import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Worker } from "node:worker_threads";
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from "undici";
import type {
    ArticleParserWorkerMessage,
    SerializedWorkerError,
} from "./articleParserWorker.js";


export interface ArticleParserResult {
    resolved_url: string;
    resolved_title: string;
    excerpt: string;
    word_count: number;
    images: string[];
    videos: string[];
    author: string;
    is_article: boolean;
    top_image_url: string;
    mime_type: string;
    content_length: string;
    encoding: string;
}

export type IParserResponse = ArticleParserResult;

export interface ResolvedPublicAddress {
    address: string;
    family: 4 | 6;
}

type HostnameResolver = (
    hostname: string,
) => Promise<readonly { address: string; family: number }[]>;

interface ContentTypeInfo {
    mimeType: string;
    encoding: string;
}

interface FetchedArticleDocument {
    html: string;
    resolvedUrl: string;
    mimeType: string;
    contentLength: string;
    encoding: string;
}

export const MAX_HTML_RESPONSE_BYTES = 5 * 1024 * 1024;

const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HTML_MIME_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const HTTP_PROTOCOLS = new Set(["http:", "https:"]);

const blockedIpv4 = new BlockList();
for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
] as const) {
    blockedIpv4.addSubnet(network, prefix, "ipv4");
}

const blockedIpv6 = new BlockList();
for (const [network, prefix] of [
    ["::", 96],
    ["::1", 128],
    ["::ffff:0:0", 96],
    ["::ffff:0:0:0", 96],
    ["64:ff9b::", 96],
    ["64:ff9b:1::", 48],
    ["100::", 64],
    ["100:0:0:1::", 64],
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
    ["5f00::", 16],
    ["fc00::", 7],
    ["fec0::", 10],
    ["fe80::", 10],
    ["ff00::", 8],
] as const) {
    blockedIpv6.addSubnet(network, prefix, "ipv6");
}

function normalizeHostname(hostname: string): string {
    return hostname.startsWith("[") && hostname.endsWith("]")
        ? hostname.slice(1, -1)
        : hostname;
}

export function isPublicIpAddress(address: string): boolean {
    const normalized = normalizeHostname(address);
    const family = isIP(normalized);

    if (family === 4) {
        return !blockedIpv4.check(normalized, "ipv4");
    }

    if (family === 6) {
        return !blockedIpv6.check(normalized, "ipv6");
    }

    return false;
}

const resolveHostname: HostnameResolver = (hostname) =>
    dnsLookup(hostname, { all: true, verbatim: true });

export async function resolvePublicAddresses(
    hostname: string,
    resolver: HostnameResolver = resolveHostname,
): Promise<ResolvedPublicAddress[]> {
    const normalizedHostname = normalizeHostname(hostname);
    const literalFamily = isIP(normalizedHostname);
    const resolved = literalFamily === 4 || literalFamily === 6
        ? [{ address: normalizedHostname, family: literalFamily }]
        : await resolver(normalizedHostname);

    if (resolved.length === 0) {
        throw new Error("Article URL hostname did not resolve");
    }

    const addresses: ResolvedPublicAddress[] = [];
    for (const entry of resolved) {
        const family = isIP(entry.address);
        if ((family !== 4 && family !== 6) || !isPublicIpAddress(entry.address)) {
            throw new Error("Article URL resolved to a non-public address");
        }
        addresses.push({ address: entry.address, family });
    }

    return addresses;
}

export function createPinnedLookup(addresses: readonly ResolvedPublicAddress[]): LookupFunction {
    if (addresses.length === 0) {
        throw new Error("Cannot create a pinned lookup without addresses");
    }

    return (_hostname, options, callback) => {
        const matching = options.family === 4 || options.family === 6
            ? addresses.filter((entry) => entry.family === options.family)
            : addresses;
        const selected = matching.length > 0 ? matching : addresses;

        queueMicrotask(() => {
            if (options.all) {
                callback(null, selected.map((entry) => ({ ...entry })));
                return;
            }

            const first = selected[0]!;
            callback(null, first.address, first.family);
        });
    };
}

function parseHttpUrl(rawUrl: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        throw new Error("Article URL is invalid");
    }

    if (!HTTP_PROTOCOLS.has(parsed.protocol)) {
        throw new Error("Article URL must use http or https");
    }

    return parsed;
}

function parseContentType(value: string | null): ContentTypeInfo {
    if (!value) {
        return { mimeType: "", encoding: "" };
    }

    const [rawMimeType, ...parameters] = value.split(";");
    const mimeType = rawMimeType?.trim().toLowerCase() ?? "";
    let encoding = "";

    for (const parameter of parameters) {
        const separator = parameter.indexOf("=");
        if (separator < 0) continue;

        const name = parameter.slice(0, separator).trim().toLowerCase();
        if (name !== "charset") continue;

        encoding = parameter.slice(separator + 1).trim().replace(/^"|"$/g, "");
        break;
    }

    return { mimeType, encoding };
}

function remainingMilliseconds(deadline: number, phase: string): number {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
        throw new Error(`Article parsing timed out during ${phase}`);
    }
    return remaining;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
        return Promise.reject(signal.reason);
    }

    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener("abort", onAbort);
                resolve(value);
            },
            (error: unknown) => {
                signal.removeEventListener("abort", onAbort);
                reject(error);
            },
        );
    });
}

function sanitizeErrorForLog(error: unknown): string {
    const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return raw
        .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
        .slice(0, 300);
}

function logParserFailure(error: unknown, context = "parse"): void {
    console.warn(`[articleParser] ${context} failed: ${sanitizeErrorForLog(error)}`);
}

async function cancelResponseBody(response: UndiciResponse): Promise<void> {
    try {
        await response.body?.cancel();
    }
    catch {
        return;
    }
}

async function readBoundedHtml(
    response: UndiciResponse,
    deadline: number,
): Promise<string> {
    if (!response.body) return "";

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
        while (true) {
            remainingMilliseconds(deadline, "response body");
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;

            totalBytes += value.byteLength;
            if (totalBytes > MAX_HTML_RESPONSE_BYTES) {
                throw new Error(
                    `Article response exceeds ${MAX_HTML_RESPONSE_BYTES} bytes`,
                );
            }
            chunks.push(value);
        }
    }
    catch (error) {
        await reader.cancel(error).catch(() => undefined);
        throw error;
    }

    return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function fetchArticleDocument(
    rawUrl: string,
    deadline: number,
    signal: AbortSignal,
): Promise<FetchedArticleDocument> {
    let currentUrl = parseHttpUrl(rawUrl);

    for (let redirectCount = 0; ; redirectCount += 1) {
        remainingMilliseconds(deadline, "URL validation");
        const addresses = await raceWithAbort(
            resolvePublicAddresses(currentUrl.hostname),
            signal,
        );
        const remaining = remainingMilliseconds(deadline, "fetch");
        const agent = new Agent({
            connect: {
                lookup: createPinnedLookup(addresses),
                timeout: remaining,
            },
            headersTimeout: remaining,
            bodyTimeout: remaining,
        });

        try {
            const response = await undiciFetch(currentUrl, {
                method: "GET",
                redirect: "manual",
                signal,
                dispatcher: agent,
                headers: {
                    "accept": "text/html, application/xhtml+xml;q=0.9, */*;q=0.1",
                    "accept-encoding": "gzip, deflate, br",
                },
            });

            remainingMilliseconds(deadline, "response headers");

            if (REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers.get("location");
                await cancelResponseBody(response);
                if (!location) {
                    throw new Error("Article redirect is missing a Location header");
                }
                if (redirectCount >= MAX_REDIRECTS) {
                    throw new Error("Article URL exceeded the redirect limit");
                }

                currentUrl = parseHttpUrl(new URL(location, currentUrl).toString());
                continue;
            }

            if (!response.ok) {
                await cancelResponseBody(response);
                throw new Error(`Article request failed with HTTP ${response.status}`);
            }

            const contentType = parseContentType(response.headers.get("content-type"));
            if (contentType.mimeType && !HTML_MIME_TYPES.has(contentType.mimeType)) {
                await cancelResponseBody(response);
                throw new Error(`Article response is not HTML: ${contentType.mimeType}`);
            }

            const html = await readBoundedHtml(response, deadline);
            return {
                html,
                resolvedUrl: currentUrl.toString(),
                mimeType: contentType.mimeType,
                contentLength: response.headers.get("content-length") ?? "",
                encoding: contentType.encoding,
            };
        }
        finally {
            await agent.destroy().catch(() => undefined);
        }
    }
}

function deserializeError(error: SerializedWorkerError): Error {
    const deserialized = new Error(error.message);
    deserialized.name = error.name;
    return deserialized;
}

const articleParserWorkerUrl = new URL(
    import.meta.url.endsWith(".ts")
        ? "./articleParserWorker.ts"
        : "./articleParserWorker.js",
    import.meta.url,
);

function runParserWorker(
    document: FetchedArticleDocument,
    timeoutMilliseconds: number,
): Promise<ArticleParserResult> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(articleParserWorkerUrl, {
            workerData: document,
        });
        let settled = false;
        let timeout: ReturnType<typeof setTimeout>;

        const finish = (callback: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            void worker.terminate().catch(() => undefined);
            callback();
        };

        timeout = setTimeout(() => {
            finish(() => reject(
                new Error(`Article parsing timed out after ${timeoutMilliseconds}ms`),
            ));
        }, timeoutMilliseconds);

        worker.once("message", (message: ArticleParserWorkerMessage) => {
            finish(() => {
                if (message.closeError) {
                    logParserFailure(deserializeError(message.closeError), "window close");
                }
                if (message.error) {
                    reject(deserializeError(message.error));
                    return;
                }
                if (message.result) {
                    resolve(message.result);
                    return;
                }
                reject(new Error("Article parser worker returned no result"));
            });
        });
        worker.once("error", (error) => {
            finish(() => reject(error));
        });
        worker.once("exit", (code) => {
            if (settled) return;
            finish(() => reject(
                new Error(`Article parser worker exited with code ${code}`),
            ));
        });
    });
}

export async function parseArticle(
    url: string,
    timeoutMilliseconds: number,
): Promise<ArticleParserResult | undefined> {
    const effectiveTimeout = Number.isFinite(timeoutMilliseconds)
        ? Math.max(0, Math.floor(timeoutMilliseconds))
        : 0;
    const deadline = Date.now() + effectiveTimeout;
    const controller = new AbortController();
    const timeout = setTimeout(
        () => controller.abort(
            new Error(`Article parsing timed out after ${effectiveTimeout}ms`),
        ),
        effectiveTimeout,
    );

    try {
        const fetched = await fetchArticleDocument(url, deadline, controller.signal);
        const remaining = remainingMilliseconds(deadline, "parsing");
        return await runParserWorker(fetched, remaining);
    }
    catch (error) {
        logParserFailure(error);
        return undefined;
    }
    finally {
        clearTimeout(timeout);
    }
}
