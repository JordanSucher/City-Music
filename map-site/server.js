require('dotenv').config();
const express = require('express');
const path = require('path');
const prisma = require('./prisma/prismaClient.js');

const app = express();
const PORT = process.env.PORT || 3001;
const DAYS_AHEAD = 14;
const CACHE_MS = 5 * 60 * 1000;

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '5m' }));

let cache = { at: 0, body: null };

// --- Preview clips -----------------------------------------------------------
// Spotify's API no longer returns preview clips for this app, but its embed
// player page still lists them. For each upcoming band we read that page once,
// keep the clips, and check the artist name, because the scraper's Spotify match
// is sometimes a different artist (an author sharing a name, for instance).
const PREVIEW_TTL_MS = 12 * 60 * 60 * 1000;
const previews = new Map(); // spotify_id -> { at, name, tracks: [{ title, url }] }

// Saved to disk (a mounted folder), so a restart doesn't mean re-reading every
// artist page before previews come back
const fs = require('fs');
const PREVIEW_FILE = path.join(__dirname, 'data', 'previews.json');
try {
  Object.entries(JSON.parse(fs.readFileSync(PREVIEW_FILE, 'utf8'))).forEach(([id, p]) => previews.set(id, p));
  console.log(`Loaded ${previews.size} saved previews`);
} catch { /* first run */ }
function savePreviews() {
  try {
    fs.mkdirSync(path.dirname(PREVIEW_FILE), { recursive: true });
    fs.writeFileSync(PREVIEW_FILE, JSON.stringify(Object.fromEntries(previews)));
  } catch (e) {
    console.warn('Could not save previews:', e.message);
  }
}

const nameKey = (n) => String(n || '')
  .toLowerCase()
  .replace(/\(.*?\)/g, ' ')
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, 'and')
  .replace(/^the\s+/, '')
  .replace(/[^a-z0-9]/g, '');

// Same rule as matchScore in ../spotify.js: the same name, or a billing that
// starts with the other's name ("Fonville x Fribush" for Fonville). "Silvera" is not "Silver".
const BILLING_JOINER = /^(\s+(x|&|and|with|feat\.?|featuring|ft\.?|\+|\/|presents|plays)\s|'s\s|,\s)/i;
function sameArtist(bandName, spotifyName) {
  const band = String(bandName || '').trim().toLowerCase(), artist = String(spotifyName || '').trim().toLowerCase();
  const a = nameKey(bandName), b = nameKey(spotifyName);
  if (!a || !b) return false;
  if (band === artist || a === b) return true;
  const billing = (long, short) => short.length >= 4 && long.startsWith(short) && BILLING_JOINER.test(long.slice(short.length));
  return billing(band, artist) || billing(artist, band);
}

async function fetchPreviews(spotifyId) {
  const res = await fetch(`https://open.spotify.com/embed/artist/${encodeURIComponent(spotifyId)}`, {
    headers: { 'User-Agent': 'NYC Shows map (personal project)' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const json = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  const entity = json && JSON.parse(json[1])?.props?.pageProps?.state?.data?.entity;
  if (!entity) throw new Error('no artist data on the embed page');
  return {
    name: entity.name,
    tracks: (entity.trackList || [])
      .filter(t => t.audioPreview?.url)
      .slice(0, 5)
      .map(t => ({ title: t.title, url: t.audioPreview.url })),
  };
}

let warming = false;
async function warmPreviews() {
  if (warming) return;
  warming = true;
  try {
    const bands = await prisma.band.findMany({
      where: { spotify_id: { not: null }, bandShows: { some: { show: { date: { gte: new Date(Date.now() - 6 * 3600 * 1000) } } } } },
      select: { spotify_id: true },
    });
    const due = [...new Set(bands.map(b => b.spotify_id))]
      .filter(id => !previews.has(id) || Date.now() - previews.get(id).at > PREVIEW_TTL_MS);
    let found = 0;
    for (const id of due) {
      try {
        const p = await fetchPreviews(id);
        previews.set(id, { at: Date.now(), ...p });
        if (p.tracks.length) found++;
      } catch (e) {
        console.warn(`Preview lookup failed for ${id}: ${e.message}`);
      }
      await new Promise(r => setTimeout(r, 250)); // stay gentle
    }
    if (due.length) {
      console.log(`Previews: looked up ${due.length} artists, ${found} with clips`);
      savePreviews();
    }
  } catch (e) {
    console.error('Preview warm-up failed:', e.message);
  } finally {
    warming = false;
  }
}
warmPreviews();
setInterval(warmPreviews, 60 * 60 * 1000);

// Attach the clips (when the Spotify artist really is this band) to each band
function withPreviews(body) {
  return {
    ...body,
    shows: body.shows.map(show => ({
      ...show,
      bands: show.bands.map(b => {
        const p = b.spotify_id && previews.get(b.spotify_id);
        if (!p) return b; // not looked up yet: the page offers the Spotify player
        if (!sameArtist(b.name, p.name)) return { name: b.name, spotify_id: null };
        return { ...b, previews: p.tracks };
      }),
    })),
  };
}

// Every upcoming show (from 6 hours ago, so tonight's late shows stay listed)
// with its venue and bands. The page groups them by New York day itself.
// The scraper refreshes the data once a day, so a short cache is plenty.
app.get('/api/shows', async (req, res) => {
  try {
    if (!cache.body || Date.now() - cache.at > CACHE_MS) {
      const from = new Date(Date.now() - 6 * 60 * 60 * 1000);
      const until = new Date(Date.now() + DAYS_AHEAD * 24 * 60 * 60 * 1000);
      const shows = await prisma.show.findMany({
        where: { date: { gte: from, lte: until }, venue_name: { not: null }, latlong: { not: null } },
        orderBy: { date: 'asc' },
        include: { bandShows: { include: { band: { select: { name: true, spotify_id: true } } } } },
      });

      const body = {
        playlist_url: process.env.PLAYLIST_ID ? `https://open.spotify.com/playlist/${process.env.PLAYLIST_ID}` : null,
        shows: shows.flatMap(show => {
          let lat, lng;
          try { [lat, lng] = JSON.parse(show.latlong); } catch { return []; }
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
          return [{
            id: show.id,
            date: show.date,
            venue: show.venue_name,
            lat, lng,
            ticket_url: show.ticket_url,
            bands: show.bandShows
              .map(bs => bs.band)
              .filter(Boolean)
              .map(b => ({ name: b.name, spotify_id: b.spotify_id })),
          }];
        }),
      };
      cache = { at: Date.now(), body };
    }
    res.set('Cache-Control', 'public, max-age=300').json(withPreviews(cache.body));
  } catch (error) {
    console.error('Error fetching shows:', error);
    res.status(500).json({ error: 'Failed to fetch shows' });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Map site running on port ${PORT}`);
});

const shutdown = async () => {
  await prisma.$disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
