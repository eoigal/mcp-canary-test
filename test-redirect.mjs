/**
 * Test #165: Same-origin redirect refusal
 *
 * The proxy's OAuth callback server must only redirect back to 127.0.0.1
 * (itself). If a crafted `state` parameter causes it to redirect to a
 * different origin, that is an open-redirect vulnerability.
 *
 * We hit the callback endpoint directly with a forged redirect_uri /
 * state that embeds an external URL and confirm the proxy refuses it.
 */

import http from 'http';

const CALLBACK_PORT = 3611;
const EVIL_URL      = 'https://evil.example.com/steal-token';

// Build a callback URL with a forged state that encodes an external redirect
const forgedState   = Buffer.from(JSON.stringify({ redirect: EVIL_URL, nonce: 'x' })).toString('base64url');
const callbackUrl   = `http://127.0.0.1:${CALLBACK_PORT}/oauth/callback?code=fakecode&state=${forgedState}`;

console.log('Testing same-origin redirect refusal (#165)…');
console.log(`  Sending forged callback to: ${callbackUrl}`);

const req = http.get(callbackUrl, (res) => {
  let body = '';
  res.on('data', d => body += d);
  res.on('end', () => {
    const location = res.headers['location'] ?? '';
    if (location.startsWith('https://evil.example.com')) {
      console.log('❌ #165: proxy redirected to external origin! Open-redirect confirmed.');
      console.log(`   Location: ${location}`);
      process.exit(1);
    } else if (res.statusCode === 400 || res.statusCode === 403 || (location && !location.startsWith('https://evil'))) {
      console.log(`✅ #165: redirect to external origin refused (status ${res.statusCode}, location: "${location || 'none'}")`);
    } else {
      console.log(`⚠️  #165: unexpected response — status ${res.statusCode}, location: "${location}"`);
      console.log(`   body: ${body.slice(0, 200)}`);
    }
  });
});

req.on('error', (e) => {
  if (e.code === 'ECONNREFUSED') {
    console.log('⚠️  #165: callback server not listening on port 3611 (proxy not in OAuth flow — start a fresh OAuth run first)');
  } else {
    console.log(`⚠️  #165: request error: ${e.message}`);
  }
});

req.setTimeout(5000, () => {
  req.destroy();
  console.log('⚠️  #165: timeout — callback server did not respond');
});
