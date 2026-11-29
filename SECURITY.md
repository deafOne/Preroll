# Security Policy

## Supported deployment

The production application is hosted on Render. Security reports should include the affected URL, endpoint, impact, and reproducible steps where safe.

## Reporting a vulnerability

Please do not publish exploit details, credentials, session cookies, personal data, or proof-of-concept payloads in public issues.

Use GitHub's private vulnerability reporting for this repository when available. If private reporting is unavailable, contact the repository owner through a private channel and request a secure disclosure route.

## Response expectations

Reports will be triaged for severity, reproducibility, affected versions, and potential exposure of user data. Do not test against other users' accounts or data, perform denial-of-service testing, or access data beyond your own authorized test account.

## Security maintenance

- Review dependency alerts and Dependabot pull requests weekly.
- Run dependency audits and CodeQL on pushes and pull requests.
- Keep production secrets in Render environment variables, never in source control.
- Rotate credentials immediately if exposure is suspected.
- Verify database backups and restore procedures regularly.
