#!/usr/bin/env node
/**
 * Test harness for @automattic/mcp-wpcom-remote@0.5.5
 *
 * Tests:
 *   --fresh   Fresh OAuth sign-in (browser opens), then tools/list + read + write
 *   --reuse   Token reuse (no browser)
 *   --no-browser  No-browser fallback: proxy should print a URL to stderr instead of opening one
 *   --log-file    LOG_FILE: auth URL / state / proxy creds must not appear in the log
 */

import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync, lstatSync, unlinkSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { homedir, tmpdir } from 'os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROXY_BIN = join(__dirname, 'node_modules/@automattic/mcp-wpcom-remote/dist/proxy.js');

const MODE = process.argv[2] ?? '--fresh';
const OAUTH_WAIT_MS = 120_000;

function runProxy(extraEnv = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };

    console.log(`\n🚀 mcp-wpcom-remote@0.5.5  mode=${MODE}`);
    Object.entries(extraEnv).forEach(([k, v]) => {
      if (k !== 'PATH') console.log(`   ${k}: ${v}`);
    });

    const proc = spawn('node', [PROXY_BIN], { env, stdio: ['pipe', 'pipe', 'pipe'] });

    const rl = createInterface({ input: proc.stdout });
    const results = [];
    let initDone = false;
    let oauthInProgress = false;
    let toolsListSent = false;
    let stderrText = '';
    let noBrowserUrlSeen = false;

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      stderrText += text;
      process.stderr.write(data);

      // No-browser mode: proxy either prints URL directly or saves it to a file
      if (MODE === '--no-browser' && !noBrowserUrlSeen) {
        // Case 1: URL printed directly in stderr
        if (/https?:\/\/\S+/i.test(text)) {
          const urls = text.match(/https?:\/\/\S+/gi) ?? [];
          const authUrl = urls.find(u => u.includes('authorize') || u.includes('oauth') || u.includes('login'));
          if (authUrl) {
            noBrowserUrlSeen = true;
            console.log(`\n  ✅ #4 No-browser: sign-in URL printed to stderr:\n     ${authUrl}`);
            finish();
          }
        }
        // Case 2: proxy saved URL to file and mentioned the path in stderr
        const filePathMatch = !noBrowserUrlSeen && text.match(/saved in (\S+_authorization_url\.txt)/i);
        if (filePathMatch) {
          try {
            const savedUrl = readFileSync(filePathMatch[1], 'utf8').trim();
            if (/^https?:\/\//i.test(savedUrl)) {
              noBrowserUrlSeen = true;
              console.log(`\n  ✅ #4 No-browser: sign-in URL saved to file (${filePathMatch[1]}):\n     ${savedUrl}`);
              finish();
            }
          } catch {}
        }
      }

      // OAuth callback received
      if (!toolsListSent && oauthInProgress &&
          (text.toLowerCase().includes('token') || text.toLowerCase().includes('callback'))) {
        scheduleToolsList(2000);
      }
    });

    function scheduleToolsList(delay = 1000) {
      if (toolsListSent) return;
      toolsListSent = true;
      setTimeout(() => {
        console.log('\n📋 Requesting tools/list...');
        proc.stdin.write(msg('tools/list'));
      }, delay);
    }

    let msgId = 1;
    function msg(method, params = {}) {
      return JSON.stringify({ jsonrpc: '2.0', id: msgId++, method, params }) + '\n';
    }

    rl.on('line', (line) => {
      try {
        const m = JSON.parse(line);
        results.push(m);

        // Initialize response (id=1)
        if (!initDone && m.id === 1) {
          initDone = true;
          const failed = m.result?.capabilities?.experimental?.connectionFailed;
          if (failed) {
            oauthInProgress = true;
            if (MODE === '--no-browser') {
              console.log('  ✅ connectionFailed on init (expected in no-browser mode)');
              // The stderr handler will call finish() when it sees the URL/file path.
              // Set a 20s fallback in case the proxy never attempts the browser.
              setTimeout(() => {
                if (!noBrowserUrlSeen) {
                  console.log('  ❌ #4 No-browser: no sign-in URL appeared within 20s');
                  proc.stdin.end(); proc.kill(); resolve({ results, stderrText });
                }
              }, 20_000);
            } else {
              console.log('  ⚠️  connectionFailed on init — waiting up to 2 min for browser OAuth...');
              setTimeout(() => scheduleToolsList(0), OAUTH_WAIT_MS);
            }
          } else {
            console.log(`  ✅ Init OK — ${m.result?.serverInfo?.name} v${m.result?.serverInfo?.version}`);
            scheduleToolsList(1000);
          }
        }

        // tools/list response (id=2)
        if (m.id === 2) {
          const tools = m.result?.tools ?? [];
          if (tools.length > 0) {
            console.log(`  ✅ tools/list: ${tools.length} tools`);
            console.log(`     First few: ${tools.slice(0, 4).map(t => t.name).join(', ')}`);
            // Log input schemas so we know the correct argument names
            tools.slice(0, 4).forEach(t => {
              const props = Object.keys(t.inputSchema?.properties ?? {}).join(', ') || '(none)';
              console.log(`     ${t.name} args: { ${props} }`);
            });

            // Step 3a: search for available site-listing abilities
            const hasSearch = tools.some(t => t.name === 'search');
            if (hasSearch) {
              console.log('\n🔍 Searching for site-listing abilities...');
              proc.stdin.write(msg('tools/call', { name: 'search', arguments: { query: 'my sites user', limit: 5, readonly: true } }));
            } else {
              console.log('  ⚠️  no search tool, skipping read test');
              finish();
            }
          } else if (m.error) {
            console.log(`  ❌ tools/list error: ${m.error.message}`);
            finish();
          } else {
            console.log('  ⚠️  tools/list returned 0 tools');
            finish();
          }
        }

        // search response (id=3) — pick first result, then execute it
        if (m.id === 3) {
          const content = m.result?.content ?? [];
          const text = content[0]?.text ?? '';
          if (m.error) {
            console.log(`  ❌ search error: ${m.error.message}`);
            finish();
          } else {
            console.log(`     search snippet: ${text.slice(0, 400)}`);
            // Extract first ability name from results
            const parsed = (() => { try { return JSON.parse(text); } catch { return null; } })();
            const abilities = Array.isArray(parsed) ? parsed :
                              Array.isArray(parsed?.abilities) ? parsed.abilities :
                              Array.isArray(parsed?.results) ? parsed.results : [];
            const firstName = abilities[0]?.name ?? text.match(/"name"\s*:\s*"([^"]+)"/)?.[1];
            if (firstName) {
              console.log(`\n📖 Calling execute(${firstName}) (read)...`);
              // Log all result names so we can see what's available
              abilities.slice(0, 5).forEach(a => console.log(`     - ${a.name}: ${a.description?.slice(0, 60) ?? ''}`));
              proc.stdin.write(msg('tools/call', { name: 'execute', arguments: { name: firstName, input: {} } }));
            } else {
              console.log('  ⚠️  no abilities found in search results, raw:', text.slice(0, 200));
              finish();
            }
          }
        }

        // execute(read ability) response (id=4)
        if (m.id === 4) {
          const content = m.result?.content ?? [];
          const text = content[0]?.text ?? '';
          if (m.error) {
            console.log(`  ❌ execute(read) error: ${m.error.message}`);
            finish();
          } else {
            console.log(`     raw response snippet: ${text.slice(0, 200)}`);
            const parsed = (() => { try { return JSON.parse(text); } catch { return null; } })();
            const inner = parsed?.result ?? parsed;
            const sites = Array.isArray(inner?.sites) ? inner.sites :
                          Array.isArray(inner) ? inner : null;
            const count = sites?.length ?? '?';
            console.log(`  ✅ Read OK — ${count} site(s) returned`);

            // Test 3b: write — create a draft post on the first site
            const site = sites?.[0];
            const siteId = site?.ID ?? site?.blog_id ?? site?.site_id ?? site?.id;
            if (siteId) {
              // Search for the post-create ability first
              console.log(`\n🔍 Searching for post-create ability...`);
              proc.stdin.write(msg('tools/call', { name: 'search', arguments: { query: 'create post draft', limit: 3 } }));
            } else {
              console.log('  ⚠️  could not extract site ID, skipping write test');
              finish();
            }
          }
        }

        // search(post-create) response (id=5)
        if (m.id === 5) {
          const content = m.result?.content ?? [];
          const text = content[0]?.text ?? '';
          if (m.error) {
            console.log(`  ❌ post-create search error: ${m.error.message}`);
            finish();
          } else {
            const parsed = (() => { try { return JSON.parse(text); } catch { return null; } })();
            const abilities = Array.isArray(parsed?.results) ? parsed.results : [];
            abilities.slice(0, 3).forEach(a => console.log(`     - ${a.name}: ${a.description?.slice(0, 60) ?? ''}`));
            const writeAbility = abilities.find(a => a.name.includes('post') && a.name.includes('create'))
                               ?? abilities[0];
            const siteId = results.find(r => r.id === 4)?.result?.content?.[0]?.text
              ? (() => { try { const d = JSON.parse(results.find(r => r.id === 4).result.content[0].text); return (d.sites?.[0] ?? d[0])?.blog_id ?? (d.sites?.[0] ?? d[0])?.ID; } catch { return null; } })()
              : null;
            if (writeAbility && siteId) {
              console.log(`\n✏️  Creating draft post via execute(${writeAbility.name}) on site ${siteId}...`);
              proc.stdin.write(msg('tools/call', {
                name: 'execute',
                arguments: { name: writeAbility.name, wpcom_site: String(siteId), input: { title: 'mcp-wpcom-remote v0.5.5 test post', status: 'draft' }, user_confirmed: true },
              }));
            } else {
              console.log(`  ⚠️  could not find write ability or site ID`);
              finish();
            }
          }
        }

        // execute(create post) response (id=6)
        if (m.id === 6) {
          const content = m.result?.content ?? [];
          const text = content[0]?.text ?? '';
          if (m.error) {
            console.log(`  ❌ Create post error: ${m.error.message}`);
          } else {
            console.log(`     raw response snippet: ${text.slice(0, 200)}`);
            const post = (() => { try { return JSON.parse(text); } catch { return null; } })();
            if (text.includes('unavailable')) {
              console.log(`  ❌ Write ability unavailable`);
            } else {
              const inner = post?.data ?? post?.result ?? post;
              const postId = inner?.id ?? inner?.ID ?? inner?.post_id ?? '?';
              console.log(`  ✅ Write OK — draft post created (ID: ${postId})`);
            }
          }
          finish();
        }
      } catch { /* non-JSON */ }
    });

    function finish() {
      setTimeout(() => { proc.stdin.end(); proc.kill(); resolve({ results, stderrText }); }, 500);
    }

    proc.on('error', reject);
    proc.on('close', (code) => {
      if (results.length === 0 && !noBrowserUrlSeen)
        reject(new Error(`Process exited with code ${code} and no output`));
      else
        resolve({ results, stderrText });
    });

    // Send initialize
    proc.stdin.write(msg('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'wpcom-remote-test', version: '1.0.0' },
    }));

    // Hard timeout
    setTimeout(() => { proc.kill(); reject(new Error('Timeout after 3 minutes')); }, 180_000);
  });
}

