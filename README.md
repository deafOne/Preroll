# Preroll.org

Launch-ready 21+ cannabis information and community site.

## Deploy

### Frontend
The repository root is the static frontend. GitHub Pages can serve it directly.

### Backend — one Render Blueprint
1. Open Render.
2. Choose **New → Blueprint**.
3. Select this repository.
4. Render reads `render.yaml` and creates the Node API plus PostgreSQL.
5. Confirm:
   - `DATABASE_URL` — supplied by Render
   - `ALLOWED_ORIGIN=https://preroll.org`
   - `NODE_ENV=production`
6. Check the API at `/api/health`.
7. If Render assigns a hostname different from `config.js`, update `API_URL` to that hostname and push the change.

## Authentication

- PostgreSQL-backed users and sessions
- bcrypt password hashing
- minimum 12-character passwords
- random database-backed session tokens
- HttpOnly + Secure cookies
- `SameSite=None` for the cross-site frontend/API arrangement
- no authentication token in localStorage
- login/signup rate limiting
- strict Origin checking on state-changing requests
- generic server error responses
- authenticated forum posting and reviews

## Free live data

The production data layer uses **only sources that do not require a signup, API key, paid plan, or secret credential**:

- **New York State OCM/Open Data** — current OCM license records through the public State Open Data/Socrata endpoint.
- **Public cannabis publisher RSS feeds** — Marijuana Moment, Cannabis Wire, Cannabis Industry Journal, and MJBizDaily; the public New York OCM newsroom feed is also checked when it returns machine-readable items.
- **News quality rules** — homepage stories must have a valid HTTPS article URL, a publisher source, and a real publication date no more than 30 days old. Undated, stale, malformed, duplicate, and placeholder items are excluded. The site shows publisher-provided summaries only; it does not invent article copy. If publishers are temporarily unavailable, the last verified snapshot is clearly labeled rather than passed off as live.

The server caches these feeds to reduce upstream requests.

The following signup/key-dependent providers have been removed from the production path:

- NewsAPI
- Weedmaps Menu API
- BioTrack/Metrc licensee APIs

BioTrack/Metrc interfaces are intended for licensed-business inventory/seed-to-sale integrations and are not treated as public consumer feeds.

## Local flower price comparison

The 21+ `/prices/` page uses opt-in browser geolocation to search flower menus around the visitor. Coordinates are used for that nearby search and held only in a short-lived rounded in-memory cache (up to 3 minutes); they are not written to a profile or database. The backend:

- Queries public Dutchie menus through API.SH when `APISH_API_KEY` is configured.
- Matches each retailer's normalized name, street address and city to an active New York adult-use retail license in the OCM dataset before showing listings.
- Shows product size, menu-listed price, THC/CBD where published, source menu link, distance and provider fetch time.
- Excludes inactive products and never invents or estimates a price.
- Optionally supports broader CannMenus data through `CANNMENUS_API_TOKEN`.

**Activation is intentionally pending.** API.SH is the lower-cost launch option: each Dutchie endpoint call costs one credit; its pricing page lists 100 free monthly credits and a $15 minimum pay-as-you-go top-up for 7,500 credits. Coverage is limited to Dutchie-powered stores. CannMenus offers broader multi-platform coverage but lists its single-state API at $500/month. Do not add either key or activate a paid plan without approval.

Menu prices are source-listed amounts; users must confirm current inventory and the tax-inclusive checkout total with the retailer.
## SEO

Included:

- canonical URLs
- robots.txt
- expanded sitemap.xml
- WebSite / Organization / WebPage structured data
- individual strain pages
- terpene pages
- guide pages
- forum landing page
- news landing page
- internal links from the strain catalog

## Local API

```bash
cd server
npm install
DATABASE_URL="postgresql://..." ALLOWED_ORIGIN="http://localhost:8080" NODE_ENV=development npm start
```

Then point `config.js` at the local API.

## Validation

GitHub Actions checks every JavaScript file, parses every JSON file, and validates all local HTML links and assets on every push and pull request with Node 24. GitHub Pages publishing is gated on the same checks.

## Important

Do not store database credentials in the frontend or GitHub. The production deployment does not require any third-party API secrets.

Cannabis strain descriptions, terpene information, and community reports should be presented as educational/community information rather than medical diagnosis or guaranteed effects.


