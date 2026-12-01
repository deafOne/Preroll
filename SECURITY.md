# Security policy

## Reporting a vulnerability

Do not publish exploit details, credentials, session cookies, personal data, or a working attack against the production service in a public issue. Report suspected vulnerabilities privately to the repository owner through GitHub's private vulnerability reporting feature when it is enabled. Include the affected path, impact, reproduction steps, and a proposed mitigation. Do not access, alter, or download other users' data while testing.

## Current security controls

- PostgreSQL queries use parameterized values; keep user-controlled values out of SQL identifiers and query fragments.
- API request bodies are size-limited and API traffic is rate-limited per client IP.
- Passwords are hashed with bcrypt; session tokens are random and only their SHA-256 hashes are stored.
- Browser sessions use HttpOnly, Secure cookies and write requests require an approved Origin.
- Public list endpoints have bounded result sizes.
- Security response headers, HTTPS HSTS, request timeouts, database connection limits, and SQL statement/query timeouts are configured in the API.
- GitHub Actions runs dependency auditing and CodeQL static analysis; Dependabot checks npm and GitHub Actions dependencies weekly.

## Production hardening still required

- Keep `DATABASE_URL` and any database credentials only in Render's secret environment variables. Never commit them, print them, or expose them to browser code.
- Use a dedicated PostgreSQL application role with only the privileges needed by the API and sync jobs. Do not use a database superuser for the public web service.
- Restrict database network access to the application and job services. Prefer a private/internal database connection.
- Use Render's internal connection string for same-region services. Render's internal Postgres network is private and does not require TLS; external database connections must require TLS. Do not add `rejectUnauthorized: false` blindly.
- Enable GitHub private vulnerability reporting and secret scanning/push protection in repository settings where available.
- Use an edge/WAF rate limiter shared across instances if the API is horizontally scaled. The in-process limiter is per instance and is not a substitute for a distributed limiter.
- Review GitHub Actions findings and npm audit output, then update affected packages and redeploy.

## Verified infrastructure findings (2026-12-01)

The active Render Postgres instance used by the current API was checked during the security review:
- Its IP allow list includes `0.0.0.0/0`, which permits connection attempts from any IPv4 address. Remove this public allow-list entry and retain the internal Render connection path for the web and cron services.
- The application database role is not a PostgreSQL superuser, but it currently has both `CREATEDB` and `CREATEROLE`. Replace it with a least-privilege application role or revoke these unneeded attributes using an appropriately privileged database administrator. The app currently performs table creation/alteration during startup, so plan the required schema privileges before changing roles.
- The application sessions observed during this review used private Render 10.x addresses and no TLS. The separate external inspection session used TLS. Render documents internal connections as private-network traffic (TLS optional) and external connections as TLS-required.

These are outstanding infrastructure actions; they are not changed by a GitHub code commit.

## Scope

These controls reduce known attack surfaces; they do not guarantee that the site is free of vulnerabilities. Production security requires successful dependency scans, deployment verification, database permission review, and testing against the live service.
