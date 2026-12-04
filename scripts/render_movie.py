import asyncio
import json
import os
import subprocess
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
voice = 'ml-IN-MidhunNeural' if lang == 'ml' else 'en-US-ChristopherNeural'
project_title = job.get('projectTitle', 'CinemaForge Movie')
scenes = job.get('scenes', [])
yt = job.get('youtube', {})

FONT_PATHS = [
    '/usr/share/fonts/truetype/noto/NotoSansMalayalam-Bold.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
]

def get_font(size):
    for p in FONT_PATHS:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()

def make_title_card(filename, heading, subheading=''):
    img = Image.new('RGB', (1280, 720), (8, 12, 24))
    draw = ImageDraw.Draw(img)
    # 2.39:1 Cinemascope letterbox bars
    draw.rectangle([(0, 0), (1280, 92)], fill=(0, 0, 0))
    draw.rectangle([(0, 628), (1280, 720)], fill=(0, 0, 0))
    f_big = get_font(48)
    f_small = get_font(26)
    draw.text((640, 320), heading[:60], fill=(251, 191, 36), font=f_big, anchor='mm')
    if subheading:
        draw.text((640, 395), subheading[:80], fill=(226, 232, 240), font=f_small, anchor='mm')
    img.save(filename)

def fetch_scene_image(prompt, filename, seed, fallback_title):
    encoded = urllib.parse.quote(f"{prompt}, 2.39:1 anamorphic cinema film still, dramatic lighting, 4k")
    url = f"https://image.pollinations.ai/prompt/{encoded}?width=1280&height=720&nologo=true&seed={seed}"
    try:
        r = requests.get(url, timeout=45)
        if r.status_code == 200 and len(r.content) > 5000:
            with open(filename, 'wb') as f:
                f.write(r.content)
            return
    except Exception as e:
        print('Image fetch fallback:', e)
    make_title_card(filename, fallback_title, prompt[:60])

async def make_tts(text, out_mp3):
    clean = (text or '').strip()
    if not clean:
        clean = ' '
    communicate = edge_tts.Communicate(clean, voice)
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
    target_dur = float(sc.get('duration') or 15)

    frame_path = f"output/frames/frame_{idx:02d}.png"
    audio_path = f"output/audio/audio_{idx:02d}.mp3"
    clip_path = f"output/clips/clip_{idx:02d}.mp4"

    is_bookend = idx == 0 or idx == len(scenes) - 1 or 'title' in title.lower() or 'credit' in title.lower()
    if is_bookend:
        sub = job.get('projectGenre', '') if idx == 0 else 'Thanks for watching — CinemaForge Studio'
        make_title_card(frame_path, project_title if idx == 0 else title, sub)
        dur = min(15.0, target_dur)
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
            dur = max(target_dur, audio_dur + 1.5)
            # Cap single clip at 45s for fast free rendering
            dur = min(45.0, dur)
            subprocess.run([
                'ffmpeg', '-y', '-loop', '1', '-i', frame_path, '-i', audio_path,
                '-t', str(dur),
                '-vf', "scale=1280:720,zoompan=z='min(zoom+0.0008,1.12)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1280x720,drawbox=x=0:y=0:w=1280:h=92:color=black@1:t=fill,drawbox=x=0:y=628:w=1280:h=92:color=black@1:t=fill",
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
                '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-af', 'apad', '-shortest', clip_path
            ], check=True)
        else:
            dur = min(25.0, target_dur)
            subprocess.run([
                'ffmpeg', '-y', '-loop', '1', '-i', frame_path,
                '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
                '-t', str(dur),
                '-vf', "scale=1280:720,zoompan=z='min(zoom+0.0008,1.12)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1280x720,drawbox=x=0:y=0:w=1280:h=92:color=black@1:t=fill,drawbox=x=0:y=628:w=1280:h=92:color=black@1:t=fill",
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
                '-c:a', 'aac', '-shortest', clip_path
            ], check=True)

    clip_files.append(clip_path)

# Concatenate all clips into Full_Movie_Final.mp4
with open('output/concat.txt', 'w') as f:
    for c in clip_files:
        f.write(f"file '{os.path.abspath(c)}'\n")

subprocess.run([
    'ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', 'output/concat.txt',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', 'output/Full_Movie_Final.mp4'
], check=True)

# Zip individual clips
with zipfile.ZipFile('output/clips.zip', 'w', zipfile.ZIP_DEFLATED) as zf:
    for c in clip_files:
        zf.write(c, os.path.basename(c))

# Generate High-CTR Thumbnail.png
thumb_prompt = yt.get('thumbnailConcept') or f"Dramatic movie poster for {project_title}"
fetch_scene_image(thumb_prompt, 'output/Thumbnail.png', 9999, project_title)
print('Render complete: output/Full_Movie_Final.mp4')
