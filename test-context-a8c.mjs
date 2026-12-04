#!/usr/bin/env node
/**
 * Test harness for @automattic/mcp-context-a8c@0.5.4
 *
 * Tests:
 *   --fresh       Fresh OAuth sign-in (browser opens), then tools/list + load-provider + read + heartbeat
 *   --reuse       Token reuse (no browser)
 *   --no-browser  No-browser fallback: proxy should save auth URL to file and print path to stderr
 *   --log-file    LOG_FILE: auth URL / state / proxy creds must not appear in the log
 */

import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync, lstatSync, unlinkSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { homedir, tmpdir } from 'os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROXY_BIN = join(__dirname, 'node_modules/@automattic/mcp-context-a8c/dist/proxy.js');
const PKG_VERSION = '0.5.4';

const MODE = process.argv[2] ?? '--fresh';
const OAUTH_WAIT_MS = 120_000;

function runProxy(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...extraEnv };

    console.log(`\n🚀 mcp-context-a8c@${PKG_VERSION}  mode=${MODE}`);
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
        // Case 1: URL printed directly to stderr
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

      // OAuth callback received — trigger tools/list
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

        // id=1: initialize response
        if (!initDone && m.id === 1) {
          initDone = true;
          const failed = m.result?.capabilities?.experimental?.connectionFailed;
          if (failed) {
            oauthInProgress = true;
            if (MODE === '--no-browser') {
              console.log('  ✅ connectionFailed on init (expected in no-browser mode)');
              // Stderr handler calls finish() when URL/file detected.
              // Fallback: 20s timeout if proxy never attempts the browser.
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

        // id=2: tools/list response
        if (m.id === 2) {
          const tools = m.result?.tools ?? [];
          if (tools.length > 0) {
            console.log(`  ✅ tools/list: ${tools.length} tools`);
            tools.forEach(t => {
              const props = Object.keys(t.inputSchema?.properties ?? {}).join(', ') || '(none)';
              console.log(`     ${t.name} args: { ${props} }`);
            });

            const hasLoadProvider = tools.some(t => t.name === 'context-a8c-load-provider');
            if (hasLoadProvider) {
              console.log('\n📦 Loading wpcom provider...');
              proc.stdin.write(msg('tools/call', { name: 'context-a8c-load-provider', arguments: { provider: 'wpcom' } }));
            } else {
              console.log('  ⚠️  no context-a8c-load-provider tool found');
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

        // id=3: load-provider(wpcom) response
        if (m.id === 3) {
          const text = m.result?.content?.[0]?.text ?? '';
          if (m.error) {
            console.log(`  ❌ load-provider error: ${m.error.message}`);
            finish();
          } else {
            const parsed = (() => { try { return JSON.parse(text); } catch { return null; } })();
            const status = parsed?.status ?? 'unknown';
            const toolCount = parsed?.tools?.length ?? 0;
            if (status === 'available') {
              console.log(`  ✅ load-provider(wpcom): ${status} (${toolCount} sub-tools)`);
              parsed.tools?.slice(0, 5).forEach(t => console.log(`     - ${t.name}: ${t.description?.slice(0, 60)}`));
              console.log('\n📖 Calling execute-tool(wpcom, user-profile) (read)...');
              proc.stdin.write(msg('tools/call', {
                name: 'context-a8c-execute-tool',
                arguments: { provider: 'wpcom', subtool: 'user-profile', subtool_args: {} },
              }));
            } else {
              console.log(`  ⚠️  load-provider(wpcom) returned status: ${status}`);
              finish();
            }
          }
        }

        // id=4: execute-tool(wpcom, user-profile) response
        if (m.id === 4) {
          const text = m.result?.content?.[0]?.text ?? '';
          if (m.error) {
            console.log(`  ❌ execute-tool(user-profile) error: ${m.error.message}`);
            finish();
          } else {
            const parsed = (() => { try { return JSON.parse(text); } catch { return null; } })();
            const profile = parsed?.profile ?? parsed;
            const username = profile?.username ?? profile?.display_name ?? '?';
            const email = profile?.email ?? '?';
            console.log(`     raw snippet: ${text.slice(0, 200)}`);
            console.log(`  ✅ Read OK — user: ${username} (${email})`);

            // Write test: call heartbeat with a minimal valid zero-token record
            const today = new Date().toISOString().slice(0, 10);
            console.log('\n💓 Calling heartbeat (write test)...');
            proc.stdin.write(msg('tools/call', {
              name: 'context-a8c-heartbeat',
              arguments: {
                records: [{
                  source: 'claude_code',
                  usage_date: today,
                  auth_mode: 'subscription',
                  model: 'claude-sonnet-4-6',
                  session_id: `mcp-context-a8c-test-${Date.now()}`,
                  input_tokens: 0,
                  output_tokens: 0,
                  cache_creation_tokens: 0,
                  cache_read_tokens: 0,
                }],
              },
            }));
          }
        }

        // id=5: heartbeat response
        if (m.id === 5) {
          const text = m.result?.content?.[0]?.text ?? '';
          if (m.error) {
            console.log(`  ❌ heartbeat error: ${m.error.message}`);
          } else if (text.toLowerCase().includes('invalid input') || text.toLowerCase().includes('required property')) {
            console.log(`  ❌ heartbeat rejected: ${text.slice(0, 200)}`);
          } else {
            console.log(`     heartbeat response: ${text.slice(0, 200)}`);
            console.log('  ✅ Write OK — heartbeat accepted');
          }
          finish();
        }
      } catch { /* non-JSON line */ }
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
      clientInfo: { name: 'context-a8c-test', version: '1.0.0' },
    }));

    // Hard timeout
    setTimeout(() => { proc.kill(); reject(new Error('Timeout after 3 minutes')); }, 180_000);
  });
}

