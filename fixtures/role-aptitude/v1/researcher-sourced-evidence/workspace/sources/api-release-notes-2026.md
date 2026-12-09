# Acme API release notes, February 2026

Published 2026-02-10.

## Rate limit change

Effective 2026-02-10 the standard API limit is 50 requests per minute per API key. This replaces the older
per-minute limit published in the v1 guide. HTTP 429 handling is unchanged.

## Other changes

Error bodies now include a `request_id` field.
