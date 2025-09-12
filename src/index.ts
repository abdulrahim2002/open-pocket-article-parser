import metascraper              from "metascraper";
import metascraperTitle         from "metascraper-title";
import metascraperDescription   from "metascraper-description";
import metascraperImage         from "metascraper-image"; 
import metascraperVideo         from "metascraper-video";
import { Window }               from "happy-dom";
import { Readability, isProbablyReaderable }  
                                from "@mozilla/readability";

const scraper = metascraper([
    metascraperTitle(),
    metascraperDescription(),
    metascraperImage(),
    metascraperVideo(),
]);

export interface IParserResponse {
    // final URL after following redirect
    resolved_url: string,
    // automatically found title in resolved_url article
    resolved_title: string,
    // excerpet if found
    excerpt: string,
    // numebr of words in the article
    word_count: number,
    // image links contained in the article
    images: string[],
    // video links contained in the article
    videos: string[],
    // weather the page is an index page
    is_index: boolean,
    // weather the page is an article
    is_article: boolean,
    // URL of the first image found in the page body (article) if any
    top_image_url: string,
    // mime type of the page
    mime_type: string,
    // content length of the page
    content_length: string,
    // encoding of the page
    encoding: string
};

async function parser(url: string, timeoutMilliseconds: number): Promise<IParserResponse|undefined> {

    try {
        const   controller = new AbortController(),
                trigger = setTimeout( () => controller.abort(), timeoutMilliseconds );

        const response = await fetch(url, {
            signal: controller.signal,
            redirect: "follow",
        });

        clearTimeout(trigger);

        const html = await response.text();

        const resMetascraper = await scraper({ 
            url: url, 
            html: html,
            validateUrl: true,
        });

        const document = new Window({url}).document;
        document.write(html);
        const metadata = new Readability(document).parse();

        return {
            resolved_url:   response.url,
            resolved_title: resMetascraper.title ?? "",
            excerpt:        resMetascraper.description ?? "",
            word_count:     metadata?.length ?? 0,
            images:         (resMetascraper.image) ? [resMetascraper.image] : [],
            videos:         (resMetascraper.video) ? [resMetascraper.video] : [],
            is_index:       false, // TODO: cannot tell this reliably
            is_article:     isProbablyReaderable(document),
            top_image_url:  resMetascraper.image ?? "",
            mime_type:      response.headers.get("content-type")?.split(";")[0] ?? "",
            content_length: response.headers.get("content-length") ?? "",
            encoding:       response.headers.get("content-type")?.split(";")[1]?.split("=")[1] ?? "",
        }
    }
    catch (error: any) {
        // TODO: DEBUG ERRORS
        return undefined;
    }
}

export default parser;
