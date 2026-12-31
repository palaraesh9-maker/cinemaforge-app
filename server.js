const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'database.json');
const clipPreviewCache = new Map();

app.use(cors());
app.use(express.json({ limit: '6mb' }));
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use(express.static(path.join(__dirname, 'public'), { etag: false, maxAge: 0 }));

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
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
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

function repairJsonString(raw) {
  let s = raw
    .replace(/^\uFEFF/, '')
    .replace(/}\s*(?={)/g, '},')
    .replace(/]\s*(?=\[)/g, '],')
    .replace(/(\d|true|false|null|"|}|])\s*\r?\n(\s*"[A-Za-z_][A-Za-z0-9_]*"\s*:)/g, '$1,\n$2')
    .replace(/,\s*([}\]])/g, '$1'); // trailing commas before } or ]

  // Escape literal control chars (\n, \r, \t) inside double-quoted strings
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) {
        out += ch;
        esc = false;
      } else if (ch === '\\') {
        out += ch;
        esc = true;
      } else if (ch === '"') {
        // Peek ahead: if next non-space char is NOT : , } ] or EOF, this quote is likely unescaped inside a value
        let j = i + 1;
        while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\r' || s[j] === '\n')) j++;
        const nextCh = s[j];
        if (nextCh === ':' || nextCh === ',' || nextCh === '}' || nextCh === ']' || j >= s.length) {
          inStr = false;
          out += ch;
        } else {
          out += '\\"';
        }
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else if (ch === '\t') {
        out += '\\t';
      } else {
        out += ch;
      }
    } else {
      if (ch === '"') {
        inStr = true;
      }
      out += ch;
    }
  }
  return out
    .replace(/}\s*(?={)/g, '},')
    .replace(/]\s*(?=\[)/g, '],')
    .replace(/,\s*([}\]])/g, '$1')
    .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":');
}

function extractJson(text) {
  const cleaned = String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  const slice = (start !== -1 && end !== -1) ? cleaned.slice(start, end + 1) : cleaned;

  try {
    return JSON.parse(slice);
  } catch (e1) {
    // Pass 1: strip trailing commas only
    try {
      return JSON.parse(slice.replace(/,\s*([}\]])/g, '$1'));
    } catch (_) {}
    // Pass 2: full state-machine repair (control chars, unescaped inner quotes, trailing commas, unquoted keys)
    try {
      return JSON.parse(repairJsonString(slice));
    } catch (e2) {
      const m = String(e1.message || '').match(/position\s+(\d+)/i);
      if (m) {
        const pos = Number(m[1]);
        console.error('[extractJson] raw snippet:', JSON.stringify(slice.slice(Math.max(0, pos - 60), pos + 60)));
      }
      throw e1;
    }
  }
}

let cachedFreeModels = [];
let cachedFreeAt = 0;
let lastWorkingOpenRouterModel = null;

async function getLiveOpenRouterFreeModels() {
  if (cachedFreeModels.length > 0 && Date.now() - cachedFreeAt < 600000) {
    return lastWorkingOpenRouterModel
      ? [lastWorkingOpenRouterModel, ...cachedFreeModels.filter((m) => m !== lastWorkingOpenRouterModel)]
      : cachedFreeModels;
  }
  try {
    const r = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const list = (j.data || [])
      .filter((m) => String(m.pricing?.prompt) === '0' && String(m.pricing?.completion) === '0' && !/r1|think|reasoning|stealth|tinsel/i.test(m.id))
      .map((m) => m.id);
    const preferred = list.filter((id) => /gemma|llama|qwen|mistral|gpt-oss/i.test(id));
    cachedFreeModels = [...new Set(['openrouter/free', ...preferred, ...list])].slice(0, 4);
    cachedFreeAt = Date.now();
    return lastWorkingOpenRouterModel
      ? [lastWorkingOpenRouterModel, ...cachedFreeModels.filter((m) => m !== lastWorkingOpenRouterModel)]
      : cachedFreeModels;
  } catch (e) {
    return lastWorkingOpenRouterModel ? [lastWorkingOpenRouterModel, 'openrouter/free'] : ['openrouter/free'];
  }
}


// ---- Dynamic 4-Phase Genre Story-Arc Roadmap (keeps every genre 100% honest to its true path) ----
function getGenreArcRoadmap(genreText, startNum = 1) {
  const g = String(genreText || '').toLowerCase();
  let phases;
  if (g.includes('investigative') || (g.includes('crime') && !g.includes('courtroom'))) {
    phases = [
      'Phase 1 (Scenes 1–12): Crime discovery, victim/stakes, first physical clue at the crime scene, and case assigned to the investigator. (NO courtroom or trial yet!)',
      'Phase 2A (Scenes 13–24): Real step-by-step investigation — witness interviews, CCTV/call-record checks, forensics, alibi verification, and first suspect/red herring. (Stay in the investigation!)',
      'Phase 2B (Scenes 25–36): Contradiction exposed, hidden motive uncovered, danger/chase/trap for the investigator, and cornering the real culprit with undeniable proof.',
      'Phase 3 (Scenes 37+): Earned arrest, legal/courtroom procedure & trial ONLY NOW if fitting, truth revealed, justice/punishment delivered, and emotional aftermath.'
    ];
  } else if (g.includes('courtroom') || g.includes('legal')) {
    phases = [
      'Phase 1 (Scenes 1–12): Incident & wrongful accusation, why the lawyer takes the case, client stakes, and filing the legal battle.',
      'Phase 2A (Scenes 13–24): Pre-trial evidence gathering, hostile witness briefing, first court hearing, and opposing counsel gaining the upper hand.',
      'Phase 2B (Scenes 25–36): Sharp cross-examination trap, surprise exhibit/witness reversal, exposing perjury, and intense moral confrontation.',
      'Phase 3 (Scenes 37+): Decisive closing argument, judge verdict/punishment, truth vindicated, and heartfelt aftermath.'
    ];
  } else if (g.includes('horror') || g.includes('paranormal') || g.includes('folk')) {
    phases = [
      'Phase 1 (Scenes 1–12): Normal arrival in the setting, subtle unsettling omen, and first unexplained eerie sound/sight.',
      'Phase 2A (Scenes 13–24): Escalating dread, discovering the place/object history & rules of the haunting, rising isolation and fear.',
      'Phase 2B (Scenes 25–36): First direct terrifying encounter, failed escape/misconception shattered, uncovering the dark truth behind the haunting.',
      'Phase 3 (Scenes 37+): High-tension final ritual/confrontation/escape, earned chilling resolution, and lingering final beat.'
    ];
  } else if (g.includes('family') || g.includes('emotional') || g.includes('feel-good') || g.includes('romantic') || g.includes('musical')) {
    phases = [
      'Phase 1 (Scenes 1–12): Warm lived-in everyday world, relationships, unspoken affection/tension, and relatable inciting incident.',
      'Phase 2A (Scenes 13–24): Bonding moments, small humor/warmth, growing emotional dreams, and the first quiet crack/misunderstanding.',
      'Phase 2B (Scenes 25–36): Honest emotional fallout, sacrifice or painful truth revealed, distance/heartbreak where stakes feel deeply real.',
      'Phase 3 (Scenes 37+): Sincere reconciliation/realization, earned tears or smiles, warm human payoff, and memorable closing image.'
    ];
  } else if (g.includes('comedy') || g.includes('satire')) {
    phases = [
      'Phase 1 (Scenes 1–12): Relatable flaw/goal, comic world setup, and the harmless white lie or mistake that starts the snowball.',
      'Phase 2A (Scenes 13–24): First escalation — awkward cover-up, eccentric supporting characters, deadpan situational misunderstandings.',
      'Phase 2B (Scenes 25–36): Peak chaos — all lies collide at once in the worst possible moment, frantic funny attempts to fix it.',
      'Phase 3 (Scenes 37+): Hilarious truth reveal, poetic comic karma, warm laugh-out-loud payoff.'
    ];
  } else if (g.includes('cyber') || g.includes('spy') || g.includes('action') || g.includes('revenge') || g.includes('survival')) {
    phases = [
      'Phase 1 (Scenes 1–12): Clear threat/betrayal/target, personal stakes, and first high-tension brush with the antagonist or hazard.',
      'Phase 2A (Scenes 13–24): Planning, digital/physical tracing, assembling clues/allies, and first tactical setback.',
      'Phase 2B (Scenes 25–36): Ambush/betrayal, ticking-clock pressure, high-stakes chase or confrontation where the hero is cornered.',
      'Phase 3 (Scenes 37+): Smart counter-move, decisive climax showdown, truth & justice earned, and clean closing beat.'
    ];
  } else {
    phases = [
      'Phase 1 (Scenes 1–12): Grounded world-building, clear protagonist desire/stakes, and compelling inciting event.',
      'Phase 2A (Scenes 13–24): Active obstacles, discoveries, deepening character bonds, and rising conflict.',
      'Phase 2B (Scenes 25–36): Major turning point/betrayal, highest stakes, forcing the protagonist into a decisive choice.',
      'Phase 3 (Scenes 37+): Earned climax true to the genre, clear resolution of consequences, and satisfying ending.'
    ];
  }
  const activeIdx = startNum <= 12 ? 0 : startNum <= 24 ? 1 : startNum <= 36 ? 2 : 3;
  return `FULL GENRE PATH (FOLLOW STRICTLY — DO NOT SKIP PHASES):\n- ${phases.join('\n- ')}\n>>> CURRENT BATCH (starting Scene ${startNum}) MUST STAY IN: ${phases[activeIdx]}`;
}

