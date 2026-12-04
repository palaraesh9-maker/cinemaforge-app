import asyncio
import glob
import json
import os
import re
import subprocess
import time
import urllib.parse
import zipfile
import requests
import edge_tts
from PIL import Image, ImageDraw, ImageFont

os.makedirs('output/clips', exist_ok=True)
os.makedirs('output/frames', exist_ok=True)
os.makedirs('output/audio', exist_ok=True)

with open('render_job.json', 'r', encoding='utf-8') as f:
    job = json.load(f)

lang = job.get('language', 'ml')
project_title = job.get('projectTitle', 'CinemaForge Movie')
scenes = job.get('scenes', [])
yt = job.get('youtube', {})
HF_TOKEN = os.environ.get('HF_TOKEN', '').strip()

def find_font(prefer_malayalam=True):
    if prefer_malayalam:
        try:
            out = subprocess.check_output(['fc-match', '-f', '%{file}', 'Noto Sans Malayalam']).decode().strip()
            if out and os.path.exists(out):
                return out
        except Exception:
            pass
        for pattern in ['*Malayalam*.ttf', '*Lohit*Malayalam*.ttf', '*NotoSansMalayalam*.ttf']:
            hits = glob.glob('/usr/share/fonts/**/' + pattern, recursive=True)
            if hits:
                return hits[0]
    for pattern in ['*NotoSans-Bold*.ttf', '*DejaVuSans-Bold*.ttf', '*LiberationSans-Bold*.ttf']:
        hits = glob.glob('/usr/share/fonts/**/' + pattern, recursive=True)
        if hits:
            return hits[0]
    return None

def has_malayalam(text):
    return bool(re.search(r'[\u0D00-\u0D7F]', str(text or '')))

def get_font(size, text=''):
    fp = find_font(prefer_malayalam=has_malayalam(text))
    if fp:
        try:
            return ImageFont.truetype(fp, size)
        except Exception:
            pass
    return ImageFont.load_default()

def make_title_card(filename, heading, subheading=''):
    img = Image.new('RGB', (1280, 720), (8, 12, 24))
    draw = ImageDraw.Draw(img)
    draw.rectangle([(0, 0), (1280, 92)], fill=(0, 0, 0))
    draw.rectangle([(0, 628), (1280, 720)], fill=(0, 0, 0))
    f_big = get_font(44, heading)
    f_small = get_font(24, subheading)
    draw.text((640, 320), heading[:55], fill=(251, 191, 36), font=f_big, anchor='mm')
    if subheading:
        draw.text((640, 395), subheading[:75], fill=(226, 232, 240), font=f_small, anchor='mm')
    img.save(filename)

def fetch_scene_image(prompt, filename, seed, fallback_title):
    clean_prompt = f"{prompt}, cinematic film still, dramatic lighting, photorealistic, 4k"
    # 1. Try Hugging Face Inference API if HF_TOKEN is set
    if HF_TOKEN:
        try:
            hf_res = requests.post(
                'https://router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell',
                headers={'Authorization': f'Bearer {HF_TOKEN}'},
                json={'inputs': clean_prompt},
                timeout=60
            )
            if hf_res.status_code == 200 and hf_res.headers.get('content-type', '').startswith('image/'):
                with open(filename, 'wb') as f:
                    f.write(hf_res.content)
                return
        except Exception as e:
            print('HF image fallback:', e)

    # 2. Try Pollinations free image endpoint with retries and browser User-Agent
    encoded = urllib.parse.quote(clean_prompt[:300])
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'}
    for attempt in range(3):
        url = f"https://image.pollinations.ai/prompt/{encoded}?width=1280&height=720&nologo=true&model=flux&seed={seed + attempt}"
        try:
            r = requests.get(url, headers=headers, timeout=45)
            ctype = r.headers.get('content-type', '')
            if r.status_code == 200 and 'image' in ctype and len(r.content) > 8000:
                with open(filename, 'wb') as f:
                    f.write(r.content)
                return
            print(f'Pollinations attempt {attempt+1} status={r.status_code} ctype={ctype}')
        except Exception as e:
            print(f'Pollinations attempt {attempt+1} err:', e)
        time.sleep(2)

    make_title_card(filename, fallback_title, prompt[:60])

