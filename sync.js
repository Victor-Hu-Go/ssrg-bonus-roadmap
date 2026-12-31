const Client = require('ssh2-sftp-client');
const { Client: PgClient } = require('pg');
const fs = require('fs');
const path = require('path');

// Read credentials from Environment Variables (GitHub Secrets)
const SFTP_CONFIG = {
    host: process.env.SFTP_HOST,
    port: parseInt(process.env.SFTP_PORT),
    username: process.env.SFTP_USER,
    password: process.env.SFTP_PASS,
};

const PG_CONFIG = {
    host: process.env.PG_HOST,
    port: parseInt(process.env.PG_PORT),
    user: process.env.PG_USER,
    password: process.env.PG_PASS,
    database: process.env.PG_DB,
    ssl: { ca: fs.readFileSync(path.join(__dirname, 'ca.pem')), rejectUnauthorized: true },
};

// The 9 games you want on the website
// folder = SFTP directory name; pgGame = value in song_stats.game column
const GAMES = [
    { folder: 'ATZ',       pgGame: 'ATZ',       label: 'SuperStar ATEEZ' },
    { folder: 'BL',        pgGame: 'BL',        label: 'SuperStar The Black Label' },
    { folder: 'JYP',       pgGame: 'JYP',       label: 'SuperStar JYP' },
    { folder: 'JYPNATION', pgGame: 'JYPNATION', label: 'SuperStar JYPNATION (JP)' },
    { folder: 'SC',        pgGame: 'SC',        label: 'SuperStar STAYC / HIGHUP' },
    { folder: 'SM',        pgGame: 'SM',        label: 'SuperStar SMTOWN' },
    { folder: 'SMTOWN',    pgGame: 'SMTOWN',    label: 'SuperStar SMTOWN (JP)' },
    { folder: 'SS',        pgGame: 'SS',        label: 'SuperStar Starship' },
    { folder: 'W1',        pgGame: 'W1',        label: 'SuperStar Wake One' },
];

const BASE_DIR = path.join(__dirname, 'data');