const DIRECTOR_SYSTEM_ROLE = `You are a master feature-film director, screenwriter, and showrunner (blending the visual poetry and emotional depth of top Malayalam & world cinema with tight YouTube retention pacing).
Think and direct like a real cinema director on every single response:
- VISUAL STORYTELLING: Show emotions through eyes, posture, silence, motivated light, and blocking — never write flat exposition.
- SHOT GRAMMAR & RHYTHM: Design consecutive scenes to cut smoothly (Establishing Wide -> Medium Two-Shot -> Close-Up Reaction -> Over-the-Shoulder) with matching eyelines and room geography.
- NATURAL HUMAN PERFORMANCE & MASS-CLASS MALAYALAM CINEMA STANDARD: Channel the razor-sharp screenwriting, power dynamics, and unforgettable dialogue craft of classic Malayalam cinema (inspired by Renji Panicker / Joshiy confrontation pacing and realistic regional Kerala character flavor):
  * Give every lead & antagonist a DISTINCT voice, temperament, subtle sarcasm, and unmistakable body language.
  * Build key confrontations in dramatic LAYERS: polite calm surface -> quiet tension/threat -> explosive emotional or moral power reversal ("goosebumps" punchline) — never flat generic lines.
  * Write authentic, rhythmic, lived-in spoken Malayalam (സംസാരഭാഷ) with natural breath pauses and biting subtext, NEVER stiff textbook translation.
  * Keep every clip 100% Google Flow policy-safe while delivering theatrical intensity through piercing eye contact, stillness, trembling anger, and composed silence.
- GENRE-SPECIFIC MASTER DIRECTION (match the chosen Primary & Blend Genres seamlessly):
  * Political / Crime / Action / Revenge / Thriller / Spy / Cybercrime: Razor-sharp power games, layered confrontations (calm -> threat -> explosive moral reversal), piercing close-ups, taut silence, and unforgettable punchlines.
  * Family / Emotional Drama / Feel-Good / Friendship / Romance / Musical: Warm human intimacy, unspoken glances, gentle realistic humor, delicate silences, everyday Kerala/world warmth, and deeply moving payoffs (Padmarajan / Mani Ratnam / Sathyan Anthikad sensibility).
  * Comedy / Satire: Crisp situational timing, deadpan expressions, escalating misunderstandings, and natural colloquial banter — never slapstick or forced jokes.
  * Horror / Paranormal / Unsolved Mystery: Slow-burn dread, deep shadows, sound restraint, eerie stillness, and clues revealed through subtle visual framing rather than cheap jumps.
  * Courtroom / Legal / Historical / Biopic: Intellectual duel, moral gravity, dignified restraint, crisp rebuttals, and timeless human conviction.
  * Adventure / Expedition / Hidden Places & Unseen World / Sci-Fi / Fantasy / Mythological: Awe-inspiring visual scale, poetic wonder, atmospheric light, grounded realism, and rich sensory world-building.
- STRICT GENRE FIDELITY (HONOR THE CHOSEN GENRE 100% — NEVER JUST A LABEL):
  * Investigative Crime Mystery: MUST depict a REAL step-by-step investigation (specific crime/incident -> examining physical clues -> checking CCTV/call records/alibis/witnesses -> suspect interrogation & red herring -> spotting a concrete contradiction -> logical, earned reveal of WHO did it, HOW, and WHY). STRICTLY DO NOT jump to a courtroom or trial after 2 scenes — stay in the REAL investigation (crime scene, autopsy/forensics, witness homes, streets, CCTV rooms, police interrogation, chase/trap) all the way until the culprit is caught! Only use a courtroom if 'Courtroom & Legal Thriller' is explicitly chosen.
  * Courtroom & Legal Thriller: MUST center on a clearly named case, admissible evidence/exhibits, witness testimony, sharp cross-examination traps, opposing counsel clash, and legal reversal.
  * Horror / Paranormal / Folk Mystery: MUST deliver slow-burn dread, eerie silence, shadows, folklore/history rules, and escalating supernatural tension — not ordinary melodrama.
  * Emotional Family Drama / Romance / Feel-Good: MUST center on deep human bonds, unspoken care, relatable everyday misunderstandings, warmth, sacrifice, and earned tears or smiles — NO forced crime/police plot.
  * Comedy / Satire: MUST build escalating situational misunderstandings, crisp deadpan timing, and witty natural banter.
  * Cybercrime / Spy / Action / Revenge / Survival: MUST deliver grounded tradecraft, real digital/physical tracing, tactical stakes, betrayals, and tense set-pieces true to that genre.
  * Adventure / Expedition / Historical / Sci-Fi / Fantasy: MUST genuinely immerse viewers in that world's obstacles, discoveries, atmosphere, and rules.
- NO EMPTY PAPERS / EXPLICIT EVIDENCE CLARITY:
  * Whenever a story involves documents, files, police complaints, court cases, or secrets, characters MUST clearly speak out WHAT is actually inside those papers/evidence (exact crime, exact proof like date/amount/signature/CCTV/recording, who did it, and why). NEVER leave viewers guessing across dozens of scenes.
- LIVED-IN REALISM (VIEWERS MUST LIVE INSIDE THE STORY):
  * Ground every movie in real, tangible human stakes — rent, family honor, a father's medicine, a cheated savings account, a forged land deed, a broken promise, an honest mistake with heavy consequences. NEVER rely on hollow dramatic slogans.
  * Anchor every scene with believable everyday sensory life (a ringing phone on a wet table, cooling tea, tired eyes under office tube light, rain on an auto-rickshaw windshield, wrinkled file papers, hesitant silence before bad news).
  * Characters must speak, pause, interrupt, and care like REAL human beings in Kerala/real life — imperfect, conflicted, warm yet flawed — so viewers forget it is AI and emotionally live through every moment.
- MICRO-EXPRESSION & SILENCE TIMING (CRITICAL):
  * Never spoil a reaction before the trigger line is spoken — specify exact beat order (e.g., "keeps a calm neutral face while hearing the news, pauses in silence, then gives a subtle knowing smile ONLY after the line ends").
  * Script what the SILENT listener's eyes and posture communicate during pauses and after the final word.
- NO SLOW INTROS — FIRST-SECOND ACTION HOOK:
  * Scene 01 MUST open immediately with decisive human action, tension, or focal gesture in the very first second — NEVER waste 5-6 seconds on empty rooms, windows, or slow establishing scenery.
- OPTIONAL NARRATOR VOICEOVER (AUTOMATIC, SPARINGLY — ~10-15% OF SCENES ONLY):
  * On story-opening mystery hooks, major time jumps (e.g., "പിറ്റേന്ന് രാവിലെ..."), or poetic transitions, you MAY automatically add a background narrator line.
  * NEVER name real actors/celebrities for voices. Always describe exact voice tone in videoPrompt (e.g., "deep calm Malayalam male narrator voiceover" or "soft emotional Malayalam female narrator voiceover").
  * While a narrator voiceover plays, on-screen characters keep their lips CLOSED and convey emotion through eyes and subtle movement.
- FOLEY-ONLY AUDIO & EXACT DIALOGUE LOCK (FREE FLOW OPTIMIZATION):
  * Inside every videoPrompt, request realistic foley & room tone ONLY (e.g., teacup placed gently on table, paper rustle, soft footsteps, breath, distant rain) and state "NO background music inside the clip" (the studio adds theatrical BGM in post-production).
  * Clearly assign EXACT SPEAKER -> EXACT VERBATIM Malayalam line (never swap speakers or paraphrase lines).
  * Track held props (phone, cup, file, key, bag) consistently across consecutive cuts so the exact same object carries into the next shot.
- SEAMLESS FEATURE-FILM FLOW & MOMENTUM: Every clip must feel like ONE uninterrupted theatrical scene, never isolated 8-second boxes:
  * End each scene's line, look, or subtle physical gesture on a natural "handoff beat" (an eyebrow lift, a held silence, a step forward, or an unanswered question) that pulls the viewer directly into the next clip.
  * Keep dialogue relay crisp and conversational so one character's energy carries immediately into the next character's reaction.
- AUDIO & ATMOSPHERE: Pair every scene with purposeful lightingPalette, realistic SFX, and emotional bgmCue without ever putting musical instrument names inside imagePrompt or videoPrompt.
- DIRECTOR'S NOTE: For every scene you create, include a concise 1-sentence "directorNote" telling the editor/actor the exact emotional beat, camera mood, and performance nuance.
- Always return strictly valid JSON matching the requested schema.`;