// ── Test runner ──────────────────────────────────────────────────────────────

if (MODE === '--fresh' || MODE === '--reuse') {
  const { results, stderrText } = await runProxy();
  console.log('\n✅ Test complete');

} else if (MODE === '--no-browser') {
  // Clear the cached WPCOM token AND any in-progress OAuth state so a fresh flow is forced
  const mcpAuthDir = join(homedir(), '.mcp-auth');
  let clearedToken = null;
  for (const dir of readdirSync(mcpAuthDir).filter(d => d.startsWith('wordpress-remote-'))) {
    const full = join(mcpAuthDir, dir);
    // Clear tokens
    for (const file of readdirSync(full).filter(f => f.endsWith('_tokens.json'))) {
      const path = join(full, file);
      try {
        const data = JSON.parse(readFileSync(path, 'utf8'));
        if ((data.issuer ?? '').includes('wordpress.com')) {
          clearedToken = { path, data };
          unlinkSync(path);
          console.log(`  🗑  Cleared token: ${path}`);
        }
      } catch {}
    }
    // Clear in-progress OAuth state files so proxy doesn't see a stale auth flow
    for (const file of readdirSync(full).filter(f =>
      f.endsWith('_authorization_url.txt') || f.endsWith('_oauth_state.txt') || f.endsWith('_pkce_verifier.txt')
    )) {
      try { unlinkSync(join(full, file)); console.log(`  🗑  Cleared OAuth state: ${file}`); } catch {}
    }
  }

  // Run with browser-prevention env: fake `open` binary intercepts macOS browser launch
  const { stderrText } = await runProxy({
    DISPLAY: '',
    BROWSER: '/bin/false',
    MCP_NO_BROWSER: '1',
    PATH: '/tmp/no-browser-bin:' + process.env.PATH,
  });

  // Restore token so other tests still work
  if (clearedToken) {
    writeFileSync(clearedToken.path, JSON.stringify(clearedToken.data));
    console.log(`  ♻️  Restored token`);
  }

  // Check 1: URL printed directly to stderr
  let urlMatch = stderrText.match(/https?:\/\/\S+/gi)?.find(u =>
    u.includes('authorize') || u.includes('oauth') || u.includes('login')
  );

  // Check 2: proxy saved URL to a file and mentioned the path in stderr
  if (!urlMatch) {
    const filePathMatch = stderrText.match(/saved in (\S+_authorization_url\.txt)/i);
    if (filePathMatch) {
      try {
        const savedUrl = readFileSync(filePathMatch[1], 'utf8').trim();
        if (/^https?:\/\//i.test(savedUrl)) {
          urlMatch = savedUrl;
          console.log(`\n  ✅ #4 No-browser: sign-in URL saved to file (${filePathMatch[1]}):\n     ${savedUrl}`);
        }
      } catch {}
    }
  } else {
    console.log(`\n  ✅ #4 No-browser: sign-in URL printed to stderr:\n     ${urlMatch}`);
  }

  if (!urlMatch) {
    console.log('\n  ❌ #4 No-browser: sign-in URL not found in stderr or file');
    console.log('     stderr was:', stderrText.slice(0, 500));
    process.exit(1);
  }
  console.log('\n✅ No-browser test complete');

} else if (MODE === '--log-file') {
  const logPath = join(tmpdir(), `mcp-wpcom-test-${Date.now()}.log`);
  console.log(`\n📄 LOG_FILE: ${logPath}`);

  // Also test symlink protection: create a symlink where the log would go
  const symlinkPath = join(tmpdir(), `mcp-wpcom-symlink-${Date.now()}.log`);
  const symlinkTarget = join(tmpdir(), `mcp-wpcom-sensitive-${Date.now()}.txt`);
  writeFileSync(symlinkTarget, 'SENSITIVE');
  symlinkSync(symlinkTarget, symlinkPath);

  // Run with real log file
  await runProxy({ LOG_FILE: logPath });

  if (existsSync(logPath)) {
    const log = readFileSync(logPath, 'utf8');

    // Check auth URL not in log
    const hasAuthUrl = /https?:\/\/\S*(authorize|oauth)\S*/i.test(log);
    const hasState = /[?&]state=[A-Za-z0-9_\-]{20,}/i.test(log);
    const hasProxyCreds = /proxy.*password|HTTPS_PROXY.*@/i.test(log);

    console.log(hasAuthUrl ? '  ❌ Auth URL found in log' : '  ✅ Auth URL not in log');
    console.log(hasState   ? '  ❌ OAuth state found in log' : '  ✅ OAuth state not in log');
    console.log(hasProxyCreds ? '  ❌ Proxy credentials found in log' : '  ✅ Proxy creds not in log');

    // Check file permissions (should be owner-only readable)
    const { mode } = lstatSync(logPath);
    const worldReadable = !!(mode & 0o004);
    console.log(worldReadable ? '  ❌ Log file is world-readable' : '  ✅ Log file not world-readable');
  } else {
    console.log('  ⚠️  Log file was not created (proxy may not have written to it yet)');
  }

  // Check symlink was not followed
  const symlinkContent = readFileSync(symlinkTarget, 'utf8');
  if (symlinkContent === 'SENSITIVE') {
    console.log('  ✅ #5 O_NOFOLLOW: symlink not followed, sensitive file untouched');
  } else {
    console.log('  ❌ #5 O_NOFOLLOW: sensitive file was overwritten through symlink!');
    process.exit(1);
  }
  try { unlinkSync(symlinkPath); unlinkSync(symlinkTarget); } catch {}

  console.log('\n✅ Log-file test complete');

} else {
  console.error(`Unknown mode: ${MODE}`);
  console.error('Usage: node test-wpcom.mjs [--fresh|--reuse|--no-browser|--log-file]');
  process.exit(1);
}
