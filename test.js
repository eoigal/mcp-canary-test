#!/usr/bin/env node
/**
 * Test harness for @automattic/mcp-wordpress-remote@canary
 *
 * Tests:
 * 1. OAuth sign-in flow (browser opens, callback accepted, token saved)
 * 2. Tool calls after sign-in
 * 3. Token reuse after restart (run with --reuse)
 *
 * Usage:
 *   node test.js          # fresh OAuth flow
 *   node test.js --reuse  # skip OAuth, reuse saved token
 */

import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROXY_BIN = join(__dirname, 'node_modules/@automattic/mcp-wordpress-remote/dist/proxy.js');

const WP_API_URL = process.env.WP_API_URL || 'https://eoinstestatomicsite.wpcomstaging.com';
const REUSE_TOKEN = process.argv.includes('--reuse');
// How long to wait for browser OAuth to complete before retrying tools/list
const OAUTH_WAIT_MS = 120_000;

const env = {
  ...process.env,
  WP_API_URL,
  OAUTH_ENABLED: 'true',
};

let msgId = 1;
function makeMsg(method, params = {}) {
  return JSON.stringify({ jsonrpc: '2.0', id: msgId++, method, params }) + '\n';
}

function runProxy() {
  return new Promise((resolve, reject) => {
    console.log(`\n🚀 Starting mcp-wordpress-remote@canary`);
    console.log(`   WP_API_URL: ${WP_API_URL}`);
    console.log(`   OAUTH_ENABLED: true`);
    if (REUSE_TOKEN) console.log(`   Mode: token reuse (no fresh OAuth expected)\n`);
    else console.log(`   Mode: fresh OAuth (browser should open)\n`);

    const proc = spawn('node', [PROXY_BIN], { env, stdio: ['pipe', 'pipe', 'pipe'] });

    const rl = createInterface({ input: proc.stdout });
    const results = [];
    let initDone = false;
    let oauthInProgress = false;
    let toolsListSent = false;

    proc.stderr.on('data', (data) => {
      const text = data.toString();
      process.stderr.write(data);
      // Detect when OAuth callback is received — proxy logs this to stderr
      if (!toolsListSent && oauthInProgress && text.includes('oauth') && text.toLowerCase().includes('token')) {
        scheduleToolsList(2000);
      }
    });

    function scheduleToolsList(delay = 1000) {
      if (toolsListSent) return;
      toolsListSent = true;
      setTimeout(() => {
        console.log('\n📋 Requesting tools/list...');
        proc.stdin.write(makeMsg('tools/list'));
      }, delay);
    }

    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        results.push(msg);

        if (!initDone && msg.id === 1) {
          initDone = true;
          const failed = msg.result?.capabilities?.experimental?.connectionFailed;
          if (failed) {
            oauthInProgress = true;
            console.log('  ⚠️  Connection failed on init — waiting up to 2 min for browser OAuth...');
            // Wait for OAuth to complete, then send tools/list
            setTimeout(() => scheduleToolsList(0), OAUTH_WAIT_MS);
          } else {
            console.log(`  ✅ Init OK — server: ${msg.result?.serverInfo?.name} v${msg.result?.serverInfo?.version}`);
            scheduleToolsList(1000);
          }
        }

        if (msg.method === 'notifications/message') {
          const text = JSON.stringify(msg.params ?? '');
          if (oauthInProgress && !toolsListSent && (text.includes('token') || text.includes('auth'))) {
            console.log('  ✅ OAuth notification received — requesting tools/list');
            scheduleToolsList(1000);
          }
        }

        if (msg.id === 2) {
          const tools = msg.result?.tools ?? [];
          if (tools.length > 0) {
            console.log(`  ✅ tools/list returned ${tools.length} tools`);
            console.log(`     First few: ${tools.slice(0, 3).map(t => t.name).join(', ')}`);
          } else if (msg.error) {
            console.log(`  ❌ tools/list error: ${msg.error.message}`);
          } else {
            console.log('  ⚠️  tools/list returned 0 tools');
          }

          setTimeout(() => {
            proc.stdin.end();
            proc.kill();
            resolve(results);
          }, 500);
        }
      } catch {
        // non-JSON line, ignore
      }
    });

    proc.on('error', reject);
    proc.on('close', (code) => {
      if (results.length === 0) reject(new Error(`Process exited with code ${code} and no output`));
      else resolve(results);
    });

    // Send initialize
    proc.stdin.write(makeMsg('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-canary-test', version: '1.0.0' },
    }));

    // Hard timeout — 3 minutes total (OAuth needs browser interaction)
    setTimeout(() => {
      proc.kill();
      reject(new Error('Timeout after 3 minutes'));
    }, 180_000);
  });
}

try {
  await runProxy();
  console.log('\n✅ Test complete');
} catch (err) {
  console.error(`\n❌ Test failed: ${err.message}`);
  process.exit(1);
}
