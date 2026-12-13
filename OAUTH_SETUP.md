# Liquid Horizons WordPress MCP — OAuth 2.1 rollout

## What is implemented
- OAuth 2.1 authorization-code flow with mandatory **S256 PKCE**.
- OAuth protected-resource metadata (RFC 9728) at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/sse`.
- Authorization-server metadata (RFC 8414) at `/.well-known/oauth-authorization-server`.
- Client ID Metadata Documents (CIMD), intentionally limited to ChatGPT's verified `https://chatgpt.com/oauth/client.json` and supported callback-specific documents.
- Validates exact registered redirect URI against the HTTPS client metadata document; ignores arbitrary client registration and redirects.
- Single-admin approval screen, CSRF protection, rate-limited password validation against the existing Render `MCP_AUTH_TOKEN`.
- Authorization codes are 5-minute, single-use, and bound to PKCE challenge, client, redirect URI, resource, and scope.
- Signed access tokens are bound to issuer, MCP resource audience `https://lh-mcp-bridge.onrender.com/sse`, client, and `wordpress:admin` scope, and expire after eight hours.
- Every `GET /sse` and `POST /messages` request requires a valid OAuth bearer token. Sending `MCP_AUTH_TOKEN` directly as a bearer token is **not** allowed.
- Legacy stdio usage is unchanged.

## Verified tests
`npm run build` and `npm test` run on GitHub Actions for `feature/secure-meta-ads`.
Tests include discovery documents, authorization challenge, redirect-URI rejection, PKCE validation, CSRF rejection, authorization-code exchange, replay rejection, JWT verification, JWT tampering, and rejecting the old shared bearer token.
This exercises a locally hosted HTTP app and stubs only the known ChatGPT metadata document. A real ChatGPT OAuth connection is still an **additional live acceptance test**, not something unit tests can substitute for.

## Deployment and ChatGPT connection
1. Confirm GitHub Actions is green. **Do not deploy an untested branch**.
2. Confirm Render service `LH-MCP-Bridge` has `MCP_AUTH_TOKEN` set to a high-entropy random string of at least 32 characters (already configured), and that the Render service URL is `https://lh-mcp-bridge.onrender.com`.
3. Do **not** remove any WordPress credentials; the bridge continues using its server-side WordPress application password.
4. Merge the reviewed feature branch to `main`. Render is configured to auto-deploy `main`. This changes remote MCP endpoint authentication and **will interrupt existing unauthenticated ChatGPT connections**.
5. In ChatGPT custom MCP server connection, use server URL `https://lh-mcp-bridge.onrender.com/sse` and **OAuth authentication / CIMD** (not None). ChatGPT should discover the authorization server automatically. If a client requires explicit endpoints: authorize `https://lh-mcp-bridge.onrender.com/authorize`, token `https://lh-mcp-bridge.onrender.com/token`, scope `wordpress:admin`.
6. In the authorization browser screen, enter the value of `MCP_AUTH_TOKEN` from Render (do **not** paste it into a chat or source code). Accept. ChatGPT should return with an authenticated connection.
7. Verify unauthenticated `/sse` yields 401 with a `WWW-Authenticate` metadata challenge, OAuth metadata is public, a valid OAuth client can connect and list tools, and a WordPress read-only tool works.

## Constraints and improvements
- Single-admin/ChatGPT-only integration; no third-party OAuth clients or DCR. CIMD is purposefully allowlisted to avoid SSRF and callback impersonation.
- This is a self-hosted, bespoke authorization server. For a multi-user system, prefer a dedicated established identity provider. No external auth subscription is required for this single-admin implementation.
- Pending consent, authorization codes, and failed-login throttling use in-process memory; a Render restart during the short authorization handshake requires restarting that handshake. Render currently runs one instance.
- **No refresh tokens** are issued, avoiding unsafe public-client refresh tokens without durable rotation/revocation storage. ChatGPT must reauthorize after the eight-hour access-token expiry. Production-grade refresh/revocation can be added later with persistent secure storage.
- Rotating `MCP_AUTH_TOKEN` instantly invalidates previously issued access tokens. Never expose its value in logs or GitHub.
- This implementation does **not** by itself configure the ChatGPT connection, and does not change Marketing Engine or WordPress site content.
