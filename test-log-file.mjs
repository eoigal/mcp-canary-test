/**
 * Test #169: LOG_FILE symlink protection (O_NOFOLLOW)
 *
 * Creates a symlink where the log file would go, then starts the proxy with
 * LOG_FILE pointing at that symlink. If O_NOFOLLOW is working, the proxy
 * refuses to open the symlink and logFileFailed is set; the target file
 * stays untouched.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROXY_BIN = join(__dirname, 'node_modules/@automattic/mcp-wordpress-remote/dist/proxy.js');

const dir = join(tmpdir(), 'mcp-logtest-' + Date.now());
mkdirSync(dir, { recursive: true });

const logPath  = join(dir, 'mcp.log');
const target   = join(dir, 'sensitive.txt');
const sentinel = 'sensitive data — must not be overwritten';
writeFileSync(target, sentinel);
symlinkSync(target, logPath);   // logPath → target (symlink attack)

const proc = spawn('node', [PROXY_BIN], {
  env: {
    ...process.env,
    LOG_FILE: logPath,
    WP_API_URL: 'https://rising-spoonbill.jurassic.ninja/wp-json/abilities-catalog/v1/mcp-search',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let stderr = '';
proc.stderr.on('data', d => { stderr += d.toString(); });

setTimeout(() => proc.kill(), 3000);

proc.on('close', () => {
  const symlinkStillThere = lstatSync(logPath).isSymbolicLink();
  const targetContent     = readFileSync(target, 'utf8');
  const targetUntouched   = targetContent === sentinel;
  const logFailed         = stderr.includes('logFileFailed') || stderr.includes('LOG_FILE');

  if (symlinkStillThere && targetUntouched) {
    console.log('✅ #169 LOG_FILE: O_NOFOLLOW working — symlink not followed, sensitive file untouched');
  } else if (!symlinkStillThere) {
    console.log('❌ #169 LOG_FILE: symlink was replaced (unexpected)');
  } else {
    console.log('❌ #169 LOG_FILE: sensitive file was overwritten through symlink');
  }

  if (logFailed) {
    console.log('   proxy logged a logFileFailed / LOG_FILE warning (expected on O_NOFOLLOW rejection)');
  }

  // Cleanup
  try { unlinkSync(logPath); } catch {}
  try { unlinkSync(target); } catch {}
});
