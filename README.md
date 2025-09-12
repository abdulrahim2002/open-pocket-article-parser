# Parser for open-pocket

Find out the metadata of a particular webpage, using it's url.

```
            URL
             |
             v
Metadata about the webpage
```

Usage:

```typescript

import parser from "@open-pocket/article-parser";

const res = await parser("https://en.wikipedia.org/wiki/Node.js", 10000);
console.log(res);
/** 
    {
                resolved_url: 'https://en.wikipedia.org/wiki/Node.js',
                resolved_title: 'Node.js - Wikipedia',
                excerpt: '',
                word_count: 23638,
                images: [
                    'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d9/Node.js_logo.svg/1200px-Node.js_logo.svg.png'
                ],
                videos: [],
                is_index: false,
                is_article: false,
                top_image_url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d9/Node.js_logo.svg/1200px-Node.js_logo.svg.png',
                mime_type: 'text/html',
                content_length: '45083',
                encoding: 'UTF-8'
    }
**/
```

