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

async function getTopTodayTrends(region = 'IN') {
  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) return [];
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&chart=mostPopular&regionCode=${region}&maxResults=10&key=${apiKey}`;
  const response = await fetch(url);
  const json = await response.json();
  if (!response.ok || !Array.isArray(json.items)) return [];
  return json.items
    .map((item) => ({
      id: item.id,
      title: item.snippet.title,
      channel: item.snippet.channelTitle,
      views: Number(item.statistics?.viewCount || 0)
    }))
    .sort((a, b) => b.views - a.views);
}

function extractJson(text) {
  const cleaned = String(text || '').replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end !== -1) {
    return JSON.parse(cleaned.slice(start, end + 1));
  }
  return JSON.parse(cleaned);
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    hasYoutubeKey: Boolean(process.env.YOUTUBE_API_KEY),
    hasOpenRouterKey: Boolean(process.env.OPENROUTER_API_KEY),
    hasGroqKey: Boolean(process.env.GROQ_API_KEY),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY)
  });
});

app.get('/api/trends/today', async (req, res) => {
  try {
    const trends = await getTopTodayTrends(req.query.region || 'IN');
    if (trends.length === 0) {
      return res.status(400).json({ error: 'Could not fetch YouTube trends. Check YOUTUBE_API_KEY.' });
    }
    res.json({ fetchedAt: new Date().toISOString(), trends });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Auto-pick the highest-potential monetizable trend & generate a 5-7 min movie
app.post('/api/generate-movie', async (req, res) => {
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  const groqKey = process.env.GROQ_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!openRouterKey && !groqKey && !geminiKey) {
    return res.status(400).json({ error: 'Set OPENROUTER_API_KEY in Render Environment.' });
  }

  let { topic, language = 'ml' } = req.body || {};
  let pickedTrend = topic;
  let liveTrendsList = [];

  if (!pickedTrend) {
    try {
      liveTrendsList = await getTopTodayTrends('IN');
    } catch (e) {}
  }

  const targetLang = language === 'ml'
    ? 'Malayalam (USE MALAYALAM UNICODE SCRIPT മലയാളം for projectTitle, logline, scene titles, dialogues, song lyrics, and YouTube title)'
    : 'English';

  const trendContext = pickedTrend
    ? `Use this exact topic: "${pickedTrend}".`
    : liveTrendsList.length > 0
      ? `Today's top YouTube trends by views are: ${liveTrendsList.slice(0, 6).map((t) => `"${t.title}" (${t.views} views)`).join('; ')}. Automatically pick the ONE trend/theme with the highest YouTube storytelling & fast-monetization potential (avoiding copyrighted news/celebrity defamation, turning it into a 100% original dramatic/thriller/emotional cinema story).`
      : `Automatically pick a viral, high-retention 2026 YouTube storytelling theme (such as Mystery Thriller or Emotional AI/Family Drama) ideal for fast monetization.`;

  const systemPrompt = `You are a professional Hollywood & Malayalam film director.
${trendContext}
Create a complete 5 to 7 minute (total 330 to 400 seconds) theater-style short movie.
LANGUAGE REQUIREMENT: Write projectTitle, projectLogline, scene titles, dialogues, song lyrics, and youtube.title strictly in ${targetLang}. Keep camera and imagePrompt in English for AI image generation.
CRITICAL CONTINUITY RULE: Define exact character appearances (face, age, hair, outfit) and locations in continuityBible, and repeat those exact visual details in every scene's imagePrompt so characters never change appearance.
Include:
- Scene 1: Opening Title Card (15s)
- Scenes 2 to 7: Story scenes including a 15s-25s opening hook, a montage song scene, and climax
- Final Scene: End Credits (20s)
Return ONLY valid JSON matching this schema (no extra text):
{
  "selectedTrend": "string",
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
    let rawText = '';
    if (openRouterKey) {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${openRouterKey}`,
          'HTTP-Referer': 'https://cinemaforge-app.onrender.com',
          'X-Title': 'CinemaForge Studio'
        },
        body: JSON.stringify({
          model: 'openrouter/free',
          messages: [{ role: 'user', content: systemPrompt }]
        })
      });
      const data = await response.json();
      if (!response.ok) {
        return res.status(502).json({ error: data.error?.message || 'OpenRouter API error' });
      }
      rawText = data.choices?.[0]?.message?.content;
    } else if (groqKey) {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${groqKey}` },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          messages: [{ role: 'user', content: systemPrompt }],
          response_format: { type: 'json_object' }
        })
      });
      const data = await response.json();
      if (!response.ok) return res.status(502).json({ error: data.error?.message || 'Groq API error' });
      rawText = data.choices?.[0]?.message?.content;
    } else {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${geminiKey}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: systemPrompt }] }],
          generationConfig: { responseMimeType: 'application/json' }
        })
      });
      const data = await response.json();
      if (!response.ok) return res.status(502).json({ error: data.error?.message || 'Gemini API error' });
      rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
    }

    const movie = extractJson(rawText);
    const db = readDB();
    const saved = { id: 'mov-' + Date.now(), createdAt: new Date().toISOString(), ...movie };
    db.projects.unshift(saved);
    writeDB(db);

    res.json(saved);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Step 3: A-to-Z Automated Quality & Continuity Validator
app.post('/api/validate-a2z', (req, res) => {
  const { projectTitle, projectLogline, crew = [], songs = [], scenes = [], ytTitle, ytTags, ytThumb } = req.body || {};

  const totalSec = scenes.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
  const hasTitleCard = scenes.length > 0 && /title/i.test(scenes[0].title || '') || /ടൈറ്റിൽ/i.test(scenes[0]?.title || '');
  const hasEndCredits = scenes.length > 1 && (/credit/i.test(scenes[scenes.length - 1].title || '') || /ക്രെഡിറ്റ്/i.test(scenes[scenes.length - 1]?.title || ''));
  const allHaveCamAndLoc = scenes.length >= 4 && scenes.every((s) => (s.location || '').trim().length > 1 && (s.camera || '').trim().length > 2);
  const storyScenesHaveDialogue = scenes.slice(1, -1).every((s) => (s.dialogue || '').trim().length > 2);
  const hasContinuityCrew = crew.length >= 2 && crew.every((c) => (c.wardrobe || '').trim().length > 2);
  const hasSongWithLyrics = songs.length >= 1 && songs.some((m) => (m.title || '').trim().length > 1);
  const hasYouTubeSeo = Boolean((ytTitle || '').trim() && (ytTags || '').trim() && (ytThumb || '').trim() && (projectTitle || '').trim() && (projectLogline || '').trim());

  const checks = [
    {
      id: 'runtime',
      ok: totalSec >= 300 && totalSec <= 420,
      labelMl: `ദൈർഘ്യം 5–7 മിനിറ്റ് (${Math.floor(totalSec / 60)}m ${totalSec % 60}s)`,
      labelEn: `Runtime 5–7 min (${Math.floor(totalSec / 60)}m ${totalSec % 60}s)`
    },
    {
      id: 'bookends',
      ok: hasTitleCard && hasEndCredits,
      labelMl: 'Opening Title Card & End Credits ഉൾപ്പെടുത്തിയിട്ടുണ്ട്',
      labelEn: 'Opening Title Card & End Credits present'
    },
    {
      id: 'continuity',
      ok: hasContinuityCrew && allHaveCamAndLoc,
      labelMl: 'കഥാപാത്ര തുടർച്ച (Continuity), ലൊക്കേഷൻ & ക്യാമറ കൃത്യമാണ്',
      labelEn: 'Character Continuity, Locations & Camera specs complete'
    },
    {
      id: 'audio',
      ok: storyScenesHaveDialogue && hasSongWithLyrics,
      labelMl: 'എല്ലാ സീനുകളിലും സംഭാഷണവും സിനിമയിലെ പാട്ടും ഉണ്ട്',
      labelEn: 'All story scenes have dialogue & song cue'
    },
    {
      id: 'youtube',
      ok: hasYouTubeSeo,
      labelMl: 'YouTube High-CTR Title, Tags & Thumbnail ആശയം പൂർണ്ണമാണ്',
      labelEn: 'YouTube High-CTR Title, Tags & Thumbnail concept ready'
    }
  ];

  const passedCount = checks.filter((c) => c.ok).length;
  res.json({
    passedCount,
    totalChecks: checks.length,
    scorePercent: Math.round((passedCount / checks.length) * 100),
    readyToRender: passedCount === checks.length,
    checks
  });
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


// Step 4: Trigger GitHub Actions FFmpeg Movie Render
app.post('/api/render-movie', async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) {
    return res.status(400).json({ error: 'GITHUB_TOKEN is not set in Render Environment.' });
  }
  try {
    const jobContent = Buffer.from(JSON.stringify(req.body || {}, null, 2)).toString('base64');
    const fileUrl = `https://api.github.com/repos/${ghRepo}/contents/render_job.json`;
    const headers = {
      'Authorization': `Bearer ${ghToken}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'CinemaForge-App'
    };

    let sha = undefined;
    const existing = await fetch(fileUrl, { headers });
    if (existing.ok) {
      const exJson = await existing.json();
      sha = exJson.sha;
    }

    const putRes = await fetch(fileUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        message: 'Update render_job.json for movie render',
        content: jobContent,
        sha
      })
    });
    if (!putRes.ok) {
      const errData = await putRes.json();
      return res.status(502).json({ error: errData.message || 'Failed to save render_job.json to GitHub' });
    }

    const dispatchUrl = `https://api.github.com/repos/${ghRepo}/actions/workflows/render_movie.yml/dispatches`;
    const dispRes = await fetch(dispatchUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: 'main', inputs: { job_id: String(Date.now()) } })
    });
    if (!dispRes.ok) {
      const errData = await dispRes.json();
      return res.status(502).json({ error: errData.message || 'Failed to trigger GitHub Actions workflow' });
    }

    res.json({
      status: 'triggered',
      actionsUrl: `https://github.com/${ghRepo}/actions`,
      releasesUrl: `https://github.com/${ghRepo}/releases`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/render-status', async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) return res.json({ status: 'no_token' });
  try {
    const headers = {
      'Authorization': `Bearer ${ghToken}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'CinemaForge-App'
    };
    const runsRes = await fetch(`https://api.github.com/repos/${ghRepo}/actions/workflows/render_movie.yml/runs?per_page=1`, { headers });
    const runsData = await runsRes.json();
    const latestRun = runsData.workflow_runs?.[0];

    const relRes = await fetch(`https://api.github.com/repos/${ghRepo}/releases/latest`, { headers });
    const relData = relRes.ok ? await relRes.json() : null;

    res.json({
      runStatus: latestRun?.status || 'idle',
      conclusion: latestRun?.conclusion || null,
      runUrl: latestRun?.html_url || `https://github.com/${ghRepo}/actions`,
      releaseUrl: relData?.html_url || `https://github.com/${ghRepo}/releases`,
      assets: (relData?.assets || []).map((a) => ({ name: a.name, url: a.browser_download_url }))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`CinemaForge server running on port ${PORT}`);
});
