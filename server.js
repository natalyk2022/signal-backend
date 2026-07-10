// Signal — backend API for Render
// Zero external dependencies (only built-in Node.js modules) so there's
// nothing to install that could fail or go stale — just `node server.js`.
//
// Why Render instead of Google Apps Script: Google's entire domain space
// (including script.google.com) is blocked by China's Great Firewall, so a
// backend hosted there is unreachable for users inside mainland China.
// Render isn't confirmed blocked (unlike Vercel, which is), so this is a
// best-effort move — not a guarantee, since China's blocking is dynamic
// and can change without notice.

const http = require("http");

const PORT = process.env.PORT || 3000;
const CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes
const cache = new Map(); // keyword -> { data, expires }

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET");
}

function stripHtml(html) {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function decodeEntities(str) {
  return (str || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractTag(block, tag) {
  const m = block.match(new RegExp("<" + tag + "[^>]*>([\\s\\S]*?)</" + tag + ">"));
  return m ? m[1] : "";
}

// ---- Reddit: public search RSS feed, no API key / login needed ----
async function searchReddit(keyword) {
  const url = "https://www.reddit.com/search.rss?q=" + encodeURIComponent(keyword) + "&sort=relevance&limit=15";
  const resp = await fetch(url, {
    headers: { "User-Agent": "signal-mvp/1.0 (contact: you@example.com)" },
  });
  if (!resp.ok) throw new Error("Reddit RSS failed: " + resp.status);

  const xml = await resp.text();
  const entryBlocks = xml.split("<entry>").slice(1);

  return entryBlocks.map(function (block) {
    const title = decodeEntities(extractTag(block, "title")) || "(untitled)";
    const linkMatch = block.match(/<link[^>]*href="([^"]+)"/);
    const link = linkMatch ? linkMatch[1] : "";
    const contentMatch = block.match(/<content[^>]*>([\s\S]*?)<\/content>/);
    const rawContent = contentMatch ? decodeEntities(contentMatch[1]) : "";
    const snippet = stripHtml(rawContent).slice(0, 220) || "Open the thread to read the discussion.";
    const authorMatch = block.match(/<name>([^<]*)<\/name>/);
    const author = authorMatch ? authorMatch[1] : "";
    const publishedMatch = block.match(/<published>([^<]*)<\/published>/);
    const published = publishedMatch ? publishedMatch[1] : "";
    const subMatch = link.match(/\/r\/([^/]+)\//);
    const community = subMatch ? "r/" + subMatch[1] : "Reddit";

    return {
      src: "Reddit",
      community: community,
      title: title,
      link: link,
      snippet: snippet,
      summary: "Discussion in " + community + (author ? ", started by " + author : "") + ".",
      upvotes: null,
      comments: null,
      time: published,
    };
  }).filter(function (item) {
    return item.title && item.title !== "(untitled)";
  });
}

// ---- Hacker News via Algolia's free public search API (no key needed) ----
async function searchHackerNews(keyword) {
  const url = "https://hn.algolia.com/api/v1/search?query=" + encodeURIComponent(keyword) + "&tags=story&hitsPerPage=15";
  const resp = await fetch(url);
  if (!resp.ok) throw new Error("HN search failed: " + resp.status);
  const json = await resp.json();

  return (json.hits || []).map(function (h) {
    return {
      src: "Hacker News",
      community: "Show HN / discussion",
      title: h.title || "(untitled)",
      link: h.url || ("https://news.ycombinator.com/item?id=" + h.objectID),
      snippet: (h.story_text || h.comment_text || "").slice(0, 220) || "Open the thread to read the discussion.",
      summary: (h.num_comments || 0) + " comments, " + (h.points || 0) + " points on Hacker News.",
      upvotes: h.points || 0,
      comments: h.num_comments || 0,
      time: h.created_at,
    };
  });
}

const server = http.createServer(async function (req, res) {
  setCors(res);

  const url = new URL(req.url, "http://placeholder");
  const keyword = (url.searchParams.get("keyword") || "").trim();

  if (!keyword) {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Signal API is running. Try ?keyword=AI tools");
    return;
  }

  const cacheKey = keyword.toLowerCase();
  const cached = cache.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keyword: keyword, results: cached.data, cached: true }));
    return;
  }

  try {
    const [redditResult, hnResult] = await Promise.allSettled([
      searchReddit(keyword),
      searchHackerNews(keyword),
    ]);

    const results = []
      .concat(redditResult.status === "fulfilled" ? redditResult.value : [])
      .concat(hnResult.status === "fulfilled" ? hnResult.value : []);

    if (results.length === 0 && redditResult.status === "rejected" && hnResult.status === "rejected") {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: "Both sources failed",
        redditError: redditResult.reason && redditResult.reason.message,
        hnError: hnResult.reason && hnResult.reason.message,
      }));
      return;
    }

    cache.set(cacheKey, { data: results, expires: Date.now() + CACHE_TTL_MS });

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keyword: keyword, results: results, cached: false }));
  } catch (err) {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: err.message }));
  }
});

server.listen(PORT, function () {
  console.log("Signal API listening on port " + PORT);
});