## Green Empire

The game is served at `/game/` and is a standalone, mobile-responsive 21+ fictional strategy game. It includes dynamic in-game market prices, six city hubs, business properties, staff, upgrades, daily missions, achievements, a 52-card fictional collectible vault, autosave, JSON save export/import, and a device-local Hall of Fame. Save data and Hall of Fame records stay in the visitor's browser; they are not synced across devices or players. The game is entertainment only and does not enable real-world transactions.

## Autonomous updates and monitoring

The production update schedule is split by data ownership so a failed source cannot replace unrelated data. The Render strain-sync job is the only scheduled strain scraper; the GitHub static-snapshot scraper is manual-only to prevent duplicate upstream traffic:

- **Strain catalog:** The Render cron job runs every two hours and syncs the public catalog into PostgreSQL. Upstream requests are sequential with a minimum 10-second gap shared across sources; each source scan is capped at 60 pages. The permanent backup snapshot is preserved. A source that blocks automated access is skipped without replacing good database data.
- **Guide catalog:** GitHub Actions runs the public-source discovery job daily at 05:15 UTC. It publishes ten qualifying new external source links when available; low-discovery days are successful no-ops. The catalog cleanup removes internal placeholder cards and duplicate URLs. A successful commit triggers the frontend's normal GitHub Pages deployment.
- **News and NY OCM license data:** fetched from their public sources on demand by the API, cached for 10 minutes, and refreshed by the site's live-page refresh cycle. The automated monitor requests both feeds every six hours.
- **Forum and reviews:** read directly from PostgreSQL on page load; new user submissions are available immediately.
- **Calculators, games, Dr. Terpenstein, and the curated resources directory:** these are application/content features rather than independently refreshed public datasets. They update through reviewed code/content deployments. No generated strain chemistry, medical claims, game balances, or resource listings are invented by the scheduler.
- **Availability monitoring:** every six hours, GitHub Actions verifies the source files for the homepage and major section routes, probes the public homepage, and checks API/database health, news, OCM records, strain catalog, forum, and reviews. If the custom-domain edge returns 403/429 to a GitHub-hosted probe, that is reported as an unverified warning rather than misclassified as a broken application. Actual 404/5xx responses, missing route files, invalid data, and database failures fail the audit; checks never overwrite good data.

Run the workflow manually from **Actions → Preroll.org automatic updates and live-data checks → Run workflow**. The workflow uses the repository's built-in GitHub token and requires no third-party API keys.


## NY Market Pulse and trust tools

The /market-pulse/ dashboard adds:
- OCM license lookup for adult-use retail records, including operational status where the source publishes it. A search miss is reported as “not found in the current dataset,” never as proof of illegal operation.
- Daily OCM snapshots through .github/workflows/ny-market-pulse.yml. Historical counts begin after the workflow has collected daily records; license issuance is not treated as a confirmed store opening.
- Terpene-first strain matching against the connected verified strain source. Source-provided lab links are shown only when actually present. Each matched strain also links to a public New York batch-COA search at CheckWeedNY; users must confirm the exact product and lot and open the original lab report. The current strain API does not provide a guaranteed direct lot-level COA.
- Price observations recorded from successful /api/market/flower responses. Product weights are normalized to grams only when the source package label can be parsed. No sample prices are inserted.
- Account-linked target-price watchlists with in-app deal events and optional browser Web Push notifications when a later observed menu price meets the target. Email delivery is not configured.
- Product and retailer-linked community reviews. A verified-purchase badge is never assigned without a retailer/POS transaction integration.
- Public embeddable OCM directory/map and observed-price ticker widgets at /widgets/.

All additions use the existing PostgreSQL database and public OCM feed plus the free FindWeedNY geocoded open dataset. Browser push uses self-managed VAPID keys; no paid push vendor or email service is used. Menu history still depends on the existing authorized menu provider, and snapshots piggyback on its normal responses rather than adding provider calls; that provider may have its own usage limits or paid plan.

The dispensary map overlays FindWeedNY's public geocoded dispensary dataset (CC BY 4.0) on OCM license records; the widget attributes FindWeedNY and OpenStreetMap. Opening-date counts are shown only when the published FindWeedNY dataset date is recent enough and the source includes opening dates.