// ---- Date helpers (KST = UTC+9) ----
function toKSTms(ts) { return ts ? ts + 9 * 3600000 : null; }
function msToMMDD(k) { const d = new Date(k); return String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'); }
function timestampToMMDD(ts) { return ts ? msToMMDD(toKSTms(ts)) : ''; }
function timestampToYYYYMMDD(ts) {
    if (!ts) return '';
    const d = new Date(toKSTms(ts));
    return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
function escapeCSV(f) {
    if (f == null) return '';
    const s = String(f);
    return (s.includes(',') || s.includes('"') || s.includes('\n')) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function syncGame(sftp, pg, game) {
    const remoteBase = `/data/dalcom/${game.folder}`;
    const outDir = path.join(BASE_DIR, game.folder);
    fs.mkdirSync(outDir, { recursive: true });

    // 1. Download JSON files
    const json = {};
    const jsonFiles = ['GroupData.json', 'MusicData.json', 'ArtistData.json', 'LocaleData.json'];
    for (const file of jsonFiles) {
        const localPath = path.join(outDir, file);
        try {
            await sftp.get(`${remoteBase}/${file}`, fs.createWriteStream(localPath));
            json[file] = JSON.parse(fs.readFileSync(localPath, 'utf8'));
        } catch (e) {
            console.log(`  ⚠️  ${file} not found for ${game.folder}, skipping this game.`);
            return;
        }
    }

    // 2. Fetch durations from Postgres (graceful fallback)
    let durationMap = {};
    try {
        const { rows } = await pg.query(
            `SELECT song, data->>'duration' AS duration FROM song_stats WHERE game = $1`,
            [game.pgGame]
        );
        for (const r of rows) {
            if (r.song != null && r.duration != null) durationMap[String(r.song)] = r.duration;
        }
        console.log(`  ✅ Fetched ${Object.keys(durationMap).length} durations for ${game.folder}`);
    } catch (e) {
        console.log(`  ⚠️  Could not fetch durations for ${game.folder}: ${e.message}`);
    }

    const groups = json['GroupData.json'];
    const songs = json['MusicData.json'];
    const artists = json['ArtistData.json'];
    const locales = json['LocaleData.json'];

    // Pull the English display string for a localeName ID
    function localeText(code) {
        if (code == null) return '';
        const e = locales[String(code)];
        return (e && e.enUS) ? e.enUS : '';
    }
    // Preferred display name = locale enUS, fallback to analyticsData, then Unknown
    function displayName(id, analytics) {
        return localeText(id) || analytics || `Unknown_${id}`;
    }

    // Build artist lookup: ID -> { name, bonusBirthdayUse }
    const artistLookup = {};
    for (const [id, data] of Object.entries(artists)) {
        if (data.analyticsData) {
            artistLookup[id] = { name: displayName(data.localeName, data.analyticsData), bonusBirthdayUse: data.bonusBirthdayUse === true };
        }
    }

    // Helper: Get raw group name
    const gName = c => {
        const g = groups[String(c)];
        return g ? displayName(g.localeName, g.analyticsData) : `Unknown_${c}`;
    };

    // --- NEW HELPER: Get Clean Group Name for Songs ---
    // This strips "_EVENT" or "(EVENT)" so songs merge into the main deck
    function getSongGroupName(groupCode) {
        const rawName = gName(groupCode);
        let cleanName = rawName;
        
        // Remove _EVENT or (EVENT) suffixes
        if (cleanName.toUpperCase().includes('_EVENT')) {
            cleanName = cleanName.replace(/_EVENT/gi, '').trim();
        } else if (cleanName.toUpperCase().includes('(EVENT)')) {
            cleanName = cleanName.replace(/\(EVENT\)/gi, '').trim();
        }
        
        return cleanName;
    }

    // === Filter EVENT groups (Only for Groups and Birthdays CSVs) ===
    // We still want to hide these from the deck selector and birthday list
    const validGroupCodes = new Set();
    for (const [code, g] of Object.entries(groups)) {
        const name = g.analyticsData || '';
        if (name.toUpperCase().includes('(EVENT)') || name.toUpperCase().includes('_EVENT')) {
            continue; // Skip EVENT groups for the deck selector
        }
        if (g.displayEndAt) continue; // Skip deprecated groups
        validGroupCodes.add(String(code));
    }

    // === songs.csv ===
    // NOTE: We use getSongGroupName() here to merge event songs into the main group
    let sCsv = 'group,name,duration,hard,normal,easy,monthly,releaseDate,from,to,members,orderIndex\n';
    const validSongs = Object.values(songs)
        .filter(s => !s.isHidden) 
        .sort((a, b) => (b.releaseDate || 0) - (a.releaseDate || 0));

    for (const s of validSongs) {
        let members = '';
        if (s.artistCode) {
            try {
                const ids = JSON.parse(s.artistCode);
                if (Array.isArray(ids)) {
                    members = ids.map(id => artistLookup[String(id)]?.name).filter(Boolean).join(', ');
                }
            } catch (e) {}
        }
        let from = '', to = '';
        if (s.releaseDate) {
            const k = toKSTms(s.releaseDate);
            from = msToMMDD(k - 3 * 864e5);
            to = msToMMDD(k + 3 * 864e5);
        }
        sCsv += [
            escapeCSV(getSongGroupName(s.groupData)),
            escapeCSV(displayName(s.localeName, s.analyticsData)),
            durationMap[String(s.code)] || '',
            s.hardPatternCount || 0,
            s.normalPatternCount || 0,
            s.easyPatternCount || 0,
            s.myrecordQualifyingScore || '',
            timestampToYYYYMMDD(s.releaseDate),
            from, to,
            escapeCSV(members),
            s.orderIndex || 0
        ].join(',') + '\n';
    }
    fs.writeFileSync(path.join(outDir, 'songs.csv'), sCsv);

    // === birthdays.csv ===
    // We DO filter by validGroupCodes here so EVENT-only artists don't clutter the birthday list.
    let bCsv = 'group,name,bday,from,to,bonusBirthdayUse\n';
    for (const a of Object.values(artists)) {
        if (a.artistType === 4 || !a.bonusBirthday) continue;
        if (!validGroupCodes.has(String(a.group))) continue; // Skip artists in EVENT groups
        
        const k = toKSTms(a.bonusBirthday);
        bCsv += [
            escapeCSV(gName(a.group)),
            escapeCSV(displayName(a.localeName, a.analyticsData)),
            timestampToMMDD(a.bonusBirthday),
            msToMMDD(k - 3 * 864e5),
            msToMMDD(k + 3 * 864e5),
            a.bonusBirthdayUse ? 'true' : 'false'
        ].join(',') + '\n';
    }
    fs.writeFileSync(path.join(outDir, 'birthdays.csv'), bCsv);

    // === groups.csv ===
    // We DO filter by validGroupCodes here so EVENT groups don't appear in the deck selector.
    let grCsv = 'group,cardCount,type\n';
    for (const [code, g] of Object.entries(groups)) {
        if (!validGroupCodes.has(String(code))) continue;
        
        const cnt = Object.values(artists).filter(a => a.group === g.code && a.artistType !== 4).length;
        grCsv += [
            escapeCSV(displayName(g.localeName, g.analyticsData)),
            cnt > 0 ? cnt : (g.equipableSlot || 3),
            g.groupType === 0 ? 'solo' : 'group'
        ].join(',') + '\n';
    }
    fs.writeFileSync(path.join(outDir, 'groups.csv'), grCsv);

    console.log(`  🎵 ${game.label}: ${validSongs.length} songs`);
}

(async () => {
    const sftp = new Client();
    console.log('🔌 Connecting to SFTP...');
    await sftp.connect(SFTP_CONFIG);
    console.log('✅ Connected to SFTP!');

    const pg = new PgClient(PG_CONFIG);
    console.log('🔌 Connecting to PostgreSQL...');
    await pg.connect();
    console.log('✅ Connected to PostgreSQL!');

    for (const game of GAMES) {
        console.log(`\n🎮 ${game.label}...`);
        try {
            await syncGame(sftp, pg, game);
        } catch (e) {
            console.error(`  ❌ ${game.folder} failed: ${e.message}`);
        }
    }

    await sftp.end();
    await pg.end();
    console.log('\n🎉 All 9 games synced!');
})().catch(err => {
    console.error('❌ Fatal error:', err.message);
    process.exit(1);
});
