# @open-pocket/article-parser

Fetch an article URL safely and extract its metadata with
`@mozilla/readability` and `metascraper`.

## Installation

```sh
npm install @open-pocket/article-parser
```

Requires Node.js 20.18.1 or newer.

## Usage

```ts
import parser, { parseArticle } from "@open-pocket/article-parser";

const result = await parser("https://example.com/article", 5000);
// `parseArticle` is the same function as the default export.
```

`timeoutMilliseconds` is the total parsing deadline. It covers DNS
resolution, every fetch and redirect, response body streaming, and the
isolated DOM parsing worker.

## Result

`ArticleParserResult` (also exported as `IParserResponse` for backwards
compatibility) contains:

```ts
interface ArticleParserResult {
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
```

On any fetch or parse failure, the parser logs a sanitized warning and
returns `undefined`.

## Security behavior

The package owns the fetch and SSRF policy; callers cannot disable it.

- Only `http:` and `https:` URLs are accepted.
- Loopback, private, link-local, carrier-grade NAT, multicast, documentation,
  benchmark, and IPv6 transition ranges are rejected.
- Hostnames are resolved before each request. Every returned address must be
  public, and the validated addresses are pinned into that request's
  connector to prevent DNS rebinding.
- Redirects are followed manually, capped at five hops, and revalidated before
  each request.
- Redirects without a `Location` header, non-2xx responses, and declared
  non-HTML content types are rejected.
- Response bodies are streamed and capped at 5 MiB regardless of the
  `Content-Length` header.
- HTML parsing runs in a worker thread so synchronous parser work is hard
  terminated at the parsing deadline.
- The DOM disables JavaScript evaluation/file loading, stylesheet loading,
  iframe loading, navigation, and simulated fetches. Video iframe and Twitter
  player probing is suppressed.

## Limitations

- Only server-rendered HTML and XHTML are parsed. JavaScript-rendered pages
  are not executed and may yield limited metadata.
- Metadata extraction returns one scalar image URL and one scalar video URL
  when `metascraper` finds them. Author extraction returns the cleaned
  Readability byline as a single string.
- Requests do not send cookies, credentials, or custom headers, and proxying
  is not supported.
- There is no retry, cache, or rate-limiting layer.

## Maintenance

The package is maintained in
[`abdulrahim2002/open-pocket-article-parser`](https://github.com/abdulrahim2002/open-pocket-article-parser)
and published under the MIT license. Report security issues and bugs through
the repository issue tracker. The current npm maintainer is
`abdulrahim2002`.

## Development

```sh
npm install
npm test
npm run build
```
