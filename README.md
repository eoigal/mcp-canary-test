# mcp-canary-test

Test harnesses for Automattic MCP proxy packages. Used to verify releases of `@automattic/mcp-wpcom-remote`, `@automattic/mcp-context-a8c`, and `@automattic/mcp-wordpress-remote` before and after publishing.

## Setup

```bash
npm install
```

You also need a fake `open` binary for the no-browser test (macOS ignores `$BROWSER`, so a fake binary on `$PATH` is required):

```bash
mkdir -p /tmp/no-browser-bin
cat > /tmp/no-browser-bin/open << 'EOF'
#!/bin/sh
echo "FAKE_OPEN_BLOCKED: $@" >&2
exit 1
EOF
chmod +x /tmp/no-browser-bin/open
```

## Test scripts

### `test-wpcom.mjs` — `@automattic/mcp-wpcom-remote`

Tests the WPCOM MCP proxy wrapper (search/describe/execute/docs tool model).

```bash
node test-wpcom.mjs --fresh        # Fresh OAuth + read (user sites) + write (draft post)
node test-wpcom.mjs --reuse        # Token reuse — no browser should open
node test-wpcom.mjs --no-browser   # Browser blocked — proxy must save auth URL to file
node test-wpcom.mjs --log-file     # LOG_FILE safety: no secrets in log, O_NOFOLLOW symlink protection
```

### `test-context-a8c.mjs` — `@automattic/mcp-context-a8c`

Tests the ContextA8C MCP proxy (load-provider/execute-tool/heartbeat tool model).

```bash
node test-context-a8c.mjs --fresh        # Fresh OAuth + load-provider(wpcom) + user-profile read + heartbeat
node test-context-a8c.mjs --reuse        # Token reuse — no browser should open
node test-context-a8c.mjs --no-browser   # Browser blocked — proxy must save auth URL to file
node test-context-a8c.mjs --log-file     # LOG_FILE safety: no secrets in log, O_NOFOLLOW symlink protection
```

### `test.js` — `@automattic/mcp-wordpress-remote` (canary)

Lower-level test for the base proxy package directly. Used when testing a canary release before it is wrapped by the packages above.

```bash
node test.js
```

### `test-log-file.mjs` — standalone LOG_FILE / O_NOFOLLOW check

Standalone symlink-attack test for `mcp-wordpress-remote`. Creates a symlink where the log file would go and confirms the proxy refuses to follow it.

```bash
node test-log-file.mjs
```

### `test-redirect.mjs` — open-redirect check

Hits the proxy's OAuth callback server directly with a forged `state` parameter that encodes an external redirect URL. Confirms the proxy refuses to redirect to a different origin.

```bash
node test-redirect.mjs
```

> Requires the proxy to be in an active OAuth flow (run `--fresh` first so the callback server is listening).

## What each test mode covers

| Mode | OAuth | tools/list | Read | Write | Token reuse | No-browser | LOG_FILE |
|------|-------|------------|------|-------|-------------|------------|---------|
| `--fresh` | ✅ browser | ✅ | ✅ | ✅ | | | |
| `--reuse` | cached | ✅ | ✅ | ✅ | ✅ | | |
| `--no-browser` | forced fresh | | | | | ✅ | |
| `--log-file` | cached | ✅ | ✅ | ✅ | | | ✅ |

## Token storage

Tokens are stored in `~/.mcp-auth/wordpress-remote-{version}/`. The `--no-browser` test clears and restores the token automatically.

Both `mcp-wpcom-remote` and `mcp-context-a8c` use `mcp-wordpress-remote` under the hood and share the same token directory (keyed by the bundled `mcp-wordpress-remote` version). They authenticate against different API endpoints:

- `mcp-wpcom-remote` → `public-api.wordpress.com/wpcom/v2/mcp/v1`
- `mcp-context-a8c` → `public-api.wordpress.com/wpcom/v2/context-a8c-mcp/v1`
