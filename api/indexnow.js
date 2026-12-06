// IndexNow: tells Bing (which feeds Copilot), Yandex, Seznam, Naver and Yep
// about this site's pages once after each production deploy, so new and
// changed pages are picked up within hours instead of on the next crawl.
//
// Protocol: https://www.indexnow.org/documentation (read 2026-12-06).
// - The key is public by design. Search engines confirm it by fetching
//   /<key>.txt from this host (30f21e0e10294a64b524edfcc9a714e9.txt holds the same value).
// - One POST carries up to 10,000 URLs. 200 or 202 means received.
//
// Trigger: vercel.json runs a Vercel cron on /api/indexnow every hour at
// minute 17, on production only. The build command (scripts/indexnow-stamp.js)
// writes the build time into api/_indexnow-built-at.js, and only the first
// cron run that falls 20 or more minutes after the build submits. Each
// deploy is announced once, after it is live, with no stored state.
// Preview and local runs never submit: they answer with a dry run.
// CommonJS with native fetch (Node 18+), no npm deps, like api/quote.js.

const BUILT_AT = require("./_indexnow-built-at.js");

const INDEXNOW_KEY = "30f21e0e10294a64b524edfcc9a714e9";
const SITE_ORIGIN = "https://www.martinsmover.com";

const ENDPOINT = "https://api.indexnow.org/indexnow";
const CRON_MINUTE = 17; // keep in step with the "crons" schedule in vercel.json
const HOUR_MS = 60 * 60 * 1000;
const SETTLE_MS = 20 * 60 * 1000; // a deploy is live well inside 20 minutes
const MAX_URLS = 10000;
const TIMEOUT_MS = 10000;

function firstRunAfter(builtAt) {
  const offset = CRON_MINUTE * 60 * 1000;
  return Math.ceil((builtAt + SETTLE_MS - offset) / HOUR_MS) * HOUR_MS + offset;
}

function isAnnouncementRun(builtAt, now) {
  return Math.abs(now - firstRunAfter(builtAt)) < HOUR_MS / 2;
}

function decodeXml(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function locs(xml) {
  return [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)].map((m) => decodeXml(m[1]));
}

async function fetchText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

async function sitemapUrls() {
  const host = new URL(SITE_ORIGIN).host;
  const onHost = (u) => {
    try {
      return new URL(u).host === host;
    } catch {
      return false;
    }
  };
  const root = await fetchText(`${SITE_ORIGIN}/sitemap.xml`);
  let pages = locs(root);
  if (/<sitemapindex[\s>]/i.test(root)) {
    const children = await Promise.all(pages.filter(onHost).map(async (u) => locs(await fetchText(u))));
    pages = children.flat();
  }
  return [...new Set(pages.filter(onHost))].slice(0, MAX_URLS);
}

async function post(urlList) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      host: new URL(SITE_ORIGIN).host,
      key: INDEXNOW_KEY,
      keyLocation: `${SITE_ORIGIN}/${INDEXNOW_KEY}.txt`,
      urlList,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: res.status, body: (await res.text()).slice(0, 300) };
}

// Retries once after a rate limit, server error or network failure.
async function submit(urlList) {
  try {
    const first = await post(urlList);
    if (first.status !== 429 && first.status < 500) return first;
  } catch {
    // fall through to the single retry
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
  return post(urlList);
}

function fromCron(req) {
  const headers = req.headers || {};
  const secret = process.env.CRON_SECRET;
  if (secret) return headers.authorization === `Bearer ${secret}`;
  return String(headers["user-agent"] || "").startsWith("vercel-cron/");
}

module.exports = async function handler(req, res) {
  const builtAt = Number(BUILT_AT) || 0;
  const announceAt = builtAt ? new Date(firstRunAfter(builtAt)).toISOString() : null;

  if (process.env.VERCEL_ENV !== "production") {
    try {
      const urls = await sitemapUrls();
      return res.status(200).json({ mode: "dry-run", origin: SITE_ORIGIN, announceAt, urls: urls.length, sample: urls.slice(0, 3) });
    } catch (error) {
      return res.status(502).json({ mode: "dry-run", origin: SITE_ORIGIN, announceAt, error: String(error) });
    }
  }

  if (!fromCron(req)) return res.status(401).send("Unauthorized");
  if (!builtAt || !isAnnouncementRun(builtAt, Date.now())) {
    return res.status(200).json({ skipped: true, announceAt });
  }

  try {
    const urls = await sitemapUrls();
    if (urls.length === 0) throw new Error(`sitemap has no URLs on ${SITE_ORIGIN}`);
    const result = await submit(urls);
    const ok = result.status === 200 || result.status === 202;
    console.log(JSON.stringify({ event: "indexnow", ok, status: result.status, urls: urls.length, body: result.body }));
    return res.status(ok ? 200 : 502).json({ ok, status: result.status, urls: urls.length });
  } catch (error) {
    console.log(JSON.stringify({ event: "indexnow", ok: false, error: String(error) }));
    return res.status(502).json({ ok: false, error: String(error) });
  }
};
