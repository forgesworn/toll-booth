# Publishing the toll-booth guide

Edit guides in `docs/site/`, the existing configuration and pricing guides in `docs/`, and the presentation in `website/`. Run `npm ci`, `npm run build:docs`, then commit the three generated llms files with the source. Keep absolute package links in the README aligned with the homepage. The site directory is disposable build output.

- `npm run check:docs` rebuilds the static site, checks every local link, and rejects stale agent files.
- `npx playwright install --only-shell chromium` and `npm run test:site` exercise both viewports. Set `LIVE_URL` to test a deployed base URL with a trailing slash. Set `CHROME_PATH` to use an installed executable.
- `node scripts/social-preview.mjs` renders the share image from the original booth drawing.
- `npm run test:package` uses the npm tarball in a disposable consumer. It needs Deno and Bun, in addition to Node.
- The Documentation workflow deploys on main and rebuilds after the automated release updates package.json. GitHub Pages must use Actions as the source.

## Custom domain

Test a future origin with `SITE_URL=https://docs.example.org/ npm run check:docs`. This preview leaves committed files unchanged. At cutover, update the package homepage, README and inbound links, regenerate the three agent files, set the Pages domain and point its CNAME at forgesworn.github.io. Verify HTTPS, canonical URLs, sitemap and redirects. Only a robots file at the origin root controls crawler access. The project subdirectory on github.io cannot set host-wide rules.

## Monitor discovery

Run `npm run check:docs && npm run check:discovery` at the released revision. The monthly Public discoverability workflow compares deployed bytes, npm and GitHub metadata, downloads and Context7 answers. A failed external check needs inspection. Compare dates and raw answers before changing documentation. After releases use the library's [refresh control](https://context7.com/forgesworn/toll-booth) if it still serves older content. Verify maintained rules separately from snippets.

For search coverage, submit the sitemap in verified Google Search Console and Bing Webmaster Tools accounts. Review indexed pages, queries, clicks, referrals where available, and independent integrations each month. Separately try fresh unbranded questions about adding Lightning to Express, accepting LNURLcash and selling API access per request. Record date, client, linked source, accuracy and whether the code runs. A crawler request or a branded lookup cannot prove an unprompted recommendation.

## Search console verification

For Google or Bing URL-prefix verification, copy the content value from the provider's HTML meta tag into the corresponding GitHub Actions repository variable, `GOOGLE_SITE_VERIFICATION` or `BING_SITE_VERIFICATION`. Use only the public verification value. Never enter a password or API key. Run Documentation on main and check the tag in the public home page before verifying in the console. Leave the variable configured for future releases. The monthly monitor builds with the same settings.
