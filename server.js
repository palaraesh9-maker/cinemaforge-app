const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'database.json');

app.use(cors());
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function readDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = { updatedAt: new Date().toISOString(), projects: [] };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function writeDB(data) {
  data.updatedAt = new Date().toISOString();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    hasYoutubeKey: Boolean(process.env.YOUTUBE_API_KEY),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY)
  });
});

// Fetch today's strongest live YouTube trends on demand
app.get('/api/trends/today', async (req, res) => {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ error: 'YOUTUBE_API_KEY is not set in Render Environment.' });
  }
  try {
    const region = req.query.region || 'IN';
    const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&chart=mostPopular&regionCode=${region}&maxResults=10&key=${apiKey}`;
    const response = await fetch(url);
    const json = await response.json();
    if (!response.ok) {
      return res.status(502).json({ error: json.error?.message || 'YouTube API error' });
    }
    const trends = (json.items || []).map((item) => ({
      id: item.id,
      title: item.snippet.title,
      channel: item.snippet.channelTitle,
      views: Number(item.statistics?.viewCount || 0)
    }));
    res.json({ fetchedAt: new Date().toISOString(), trends });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Generate a 5-7 min movie script with Character Continuity Bible using Gemini AI
app.post('/api/generate-movie', async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ error: 'GEMINI_API_KEY is not set in Render Environment.' });
  }
  const { topic, language = 'ml' } = req.body || {};
  const targetLang = language === 'ml' ? 'Malayalam' : 'English';

  const systemPrompt = `You are a professional Hollywood & Malayalam film director.
Create a complete 5 to 7 minute (total 330 to 400 seconds) theater-style short movie inspired by this trending topic: "${topic || 'Mystery Thriller'}".
Write titles, logline, dialogues, song lyrics, and YouTube metadata in ${targetLang} (with cinematic English imagePrompts).
CRITICAL CONTINUITY RULE: Define exact character appearances (face, age, hair, outfit) and locations in continuityBible, and repeat those exact visual details in every scene's imagePrompt so characters never change appearance.
Include:
- Scene 1: Opening Title Card (15s)
- Scenes 2 to 7: Story scenes including a 15s opening hook, a montage song scene, and climax
- Final Scene: End Credits (20s)
Return ONLY valid JSON matching this schema:
{
  "projectTitle": "string",
  "projectGenre": "string",
  "projectLogline": "string",
  "continuityBible": {
    "characters": [{"name": "string", "role": "string", "appearance": "string", "outfit": "string"}],
    "locations": [{"name": "string", "visualStyle": "string"}]
  },
  "songs": [{"title": "string", "mood": "string", "scene": "string", "lyrics": "string"}],
  "scenes": [{"title": "string", "location": "string", "stage": "Pre-Production", "duration": 45, "camera": "string", "dialogue": "string", "imagePrompt": "string"}],
  "youtube": {"title": "string", "tags": "string", "thumbnailConcept": "string"}
}`;

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: systemPrompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    });
    const data = await response.json();
    if (!response.ok) {
      return res.status(502).json({ error: data.error?.message || 'Gemini API error' });
    }
    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
    const movie = JSON.parse(rawText);

    const db = readDB();
    const saved = { id: 'mov-' + Date.now(), createdAt: new Date().toISOString(), ...movie };
    db.projects.unshift(saved);
    writeDB(db);

    res.json(saved);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/projects', (req, res) => {
  res.json(readDB().projects);
});

app.post('/api/projects', (req, res) => {
  const db = readDB();
  const project = { id: 'proj-' + Date.now(), savedAt: new Date().toISOString(), ...req.body };
  db.projects.unshift(project);
  writeDB(db);
  res.status(201).json(project);
});

app.listen(PORT, () => {
  console.log(`CinemaForge server running on port ${PORT}`);
});
