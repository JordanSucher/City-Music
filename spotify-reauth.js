// One-off: get a new Spotify refresh token and save it to .env as SPOTIFY_REFRESH.
// Run on the server:  cd /opt/City-Music && node spotify-reauth.js   (or via the job image, see below)
const fs = require('fs');
const path = require('path');
const readline = require('readline');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI || 'http://127.0.0.1:3000/authorized';
const SCOPES = 'playlist-modify-public playlist-modify-private';
const { SPOTIFY_CLIENT: clientId, SPOTIFY_SECRET: secret } = process.env;

const authUrl = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
  response_type: 'code', client_id: clientId, scope: SCOPES, redirect_uri: REDIRECT_URI,
});

console.log('\n1. Open this link, log in to Spotify as the playlist owner, and click Agree:\n\n' + authUrl + '\n');
console.log('2. Your browser then goes to ' + REDIRECT_URI + '?code=... and shows an error page. That is expected.');
console.log('   Copy the whole address from the address bar.\n');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question('3. Paste that address here and press Enter: ', async (answer) => {
  rl.close();
  const code = (answer.includes('code=') ? new URL(answer.trim()).searchParams.get('code') : answer.trim());
  if (!code) { console.error('No code found.'); process.exit(1); }
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64'),
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI }),
  });
  const data = await res.json();
  if (!res.ok || !data.refresh_token) {
    console.error('Spotify refused:', data.error, data.error_description || '');
    process.exit(1);
  }
  const envPath = path.join(__dirname, '.env');
  const env = fs.readFileSync(envPath, 'utf8');
  fs.copyFileSync(envPath, envPath + '.bak-' + Date.now());
  const line = 'SPOTIFY_REFRESH=' + data.refresh_token;
  fs.writeFileSync(envPath, /^SPOTIFY_REFRESH=.*$/m.test(env) ? env.replace(/^SPOTIFY_REFRESH=.*$/m, line) : env.trimEnd() + '\n' + line + '\n');
  console.log('\nSaved the new refresh token to .env (scopes: ' + data.scope + '). You can close this.');
});