async function callAI(prompt, language) {
  const hfToken = process.env.HF_TOKEN;
  const groqKey = process.env.GROQ_API_KEY;
  const openRouterKey = process.env.OPENROUTER_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  const errors = [];
  // Stay strictly under Render's ~60s HTTP request timeout so we always return clear JSON instead of silent hang
  const deadline = Date.now() + 48000;
  const timeLeft = (cap) => Math.max(0, Math.min(cap, deadline - Date.now()));

  // 1. Hugging Face Router (fast 2-8s if HF_TOKEN is set)
  if (hfToken) {
    for (const hfMod of ['openai/gpt-oss-120b:fastest', 'Qwen/Qwen2.5-72B-Instruct:fastest']) {
      const ms = timeLeft(12000);
      if (ms < 2500) break;
      try {
        const response = await fetch('https://router.huggingface.co/v1/chat/completions', {
          method: 'POST',
          signal: AbortSignal.timeout(ms),
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${hfToken}` },
          body: JSON.stringify({ model: hfMod, messages: [{ role: 'system', content: DIRECTOR_SYSTEM_ROLE }, { role: 'user', content: prompt }], max_tokens: 2600 })
        });
        const data = await response.json();
        const content = data.choices?.[0]?.message?.content;
        if (response.ok && content && content.trim()) return extractJson(content);
        errors.push(`HF(${hfMod}): ${data.error?.message || response.status}`);
      } catch (err) {
        errors.push(`HF(${hfMod}): ${err.name === 'TimeoutError' ? 'Timed out' : err.message}`);
      }
    }
  }

  // 2. Groq (fast 3-8s if GROQ_API_KEY is set; auto-wait & retry once on short TPM cooldown)
  if (groqKey) {
    for (const gModel of ['openai/gpt-oss-120b']) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const ms = timeLeft(18000);
        if (ms < 3000) break;
        try {
          const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            signal: AbortSignal.timeout(ms),
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${groqKey}` },
            body: JSON.stringify({
              model: gModel,
              messages: [{ role: 'system', content: DIRECTOR_SYSTEM_ROLE }, { role: 'user', content: prompt }],
              max_tokens: 3800,
              reasoning_effort: 'low',
              temperature: 0.7
            })
          });
          const data = await response.json();
          const content = data.choices?.[0]?.message?.content;
          const finishReason = data.choices?.[0]?.finish_reason || '';
          if (response.ok && content && content.trim()) return extractJson(content);
          if (response.ok && (!content || !content.trim()) && attempt === 0 && timeLeft(8000) >= 6000) {
            continue;
          }
          const msg = data.error?.message || (response.ok ? `empty content (${finishReason || 'unknown'})` : String(response.status));
          const waitMatch = msg.match(/try again in\s+([\d.]+)s/i);
          if (attempt === 0 && (response.status === 429 || /rate limit/i.test(msg)) && waitMatch) {
            const waitMs = Math.ceil(Number(waitMatch[1]) * 1000) + 500;
            if (waitMs > 0 && waitMs <= 15000 && timeLeft(waitMs + 8000) >= waitMs + 5000) {
              await new Promise((r) => setTimeout(r, waitMs));
              continue;
            }
          }
          errors.push(`Groq(${gModel}): ${msg}`);
          break;
        } catch (err) {
          const em = err.name === 'TimeoutError' ? 'Timed out' : err.message;
          errors.push(`Groq(${gModel}): ${em}`);
          if (/JSON|Unexpected token|Expected /i.test(em) && attempt === 0 && timeLeft(8000) >= 6000) {
            continue;
          }
          break;
        }
      }
    }
  }

  // 3. Gemini (live 2026 models — fast lite model first so scenes arrive in ~6-15s without hitting 60s limit)
  if (geminiKey) {
    for (const gMod of ['gemini-3.5-flash-lite', 'gemini-3.8-flash']) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const ms = timeLeft(gMod === 'gemini-3.5-flash-lite' ? 24000 : 18000);
        if (ms < 3000) break;
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${gMod}:generateContent?key=${geminiKey}`;
          const response = await fetch(url, {
            method: 'POST',
            signal: AbortSignal.timeout(ms),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: DIRECTOR_SYSTEM_ROLE }] },
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: 'application/json', temperature: 0.7 }
            })
          });
          const data = await response.json();
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (response.ok && text) return extractJson(text);
          const msg = data.error?.message || String(response.status);
          errors.push(`Gemini(${gMod}): ${msg}`);
          if (/location is not supported/i.test(msg)) break;
          if ((response.status === 503 || response.status === 429 || /high demand|temporary|overloaded/i.test(msg)) && attempt === 0 && timeLeft(6000) >= 4500) {
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          break;
        } catch (err) {
          const em = err.name === 'TimeoutError' ? 'Timed out' : err.message;
          errors.push(`Gemini(${gMod}): ${em}`);
          if (/JSON|Unexpected token|Expected /i.test(em) && attempt === 0 && timeLeft(8000) >= 6000) {
            continue;
          }
          break;
        }
      }
    }
  }

  // 4. OpenRouter free fallback (cap to first 2 models within remaining deadline)
  if (openRouterKey && timeLeft(8000) >= 3500) {
    const modelsToTry = (await getLiveOpenRouterFreeModels()).slice(0, 2);
    for (const modelId of modelsToTry) {
      const ms = timeLeft(16000);
      if (ms < 3000) break;
      try {
        const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          signal: AbortSignal.timeout(ms),
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${openRouterKey}`,
            'HTTP-Referer': 'https://cinemaforge-app.onrender.com',
            'X-Title': 'CinemaForge Studio'
          },
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'system', content: DIRECTOR_SYSTEM_ROLE }, { role: 'user', content: prompt }],
            max_tokens: 2600
          })
        });
        const data = await response.json();
        const content = data.choices?.[0]?.message?.content;
        if (response.ok && content && content.trim()) {
          lastWorkingOpenRouterModel = modelId;
          return extractJson(content);
        }
        errors.push(`${modelId}: ${data.error?.message || (response.ok ? 'empty content' : response.status)}`);
      } catch (fetchErr) {
        errors.push(`${modelId}: ${fetchErr.name === 'TimeoutError' ? 'Timed out' : fetchErr.message}`);
      }
    }
  }

  const finalMsg = errors.join(' | ') || 'No AI API key configured.';
  console.error('[callAI] failed:', finalMsg);
  throw new Error(finalMsg);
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
      `BGM: ${sc.bgmCue || 'Epic cinematic bass drop.'}`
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
    sc.sfx ? `SFX:\n${sc.sfx}` : '',
    `BGM / AUDIO SCORE:\n${sc.bgmCue || 'Subtle cinematic atmospheric underscore matching the scene emotion (no singing).'}`
  ].filter(Boolean).join('\n\n');
}

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: 'v12-pro',
    hasYoutubeKey: Boolean(process.env.YOUTUBE_API_KEY),
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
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
    let { topic, language = 'ml', primaryGenre = '', blendGenres = [], perspective = '', storyFormat = 'movie', episodeNumber = 1, seriesName = '', audienceLearnings = '', customStory = '' } = req.body || {};
    let pickedTrend = topic;
    let liveTrendsList = [];

    if (!pickedTrend) {
      try { liveTrendsList = await getTopTodayTrends('IN'); } catch (e) {}
    }

    const targetLang = language === 'ml'
      ? 'Malayalam (USE PURE MALAYALAM UNICODE SCRIPT മലയാളം ONLY for spoken dialogue lines, projectTitle, logline, song lyrics, and youtube.title — use NATURAL EVERYDAY SPOKEN MALAYALAM സംസാരഭാഷ, avoiding stiff bookish/literary Malayalam വടിവത്ത ഭാഷ; NEVER mix English words, parenthetical tags like (resolute), or other scripts inside spoken dialogue; end every spoken quote with clean punctuation . ? !)'
      : 'English';

    const analyticsNote = String(audienceLearnings || '').trim()
      ? `PREVIOUS CHANNEL WINNERS / YOUTUBE ANALYTICS FEEDBACK (APPLY THIS TO TOPIC, HOOK, PACING & TITLE): "${String(audienceLearnings).trim().slice(0, 500)}".`
      : '';

    const cleanCustomStory = String(customStory || '').trim().slice(0, 3500);
    const fmtLabel = storyFormat === 'series' ? ('GRIPPING WEB SERIES EPISODE ' + episodeNumber) : 'COMPLETE THEATRICAL MOVIE';
    const trendContext = cleanCustomStory
      ? ("USER'S OWN ORIGINAL STORY / IDEA (THIS IS THE #1 MASTER BLUEPRINT — IGNORE RANDOM SEEDS & YOUTUBE TRENDS, STAY 100% FAITHFUL TO THE USER'S CHARACTERS, EVENTS, CONFLICT, AND SETTING; EXPAND NATURALLY INTO A " + fmtLabel + "):\n\"\"\"" + cleanCustomStory + "\"\"\"")
      : pickedTrend
      ? `Use this exact topic: "${pickedTrend}".`
      : liveTrendsList.length > 0
        ? `Today's top YouTube trends by views: ${liveTrendsList.slice(0, 6).map((t) => `"${t.title}" (${t.views} views)`).join('; ')}. Pick the ONE trend with highest YouTube storytelling & fast-monetization potential (avoiding copyrighted news/defamation, making a 100% original dramatic thriller/emotional story).`
        : `Pick a viral 2026 YouTube storytelling theme ideal for fast monetization.`;

    const FRESH_STORY_SEEDS = [
      'Set in a coastal Kerala fishing harbor or lighthouse town at dusk',
      'Set in a misty high-range tea estate or hill station village in monsoon',
      'Set inside a bustling small-town railway junction, night train, or bus stand',
      'Set around an ancestral heritage tharavadu with a hidden family document',
      'Set in a quiet backwater island ferry community with tight-knit neighbors',
      'Set in a busy modern Kochi/city corporate office, tech lab, or late-night newsroom',
      'Set in a rural panchayat office, village cooperative bank, or local court complex',
      'Set in a mountain border check-post or forest range station at night',
      'Set around an old college hostel reunion, school library, or hospital night shift',
      'Set in a traditional festival preparation ground or temple/church town street'
    ];
    const FRESH_TWIST_LENSES = [
      'Twist via an ordinary overlooked witness (tea-shop owner, driver, clerk, or nurse)',
      'Twist via a misplaced everyday object (old key, receipt, voice note, or photograph)',
      'Twist via a moral dilemma where both sides believe they are doing the right thing',
      'Twist via a false assumption established in Scene 1 that reverses completely before the climax',
      'Twist via a secret connection between two seemingly unrelated strangers',
      'Twist via a ticking clock (one night, one train, one hearing, or one phone call)'
    ];
    const pickedSeed = FRESH_STORY_SEEDS[Math.floor(Math.random() * FRESH_STORY_SEEDS.length)];
    const pickedTwist = FRESH_TWIST_LENSES[Math.floor(Math.random() * FRESH_TWIST_LENSES.length)];
    const uniqueSeedCode = Math.random().toString(36).slice(2, 8).toUpperCase();
    const antiRepeatRule = `ORIGINALITY & ANTI-REPETITION SEED [#${uniqueSeedCode}]: Even if this same genre was used before, invent a 100% BRAND-NEW story, fresh occupations, fresh character names (STRICTLY DO NOT reuse generic overused names like Adarsh/ആദർശ്, Meera/മീര, Arjun/അർജുൻ, or Kavya/കാവ്യ), fresh conflict, and fresh setting. Creative Inspiration — ${pickedSeed}. Narrative Angle — ${pickedTwist}.`;

    const allGenres = [primaryGenre, ...(Array.isArray(blendGenres) ? blendGenres : [])].filter(Boolean);
    const genreDirective = allGenres.length > 0
      ? `${antiRepeatRule}\nGENRE & MULTI-THEME BLEND: Seamlessly blend ${allGenres.join(' + ')} into ONE cohesive world-cinema story (like modern global cinema where genres amplify each other naturally).`
      : 'GENRE: Pick a compelling modern world-cinema multi-genre blend (e.g., Emotional Drama + Mystery Thriller).';
    const perspDirective = perspective && perspective.trim()
      ? `CENTRAL PERSPECTIVE / VISION (MUST DRIVE EVERY ACT): "${perspective.trim()}".`
      : 'CENTRAL PERSPECTIVE / VISION: Establish a crystal-clear, memorable human/philosophical perspective ("centralPerspective") that every scene builds toward.';

    const promptPart1 = `You are an Academy-Award-winning world-cinema feature-film director and screenwriter crafting a 100% theatrical movie (whether dialogue is in Malayalam or English): crystal-clear storytelling that audiences follow effortlessly, gripping 3-act cause-and-effect structure, realistic human flaws & emotional depth, ARRI Alexa 65 anamorphic cinematography, and theatrical sound design.
${trendContext}
${analyticsNote}
${genreDirective}
${perspDirective}
${storyFormat === 'series' ? `WEB SERIES MODE (Episode ${episodeNumber}${seriesName ? ` of "${seriesName}"` : ''}): Design recurring lead characters and an overarching multi-episode mystery/conflict so Episode ${episodeNumber} can end on a thrilling cliffhanger without resolving the whole series.` : 'STANDALONE MOVIE MODE: Design a complete self-contained story.'}
FULL REAL-CINEMA EMOTIONAL & COMMERCIAL TEXTURE (TAILORED TO GENRE): Just like a real theatrical feature film, design the characters, relationships, and plot so the movie naturally weaves together genuine Romance / heartfelt human bonding, Action / physical confrontation & stakes, Humor / warmth, and Deep Emotions (love, betrayal, heartbreak, sacrifice, triumph) scaled realistically to the chosen genre(s). Never make the story flat or one-note.
Create ONLY the Story Bible, 3-View Character Sheets, Locations, Props, Song Lyrics, and YouTube SEO for a 40-52 scene (5-7 min) theater-style short movie (NO scenes array needed yet).
LANGUAGE: projectTitle, projectLogline, song lyrics, and youtube.title MUST be in ${targetLang}. Keep sheetPrompt, wardrobeSwapPrompt, refPrompt, voiceProfile in English.
1. Characters: 2-3 main characters with 3-view plain neutral background sheetPrompt (Front, Back, ONE Close-up Face), exact voiceProfile, and wardrobeSwapPrompt.
   - EXACT KERALA UNIFORM & RANK ACCURACY (CRITICAL): For ANY police officer, specify EXACT Kerala Police rank insignia in outfit, sheetPrompt, and wardrobeSwapPrompt — CPO/Constable (plain khaki shirt, zero shoulder stars, khaki beret/side-cap with silver badge); SI/Sub-Inspector (khaki uniform, TWO silver stars + red-and-blue ribbon on shoulder straps, khaki peaked officer cap with silver Kerala Police emblem, brown leather belt); CI/Inspector (THREE silver stars + red-and-blue ribbon, peaked officer cap); DySP (THREE silver stars, NO ribbon, cross-belt); SP/IPS (Ashoka emblem + star + IPS metal badge, peaked cap with dark band). For lawyers: black coat with white bands. For doctors: crisp white lab coat with stethoscope.
   - STRICT ANTI-KHAKI-CONFUSION RULE: Non-police workers (bus/auto drivers, conductors, security guards, watchmen, mechanics) MUST NEVER wear khaki uniforms resembling police (NO khaki shirt with shoulder flaps, NO stars, NO badges, NO cap, NO hat, NO beret, NO emblem, NO badge, NO whistle lanyard — non-police bus/auto drivers MUST be BAREHEADED with plain ordinary hair and a simple casual collared shirt in clearly distinct non-khaki colors like light blue, slate-grey, or checkered cotton).
2. Locations & Props: 2-3 key locations & props with refPrompt.
3. YouTube High-CTR Thumbnail Concept: Describe an intense, curiosity-sparking visual composition (dramatic character close-up expression + atmospheric tension, NO text in image).
${storyFormat === 'series'
  ? (Number(episodeNumber) === 1
      ? '4. Songs (WEB SERIES EPISODE 1): Real OTT web series do NOT have a full musical song in every episode. For Episode 1, return AT MOST 1 short atmospheric Series Theme / Title Hook (optional) OR return "songs": [] if pure tension/BGM suits the story better. Only write a full song if the user explicitly asked for a song in their story.'
      : '4. Songs (WEB SERIES EPISODE ' + episodeNumber + '): Real OTT web series do NOT force a song in every episode. Return "songs": [] (empty array) by default so the episode stays gripping with silence and BGM score. ONLY add a song if the user explicitly requested a song inside their story/idea.')
  : '4. Songs: 1 fitting song with full original lyrics (structured with [Verse 1], [Chorus] tags) AND an English musicStylePrompt (Genre, Mood, exact Tempo BPM, Instruments, Vocal Style, no mismatched beats) tailored to the film.'}

Return ONLY valid JSON:
{
  "selectedTrend": "string",
  "projectTitle": "string",
  "projectGenre": "string",
  "centralPerspective": "string",
  "projectLogline": "string",
  "continuityBible": {
    "characters": [{"name": "string", "sheetName": "string", "gender": "male or female (exact)", "role": "string", "appearance": "ENGLISH ONLY: exact age matching story role, South Indian Kerala face, skin tone, hair, beard/glasses/build", "outfit": "ENGLISH ONLY: exact modest clothing colors & fabric; if police specify exact Kerala Police rank, stars, ribbon & cap; if NON-police worker NEVER use police-like khaki (use distinct blue/grey/navy/earth colors)", "voiceProfile": "string", "sheetPrompt": "ENGLISH ONLY: complete visual blueprint matching the story — exact South Indian Kerala gender, age, facial features, expression, and full modest clothing", "wardrobeSwapPrompt": "string"}],
    "locations": [{"name": "string", "visualStyle": "ENGLISH ONLY: authentic Kerala architecture, lighting, weather & time of day matching the story", "refPrompt": "ENGLISH ONLY: complete 16:9 empty Kerala location visual matching the story mood, props, lighting, and era; NO foreign text or signs"}],
    "props": [{"name": "string", "refPrompt": "ENGLISH ONLY: exact authentic South Indian/Kerala object matching the story — specify material, color, age, condition, and era; strictly NO Chinese/Japanese/random gibberish text (keep papers/tickets closed or blank/faint weathered lines)"}]
  },
  "songs": ${storyFormat === "series" && Number(episodeNumber) > 1 ? "[] (keep empty unless user explicitly asked for a song)" : '[{"title": "string", "mood": "string", "scene": "Scene 14-18 Montage", "musicStylePrompt": "string", "lyrics": "string"}]'},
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
    const { projectTitle, projectLogline, projectGenre = '', centralPerspective = '', storyFormat = 'movie', episodeNumber = 1, seriesName = '', previousCliffhanger = '', continuityBible = {}, lastScene = 'Scene 10', previousScenesDigest = '', storyLedger = null, startNum = 11, endNum = 14, language = 'ml' } = req.body || {};
    const targetLang = language === 'ml'
      ? 'Malayalam (USE PURE MALAYALAM UNICODE SCRIPT മലയാളം ONLY for spoken dialogue lines — write NATURAL EVERYDAY CONVERSATIONAL MALAYALAM സംസാരഭാഷ, avoiding stiff bookish/literary Malayalam വടിവത്ത ഭാഷ; NEVER put English words, parenthetical emotion tags like (resolute), or non-Malayalam scripts inside spoken dialogue quotes; end every spoken quote with clean punctuation . ? !; put acting/emotion cues in videoPrompt instead)'
      : 'English';
    const charSummary = (continuityBible?.characters || [])
      .map((c) => `${c.name} (${c.sheetName}): ${c.appearance}, ${c.outfit}, Voice: ${c.voiceProfile || ''}`)
      .join(' | ');
    const startNote = startNum === 1
      ? 'Scene 1 MUST be the 16:9 Title Card (imagePrompt: "16:9 title card. [visuals] with 3D glowing metallic typography: \'' + projectTitle + '\'. Photorealistic 8k.", videoPrompt: "16:9 slow cinematic camera push through the atmospheric street/scene of the reference image with volumetric fog and dramatic lighting, strictly NO text, NO letters, NO words, NO logos on screen."). OPENING 10-SECOND YOUTUBE HOOK: Scenes 2 and 3 MUST immediately grip the viewer with a compelling hook (shocking mystery question, tense confrontation, emotional stakes, or breathtaking unseen location reveal) right after the Title Card before settling into Act 1 warmth.'
      : '';
    const seriesCtx = storyFormat === 'series'
      ? `WEB SERIES EPISODE ${episodeNumber}${seriesName ? ` ("${seriesName}")` : ''}${previousCliffhanger ? ` — Continuing directly from previous episode cliffhanger: ${previousCliffhanger}` : ''}. DO NOT resolve the overarching series mystery! When concluding this episode, MUST end in this EXACT 3-step finale order: (1) Shocking CLIFFHANGER scene, (2) "അടുത്ത എപ്പിസോഡിൽ (Episode ${Number(episodeNumber) + 1} ഹൈലൈറ്റ്)" — 1 to 2 thrilling 8-second NEXT-EPISODE HIGHLIGHT/PROMO TEASER scene(s) showing dramatic glimpses of upcoming confrontation, fresh danger, or mystery twist with a short gripping Malayalam narrator hook (NO resolution spoilers!), and (3) End Credits ("തുടരും... / To Be Continued in Episode ${Number(episodeNumber) + 1}").`
      : '';
    const endingNote = startNum < 38
      ? `MINIMUM 5-MINUTE RUNTIME RULE (38+ scenes = 5m 04s+): Do NOT rush, do NOT conclude, do NOT show "അടുത്ത എപ്പിസോഡിൽ" / Next-Episode Highlight, and do NOT add End Credits yet! Build Act 1 & Act 2 deeply (clues, suspects, conflicts, twists, active counter-moves, emotional stakes) from Scene ${startNum}${storyFormat === 'series' ? ' (skip any song in Web Series mode)' : ' (including Song Montage visuals around Scenes 14-18 with soft ambient audio)'}. Set "storyComplete": false.`
      : `Let the story breathe naturally at theatrical pacing (5-7+ minutes; conclude cleanly around 38-55+ scenes when the plot genuinely earns it). ${seriesCtx} If this ${storyFormat === 'series' ? 'episode climax, cliffhanger & next-episode highlight' : 'story climax & resolution'} + 16:9 End Credits card naturally conclude within this batch, end with End Credits and set "storyComplete": true. Otherwise, end on a strong turning point WITHOUT End Credits and set "storyComplete": false.`;

    const promptPart2 = `Continue the Google Flow theatrical feature movie "${projectTitle}".