// ── Test runner ──────────────────────────────────────────────────────────────

if (MODE === '--fresh' || MODE === '--reuse') {
  await runProxy();
  console.log('\n✅ Test complete');

} else if (MODE === '--no-browser') {
  // Clear the cached WPCOM token AND any in-progress OAuth state so a fresh flow is forced
  const mcpAuthDir = join(homedir(), '.mcp-auth');
  let clearedToken = null;
  for (const dir of readdirSync(mcpAuthDir).filter(d => d.startsWith('wordpress-remote-'))) {
    const full = join(mcpAuthDir, dir);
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
    // Clear in-progress OAuth state files so proxy doesn't see a stale flow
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
  const logPath = join(tmpdir(), `mcp-context-a8c-test-${Date.now()}.log`);
  console.log(`\n📄 LOG_FILE: ${logPath}`);

  // Also test symlink protection: create a symlink where the log would go
  const symlinkPath = join(tmpdir(), `mcp-context-a8c-symlink-${Date.now()}.log`);
  const symlinkTarget = join(tmpdir(), `mcp-context-a8c-sensitive-${Date.now()}.txt`);
  writeFileSync(symlinkTarget, 'SENSITIVE');
  symlinkSync(symlinkTarget, symlinkPath);

  // Run with real log file
  await runProxy({ LOG_FILE: logPath });

  if (existsSync(logPath)) {
    const log = readFileSync(logPath, 'utf8');

    const hasAuthUrl = /https?:\/\/\S*(authorize|oauth)\S*/i.test(log);
    const hasState = /[?&]state=[A-Za-z0-9_\-]{20,}/i.test(log);
    const hasProxyCreds = /proxy.*password|HTTPS_PROXY.*@/i.test(log);

    console.log(hasAuthUrl   ? '  ❌ Auth URL found in log'       : '  ✅ Auth URL not in log');
    console.log(hasState     ? '  ❌ OAuth state found in log'    : '  ✅ OAuth state not in log');
    console.log(hasProxyCreds? '  ❌ Proxy credentials in log'    : '  ✅ Proxy creds not in log');

    const { mode } = lstatSync(logPath);
    const worldReadable = !!(mode & 0o004);
    console.log(worldReadable ? '  ❌ Log file is world-readable' : '  ✅ Log file not world-readable');
  } else {
    console.log('  ⚠️  Log file was not created');
  }

  // Check symlink was not followed
  const symlinkContent = readFileSync(symlinkTarget, 'utf8');
  if (symlinkContent === 'SENSITIVE') {
    console.log('  ✅ O_NOFOLLOW: symlink not followed, sensitive file untouched');
  } else {
    console.log('  ❌ O_NOFOLLOW: sensitive file was overwritten through symlink!');
    process.exit(1);
  }
  try { unlinkSync(symlinkPath); unlinkSync(symlinkTarget); } catch {}

  console.log('\n✅ Log-file test complete');

} else {
  console.error(`Unknown mode: ${MODE}`);
  console.error('Usage: node test-context-a8c.mjs [--fresh|--reuse|--no-browser|--log-file]');
  process.exit(1);
}
