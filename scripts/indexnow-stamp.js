// Vercel build command: stamps the build time for api/indexnow.js, which
// announces each production deploy to IndexNow once. Static site, so this
// is the whole build; the pages are prebuilt and committed.
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const now = Date.now();
writeFileSync(
  join(__dirname, "..", "api", "_indexnow-built-at.js"),
  `// Written by scripts/indexnow-stamp.js at build time. 0 means not built on Vercel.\nmodule.exports = ${now};\n`,
);
console.log(`indexnow: build stamped ${new Date(now).toISOString()}`);
