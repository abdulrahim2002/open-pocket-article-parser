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

const res = parser("https://example.com", 5000);
console.log(res);
```
