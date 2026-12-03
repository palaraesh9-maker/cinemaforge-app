const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'database.json');

app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function readDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = {
      updatedAt: new Date().toISOString(),
      trends: [
        { id: 'thriller', title: 'Midnight Mystery Thriller (Malayalam/English)', source: 'curated' },
        { id: 'folklore', title: 'Kerala Folklore & Mystery', source: 'curated' },
        { id: 'scifi', title: 'AI & Sci-Fi Survival', source: 'curated' }
      ],
      projects: []
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function writeDB(data) {
  data.updatedAt = new Date().toISOString();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

async function fetchYouTubeTrends() {
  const apiKey = process.env.YOUTUBE_API_KEY;
  const db = readDB();
  if (!apiKey) {
    console.log('[Cron] YOUTUBE_API_KEY not set; keeping curated trends.');
    return db.trends;
  }
  try {
    const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&chart=mostPopular&regionCode=IN&videoCategoryId=1&maxResults=10&key=${apiKey}`;
    const res = await fetch(url);
    const json = await res.json();
    if (Array.isArray(json.items)) {
      db.trends = json.items.map((item) => ({
        id: item.id,
        title: item.snippet.title,
        channel: item.snippet.channelTitle,
        source: 'youtube-api'
      }));
      writeDB(db);
      console.log(`[Cron] Updated ${db.trends.length} YouTube Film trends.`);
    }
  } catch (err) {
    console.error('[Cron] Trend fetch error:', err.message);
  }
  return db.trends;
}

// Run Cron Job every 6 hours
cron.schedule('0 */6 * * *', () => {
  fetchYouTubeTrends();
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

app.get('/api/trends', (req, res) => {
  const db = readDB();
  res.json({ updatedAt: db.updatedAt, trends: db.trends });
});

app.post('/api/cron/fetch-trends', async (req, res) => {
  const trends = await fetchYouTubeTrends();
  res.json({ status: 'updated', count: trends.length, trends });
});

app.get('/api/projects', (req, res) => {
  const db = readDB();
  res.json(db.projects);
});

app.post('/api/projects', (req, res) => {
  const db = readDB();
  const project = { id: 'proj-' + Date.now(), ...req.body, savedAt: new Date().toISOString() };
  db.projects.unshift(project);
  writeDB(db);
  res.status(201).json(project);
});

app.listen(PORT, () => {
  console.log(`CinemaForge server running on port ${PORT}`);
});
