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
    res.set('Cache-Control', 'public, max-age=300').json(cache.body);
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