async def make_tts(text, out_mp3):
    clean = (text or '').strip()
    if not clean:
        clean = ' '
    # Auto-pick voice matching the actual script of the text so English is never read by Malayalam voice
    tts_voice = 'ml-IN-MidhunNeural' if has_malayalam(clean) else 'en-US-ChristopherNeural'
    communicate = edge_tts.Communicate(clean, tts_voice)
    await communicate.save(out_mp3)

def get_audio_duration(path):
    try:
        out = subprocess.check_output([
            'ffprobe', '-v', 'error', '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1', path
        ]).decode().strip()
        return max(3.0, float(out))
    except Exception:
        return 5.0

clip_files = []

for idx, sc in enumerate(scenes):
    title = sc.get('title', f'Scene {idx+1}')
    dialogue = sc.get('dialogue', '')
    prompt = sc.get('imagePrompt') or f"{title} at {sc.get('location', 'cinema set')}"

    frame_path = f"output/frames/frame_{idx:02d}.png"
    audio_path = f"output/audio/audio_{idx:02d}.mp3"
    clip_path = f"output/clips/clip_{idx:02d}.mp4"

    is_bookend = idx == 0 or idx == len(scenes) - 1 or 'title card' in title.lower() or 'end credit' in title.lower()
    if is_bookend:
        sub = job.get('projectGenre', '') if idx == 0 else 'CinemaForge Studio'
        heading = project_title if idx == 0 else title
        make_title_card(frame_path, heading, sub)
        dur = 5.0
        subprocess.run([
            'ffmpeg', '-y', '-loop', '1', '-i', frame_path,
            '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
            '-t', str(dur),
            '-vf', 'scale=1280:720,drawbox=x=0:y=0:w=1280:h=92:color=black@1:t=fill,drawbox=x=0:y=628:w=1280:h=92:color=black@1:t=fill',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
            '-c:a', 'aac', '-shortest', clip_path
        ], check=True)
    else:
        fetch_scene_image(prompt, frame_path, 1000 + idx, title)
        has_audio = len(dialogue.strip()) > 2
        if has_audio:
            asyncio.run(make_tts(dialogue, audio_path))
            audio_dur = get_audio_duration(audio_path)
            # Keep pacing tight right around actual dialogue length (no long silent gaps)
            dur = min(45.0, max(5.0, audio_dur + 1.2))
            subprocess.run([
                'ffmpeg', '-y', '-loop', '1', '-i', frame_path, '-i', audio_path,
                '-t', str(dur),
                '-vf', "scale=1280:720,zoompan=z='min(zoom+0.0008,1.12)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1280x720,drawbox=x=0:y=0:w=1280:h=92:color=black@1:t=fill,drawbox=x=0:y=628:w=1280:h=92:color=black@1:t=fill",
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
                '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-af', 'apad', '-shortest', clip_path
            ], check=True)
        else:
            dur = 6.0
            subprocess.run([
                'ffmpeg', '-y', '-loop', '1', '-i', frame_path,
                '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
                '-t', str(dur),
                '-vf', "scale=1280:720,zoompan=z='min(zoom+0.0008,1.12)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1280x720,drawbox=x=0:y=0:w=1280:h=92:color=black@1:t=fill,drawbox=x=0:y=628:w=1280:h=92:color=black@1:t=fill",
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
                '-c:a', 'aac', '-shortest', clip_path
            ], check=True)

    clip_files.append(clip_path)

with open('output/concat.txt', 'w') as f:
    for c in clip_files:
        f.write(f"file '{os.path.abspath(c)}'\n")

subprocess.run([
    'ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', 'output/concat.txt',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', 'output/Full_Movie_Final.mp4'
], check=True)

with zipfile.ZipFile('output/clips.zip', 'w', zipfile.ZIP_DEFLATED) as zf:
    for c in clip_files:
        zf.write(c, os.path.basename(c))

thumb_prompt = yt.get('thumbnailConcept') or f"Dramatic movie poster for {project_title}"
fetch_scene_image(thumb_prompt, 'output/Thumbnail.png', 9999, project_title)
print('Render complete: output/Full_Movie_Final.mp4')