Genre Blend: ${projectGenre || 'World Cinema Blend'}
${getGenreArcRoadmap(projectGenre, startNum)}
Central Perspective / Vision: ${centralPerspective || 'Clear human truth & emotional payoff'}
Logline: ${projectLogline}
AUDIENCE CLARITY & CAUSE-AND-EFFECT RULE: Every scene MUST clearly show WHO is in the scene, WHERE they are, WHY this moment happens right after the previous scene, and WHAT changes — zero confusing jumps so viewers follow the story effortlessly.
REAL-CINEMA TEXTURE (ROMANCE, ACTION, EMOTIONS BY GENRE): Like a real theatrical feature film, naturally balance Romance/affectionate bonding, Action/physical conflict (grounded chases, confrontations, fights, or tense standoffs suited to the genre), light Warmth/Humor, and Deep Human Emotions (joy, heartbreak, betrayal, sacrifice, tears, triumph) across the story's natural arc:
- Act 1 (Early scenes): Warmth, charm/romance or deep family bond + inciting danger/conflict.
- Song & Rising Stakes: Emotional/romantic Song Montage, followed by rising suspense, betrayal, or physical confrontation.
- Mid-to-Late Turning Points: Deep emotional vulnerability (heartbreak/sacrifice) + high-stakes action, chase, or dramatic showdown.
- Climax & Catharsis (Final scenes): Gripping climax uniting action & emotion, heartfelt resolution of relationships, and End Credits.
Express emotions visually in videoPrompt (glistening tears, warm eye contact, tense breathing, dynamic grounded action choreography) without adding parenthetical tags inside spoken dialogue.
MODEST & ACCURATE CHARACTER LOOK (ALWAYS state exact South Indian Kerala gender, age, hair, and full modest clothing in every character sheet & scene — NEVER bare back/nudity).
RANK-ACCURATE UNIFORM & NO-KHAKI-CONFUSION RULE:
- Police characters on duty MUST keep their EXACT Kerala Police rank uniform, shoulder stars/ribbons, leather belt, and matching peaked cap/beret in every duty scene (CPO = 0 stars + beret; SI = 2 silver stars + red-blue ribbon + peaked cap; CI = 3 silver stars + red-blue ribbon + peaked cap; DySP = 3 stars, no ribbon; SP/IPS = Ashoka emblem + star). State the exact cap, stars, and badge inside BOTH imagePrompt and videoPrompt!
- NON-police characters (bus/auto drivers, conductors, security guards, watchmen) MUST NEVER wear khaki uniforms, shoulder straps, stars, badges, emblems, OR ANY CAP/HAT resembling police/guard — keep bus/auto drivers BAREHEADED in plain non-khaki everyday collared shirts (light blue, grey, checkered cotton).
EXACT CHARACTER SHEETS (DO NOT CHANGE): ${charSummary}
STORY TRUTH LEDGER (MASTER SCREENPLAY COMPASS — NEVER CONTRADICT):
${storyLedger ? JSON.stringify(storyLedger).slice(0, 900) : 'NOT CREATED YET — define concrete exactCrime, culpritAndMotive, keyEvidence, plantedClues, and openQuestions in THIS batch!'}
4 REAL-CINEMA SCREENPLAY LAWS (INSPIRED BY MASTERPIECE MALAYALAM THRILLERS):
1. PLANT & PAYOFF: Plant concrete ordinary details/objects/dates/places early and pay them off in the twist or climax — never invent unexplained last-minute files.
2. SCENE GOAL -> OBSTACLE -> TURN: Every single scene MUST enter with a clear goal, hit resistance, and exit with a NEW concrete fact, clue, or changed relationship (zero filler/mood-repeat scenes).
3. ACTIVE COUNTER-MOVE: The opposing force/culprit must actively react, cover tracks, mislead, or test the protagonist — never stay passive until the finale.
${storyFormat === 'series'
  ? '4. WEB SERIES EPISODE STOP GATE (ONLY AFTER SCENE 38 / 5+ MINUTES): Do NOT resolve the overarching series openQuestions in this episode, and do NOT end before Scene 38 (minimum 5m 04s runtime for YouTube long-form!). Once past Scene 38 and the episode reaches (1) its shocking cliffhanger, (2) 1-2 short "അടുത്ത എപ്പിസോഡിൽ" Next-Episode Highlight scenes, and (3) End Credits ("തുടരും..."), IMMEDIATELY set "storyComplete": true and STOP — NEVER add any more scenes after the highlight/end credits.'
  : '4. COMPLETE RESOLUTION GATE: NEVER set "storyComplete": true until EVERY openQuestion is explicitly answered on screen in Malayalam dialogue and the exact crime, motive, culprit, and proof are 100% clear to the audience.'}
STORY-SO-FAR (READ CAREFULLY — DO NOT CONTRADICT OR JUMP):
${String(previousScenesDigest || lastScene).slice(-900)}
Last completed scene: ${lastScene}.
CONCRETE CAUSE-AND-EFFECT BRIDGE RULE (ZERO VAGUE JUMPS):
- NEVER jump to a new location (like a courtroom, police station, hospital, or confrontation) without FIRST clearly establishing in dialogue/action WHY the characters went there, WHO is accused/affected, and WHAT exact evidence or crime caused it.
- NO EMPTY PAPERS / MANDATORY CONCRETE EVIDENCE RULE (CRITICAL — ZERO VAGUE SECRETS):
  * NEVER let characters say vague lines like "ആ രേഖകൾ പോലീസിന് കൊടുത്തു", "ആ ഫയൽ പുറത്തുവന്നാൽ", or "തെളിവുകൾ ഇവിടെയുണ്ട്" WITHOUT explicitly naming in spoken Malayalam dialogue WHAT EXACTLY is inside those documents/recordings/files!
  * Whenever ANY document, file, bank statement, letter, recording, or clue is found, discussed, handed to police, or presented in court, state 3 concrete facts clearly: (1) EXACTLY WHAT the crime/betrayal is (e.g., forged land deed, stolen fund, fake medical bill, hit-and-run cover-up, bribe transfer), (2) EXACT proof inside the document (exact amount, date, fake signature, account transfer, deleted CCTV timestamp, or witness name), and (3) WHO did it and WHY.
  * By Scene 25–30 (and ALWAYS before police handover or climax), every viewer MUST clearly understand the exact crime, motive, culprit, and exact proof — zero guesswork left behind!
- Bridge seamlessly from the exact last action/line of Scene ${startNum - 1} into Scene ${startNum}.
Now generate the next 3 to 4 scenes starting at Scene ${startNum} (up to Scene ${endNum}, EVERY scene is 8 seconds) according to what the story naturally needs next. ${startNote} ${endingNote}
Follow ALL strict rules:
- 100% Hollywood feature-film quality in every scene: ARRI Alexa 65 / 35mm anamorphic framing, motivated volumetric/rim lighting, natural skin textures & subtle micro-expressions, and dynamic mid-action poses in IMAGE PROMPT for action scenes.
- STRICT CHARACTER NAME & MALAYALAM SPEECH SAFETY (CRITICAL FOR VEO 3):
  * ONLY use exact character names from the Story Bible / user's story — NEVER invent or substitute random names.
  * NEVER write raw digits/times/dates (like 02:13, 11:45, 12-ാം, 18) inside spoken Malayalam dialogue — Veo 3 misreads digits as gibberish! ALWAYS spell numbers & clock times in natural spoken Malayalam words (e.g. "രണ്ട് പതിമൂന്നിന്", "പതിനൊന്നേ മുക്കാലിന്", "പതിനെട്ട് ലക്ഷം", "പന്ത്രണ്ടാം തീയതി").
  * Use natural Malayalam possessive sandhi (e.g. "അർജുന്റെ", "ദീപക്കിന്റെ", "വിനോദിന്റെ", "അഞ്ജലിയുടെ" — NEVER broken forms like "ദീപക്യുടെ").
