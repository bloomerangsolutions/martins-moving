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
// minute 17, on production only, signed with CRON_SECRET. The build command
// (scripts/indexnow-stamp.js) writes the build time into
// api/_indexnow-built-at.js, and only the first cron run that falls 20 or
// more minutes after the build submits. Each deploy is announced once, after
// it is live, with no stored state. Not announced: a rollback or a promote of
// an older build, and a slot Vercel skips (crons are not retried).
// Preview and local runs never submit: they answer with a dry run.
// CommonJS with native fetch (Node 18+) and no npm deps.

const BUILT_AT = require("./_indexnow-built-at.js");

const INDEXNOW_KEY = "30f21e0e10294a64b524edfcc9a714e9";
const SITE_ORIGIN = "https://www.martinsmover.com";

const ENDPOINT = "https://api.indexnow.org/indexnow";
const CRON_MINUTE = 17; // keep in step with the "crons" schedule in vercel.json
const HOUR_MS = 60 * 60 * 1000;
const SETTLE_MS = 20 * 60 * 1000; // a deploy is live well inside 20 minutes
const MAX_URLS = 10000;
const TIMEOUT_MS = 10000;
const WINDOW_MS = 10 * 60 * 1000; // Pro crons fire within their minute; a manual run outside this does nothing

function firstRunAfter(builtAt) {
  const offset = CRON_MINUTE * 60 * 1000;
  return Math.ceil((builtAt + SETTLE_MS - offset) / HOUR_MS) * HOUR_MS + offset;
}

function isAnnouncementRun(builtAt, now) {
  return Math.abs(now - firstRunAfter(builtAt)) < WINDOW_MS;
}

function decodeXml(text) {
  return text
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function locs(xml) {
  return [...xml.matchAll(/<(?:\w+:)?loc>\s*(<!\[CDATA\[[\s\S]*?\]\]>|[^<]+?)\s*<\/(?:\w+:)?loc>/gi)].map((m) =>
    decodeXml(m[1] || "").trim(),
  );
}

async function fetchText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
}

const bareHost = (host) => host.toLowerCase().replace(/^www\./, "");

// False for a duplicate or staging Vercel project built from this repo, which
// must not announce the site a second time. Vercel sets
// VERCEL_PROJECT_PRODUCTION_URL to the project's shortest production domain.
function isSiteProject() {
  const productionUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (!productionUrl) return true;
  return bareHost(productionUrl) === bareHost(new URL(SITE_ORIGIN).host);
}

// Page URLs from a sitemap that belong to this site. A URL on the same domain
// with or without "www." is moved onto SITE_ORIGIN's host, so the submission
// never names a host other than its own (IndexNow answers 422).
function ownUrls(urls) {
  const origin = new URL(SITE_ORIGIN);
  const own = [];
  for (const u of urls) {
    try {
      const url = new URL(u);
      if (bareHost(url.host) !== bareHost(origin.host)) continue;
      url.host = origin.host;
      url.protocol = origin.protocol;
      own.push(url.href);
    } catch {
      // not a URL; skip it
    }
  }
  return own;
}

// Page URLs in the live sitemap on this site, and the count before the cap.
async function sitemapUrls() {
  const root = await fetchText(`${SITE_ORIGIN}/sitemap.xml`);
  let pages = ownUrls(locs(root));
  if (/<sitemapindex[\s>]/i.test(root)) {
    pages = ownUrls((await Promise.all(pages.map(async (u) => locs(await fetchText(u))))).flat());
  }
  const all = [...new Set(pages)];
  return { urls: all.slice(0, MAX_URLS), total: all.length };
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

// Retries once after a server error or network failure. A 429 is not
// retried: IndexNow sends it for submissions it reads as spam.
async function submit(urlList) {
  try {
    const first = await post(urlList);
    if (first.status < 500) return first;
  } catch {
    // fall through to the single retry
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
  return post(urlList);
}

function log(entry) {
  console.log(JSON.stringify({ event: "indexnow", ...entry }));
}

// Vercel signs cron calls with "Authorization: Bearer <CRON_SECRET>" when the
// project has a CRON_SECRET environment variable.
function fromCron(req) {
  const secret = process.env.CRON_SECRET;
  const given = String((req.headers || {}).authorization || "");
  const expected = `Bearer ${secret}`;
  if (!secret || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

module.exports = async function handler(req, res) {
  const builtAt = Number(BUILT_AT) || 0;
  const announceAt = builtAt ? new Date(firstRunAfter(builtAt)).toISOString() : null;

  if (process.env.VERCEL_ENV !== "production") {
    try {
      const { urls, total } = await sitemapUrls();
      const ok = urls.length > 0;
      return res.status(ok ? 200 : 502).json({ mode: "dry-run", ok, origin: SITE_ORIGIN, announceAt, urls: total, sample: urls.slice(0, 3) });
    } catch (error) {
      return res.status(502).json({ mode: "dry-run", ok: false, origin: SITE_ORIGIN, announceAt, error: String(error) });
    }
  }

  if (!isSiteProject()) return res.status(200).json({ skipped: "another Vercel project owns this site" });
  if (!process.env.CRON_SECRET) {
    log({ ok: false, error: "CRON_SECRET is not set, so the cron cannot be verified" });
    return res.status(500).json({ ok: false, error: "not configured" });
  }
  if (!fromCron(req)) return res.status(401).send("Unauthorized");
  if (!builtAt) {
    log({ ok: false, error: "api/_indexnow-built-at.js was not stamped by the build" });
    return res.status(500).json({ ok: false, error: "build time missing" });
  }
  if (!isAnnouncementRun(builtAt, Date.now())) {
    return res.status(200).json({ skipped: true, announceAt });
  }

  try {
    const { urls, total } = await sitemapUrls();
    if (urls.length === 0) throw new Error(`sitemap has no URLs on ${SITE_ORIGIN}`);
    const result = await submit(urls);
    const ok = result.status === 200 || result.status === 202;
    log({ ok, status: result.status, urls: urls.length, truncated: total - urls.length, body: result.body });
    return res.status(ok ? 200 : 502).json({ ok, status: result.status, urls: urls.length });
  } catch (error) {
    log({ ok: false, error: String(error) });
    return res.status(502).json({ ok: false, error: String(error) });
  }
};
