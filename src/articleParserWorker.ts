import { Readability, isProbablyReaderable } from "@mozilla/readability";
import { Window } from "happy-dom";
import metascraper from "metascraper";
import metascraperDescription from "metascraper-description";
import metascraperImage from "metascraper-image";
import metascraperTitle from "metascraper-title";
import metascraperVideo from "metascraper-video";
import { parentPort, workerData } from "node:worker_threads";
import type { ArticleParserResult } from "./articleParser.js";

export interface ArticleParserWorkerData {
    html: string;
    resolvedUrl: string;
    mimeType: string;
    contentLength: string;
    encoding: string;
}

export interface SerializedWorkerError {
    name: string;
    message: string;
}

export interface ArticleParserWorkerMessage {
    result?: ArticleParserResult;
    error?: SerializedWorkerError;
    closeError?: SerializedWorkerError;
}

type VideoPluginOptions = NonNullable<Parameters<typeof metascraperVideo>[0]>;
type VideoIframeGetter = NonNullable<VideoPluginOptions["getIframe"]>;

const getEmptyIframe = (
    _url: string,
    htmlDom: Parameters<VideoIframeGetter>[1],
) => htmlDom.load("");

const scraper = metascraper([
    metascraperTitle(),
    metascraperDescription(),
    metascraperImage(),
    metascraperVideo({
        getIframe: getEmptyIframe as unknown as VideoIframeGetter,
    }),
]);

function serializeError(error: unknown): SerializedWorkerError {
    return error instanceof Error
        ? { name: error.name, message: error.message }
        : { name: "Error", message: String(error) };
}

function normalizeAuthor(byline: string | null | undefined): string {
    return byline?.replace(/\s+/g, " ").trim() ?? "";
}

export async function parseArticleDocument(
    fetched: ArticleParserWorkerData,
): Promise<ArticleParserWorkerMessage> {
    let pageWindow: Window | undefined;
    let outcome: ArticleParserWorkerMessage = {
        error: { name: "Error", message: "Article parsing failed" },
    };

    try {
        const resMetascraper = await scraper({
            url: fetched.resolvedUrl,
            html: fetched.html,
            validateUrl: true,
        });
        pageWindow = new Window({
            url: fetched.resolvedUrl,
            settings: {
                disableJavaScriptEvaluation: true,
                disableJavaScriptFileLoading: true,
                disableCSSFileLoading: true,
                disableIframePageLoading: true,
                navigation: {
                    disableMainFrameNavigation: true,
                    disableChildFrameNavigation: true,
                    disableChildPageNavigation: true,
                    disableFallbackToSetURL: true,
                },
                fetch: {
                    interceptor: {
                        beforeAsyncRequest: ({ window }) =>
                            Promise.resolve(new window.Response("", { status: 200 })),
                    },
                },
            },
        });
        pageWindow.document.write(fetched.html);
        const pageDocument = pageWindow.document;
        const isArticle = isProbablyReaderable(pageDocument);
        const metadata = new Readability(pageDocument).parse();
        const images = resMetascraper.image ? [resMetascraper.image] : [];
        const videos = resMetascraper.video ? [resMetascraper.video] : [];

        outcome = {
            result: {
                resolved_url: fetched.resolvedUrl,
                resolved_title: resMetascraper.title ?? "",
                excerpt: resMetascraper.description ?? "",
                word_count: metadata?.textContent?.trim()
                    ? metadata.textContent.trim().split(/\s+/).length
                    : 0,
                images,
                videos,
                author: normalizeAuthor(metadata?.byline),
                is_article: isArticle,
                top_image_url: images[0] ?? "",
                mime_type: fetched.mimeType,
                content_length: fetched.contentLength,
                encoding: fetched.encoding,
            },
        };
    }
    catch (error) {
        outcome = { error: serializeError(error) };
    }
    finally {
        if (pageWindow) {
            try {
                await pageWindow.happyDOM.close();
            }
            catch (error) {
                outcome.closeError = serializeError(error);
            }
        }
    }

    return outcome;
}

if (parentPort) {
    void parseArticleDocument(workerData as ArticleParserWorkerData)
        .then((message) => parentPort?.postMessage(message))
        .catch((error: unknown) => parentPort?.postMessage({
            error: serializeError(error),
        }));
}