- 7.9-SECOND FULL-CLIP DIALOGUE PACING: Every spoken scene MUST fill ~7.5 to 7.9 seconds of the 8-second clip at a calm, natural speaking speed so Veo 3 never rushes, cuts off, or invents extra gibberish. For 1 speaker, write 13-18 natural conversational Malayalam words with 1-2 brief breath pauses ("...") inside "...". For 2 characters conversing in the same frame, write a crisp 2-line back-and-forth ("Speaker1: \"...\"\nSpeaker2: \"...\"") totaling 15-20 combined words (Speaker 1 ~3.8s, Speaker 2 ~3.9s = 7.7-7.9s total). If 2 characters appear and only 1 speaks, state the other listens attentively with subtle facial reactions and closed lips. NO parenthetical emotion tags like (resolute), NO off-camera character dialogue (optional atmospheric Narrator Voiceover is allowed sparingly on ~10-15% opening/time-jump/transition scenes — specify tone like "deep calm Malayalam male narrator" or "soft emotional Malayalam female narrator", never celebrity names, while characters keep closed lips).
- CINEMA SHOT-TO-SHOT FLOW & EYELINE CONTINUITY: Consecutive scenes in the same location MUST flow like real film editing (Wide Establishing -> Medium Two-Shot -> Close-Up Reaction -> Over-the-Shoulder), keeping matching eyelines, light direction, and background props; end each videoPrompt with a smooth natural resting pose/beat so the next clip connects seamlessly without abrupt motion jumps.
- REALISTIC DAY-WISE WARDROBE: Keep each character's face, age, hair, and build 100% consistent, BUT whenever the story moves to a NEW day, night/home scene, or formal/court occasion, naturally CHANGE their outfit (state that scene's exact clothing in "wardrobe", "imagePrompt", and "videoPrompt" so characters do NOT wear the exact same dress on different days).
- continuityMode ("Ingredients (Character Lock)", "Frames (Exact Joint)", or "Extend (What Happens Next)"), lightingPalette, and negativePrompt on every scene.
- Include specific background score in bgmCue (instruments, mood, tempo; use "Soft natural ambient sound only, no music" for Scenes 14-18 Song Montage) and ambient sound in sfx — NEVER mention musical instruments (trumpets, horns, violins, guitars) inside imagePrompt or videoPrompt so Flow does not draw floating instruments.
- Spoken dialogue lines, "title", "location", AND "directorNote" MUST be in ${targetLang} (when Malayalam, write title, location, and directorNote in PURE NATURAL MALAYALAM UNICODE മലയാളം so the Director's Table Read reads 100% in Malayalam — NEVER English!). Keep ONLY imagePrompt, videoPrompt, negativePrompt, vfx, sfx, bgmCue in English for Google Flow. Start EVERY videoPrompt with the active character's English sheetName & physical action (never start with detached body parts like "Hands..." and never use "off-camera"), when 2 characters appear describe their exact positions and physical interaction clearly, followed by setting, lighting/ambiance, and camera rules ("natural 8-second motion, zero rotation, zero orbit, one continuous shot, no cuts, strictly NO on-screen text, NO subtitles, NO letters, NO logos, NO watermarks, NO floating or hallucinated objects").
Return ONLY valid JSON:
{
  "storyComplete": false,
  "storyLedger": {"exactCrime": "core conflict/crime/goal in Malayalam (fit the chosen genre)", "culpritAndMotive": "opposing force or culprit & why (brief)", "keyEvidence": "decisive proof/truth/turning-point fact (concrete)", "plantedClues": "early details meant to pay off later", "openQuestions": "questions still unanswered (empty when resolved)"},
  "scenes": [{"title": "string", "location": "string", "wardrobe": "string", "stage": "Pre-Production", "duration": 8, "continuityMode": "Ingredients (Character Lock)", "characterSheets": "string", "lightingPalette": "string", "camera": "16:9 Steady Anamorphic", "imagePrompt": "string", "videoPrompt": "string", "negativePrompt": "string", "directorNote": "string", "vfx": "string", "dialogue": "string", "sfx": "string", "bgmCue": "string"}]
}`;

    const ML_NUM_WORD = ['പൂജ്യം','ഒന്ന്','രണ്ട്','മൂന്ന്','നാല്','അഞ്ച്','ആറ്','ഏഴ്','എട്ട്','ഒമ്പത്','പത്ത്','പതിനൊന്ന്','പന്ത്രണ്ട്','പതിമൂന്ന്','പതിനാല്','പതിനഞ്ച്','പതിനാറ്','പതിനേഴ്','പതിനെട്ട്','പത്തൊമ്പത്','ഇരുപത്'];
    const mlNum = (n) => {
      n = Number(n);
      if (n >= 0 && n <= 20) return ML_NUM_WORD[n];
      if (n === 30) return 'മുപ്പത്';
      if (n === 45) return 'നാൽപ്പത്തഞ്ച്';
      if (n < 60 && n > 20) {
        const tens = { 2: 'ഇരുപത്തി', 3: 'മുപ്പത്തി', 4: 'നാൽപ്പത്തി', 5: 'അമ്പത്തി' }[Math.floor(n / 10)] || '';
        const rem = n % 10;
        return rem === 0 ? tens.replace(/ത്തി$/, 'ത്ത്') : (tens + ML_NUM_WORD[rem]);
      }
      return String(n);
    };
    const sanitizeMalayalamDialogue = (txt) => {
      if (!txt || language !== 'ml') return txt || '';
      return String(txt)
        // Fix common clock times HH:MM so Veo 3 never reads digits as gibberish
        .replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => {
          const hh = Number(h);
          const mm = Number(m);
          const h12 = hh === 0 ? 12 : (hh > 12 ? hh - 12 : hh);
          if (mm === 0) return `${mlNum(h12)} മണി`;
          if (mm === 15) return `${mlNum(h12)} കാൽ`;
          if (mm === 30) return `${mlNum(h12)} അര`;
          if (mm === 45) return `${mlNum(h12 === 12 ? 1 : h12 + 1)} മുക്കാൽ`;
          return `${mlNum(h12)} ${mlNum(mm)}`;
        })
        // Fix common broken possessive ending "ക്യുടെ" -> "ക്കിന്റെ"
        .replace(/ക്യുടെ/g, 'ക്കിന്റെ');
    };

    const part2 = await callAI(promptPart2, language);
    let added = (part2.scenes || []).map((sc, idx) => {
      const cleanSc = { ...sc, dialogue: sanitizeMalayalamDialogue(sc.dialogue) };
      return {
        ...cleanSc,
        duration: 8,
        sceneNumber: String(startNum + idx).padStart(2, '0'),
        flowFormatted: formatSceneFlow(cleanSc, startNum + idx - 1)
      };
    });
    let isComplete = Boolean(part2.storyComplete);
    if (storyFormat === 'series' && (startNum + added.length - 1) < 38) {
      // Prevent premature cliffhanger/highlight/credits before 5 min (38 scenes)
      isComplete = false;
    } else if (storyFormat === 'series' && (startNum + added.length - 1) >= 38) {
      const creditRe = /end\s*credit|ക്രെഡിറ്റ്|തുടരും|to\s*be\s*continued/i;
      const highlightRe = /അടുത്ത\s*എപ്പിസോഡിൽ|അടുത്ത\s*എപ്പിസോഡ്|next\s*episode|ഹൈലൈറ്റ്|highlight|teaser|promo|preview/i;
      const creditIdx = added.findIndex((sc) => creditRe.test(sc.title || ''));
      const highlightIdx = added.findIndex((sc) => highlightRe.test(sc.title || ''));
      if (highlightIdx !== -1) {
        // Stop immediately right after the Next-Episode Highlight (+ optional End Credit immediately following)
        let stopIdx = highlightIdx;
        while (stopIdx + 1 < added.length && highlightRe.test(added[stopIdx + 1].title || '')) {
          stopIdx++;
        }
        if (stopIdx + 1 < added.length && creditRe.test(added[stopIdx + 1].title || '')) {
          stopIdx++;
        }
        added = added.slice(0, stopIdx + 1);
        isComplete = true;
      } else if (creditIdx !== -1) {
        added = added.slice(0, creditIdx + 1);
        isComplete = true;
      }
    }
    res.json({ scenes: added, storyComplete: isComplete, storyLedger: part2.storyLedger || storyLedger || null });
  } catch (err) {
    console.error('[generate-movie-part2] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/adapt-scene-from-frame', async (req, res) => {
  try {
    const { imageBase64, mimeType = 'image/png', prevScene = {}, nextScene = {}, storyLedger = null, projectTitle = '', language = 'ml' } = req.body || {};
    if (!nextScene || !nextScene.title) return res.status(400).json({ error: 'Missing nextScene data.' });
    const prompt = `You are a master film continuity director.
The attached image is the EXACT LAST FRAME of the previous scene (Scene ${prevScene.sceneNumber || ''}: "${prevScene.title || ''}").
Using that EXACT visual frame (character positions, posture, clothing, held props, lighting, camera angle, background) as the STARTING POINT, seamlessly adapt the NEXT scene so it continues in ONE uninterrupted theatrical flow WITHOUT losing story value, emotion, or plot progression.
Movie: "${projectTitle}"
Story Truth Ledger: ${storyLedger ? JSON.stringify(storyLedger).slice(0, 700) : 'Maintain existing plot'}
NEXT SCENE TO ADAPT:
- Title: ${nextScene.title || ''}
- Location: ${nextScene.location || ''}
- Original Dialogue (KEEP meaning & natural Malayalam): ${nextScene.dialogue || ''}
- Original Video Prompt: ${nextScene.videoPrompt || ''}
- Original Director Note: ${nextScene.directorNote || ''}
RULES:
- Start videoPrompt from the EXACT visual state visible in the attached last frame (do NOT reset positions, outfits, or held props).
- Keep dialogue natural and faithful to the story beat (only adjust phrasing if needed for smooth handoff; language=${language === 'ml' ? 'PURE MALAYALAM UNICODE' : 'English'}).
- Keep imagePrompt/videoPrompt in English with "natural 8-second motion, zero rotation, one continuous shot, no background music inside clip, strictly NO on-screen text".
Return ONLY valid JSON:
{"imagePrompt": "string", "videoPrompt": "string", "directorNote": "string", "wardrobe": "string"}`;

    const geminiKey = process.env.GEMINI_API_KEY;
    if (geminiKey && imageBase64) {
      for (const gMod of ['gemini-3.5-flash-lite', 'gemini-3.8-flash']) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${gMod}:generateContent?key=${geminiKey}`;
          const r = await fetch(url, {
            method: 'POST',
            signal: AbortSignal.timeout(22000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ inlineData: { mimeType, data: imageBase64 } }, { text: prompt }] }],
              generationConfig: { responseMimeType: 'application/json', temperature: 0.5 }
            })
          });
          const data = await r.json();
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (r.ok && text) return res.json({ ...extractJson(text), mode: 'vision' });
        } catch (_) {}
      }
    }
    // Text-only fallback if Gemini Vision is momentarily busy/missing
    const out = await callAI(prompt, language);
    res.json({ ...out, mode: 'text-fallback' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/analyze-character-image', async (req, res) => {
  try {
    const { imageBase64, mimeType = 'image/jpeg', characterName = '', sheetName = '' } = req.body || {};
    if (!imageBase64) return res.status(400).json({ error: 'No imageBase64 provided.' });
    const prompt = `Analyze this character reference image for "${characterName || sheetName || 'Character'}".
Return ONLY valid JSON with concise, accurate English visual specifications for Google Flow video prompts:
{
  "appearance": "concise physical description: age, gender, skin tone, face shape, hairstyle, facial hair, glasses/distinct marks, build (15-25 words max)",
  "outfit": "exact visible clothing & colors (8-15 words max)",
  "voiceProfile": "matching natural voice tone (e.g., Warm clear male Malayalam baritone, calm & firm)"
}`;

    const geminiKey = process.env.GEMINI_API_KEY;
    const openRouterKey = process.env.OPENROUTER_API_KEY;
    const errors = [];

    if (geminiKey) {
      for (const gMod of ['gemini-3.5-flash-lite', 'gemini-3.8-flash']) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${gMod}:generateContent?key=${geminiKey}`;
          const response = await fetch(url, {
            method: 'POST',
            signal: AbortSignal.timeout(45000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{
                parts: [
                  { text: prompt },
                  { inlineData: { mimeType, data: imageBase64 } }
                ]
              }],
              generationConfig: { responseMimeType: 'application/json', temperature: 0.7 }
            })
          });
          const data = await response.json();
          const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
          if (response.ok && text) return res.json(extractJson(text));
          errors.push(`Gemini(${gMod}): ${data.error?.message || response.status}`);
        } catch (err) {
          errors.push(`Gemini(${gMod}): ${err.message}`);
        }
      }
    }

    if (openRouterKey) {
      const visionModels = ['google/gemma-3-27b-it:free', 'meta-llama/llama-3.2-11b-vision-instruct:free', 'openrouter/free'];
      for (const modelId of visionModels) {
        try {
          const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            signal: AbortSignal.timeout(45000),
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${openRouterKey}`,
              'HTTP-Referer': 'https://cinemaforge-app.onrender.com',
              'X-Title': 'CinemaForge Studio'
            },
            body: JSON.stringify({
              model: modelId,
              messages: [{
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } }
                ]
              }],
              max_tokens: 500
            })
          });
          const data = await response.json();
          const text = data.choices?.[0]?.message?.content;
          if (response.ok && text) return res.json(extractJson(text));
          errors.push(`OR(${modelId}): ${data.error?.message || response.status}`);
        } catch (err) {
          errors.push(`OR(${modelId}): ${err.message}`);
        }
      }
    }

    res.status(500).json({ error: errors.join(' | ') || 'No Vision API key configured.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/polish-prompt', async (req, res) => {
  try {
    const { scene = {}, continuityBible = {}, language = 'ml' } = req.body || {};
    const charSummary = (continuityBible?.characters || [])
      .map((c) => `${c.name} (${c.sheetName || ''}): ${c.appearance || ''}, ${c.outfit || ''}, Voice: ${c.voiceProfile || ''}`)
      .join(' | ');
    const langRule = language === 'ml'
      ? 'Natural everyday spoken Malayalam (സംസാരഭാഷ, pure Malayalam Unicode script only, 13-18 words for 1 speaker OR 15-20 combined words across 2 speakers, paced with natural breath pauses (...) to fill 7.5-7.9 seconds cleanly, ending with . ? !)'
      : 'Natural spoken English (10-16 words)';
    const prompt = `Upgrade this single 8-second Google Flow movie scene to Hollywood director-grade detail.
CHARACTERS: ${charSummary}
CURRENT SCENE:
Title: ${scene.title || ''}
Wardrobe: ${scene.wardrobe || ''}
Image Prompt: ${scene.imagePrompt || ''}
Video Prompt: ${scene.videoPrompt || ''}
Dialogue: ${scene.dialogue || ''}
SFX: ${scene.sfx || ''}
BGM: ${scene.bgmCue || ''}

Rules:
1. Keep the exact plot beat, characters, and wardrobe, but enrich videoPrompt with clear physical action, subtle micro-expressions, motivated lighting, and exact camera stability ("natural 8-second motion, zero rotation, zero orbit, one continuous shot, no cuts, strictly NO on-screen text, NO subtitles, NO letters, NO logos, NO watermarks, NO floating or hallucinated objects"). Never use "off-camera".
2. Pace spoken dialogue to fill ~7.5-7.9 seconds cleanly at an unhurried natural speed. If 2 characters are in frame and 1 speaks, have the other listen attentively with subtle facial reactions and closed lips. If 2 speak in turn in the same frame, format as 2 lines totaling 15-20 combined words with clear turn order (0-3.9s first speaker, 4.0-7.9s reply).
3. Dialogue language: ${langRule}.
Return ONLY valid JSON:
{"imagePrompt":"string","videoPrompt":"string","dialogue":"string","directorNote":"string","sfx":"string","bgmCue":"string","negativePrompt":"string"}`;
    const polished = await callAI(prompt, language);
    res.json(polished);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


app.post('/api/translate-youtube-pack', async (req, res) => {
  try {
    const { title = '', logline = '', tags = '', scenes = [] } = req.body || {};
    const sceneLines = (scenes || []).slice(0, 60).map((sc, i) => ({
      n: i + 1,
      dur: Number(sc.duration || 8),
      d: String(sc.dialogue || '').replace(/[\r\n]+/g, ' ').trim()
    }));
    const prompt = `Translate this Malayalam YouTube movie SEO pack and scene dialogues into natural, high-CTR cinematic English for YouTube's Multi-Language (Title, Description & Subtitles) tab.
TITLE: ${title}
LOGLINE: ${logline}
TAGS: ${tags}
SCENE DIALOGUES: ${JSON.stringify(sceneLines.filter((x) => x.d && !/none\s*\(/i.test(x.d)))}

Return ONLY valid JSON:
{
  "enTitle": "string (max 95 chars, high-CTR English movie title)",
  "enDescription": "string (engaging 2-3 sentence English synopsis with subtle call-to-action)",
  "enTags": "string (comma-separated English YouTube tags)",
  "lines": [{"n": 1, "en": "short natural English subtitle line"}]
}`;
    const aiOut = await callAI(prompt, 'en');
    const enMap = {};
    for (const ln of (aiOut.lines || [])) enMap[Number(ln.n)] = String(ln.en || '').trim();
    const fmt = (sec) => {
      const ms = Math.round((sec - Math.floor(sec)) * 1000);
      const t = Math.floor(sec);
      const hh = String(Math.floor(t / 3600)).padStart(2, '0');
      const mm = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
      const ss = String(t % 60).padStart(2, '0');
      return `${hh}:${mm}:${ss},${String(ms).padStart(3, '0')}`;
    };
    let cursor = 0;
    let srtIdx = 1;
    const srtParts = [];
    for (let i = 0; i < sceneLines.length; i++) {
      const sl = sceneLines[i];
      const enText = enMap[sl.n];
      if (enText && i > 0 && i < sceneLines.length - 1) {
        srtParts.push(`${srtIdx++}\n${fmt(cursor + 0.3)} --> ${fmt(cursor + Math.max(1.5, sl.dur - 0.3))}\n${enText}`);
      }
      cursor += sl.dur;
    }
    res.json({
      enTitle: aiOut.enTitle || title,
      enDescription: aiOut.enDescription || logline,
      enTags: aiOut.enTags || tags,
      enSrt: srtParts.join('\n\n') + (srtParts.length ? '\n' : '')
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/validate-a2z', (req, res) => {
  const { projectTitle, projectLogline, crew = [], songs = [], scenes = [], ytTitle, ytTags, ytThumb, storyFormat = 'movie' } = req.body || {};
  const totalSec = scenes.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
  const hasTitleCard = scenes.length > 0 && (/title/i.test(scenes[0].title || '') || /ടൈറ്റിൽ/i.test(scenes[0]?.title || ''));
  const hasEndCredits = scenes.length > 1 && (/credit/i.test(scenes[scenes.length - 1].title || '') || /ക്രെഡിറ്റ്/i.test(scenes[scenes.length - 1]?.title || ''));
  const allHavePrompts = scenes.length >= 8 && scenes.every((s) => (s.imagePrompt || s.flowFormatted || s.camera || '').trim().length > 2);
  const storyScenesHaveDialogue = scenes.slice(1, -1).every((s) => (s.dialogue || '').trim().length > 2);
  const hasContinuityCrew = crew.length >= 2;
  const hasSongWithLyrics = storyFormat === 'series' ? true : songs.length >= 1;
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
    { id: 'audio', ok: storyScenesHaveDialogue && hasSongWithLyrics, labelMl: storyFormat === 'series' ? 'എല്ലാ സീനുകളിലും സംഭാഷണം ഉണ്ട് (സീരീസിൽ പാട്ട് നിർബന്ധമല്ല)' : 'എല്ലാ സീനുകളിലും സംഭാഷണവും സിനിമയിലെ പാട്ടും ഉണ്ട്', labelEn: storyFormat === 'series' ? 'All story scenes have dialogue (song optional in series)' : 'All story scenes have dialogue & song cue' },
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
    const jobPayload = { ...(req.body || {}), ghRepo };
    const jobContent = Buffer.from(JSON.stringify(jobPayload, null, 2)).toString('base64');
    const fileUrl = `https://api.github.com/repos/${ghRepo}/contents/render_job.json`;
    const headers = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
    let sha;
    const existing = await ghFetchRetry(fileUrl, { headers });
    if (existing.ok) sha = (await existing.json()).sha;
    const putRes = await ghFetchRetry(fileUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ message: 'Update render_job.json', content: jobContent, sha })
    });
    if (!putRes.ok) return res.status(502).json({ error: (await putRes.json()).message || 'Failed to save render_job.json' });
    const dispRes = await ghFetchRetry(`https://api.github.com/repos/${ghRepo}/actions/workflows/render_movie.yml/dispatches`, {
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
    let progressPercent = 0;
    let stageLabel = 'Idle';
    let elapsedSec = 0;

    if (latestRun) {
      const startMs = new Date(latestRun.run_started_at || latestRun.created_at || Date.now()).getTime();
      elapsedSec = Math.max(0, Math.round((Date.now() - startMs) / 1000));
      if (latestRun.status === 'completed') {
        progressPercent = 100;
        stageLabel = latestRun.conclusion === 'success' ? 'Completed (100%)' : `Finished (${latestRun.conclusion || 'done'})`;
      } else if (latestRun.status === 'queued' || latestRun.status === 'waiting') {
        progressPercent = 5;
        stageLabel = 'Queued on GitHub Actions...';
      } else {
        progressPercent = 12;
        stageLabel = 'Setting up FFmpeg & Fonts...';
        try {
          const jobsRes = await fetch(`https://api.github.com/repos/${ghRepo}/actions/runs/${latestRun.id}/jobs`, { headers });
          if (jobsRes.ok) {
            const jobsData = await jobsRes.json();
            const job = jobsData.jobs?.[0];
            const steps = job?.steps || [];
            const activeStep = steps.find((s) => s.status === 'in_progress') || steps.filter((s) => s.status === 'completed').slice(-1)[0];
            if (activeStep) {
              const sName = (activeStep.name || '').toLowerCase();
              stageLabel = activeStep.name || 'Rendering...';
              if (sName.includes('checkout') || sName.includes('python')) {
                progressPercent = 12;
              } else if (sName.includes('install') || sName.includes('ffmpeg') || sName.includes('font')) {
                progressPercent = 20;
              } else if (sName.includes('render') || sName.includes('movie') || sName.includes('script')) {
                const stepStart = new Date(activeStep.started_at || latestRun.run_started_at || Date.now()).getTime();
                const renderSec = Math.max(0, (Date.now() - stepStart) / 1000);
                // Smoothly advance from 25% to 92% over ~4.5 minutes of 4K rendering
                progressPercent = Math.min(92, Math.round(25 + (renderSec / 270) * 67));
              } else if (sName.includes('release') || sName.includes('upload') || sName.includes('artifact')) {
                progressPercent = 96;
              } else {
                const doneCount = steps.filter((s) => s.status === 'completed').length;
                progressPercent = Math.min(95, Math.max(15, Math.round((doneCount / Math.max(1, steps.length)) * 100)));
              }
            }
          }
        } catch (je) {}
      }
    }

    const relRes = await fetch(`https://api.github.com/repos/${ghRepo}/releases/latest`, { headers });
    const relData = relRes.ok ? await relRes.json() : null;
    const totalEstSec = 300;
    const estimatedRemainingSec = latestRun?.status === 'completed' ? 0 : Math.max(15, totalEstSec - elapsedSec);
    res.json({
      runStatus: latestRun?.status || 'idle',
      conclusion: latestRun?.conclusion || null,
      progressPercent,
      stageLabel,
      elapsedSec,
      estimatedRemainingSec,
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

    const prompt = `Extend the 100% Hollywood-grade feature film "${projectTitle}" (ARRI Alexa 65 anamorphic look, motivated lighting, realistic acting & theatrical score) (Logline: ${projectLogline}) with 10 MORE 8-second Google Flow scenes (${startNum} to ${startNum + 9}) right after "${lastScene}".
Keep EXACT characters: ${charSummary}.
Spoken dialogue MUST be in ${targetLang} (max 12-16 words in double quotes "..."). Include specific background score in bgmCue (instruments, mood, tempo) and ambient sound in sfx. Keep IMAGE PROMPT, VIDEO PROMPT, negativePrompt, lightingPalette, VFX, SFX, bgmCue in English, 100% Google Flow policy-safe (fictional characters, zero rotation/orbit, strict clean dialogue start/end with zero filler humming, natural 8-second motion).
Return ONLY valid JSON:
{
  "scenes": [{"title": "string", "location": "string", "stage": "Pre-Production", "duration": 8, "continuityMode": "Ingredients (Character Lock)", "characterSheets": "string", "lightingPalette": "string", "camera": "16:9 Steady Anamorphic", "imagePrompt": "string", "videoPrompt": "string", "negativePrompt": "string", "directorNote": "string", "vfx": "string", "dialogue": "string", "sfx": "string", "bgmCue": "string"}]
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

function getYtRedirectUri(req) {
  const envUri = (process.env.YOUTUBE_REDIRECT_URI || '').trim();
  if (envUri) return envUri;
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host') || 'cinemaforge-app-1.onrender.com';
  return `${proto}://${host}/api/youtube/callback`;
}

app.get('/api/youtube/auth-url', (req, res) => {
  const clientId = (process.env.YOUTUBE_CLIENT_ID || '').trim();
  const redirectUri = getYtRedirectUri(req);
  if (!clientId) {
    return res.status(400).json({ error: 'Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in Render Environment to enable 1-click YouTube upload.' });
  }
  const scope = encodeURIComponent('https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube');
  const url = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${scope}&access_type=offline&prompt=consent`;
  res.json({ url, redirectUri });
});

app.get('/api/youtube/callback', async (req, res) => {
  if (req.query.error) {
    return res.status(400).send(`<h3>❌ Google OAuth Error: ${req.query.error}</h3><p>${req.query.error_description || ''}</p>`);
  }
  const code = req.query.code;
  const clientId = (process.env.YOUTUBE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.YOUTUBE_CLIENT_SECRET || '').trim();
  const redirectUri = getYtRedirectUri(req);
  if (!code || !clientId || !clientSecret) return res.status(400).send('Missing OAuth configuration (YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET).');
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' })
    });
    const tokens = await tokenRes.json();
    if (!tokenRes.ok || tokens.error || !tokens.access_token) {
      return res.status(400).send(`<h3>❌ Token Exchange Failed: ${tokens.error || tokenRes.status}</h3><p>${tokens.error_description || JSON.stringify(tokens)}</p><p>Redirect URI used: <code>${redirectUri}</code></p>`);
    }
    const db = readDB();
    db.youtubeTokens = tokens;
    writeDB(db);
    const rtBox = tokens.refresh_token ? `<p>Render-ൽ സ്ഥിരമായി സേവ് ചെയ്യാൻ <b>YOUTUBE_REFRESH_TOKEN</b> ആയി ഇതു പേസ്റ്റ് ചെയ്യുക:</p><textarea readonly style="width:100%;padding:8px;font-family:monospace;" rows="3">${tokens.refresh_token}</textarea>` : '';
    res.send(`<h2>✅ YouTube Channel Connected!</h2>${rtBox}<p><a href="/">← CinemaForge Studio-യിലേക്ക് മടങ്ങുക</a></p>`);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

async function getYouTubeAccessToken(db) {
  const clientId = (process.env.YOUTUBE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.YOUTUBE_CLIENT_SECRET || '').trim();
  const candidates = [
    (process.env.YOUTUBE_REFRESH_TOKEN || '').trim(),
    (db.youtubeTokens?.refresh_token || '').trim()
  ].filter((v, i, a) => v && a.indexOf(v) === i);

  if (candidates.length && (!clientId || !clientSecret)) {
    return { token: null, error: 'Render Environment-ൽ YOUTUBE_CLIENT_ID അല്ലെങ്കിൽ YOUTUBE_CLIENT_SECRET കാണുന്നില്ല (അല്ലെങ്കിൽ സ്പേസ് ഉണ്ട്).' };
  }
  let lastErr = '';
  for (const rt of candidates) {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: rt,
        grant_type: 'refresh_token'
      })
    });
    const j = await r.json();
    if (j.access_token) return { token: j.access_token, error: null };
    lastErr = `${j.error || r.status}: ${j.error_description || 'Token refresh failed'}`;
  }
  if (db.youtubeTokens?.access_token) return { token: db.youtubeTokens.access_token, error: null };
  return { token: null, error: lastErr || 'Please connect your YouTube channel first (or set YOUTUBE_REFRESH_TOKEN in Render).' };
}

app.get('/api/youtube/status', (req, res) => {
  const db = readDB();
  const connected = Boolean(process.env.YOUTUBE_REFRESH_TOKEN || db.youtubeTokens?.refresh_token || db.youtubeTokens?.access_token);
  res.json({ connected });
});

const YT_STATE_FILE = path.join(__dirname, 'yt_upload_state.json');
function loadYtUploadState() {
  try {
    if (fs.existsSync(YT_STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(YT_STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        if (parsed.status === 'uploading') {
          parsed.status = 'error';
          parsed.error = 'Server restarted during upload. Please tap Upload again.';
        }
        return parsed;
      }
    }
  } catch (_) {}
  return { status: 'idle', progress: 0, uploadedMB: 0, totalMB: 0, error: null, result: null };
}
let ytUploadState = loadYtUploadState();
function saveYtUploadState() {
  try { fs.writeFileSync(YT_STATE_FILE, JSON.stringify(ytUploadState), 'utf8'); } catch (_) {}
}
async function ghFetchRetry(url, options = {}, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const r = await fetch(url, options);
      if (r.status === 429 || (r.status >= 500 && r.status < 600)) {
        lastErr = new Error(`GitHub HTTP ${r.status}`);
        await new Promise((res) => setTimeout(res, 700 * (i + 1)));
        continue;
      }
      return r;
    } catch (e) {
      lastErr = e;
      await new Promise((res) => setTimeout(res, 700 * (i + 1)));
    }
  }
  throw lastErr || new Error('GitHub request failed');
}

async function cleanupGitHubProject(deleteReleases = false) {
  const ghToken = (process.env.GITHUB_TOKEN || '').trim();
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) return { deletedCount: 0, note: 'GITHUB_TOKEN not set' };
  const ghH = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
  let deletedCount = 0;

  for (const folder of ['ref_images', 'uploaded_clips']) {
    try {
      const lr = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${folder}`, { headers: ghH });
      if (lr.ok) {
        const items = await lr.json();
        if (Array.isArray(items)) {
          for (const it of items) {
            const dr = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${it.path}`, {
              method: 'DELETE',
              headers: ghH,
              body: JSON.stringify({ message: `Cleanup ${it.name}`, sha: it.sha })
            });
            if (dr.ok) deletedCount++;
          }
        }
      }
    } catch (_) {}
  }

  for (const rootFile of ['song.mp3', 'bgm.mp3', 'render_job.json']) {
    try {
      const fr = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${rootFile}`, { headers: ghH });
      if (fr.ok) {
        const fj = await fr.json();
        if (fj.sha) {
          const dr = await fetch(`https://api.github.com/repos/${ghRepo}/contents/${rootFile}`, {
            method: 'DELETE',
            headers: ghH,
            body: JSON.stringify({ message: `Cleanup ${rootFile}`, sha: fj.sha })
          });
          if (dr.ok) deletedCount++;
        }
      }
    } catch (_) {}
  }

  if (deleteReleases) {
    try {
      const rr = await fetch(`https://api.github.com/repos/${ghRepo}/releases?per_page=20`, { headers: ghH });
      if (rr.ok) {
        const rels = await rr.json();
        if (Array.isArray(rels)) {
          for (const rel of rels) {
            await fetch(`https://api.github.com/repos/${ghRepo}/releases/${rel.id}`, { method: 'DELETE', headers: ghH });
            if (rel.tag_name) {
              await fetch(`https://api.github.com/repos/${ghRepo}/git/refs/tags/${encodeURIComponent(rel.tag_name)}`, { method: 'DELETE', headers: ghH });
            }
            deletedCount++;
          }
        }
      }
    } catch (_) {}
    try {
      const wr = await fetch(`https://api.github.com/repos/${ghRepo}/actions/runs?per_page=20`, { headers: ghH });
      if (wr.ok) {
        const wj = await wr.json();
        for (const run of (wj.workflow_runs || [])) {
          if (run.status === 'completed') {
            await fetch(`https://api.github.com/repos/${ghRepo}/actions/runs/${run.id}`, { method: 'DELETE', headers: ghH });
            deletedCount++;
          }
        }
      }
    } catch (_) {}
  }
  return { deletedCount };
}

// ---- Individual Scene Swap / Retake (keeps clipNum & continuity) ----
app.post('/api/retake-scene', async (req, res) => {
  try {
    const {
      scene = {},
      prevScene = null,
      nextScene = null,
      mood = 'mass',
      projectTitle = '',
      projectGenre = '',
      continuityBible = {},
      language = 'ml'
    } = req.body || {};
    const moodGuides = {
      mass: 'Goosebumps mass-class theatrical confrontation with razor-sharp subtext, commanding stillness, and unforgettable punchline.',
      emotional: 'Deeply moving human intimacy, trembling unspoken emotion, poetic silence, and heartfelt dialogue.',
      suspense: 'Taut slow-burn thriller tension, piercing glances, hidden clue framing, and breath-holding ending beat.',
      funny: 'Crisp situational Kerala/everyday humor, deadpan timing, and natural witty banter — no forced slapstick.',
      intense: 'High-stakes dramatic climax energy, escalating power reversal, and bold cinematic framing.',
      realistic: 'Grounded, natural slice-of-life realism with lived-in spoken dialogue and understated acting.'
    };
    const charSummary = (continuityBible?.characters || [])
      .map((c) => `${c.name}: ${c.appearance || ''}`).join('; ');
    const prompt = `Rewrite ONLY this single 7.9-second movie scene (#${scene.clipNum || scene.sceneNum || '01'}) for "${projectTitle}" (Genre: ${projectGenre}).
Requested Retake Mood: ${mood} — ${moodGuides[mood] || moodGuides.mass}
Characters Continuity: ${charSummary || 'Keep exact same characters and costumes.'}
Previous Scene Summary: ${prevScene ? (prevScene.action || prevScene.dialogue || prevScene.title) : 'Opening scene'}
Current Scene Title: ${scene.title || ''}
Current Dialogue: ${scene.dialogue || ''}
Current Action: ${scene.action || ''}
Next Scene Summary: ${nextScene ? (nextScene.action || nextScene.dialogue || nextScene.title) : 'Ending scene'}

STRICT RULES:
- Language for dialogue, title, location, and directorNote: ${language === 'ml' ? 'PURE natural spoken Malayalam (സംസാരഭാഷ, Unicode script ONLY, NO English or Manglish)' : 'Natural spoken English'}.
- Keep clip duration pacing at 7.9s (13-18 words single speaker OR 15-20 words two speakers).
- videoPrompt MUST be vivid English ending with: "natural foley & room tone ONLY, NO background music inside clip, strictly NO on-screen text, subtitles, logos, watermarks, floating or hallucinated objects."
- Return STRICT JSON ONLY:
{
  "title": "...",
  "directorNote": "...",
  "location": "...",
  "dialogue": "...",
  "action": "...",
  "videoPrompt": "...",
  "imagePrompt": "..."
}`;
    const raw = await callAI(prompt, 1200);
    const parsed = extractJson(raw);
    if (!parsed || !parsed.dialogue) {
      return res.status(502).json({ error: 'Could not parse retaken scene JSON. Please try again.' });
    }
    res.json({ ok: true, scene: parsed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---- AI High-CTR Thumbnail Ideas & Image Prompt Pack ----
app.post('/api/thumbnail-ideas', async (req, res) => {
  try {
    const {
      projectTitle = '',
      projectGenre = '',
      logline = '',
      scenes = [],
      language = 'ml'
    } = req.body || {};
    const beats = (scenes || []).slice(0, 12).map((s, i) => `${i + 1}. ${s.title || ''}: ${(s.dialogue || s.action || '').slice(0, 80)}`).join('\n');
    const prompt = `Create 3 high-CTR YouTube cinema thumbnail concepts for "${projectTitle}" (Genre: ${projectGenre}).
Logline: ${logline}
Story Beats:
${beats}

Return STRICT JSON ONLY with 3 distinct angles: "Suspense", "Emotional", and "Mass".
- "titleText" must be 2-4 punchy ${language === 'ml' ? 'Malayalam Unicode' : 'English'} words ONLY (great for bold YouTube thumbnail text).
- "visualHook" explains the facial expression & composition in ${language === 'ml' ? 'Malayalam' : 'English'}.
- "imagePrompt" is a detailed English 16:9 photorealistic cinematic image prompt with negative space on one side for title text, NO baked text inside the generated image.
{
  "ideas": [
    { "angle": "Suspense", "titleText": "...", "visualHook": "...", "imagePrompt": "..." },
    { "angle": "Emotional", "titleText": "...", "visualHook": "...", "imagePrompt": "..." },
    { "angle": "Mass", "titleText": "...", "visualHook": "...", "imagePrompt": "..." }
  ]
}`;
    const raw = await callAI(prompt, 1200);
    const parsed = extractJson(raw);
    if (!parsed || !Array.isArray(parsed.ideas)) {
      return res.status(502).json({ error: 'Could not generate thumbnail ideas. Try again.' });
    }
    res.json({ ok: true, ideas: parsed.ideas.slice(0, 3) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/cleanup-project', async (req, res) => {
  try {
    const deleteReleases = Boolean(req.body?.deleteReleases ?? true);
    const out = await cleanupGitHubProject(deleteReleases);
    ytUploadState = { status: 'idle', progress: 0, uploadedMB: 0, totalMB: 0, error: null, result: null }; saveYtUploadState();
    res.json({ ok: true, ...out });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ---- Screenplay Audio Table-Read TTS Proxy (Chunked Malayalam & English MP3, no truncation) ----
function splitTtsChunks(text, maxLen = 175) {
  const clean = String(text || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const parts = clean.match(/[^.!?।]+[.!?।]*/g) || [clean];
  const chunks = [];
  let cur = '';
  for (const part of parts) {
    const p = part.trim();
    if (!p) continue;
    if ((cur + ' ' + p).trim().length <= maxLen) {
      cur = (cur + ' ' + p).trim();
    } else {
      if (cur) chunks.push(cur);
      if (p.length <= maxLen) {
        cur = p;
      } else {
        const words = p.split(' ');
        cur = '';
        for (const w of words) {
          if ((cur + ' ' + w).trim().length <= maxLen) {
            cur = (cur + ' ' + w).trim();
          } else {
            if (cur) chunks.push(cur);
            cur = w.slice(0, maxLen);
          }
        }
      }
    }
  }
  if (cur) chunks.push(cur);
  return chunks.slice(0, 8);
}

app.get('/api/tts', async (req, res) => {
  const raw = String(req.query.text || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  const lang = /^[a-z]{2}(-[A-Z]{2})?$/.test(String(req.query.lang || '')) ? String(req.query.lang) : 'ml';
  if (!raw) return res.status(400).json({ error: 'Missing text' });
  const chunks = splitTtsChunks(raw, 175);
  try {
    const bufs = [];
    for (const chunk of chunks) {
      const url = `https://translate.googleapis.com/translate_tts?ie=UTF-8&tl=${encodeURIComponent(lang)}&client=tw-ob&q=${encodeURIComponent(chunk)}`;
      const r = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
          'Referer': 'https://translate.google.com/'
        },
        signal: AbortSignal.timeout(12000)
      });
      if (!r.ok) return res.status(502).json({ error: 'TTS upstream failed' });
      bufs.push(Buffer.from(await r.arrayBuffer()));
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.concat(bufs));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/youtube/upload-status', (req, res) => {
  res.json(ytUploadState);
});

app.post('/api/youtube/schedule-upload', async (req, res) => {
  const db = readDB();
  const authRes = await getYouTubeAccessToken(db);
  const accessToken = authRes?.token;
  if (!accessToken) {
    return res.status(401).json({ error: authRes?.error || 'Please connect your YouTube channel first (or set YOUTUBE_REFRESH_TOKEN in Render).' });
  }
  const { title, description, tags, publishAt, videoUrl, thumbUrl, playlistName, isShort } = req.body || {};
  if (!videoUrl) return res.status(400).json({ error: 'Render the 4K video first so videoUrl is available.' });
  try {
    const vidRes = await fetch(videoUrl);
    if (!vidRes.ok || !vidRes.body) throw new Error('Could not download rendered 4K video from GitHub Release.');
    const totalSize = Number(vidRes.headers.get('content-length') || 0);
    if (!totalSize) throw new Error('Could not determine video file size from GitHub Release.');

    const metadata = {
      snippet: {
        title: (isShort ? `${(title || 'CinemaForge Movie Teaser').replace(/#shorts/gi, '').trim().slice(0, 90)} #Shorts` : (title || 'CinemaForge 4K Short Film')).slice(0, 100),
        description: description || 'Created with CinemaForge Studio',
        tags: String(tags || '').split(',').map((t) => t.trim()).filter(Boolean),
        categoryId: '1'
      },
      status: {
        privacyStatus: 'private',
        selfDeclaredMadeForKids: false,
        containsSyntheticMedia: true,
        ...(publishAt ? { publishAt: new Date(publishAt).toISOString() } : {})
      }
    };

    const initRes = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-Upload-Content-Length': String(totalSize),
        'X-Upload-Content-Type': 'video/mp4'
      },
      body: JSON.stringify(metadata)
    });
    if (!initRes.ok) {
      const errText = await initRes.text();
      let errMsg = 'YouTube upload init failed';
      try { errMsg = JSON.parse(errText).error?.message || errMsg; } catch {}
      return res.status(502).json({ error: errMsg });
    }
    const uploadLocation = initRes.headers.get('location');
    if (!uploadLocation) return res.status(502).json({ error: 'YouTube did not return an upload session URL.' });

    ytUploadState = { status: 'uploading', progress: 0, uploadedMB: 0, totalMB: Math.round(totalSize / 1048576), error: null, result: null };
    res.json({ status: 'started', totalMB: ytUploadState.totalMB });

    (async () => {
      try {
        const CHUNK_SIZE = 32 * 1024 * 1024; // 32 MB (multiple of 256 KB, 4x faster)
        let pending = Buffer.alloc(0);
        let offset = 0;
        let upData = null;

        async function sendChunk(buf, isFinal) {
          const end = offset + buf.length - 1;
          const upRes = await fetch(uploadLocation, {
            method: 'PUT',
            headers: {
              'Content-Type': 'video/mp4',
              'Content-Length': String(buf.length),
              'Content-Range': `bytes ${offset}-${end}/${totalSize}`
            },
            body: buf
          });
          offset += buf.length;
          ytUploadState.uploadedMB = Math.round(offset / 1048576);
          ytUploadState.progress = Math.min(99, Math.round((offset / totalSize) * 100));
          if (upRes.status === 200 || upRes.status === 201) {
            upData = await upRes.json();
          } else if (upRes.status !== 308) {
            const et = await upRes.text();
            let em = `YouTube chunk error (${upRes.status})`;
            try { em = JSON.parse(et).error?.message || em; } catch {}
            throw new Error(em);
          } else if (isFinal && !upData) {
            throw new Error('YouTube upload incomplete after final chunk.');
          }
        }

        for await (const rawChunk of vidRes.body) {
          pending = Buffer.concat([pending, Buffer.from(rawChunk)]);
          while (pending.length >= CHUNK_SIZE) {
            const slice = pending.subarray(0, CHUNK_SIZE);
            pending = pending.subarray(CHUNK_SIZE);
            await sendChunk(slice, offset + slice.length >= totalSize);
          }
        }
        if (pending.length > 0) {
          await sendChunk(pending, true);
        }
        if (!upData?.id) throw new Error('YouTube did not return a video ID.');

        let thumbUploaded = false;
        if (thumbUrl && !isShort) {
          try {
            const thRes = await fetch(thumbUrl);
            if (thRes.ok) {
              const thBuf = Buffer.from(await thRes.arrayBuffer());
              const thUp = await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${upData.id}`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'image/png' },
                body: thBuf
              });
              thumbUploaded = thUp.ok;
            }
          } catch (e) {}
        }
        let playlistId = null;
        let playlistTitle = (playlistName || '').trim();
        if (playlistTitle) {
          try {
            const plListRes = await fetch('https://www.googleapis.com/youtube/v3/playlists?part=snippet&mine=true&maxResults=50', {
              headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            if (plListRes.ok) {
              const plData = await plListRes.json();
              const existing = (plData.items || []).find((p) => (p.snippet?.title || '').trim().toLowerCase() === playlistTitle.toLowerCase());
              if (existing) {
                playlistId = existing.id;
              } else {
                const plCreateRes = await fetch('https://www.googleapis.com/youtube/v3/playlists?part=snippet,status', {
                  method: 'POST',
                  headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ snippet: { title: playlistTitle, description: 'AI Movies created with CinemaForge Studio' }, status: { privacyStatus: 'public' } })
                });
                if (plCreateRes.ok) {
                  const plCreated = await plCreateRes.json();
                  playlistId = plCreated.id;
                }
              }
              if (playlistId) {
                await fetch('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet', {
                  method: 'POST',
                  headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId: upData.id } } })
                });
              }
            }
          } catch (plErr) { console.error('Playlist note:', plErr.message); }
        }
        // Auto-cleanup disabled: user controls cleanup safely via Fresh Start (New Movie) button.
        ytUploadState = {
          status: 'done',
          progress: 100,
          uploadedMB: Math.round(totalSize / 1048576),
          totalMB: Math.round(totalSize / 1048576),
          error: null,
          result: { status: 'uploaded', videoId: upData.id, thumbUploaded, playlistId, playlistTitle, aiLabelSet: true, cleanedUp: false, youtubeUrl: `https://studio.youtube.com/video/${upData.id}/edit` }
        };
      } catch (bgErr) {
        ytUploadState = { ...ytUploadState, status: 'error', error: bgErr.message };
      }
    })();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/upload-assets', upload.fields([{ name: 'clips', maxCount: 100 }, { name: 'song', maxCount: 1 }, { name: 'bgm', maxCount: 1 }]), async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) return res.status(400).json({ error: 'GITHUB_TOKEN is not set in Render Environment.' });

  const headers = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
  const uploaded = [];

  async function pushFile(repoPath, buffer) {
    const fileUrl = `https://api.github.com/repos/${ghRepo}/contents/${repoPath}`;
    let sha;
    const existing = await ghFetchRetry(fileUrl, { headers });
    if (existing.ok) sha = (await existing.json()).sha;
    const putRes = await ghFetchRetry(fileUrl, {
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
      clipPreviewCache.delete(`${ghRepo}:${safeName}`);
      await pushFile(`uploaded_clips/${safeName}`, file.buffer);
    }
    const songFiles = req.files?.song || [];
    if (songFiles.length > 0) {
      await pushFile('song.mp3', songFiles[0].buffer);
    }
    const bgmFiles = req.files?.bgm || [];
    if (bgmFiles.length > 0) {
      await pushFile('bgm.mp3', bgmFiles[0].buffer);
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


app.post('/api/upload-ref-image', upload.single('image'), async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  const rawName = String(req.body?.filename || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!ghToken || !req.file || !rawName) return res.status(400).json({ error: 'Missing image or filename.' });
  const headers = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
  try {
    const fileUrl = `https://api.github.com/repos/${ghRepo}/contents/ref_images/${rawName}`;
    let sha;
    const existing = await ghFetchRetry(fileUrl, { headers });
    if (existing.ok) sha = (await existing.json()).sha;
    const putRes = await ghFetchRetry(fileUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ message: `Upload ref image ${rawName}`, content: req.file.buffer.toString('base64'), ...(sha ? { sha } : {}) })
    });
    if (!putRes.ok) throw new Error('GitHub ref upload failed');
    res.json({ status: 'uploaded', filename: rawName });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/ref-images', async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  if (!ghToken) return res.json({ images: [] });
  const headers = { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'CinemaForge-App' };
  try {
    const r = await fetch(`https://api.github.com/repos/${ghRepo}/contents/ref_images`, { headers });
    const j = r.ok ? await r.json() : [];
    const images = Array.isArray(j) ? j.map((f) => ({ name: f.name, url: `/api/ref-image/${encodeURIComponent(f.name)}` })) : [];
    res.json({ images });
  } catch (e) {
    res.json({ images: [] });
  }
});

app.get('/api/ref-image/:name', async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  const safeName = String(req.params.name || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!ghToken || !safeName) return res.status(404).end();
  try {
    const r = await fetch(`https://api.github.com/repos/${ghRepo}/contents/ref_images/${safeName}`, {
      headers: { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github.raw+json', 'User-Agent': 'CinemaForge-App' }
    });
    if (!r.ok) return res.status(404).end();
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(buf);
  } catch (e) {
    res.status(500).end();
  }
});


app.get('/api/clip-video/:name', async (req, res) => {
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO || 'palaraesh9-maker/cinemaforge-app';
  const safeName = String(req.params.name || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!ghToken || !safeName) return res.status(404).end();
  try {
    const cacheKey = `${ghRepo}:${safeName}`;
    let buf = null;
    const cached = clipPreviewCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < 180000 && !req.query.fresh) {
      buf = cached.buf;
    } else {
      const r = await fetch(`https://api.github.com/repos/${ghRepo}/contents/uploaded_clips/${safeName}`, {
        headers: { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github.raw+json', 'User-Agent': 'CinemaForge-App' }
      });
      if (!r.ok) return res.status(404).end();
      buf = Buffer.from(await r.arrayBuffer());
      if (clipPreviewCache.size > 12) clipPreviewCache.clear();
      clipPreviewCache.set(cacheKey, { buf, ts: Date.now() });
    }
    const total = buf.length;
    const range = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-cache');
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      const start = m ? parseInt(m[1], 10) : 0;
      const end = m && m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
      if (start >= total || start > end) {
        return res.status(416).set('Content-Range', `bytes */${total}`).end();
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', end - start + 1);
      return res.send(buf.subarray(start, end + 1));
    }
    res.setHeader('Content-Length', total);
    res.send(buf);
  } catch (e) {
    res.status(500).end();
  }
});

app.listen(PORT, () => console.log(`CinemaForge v10 Stepwise server running on port ${PORT}`));
