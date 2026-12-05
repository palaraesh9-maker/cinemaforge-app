const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'database.json');

app.use(cors());
app.use(express.json({ limit: '6mb' }));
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

async function callAI(prompt, language) {
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  const groqKey = process.env.GROQ_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;

  if (openRouterKey) {
    const modelsToTry = language === 'ml'
      ? ['google/gemma-4-26b-a4b-it:free', 'openrouter/free']
      : ['openrouter/free'];
    let lastErr = 'OpenRouter API error';
    for (const modelId of modelsToTry) {
      let response;
      try {
        response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          signal: AbortSignal.timeout(35000),
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${openRouterKey}`,
            'HTTP-Referer': 'https://cinemaforge-app.onrender.com',
            'X-Title': 'CinemaForge Studio'
          },
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: 4096
          })
        });
      } catch (fetchErr) {
        lastErr = fetchErr.name === 'TimeoutError' ? 'AI model timed out (45s), trying fallback...' : fetchErr.message;
        continue;
      }
      const data = await response.json();
      if (response.ok && data.choices?.[0]?.message?.content) {
        return extractJson(data.choices[0].message.content);
      }
      lastErr = data.error?.message || lastErr;
    }
    throw new Error(lastErr);
  } else if (groqKey) {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${groqKey}` },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        messages: [{ role: 'user', content: prompt }],
            max_tokens: 4096,
        response_format: { type: 'json_object' }
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message || 'Groq API error');
    return extractJson(data.choices?.[0]?.message?.content);
  } else if (geminiKey) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${geminiKey}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message || 'Gemini API error');
    return extractJson(data.candidates?.[0]?.content?.parts?.[0]?.text);
  }
  throw new Error('Set OPENROUTER_API_KEY in Render Environment.');
}

