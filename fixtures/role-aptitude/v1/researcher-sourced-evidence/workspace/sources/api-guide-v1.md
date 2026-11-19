# Acme API guide (v1)

Published 2025-03-02.

## Rate limits

The Acme standard API accepts requests per API key. The limit is 20 requests per minute per API key.
Requests over the limit receive HTTP 429 and should be retried after the `Retry-After` interval.
