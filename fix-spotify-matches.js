// One-off repair for bands matched to the wrong Spotify artist (the old matching
// took Spotify's first search result, whatever its name).
//
//   node fix-spotify-matches.js          list the bad matches, change nothing
//   node fix-spotify-matches.js --apply  back them up, clear them, and re-match
//
// Applying clears each bad band's Spotify ID and tracks, then runs the normal
// track step (updateTracksDb), which re-matches every band without tracks using
// the name-checked matching in spotify.js. The playlist picks up the corrected
// tracks on the next daily run.
require('dotenv').config();
const fs = require('fs');
const axios = require('axios');
const prisma = require('./prisma/prismaClient.js');
const { getTokenFromRefresh, matchScore, updateTracksDb } = require('./spotify.js');

const apply = process.argv.includes('--apply');

(async () => {
    const token = await getTokenFromRefresh();
    const bands = await prisma.band.findMany({
        where: { spotify_id: { not: null } },
        include: { tracks: true },
    });

    // Spotify's name for each stored artist, 50 at a time
    const names = new Map();
    const ids = [...new Set(bands.map(b => b.spotify_id))];
    for (let i = 0; i < ids.length; i += 50) {
        const { data } = await axios.get(`https://api.spotify.com/v1/artists?ids=${ids.slice(i, i + 50).join(',')}`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        data.artists.forEach((a, j) => names.set(ids[i + j], a ? a.name : null));
    }

    const bad = bands.filter(b => !names.get(b.spotify_id) || matchScore(b.name, names.get(b.spotify_id)) === 0);
    console.log(`${bands.length} bands with a Spotify artist; ${bad.length} matched to a different name:`);
    bad.forEach(b => console.log(`  ${b.name}  ->  ${names.get(b.spotify_id) || '(artist not found)'}  (${b.tracks.length} tracks)`));

    if (!apply) {
        console.log('\nNothing changed. Run with --apply to fix these.');
        return;
    }

    const backup = `logs/spotify-matches-backup-${new Date().toISOString().slice(0, 10)}.json`;
    fs.mkdirSync('logs', { recursive: true });
    fs.writeFileSync(backup, JSON.stringify(bad.map(b => ({ ...b, spotify_name: names.get(b.spotify_id) })), null, 2));
    console.log(`\nBacked up ${bad.length} bands and their tracks to ${backup}`);

    await prisma.$transaction([
        prisma.track.deleteMany({ where: { bandId: { in: bad.map(b => b.id) } } }),
        prisma.band.updateMany({ where: { id: { in: bad.map(b => b.id) } }, data: { spotify_id: null } }),
    ]);
    console.log('Cleared their Spotify IDs and tracks. Re-matching every band without tracks...');

    await updateTracksDb(token);

    const after = await prisma.band.findMany({ where: { id: { in: bad.map(b => b.id) } }, select: { name: true, spotify_id: true } });
    console.log(`Done: ${after.filter(b => b.spotify_id).length} of ${bad.length} re-matched to an artist with their name; the rest have no Spotify match.`);
})()
    .catch(e => { console.error(e); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