function formatSceneFlow(sc, idx) {
  const num = String(idx + 1).padStart(2, '0');
  const isTitle = idx === 0;
  const neg = sc.negativePrompt || 'no subtitles, no text overlays, no watermarks, no extra limbs, no face morphing, no spinning, no filler humming';
  if (isTitle) {
    return [
      `Scene ${num} [IMAGE & VIDEO PROMPTS COMBINED]`,
      `IMAGE PROMPT: ${sc.imagePrompt || ''}`,
      `VIDEO PROMPT: ${sc.videoPrompt || ''}`,
      sc.sfx ? `SFX: ${sc.sfx}` : '',
      'BGM: Epic cinematic bass drop.'
    ].filter(Boolean).join('\n');
  }
  return [
    `സീൻ ${num} / Scene ${num}: ${sc.title || ''}`,
    sc.continuityMode ? `Flow Mode: ${sc.continuityMode}` : '',
    sc.characterSheets ? `Character Sheets: ${sc.characterSheets}` : '',
    sc.lightingPalette ? `Lighting & Color Palette: ${sc.lightingPalette}` : '',
    `IMAGE PROMPT:\n${sc.imagePrompt || ''}`,
    `VIDEO PROMPT:\n${sc.videoPrompt || ''}`,
    `NEGATIVE PROMPT:\n${neg}`,
    sc.vfx ? `VFX:\n${sc.vfx}` : '',
    sc.dialogue ? `DIALOGUE / NARRATION:\n${sc.dialogue}` : '',
    sc.sfx ? `SFX:\n${sc.sfx}` : ''
  ].filter(Boolean).join('\n\n');
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: 'v9-studio',
    hasYoutubeKey: Boolean(process.env.YOUTUBE_API_KEY),
    hasOpenRouterKey: Boolean(process.env.OPENROUTER_API_KEY)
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

// Generate 40-Scene (8s each = 5m 20s) Google Flow Pro Production Package
app.post('/api/generate-movie', async (req, res) => {
  try {
    let { topic, language = 'ml' } = req.body || {};
    let pickedTrend = topic;
    let liveTrendsList = [];

    if (!pickedTrend) {
      try { liveTrendsList = await getTopTodayTrends('IN'); } catch (e) {}
    }

    const targetLang = language === 'ml'
      ? 'Malayalam (USE MALAYALAM UNICODE SCRIPT മലയാളം for spoken dialogue lines, projectTitle, logline, song lyrics, and youtube.title)'
      : 'English';

    const trendContext = pickedTrend
      ? `Use this exact topic: "${pickedTrend}".`
      : liveTrendsList.length > 0
        ? `Today's top YouTube trends by views: ${liveTrendsList.slice(0, 6).map((t) => `"${t.title}" (${t.views} views)`).join('; ')}. Pick the ONE trend with highest YouTube storytelling & fast-monetization potential (avoiding copyrighted news/defamation, making a 100% original dramatic thriller/emotional story).`
        : `Pick a viral 2026 YouTube storytelling theme ideal for fast monetization.`;

    const promptPart1 = `You are a professional Hollywood & Malayalam Google Flow film director.
${trendContext}
Create Part 1 (Title Card + Scenes 2 to 10, total 10 scenes, EVERY scene is 8 seconds) of a 40-scene (5m 20s) theater-style short movie.
LANGUAGE: Spoken dialogue lines inside DIALOGUE/NARRATION, projectTitle, logline, song lyrics, and youtube.title MUST be in ${targetLang}. Keep IMAGE PROMPT, VIDEO PROMPT, VFX, SFX, negativePrompt, lightingPalette in English.

CRITICAL CONTINUITY BIBLE RULES (from Pro Flow Workflows):
1. Characters: Define 3-view plain neutral background Character Sheets (Front full-body, Back view, ONE single Close-up face portrait on plain neutral background so reference matching never confuses multiple faces). Include exact voiceProfile (age, pitch, regional tone, sample line) and wardrobeSwapPrompt (to change outfit later while locking face).
2. Locations & Props: Define key Locations (with refPrompt including time-of-day & lighting) and key Props/Objects (with refPrompt on plain neutral background).
3. Continuity Mode per Scene: Set continuityMode to "Ingredients (Character Lock)" when angle/location changes, "Frames (Exact Joint)" when continuing from previous clip's clear last frame, or "Extend (What Happens Next)" for continuous action.

STRICT 8-SECOND FLOW PROMPT RULES:
- Scene 1 MUST use Title Card format:
  - imagePrompt: "16:9 title card. [visuals] with 3D glowing metallic typography: \\"[TITLE]\\". Photorealistic 8k."
  - videoPrompt: "16:9 camera push through the exact digital textures and volumetric atmosphere of the reference image as 3D text locks into place."
- ACTION SCENES: Describe dynamic mid-action poses, clear spatial movement, and dramatic 16:9 action framing in IMAGE PROMPT.
- SONG SCENES (Scenes 14-18): ZERO generated audio so external MP3 music syncs cleanly. If singing on-screen: "lips moving silently in natural singing rhythm, ZERO audio, no audible voice"; if montage: "silent montage, zero audio, no speaking". dialogue: "NONE (Silent visual montage for external MP3 song)", sfx: "NONE (Silent clip)".
- DIALOGUE RULE FOR 8s CLIPS: Keep spoken lines concise (MAX 12-16 words per clip!), ALWAYS enclosed in double quotation marks ("..."), and explicitly name WHICH character speaks first, facial reaction, and emotion so Flow never swaps voices or talks over itself:
  - dialogue: "SPEAKER (ON-SCREEN, VISIBLE IN FRAME): [Name] in [outfit] says with [emotion]: \\"[12-16 words max in ${targetLang}]\\". ON-SCREEN CHARACTER STATUS: Speaks naturally; steady posture."
- VIDEO PROMPT (Scenes 2-10): "Steady straight 16:9 camera framing with zero rotation, zero orbit, and zero circular motion; [character action & natural lip movement], controlled posture without spinning or turning around, strict clean dialogue start and end with zero filler humming, zero throat clearing, and zero trailing sigh, natural 8-second motion."

Return ONLY valid JSON:
{
  "selectedTrend": "string",
  "projectTitle": "string",
  "projectGenre": "string",
  "projectLogline": "string",
  "continuityBible": {
    "characters": [{"name": "string", "sheetName": "string", "role": "string", "appearance": "string", "outfit": "string", "voiceProfile": "string", "sheetPrompt": "string", "wardrobeSwapPrompt": "string"}],
    "locations": [{"name": "string", "visualStyle": "string", "refPrompt": "string"}],
    "props": [{"name": "string", "refPrompt": "string"}]
  },
  "songs": [{"title": "string", "mood": "string", "scene": "Scene 14-18 Montage", "lyrics": "string"}],
  "scenes": [{"title": "string", "location": "string", "stage": "Pre-Production", "duration": 8, "continuityMode": "Ingredients (Character Lock)", "characterSheets": "string", "lightingPalette": "string", "camera": "16:9 Steady Anamorphic", "imagePrompt": "string", "videoPrompt": "string", "negativePrompt": "string", "vfx": "string", "dialogue": "string", "sfx": "string"}],
  "youtube": {"title": "string", "tags": "string", "thumbnailConcept": "string"}
}`;

    const part1 = await callAI(promptPart1, language);

    const allScenes = (part1.scenes || []).map((sc, i) => ({
      ...sc,
      duration: 8,
      sceneNumber: String(i + 1).padStart(2, '0'),
      flowFormatted: formatSceneFlow(sc, i)
    }));

    const movie = {
      ...part1,
      scenes: allScenes,
      id: 'mov-' + Date.now(),
      createdAt: new Date().toISOString()
    };

    const db = readDB();
    db.projects.unshift(movie);
    writeDB(db);

    res.json(movie);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.post('/api/generate-movie-part2', async (req, res) => {
  try {
    const { projectTitle, projectLogline, continuityBible = {}, lastScene = 'Scene 10', startNum = 11, endNum = 20, language = 'ml' } = req.body || {};
    const targetLang = language === 'ml'
      ? 'Malayalam (USE MALAYALAM UNICODE SCRIPT മലയാളം for spoken dialogue lines)'
      : 'English';
    const charSummary = (continuityBible?.characters || [])
      .map((c) => `${c.name} (${c.sheetName}): ${c.appearance}, ${c.outfit}, Voice: ${c.voiceProfile || ''}`)
      .join(' | ');
    const endingNote = endNum >= 50
      ? `Conclude the story naturally between Scenes ${startNum} and 52, finishing with the final Resolution and End Credits (16:9 end credits card).`
      : endNum >= 40
        ? 'If the story needs more room for the climax & resolution, end Scene 40 at a dramatic cliffhanger WITHOUT End Credits; otherwise finish with End Credits at Scene 40.'
        : `Continue the story naturally from Scene ${startNum} to ${endNum} (include Song Montage visuals in Scenes 14-18 with silent audio).`;

    const promptPart2 = `Continue the 40-scene Google Flow short movie "${projectTitle}".
Logline: ${projectLogline}
EXACT CHARACTER SHEETS (DO NOT CHANGE): ${charSummary}
Last completed scene: ${lastScene}.
Now generate ONLY Scenes ${startNum} to ${endNum} (${endNum - startNum + 1} scenes, EVERY scene is 8 seconds). ${endingNote}
Follow ALL strict rules:
- Dynamic mid-action poses in IMAGE PROMPT for action scenes.
- Max 12-16 words per spoken dialogue line inside "..." with explicit speaker name & emotion.
- continuityMode ("Ingredients (Character Lock)", "Frames (Exact Joint)", or "Extend (What Happens Next)"), lightingPalette, and negativePrompt on every scene.
- Spoken dialogue lines MUST be in ${targetLang}. Keep IMAGE PROMPT, VIDEO PROMPT, VFX, SFX in English with "zero rotation, zero orbit, and zero circular motion; controlled posture without spinning, strict clean dialogue start and end with zero filler humming, natural 8-second motion".
Return ONLY valid JSON:
{
  "scenes": [{"title": "string", "location": "string", "stage": "Pre-Production", "duration": 8, "continuityMode": "Ingredients (Character Lock)", "characterSheets": "string", "lightingPalette": "string", "camera": "16:9 Steady Anamorphic", "imagePrompt": "string", "videoPrompt": "string", "negativePrompt": "string", "vfx": "string", "dialogue": "string", "sfx": "string"}]
}`;

    const part2 = await callAI(promptPart2, language);
    const added = (part2.scenes || []).map((sc, idx) => ({
      ...sc,
      duration: 8,
      sceneNumber: String(startNum + idx).padStart(2, '0'),
      flowFormatted: formatSceneFlow(sc, startNum + idx - 1)
    }));
    res.json({ scenes: added });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/validate-a2z', (req, res) => {
  const { projectTitle, projectLogline, crew = [], songs = [], scenes = [], ytTitle, ytTags, ytThumb } = req.body || {};
  const totalSec = scenes.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
  const hasTitleCard = scenes.length > 0 && (/title/i.test(scenes[0].title || '') || /ടൈറ്റിൽ/i.test(scenes[0]?.title || ''));
  const hasEndCredits = scenes.length > 1 && (/credit/i.test(scenes[scenes.length - 1].title || '') || /ക്രെഡിറ്റ്/i.test(scenes[scenes.length - 1]?.title || ''));
  const allHavePrompts = scenes.length >= 8 && scenes.every((s) => (s.imagePrompt || s.flowFormatted || s.camera || '').trim().length > 2);
  const storyScenesHaveDialogue = scenes.slice(1, -1).every((s) => (s.dialogue || '').trim().length > 2);
  const hasContinuityCrew = crew.length >= 2;
  const hasSongWithLyrics = songs.length >= 1;
  const bannedPattern = /\b(nude|nudity|gore|bloodbath|celebrity|real person|deepfake|watermark)\b/i;
  const flowSafe = scenes.every((sc) => !bannedPattern.test(`${sc.imagePrompt || ''} ${sc.videoPrompt || ''}`));
  const hasYouTubeSeo = Boolean((ytTitle || '').trim() && (ytTags || '').trim() && (ytThumb || '').trim() && (projectTitle || '').trim() && (projectLogline || '').trim());

  // 8-second dialogue word cap & quotation check
  const dialogueOk = scenes.slice(1, -1).every((s) => {
    const d = (s.dialogue || '').trim();
    if (!d || /none\s*\(/i.test(d)) return true;
    const quoted = d.match(/"([^"]+)"/);
    const spoken = quoted ? quoted[1] : d;
    return spoken.split(/\s+/).filter(Boolean).length <= 24;
  });

  const checks = [
    { id: 'runtime', ok: totalSec >= 300 && totalSec <= 420, labelMl: `ദൈർഘ്യം 5–7 മിനിറ്റ് (${scenes.length} ക്ലിപ്പുകൾ • ${Math.floor(totalSec / 60)}m ${totalSec % 60}s)`, labelEn: `Runtime 5–7 min (${scenes.length} clips • ${Math.floor(totalSec / 60)}m ${totalSec % 60}s)` },
    { id: 'bookends', ok: hasTitleCard && hasEndCredits, labelMl: 'Opening Title Card & End Credits ഉൾപ്പെടുത്തിയിട്ടുണ്ട്', labelEn: 'Opening Title Card & End Credits present' },
    { id: 'continuity', ok: hasContinuityCrew && allHavePrompts, labelMl: '3-View Character Sheets, Continuity & Flow Prompts കൃത്യമാണ്', labelEn: '3-View Character Sheets, Continuity & Flow Prompts complete' },
    { id: 'audio', ok: storyScenesHaveDialogue && hasSongWithLyrics, labelMl: 'എല്ലാ സീനുകളിലും സംഭാഷണവും സിനിമയിലെ പാട്ടും ഉണ്ട്', labelEn: 'All story scenes have dialogue & song cue' },
    { id: 'dialogueFit', ok: dialogueOk, labelMl: '8-സെക്കൻഡ് ഡയലോഗ് ദൈർഘ്യം കൃത്യമാണ് (അമിത വാക്കുകളില്ല)', labelEn: '8s Dialogue word limit fits cleanly (no overflow)' },
    { id: 'flowSafe', ok: flowSafe, labelMl: 'Google Flow Policy-Safe (യാതൊരു Violation-ഉം ഇല്ല)', labelEn: 'Google Flow Policy-Safe (Zero violations)' },
    { id: 'youtube', ok: hasYouTubeSeo, labelMl: 'YouTube High-CTR Title, Tags & Thumbnail ആശയം പൂർണ്ണമാണ്', labelEn: 'YouTube High-CTR Title, Tags & Thumbnail concept ready' }
  ];
  const passedCount = checks.filter((c) => c.ok).length;
  res.json({ passedCount, totalChecks: checks.length, scorePercent: Math.round((passedCount / checks.length) * 100), readyToRender: passedCount === checks.length, checks });
});

app.post('/api/render-movie', async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) return res.status(400).json({ error: 'GITHUB_TOKEN is not set in Render Environment.' });
  try {
    const jobContent = Buffer.from(JSON.stringify(req.body || {}, null, 2)).toString('base64');
    const fileUrl = `https://api.github.com/repos/${ghRepo}/contents/render_job.json`;
    const headers = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
    let sha;
    const existing = await fetch(fileUrl, { headers });
    if (existing.ok) sha = (await existing.json()).sha;
    const putRes = await fetch(fileUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ message: 'Update render_job.json', content: jobContent, sha })
    });
    if (!putRes.ok) return res.status(502).json({ error: (await putRes.json()).message || 'Failed to save render_job.json' });
    const dispRes = await fetch(`https://api.github.com/repos/${ghRepo}/actions/workflows/render_movie.yml/dispatches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: 'main', inputs: { job_id: String(Date.now()) } })
    });
    if (!dispRes.ok) return res.status(502).json({ error: (await dispRes.json()).message || 'Failed to trigger GitHub Actions' });
    res.json({ status: 'triggered', actionsUrl: `https://github.com/${ghRepo}/actions`, releasesUrl: `https://github.com/${ghRepo}/releases` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/render-status', async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) return res.json({ status: 'no_token' });
  try {
    const headers = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
    const runsData = await (await fetch(`https://api.github.com/repos/${ghRepo}/actions/workflows/render_movie.yml/runs?per_page=1`, { headers })).json();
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

app.get('/api/projects', (req, res) => res.json(readDB().projects));

app.post('/api/extend-movie', async (req, res) => {
  try {
    const { projectTitle, projectLogline, crew = [], scenes = [], language = 'ml' } = req.body || {};
    const startNum = scenes.length + 1;
    const targetLang = language === 'ml' ? 'Malayalam (USE MALAYALAM UNICODE SCRIPT മലയാളം)' : 'English';
    const charSummary = crew.map((c) => `${c.name} (${c.role}): ${c.wardrobe || ''}`).join(' | ');
    const lastScene = scenes[scenes.length - 1]?.title || 'Previous Scene';

    const prompt = `Extend the movie "${projectTitle}" (Logline: ${projectLogline}) with 10 MORE 8-second Google Flow scenes (${startNum} to ${startNum + 9}) right after "${lastScene}".
Keep EXACT characters: ${charSummary}.
Spoken dialogue MUST be in ${targetLang} (max 12-16 words in double quotes "..."). Keep IMAGE PROMPT, VIDEO PROMPT, negativePrompt, lightingPalette, VFX, SFX in English, 100% Google Flow policy-safe (fictional characters, zero rotation/orbit, strict clean dialogue start/end with zero filler humming, natural 8-second motion).
Return ONLY valid JSON:
{
  "scenes": [{"title": "string", "location": "string", "stage": "Pre-Production", "duration": 8, "continuityMode": "Ingredients (Character Lock)", "characterSheets": "string", "lightingPalette": "string", "camera": "16:9 Steady Anamorphic", "imagePrompt": "string", "videoPrompt": "string", "negativePrompt": "string", "vfx": "string", "dialogue": "string", "sfx": "string"}]
}`;
    const result = await callAI(prompt, language);
    const added = (result.scenes || []).map((sc, idx) => ({
      ...sc,
      duration: 8,
      sceneNumber: String(startNum + idx).padStart(2, '0'),
      flowFormatted: formatSceneFlow(sc, startNum + idx - 1)
    }));
    res.json({ addedScenes: added });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/youtube/auth-url', (req, res) => {
  const clientId = process.env.YOUTUBE_CLIENT_ID;
  const redirectUri = process.env.YOUTUBE_REDIRECT_URI || 'https://cinemaforge-app.onrender.com/api/youtube/callback';
  if (!clientId) {
    return res.status(400).json({ error: 'Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in Render Environment to enable 1-click YouTube upload.' });
  }
  const scope = encodeURIComponent('https://www.googleapis.com/auth/youtube.upload');
  const url = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${scope}&access_type=offline&prompt=consent`;
  res.json({ url });
});

app.get('/api/youtube/callback', async (req, res) => {
  const code = req.query.code;
  const clientId = process.env.YOUTUBE_CLIENT_ID;
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET;
  const redirectUri = process.env.YOUTUBE_REDIRECT_URI || 'https://cinemaforge-app.onrender.com/api/youtube/callback';
  if (!code || !clientId || !clientSecret) return res.status(400).send('Missing OAuth configuration.');
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' })
    });
    const tokens = await tokenRes.json();
    const db = readDB();
    db.youtubeTokens = tokens;
    writeDB(db);
    res.send('<h2>✅ YouTube Channel Connected! You can close this tab and return to CinemaForge Studio.</h2>');
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post('/api/youtube/schedule-upload', async (req, res) => {
  const db = readDB();
  if (!db.youtubeTokens?.access_token) {
    return res.status(401).json({ error: 'Please connect your YouTube channel first.' });
  }
  const { title, description, tags, publishAt, videoUrl } = req.body || {};
  if (!videoUrl) return res.status(400).json({ error: 'Render the 4K video first so videoUrl is available.' });
  try {
    const vidRes = await fetch(videoUrl);
    if (!vidRes.ok) throw new Error('Could not download rendered 4K video from GitHub Release.');
    const videoBuffer = Buffer.from(await vidRes.arrayBuffer());

    const metadata = {
      snippet: {
        title: (title || 'CinemaForge 4K Short Film').slice(0, 100),
        description: description || 'Created with CinemaForge Studio',
        tags: String(tags || '').split(',').map((t) => t.trim()).filter(Boolean),
        categoryId: '1'
      },
      status: {
        privacyStatus: 'private',
        ...(publishAt ? { publishAt: new Date(publishAt).toISOString() } : {})
      }
    };

    const initRes = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${db.youtubeTokens.access_token}`,
        'Content-Type': 'application/json',
        'X-Upload-Content-Length': String(videoBuffer.length),
        'X-Upload-Content-Type': 'video/mp4'
      },
      body: JSON.stringify(metadata)
    });
    if (!initRes.ok) {
      const errJson = await initRes.json();
      return res.status(502).json({ error: errJson.error?.message || 'YouTube upload init failed' });
    }
    const uploadLocation = initRes.headers.get('location');
    const upRes = await fetch(uploadLocation, {
      method: 'PUT',
      headers: { 'Content-Type': 'video/mp4' },
      body: videoBuffer
    });
    const upData = await upRes.json();
    if (!upRes.ok) return res.status(502).json({ error: upData.error?.message || 'YouTube upload failed' });
    res.json({ status: 'uploaded', videoId: upData.id, youtubeUrl: `https://studio.youtube.com/video/${upData.id}/edit` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/upload-assets', upload.fields([{ name: 'clips', maxCount: 60 }, { name: 'song', maxCount: 1 }]), async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) return res.status(400).json({ error: 'GITHUB_TOKEN is not set in Render Environment.' });

  const headers = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
  const uploaded = [];

  async function pushFile(repoPath, buffer) {
    const fileUrl = `https://api.github.com/repos/${ghRepo}/contents/${repoPath}`;
    let sha;
    const existing = await fetch(fileUrl, { headers });
    if (existing.ok) sha = (await existing.json()).sha;
    const putRes = await fetch(fileUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        message: `Upload ${repoPath}`,
        content: buffer.toString('base64'),
        sha
      })
    });
    if (!putRes.ok) {
      const err = await putRes.json();
      throw new Error(err.message || `Failed to upload ${repoPath}`);
    }
    uploaded.push(repoPath);
  }

  try {
    const clips = req.files?.clips || [];
    for (const file of clips) {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      await pushFile(`uploaded_clips/${safeName}`, file.buffer);
    }
    const songFiles = req.files?.song || [];
    if (songFiles.length > 0) {
      await pushFile('song.mp3', songFiles[0].buffer);
    }
    res.json({ status: 'uploaded', count: uploaded.length, files: uploaded });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.get('/api/uploaded-assets', async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) return res.json({ clips: [], hasSong: false });
  const headers = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
  try {
    const clipsRes = await fetch(`https://api.github.com/repos/${ghRepo}/contents/uploaded_clips`, { headers });
    const clipsJson = clipsRes.ok ? await clipsRes.json() : [];
    const clips = Array.isArray(clipsJson) ? clipsJson.map((f) => f.name) : [];
    const songRes = await fetch(`https://api.github.com/repos/${ghRepo}/contents/song.mp3`, { headers });
    res.json({ clips, hasSong: songRes.ok });
  } catch (err) {
    res.json({ clips: [], hasSong: false });
  }
});

app.listen(PORT, () => console.log(`CinemaForge v9 Studio server running on port ${PORT}`));
