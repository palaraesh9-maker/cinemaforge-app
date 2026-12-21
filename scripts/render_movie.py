import asyncio
import base64
import glob
import io
import json
import os
import re
import subprocess
import time
import urllib.parse
import zipfile
import requests
import edge_tts
from PIL import Image, ImageDraw, ImageFont, ImageOps

os.makedirs('output/clips', exist_ok=True)
os.makedirs('output/reference_images', exist_ok=True)
os.makedirs('output/audio', exist_ok=True)

with open('render_job.json', 'r', encoding='utf-8') as f:
    job = json.load(f)

lang = job.get('language', 'ml')
project_title = job.get('projectTitle', 'CinemaForge Movie')
scenes = job.get('scenes', [])
yt = job.get('youtube', {})
bible = job.get('continuityBible', {})
trim_flash = bool(job.get('trimFlash', False))
burn_captions = bool(job.get('burnCaptions', False))
film_grade = bool(job.get('filmGrade', True))
smooth_flow = bool(job.get('smoothFlow', True))
subtitle_style = str(job.get('subtitleStyle', 'netflix')).strip().lower()
recap_text = str(job.get('recapText', '')).strip()
images_only = bool(job.get('imagesOnly', False))
sheets_only = bool(job.get('sheetsOnly', False))
batch_start = max(1, int(job.get('batchStart', 1)))
batch_end = min(len(scenes), int(job.get('batchEnd', len(scenes) or 52)))
force_regen = bool(job.get('forceRegen', False))
grid_mode = bool(job.get('gridMode', False))

gh_repo = job.get('ghRepo', 'palaraesh9-maker/cinemaforge-app')
char_entries = []
for idx_c, ch in enumerate(bible.get('characters', [])):
    cname = str(ch.get('name', '')).strip()
    sname = str(ch.get('sheetName', '')).strip()
    capp = str(ch.get('appearance', '')).strip()
    coutfit = str(ch.get('outfit', '')).strip()
    aliases = [a.lower() for a in (cname, sname) if a]
    char_entries.append({
        'aliases': aliases,
        'label': sname or cname or f'Character {idx_c+1}',
        'appearance': capp,
        'outfit': coutfit,
        'desc': f"{capp}, {coutfit}".strip(', '),
        'file': f"output/reference_images/00A_Char_{idx_c+1:02d}.png",
        'raw_url': f"https://raw.githubusercontent.com/{gh_repo}/main/ref_images/00A_Char_{idx_c+1:02d}.png",
    })

def find_scene_chars(sc, prompt_text=''):
    haystack = " ".join([
        str(prompt_text or ''),
        str(sc.get('imagePrompt', '') or ''),
        str(sc.get('videoPrompt', '') or ''),
        str(sc.get('dialogue', '') or ''),
        str(sc.get('title', '') or ''),
    ]).lower()
    hits = []
    for ce in char_entries:
        if any(al in haystack for al in ce['aliases']):
            hits.append(ce)
    return hits

OUTFIT_WORDS = ('wearing', 'shirt', 't-shirt', 'kurti', 'kurta', 'saree', 'suit', 'blazer', 'hoodie', 'jacket', 'dress', 'coat', 'uniform')

def apply_continuity_lock(prompt_text, sc=None):
    sc = sc or {}
    hits = find_scene_chars(sc, prompt_text)
    wardrobe = str(sc.get('wardrobe', '') or '').strip()
    low_p = (prompt_text or '').lower()
    has_scene_outfit = bool(wardrobe) or any(w in low_p for w in OUTFIT_WORDS)
    descs = []
    for h in hits:
        parts = [h['appearance']] if h.get('appearance') else []
        if not has_scene_outfit and h.get('outfit'):
            parts.append(h['outfit'])
        if parts:
            descs.append(f"{h['label']} ({', '.join(parts)})")
    extra = f" Scene outfit: {wardrobe}." if wardrobe else ""
    if descs:
        return f"{prompt_text}.{extra} STRICT FACE & APPEARANCE CONTINUITY: {'; '.join(descs)}"
    return f"{prompt_text}.{extra}" if extra else prompt_text
HF_TOKEN = os.environ.get('HF_TOKEN', '').strip()
POLLINATIONS_KEY = os.environ.get('POLLINATIONS_API_KEY', '').strip()
CF_ACCOUNT_ID = os.environ.get('CF_ACCOUNT_ID', '').strip()
CF_API_TOKEN = os.environ.get('CF_API_TOKEN', '').strip()

def has_malayalam(text):
    return bool(re.search(r'[\u0D00-\u0D7F]', str(text or '')))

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

def get_font(size, text=''):
    fp = find_font(prefer_malayalam=has_malayalam(text))
    if fp:
        try:
            return ImageFont.truetype(fp, size)
        except Exception:
            pass
    return ImageFont.load_default()

def pick_title_style(genre_text, title_text):
    g_low = str(genre_text or '').lower()
    is_ml = has_malayalam(title_text)
    t_len = len(str(title_text or '').strip())
    auto_pt = 96 if t_len <= 12 else (78 if t_len <= 24 else (64 if t_len <= 38 else 52))
    if any(k in g_low for k in ['thriller', 'horror', 'crime', 'mystery', 'suspense', 'dark', 'action', 'revenge', 'paranormal', 'spy', 'unsolved']):
        font_name = f"{'Uroob' if is_ml else 'Montserrat'} Bold {auto_pt}"
        return {'hex': '#F87171', 'glow': (220, 38, 38), 'ass': '&H003C2CE5', 'font': font_name, 'sub_hex': '#FDE68A'}
    if any(k in g_low for k in ['sci-fi', 'scifi', 'cyber', 'future', 'tech', 'ai', 'space']):
        font_name = f"{'Noto Sans Malayalam' if is_ml else 'Montserrat'} Bold {auto_pt}"
        return {'hex': '#38BDF8', 'glow': (14, 165, 233), 'ass': '&H00F8D238', 'font': font_name, 'sub_hex': '#E0F2FE'}
    if any(k in g_low for k in ['drama', 'family', 'emotional', 'romance', 'friendship', 'feel-good', 'musical', 'biopic']):
        font_name = f"{'Manjari' if is_ml else 'Georgia'} Bold {auto_pt}"
        return {'hex': '#FDE68A', 'glow': (245, 158, 11), 'ass': '&H008AE6FD', 'font': font_name, 'sub_hex': '#F8FAFC'}
    if any(k in g_low for k in ['historical', 'period', 'court', 'legal', 'adventure', 'expedition', 'hidden', 'unseen', 'fantasy', 'mythological', 'epic']):
        font_name = f"{'Rachana' if is_ml else 'Georgia'} Bold {auto_pt}"
        return {'hex': '#FBBF24', 'glow': (217, 119, 6), 'ass': '&H0024BFFB', 'font': font_name, 'sub_hex': '#E2E8F0'}
    font_name = f"{'Gayathri' if is_ml else 'Montserrat'} Bold {auto_pt}"
    return {'hex': '#FBBF24', 'glow': (245, 158, 11), 'ass': '&H0024BFFB', 'font': font_name, 'sub_hex': '#F1F5F9'}

def build_cinematic_title_png(out_png, heading, subheading='', genre_text=''):
    from PIL import ImageFilter
    style = pick_title_style(genre_text, heading)
    raw_main = out_png.replace('.png', '_raw_main.png')
    raw_sub = out_png.replace('.png', '_raw_sub.png')
    subprocess.run([
        'pango-view', '--font', style['font'],
        '--foreground', style['hex'], '--background', 'transparent',
        '--width', '1640', '--align', 'center',
        '-q', '-o', raw_main, '-t', str(heading or '').strip()
    ], check=True)
    main_im = Image.open(raw_main).convert('RGBA')
    canvas = Image.new('RGBA', (1920, 1080), (0, 0, 0, 0))
    # Subtle soft dark scrim band behind title for crisp legibility
    scrim = Image.new('RGBA', (1920, 1080), (0, 0, 0, 0))
    sd = ImageDraw.Draw(scrim)
    mh = main_im.height
    band_top = max(160, 510 - mh // 2 - 55)
    band_bot = min(920, 510 + mh // 2 + 125)
    sd.rectangle([(120, band_top), (1800, band_bot)], fill=(4, 7, 16, 115))
    scrim = scrim.filter(ImageFilter.GaussianBlur(36))
    canvas = Image.alpha_composite(canvas, scrim)

    mx = (1920 - main_im.width) // 2
    my = max(180, 500 - mh // 2)

    # Colored glow + deep drop shadow
    alpha_mask = main_im.split()[3]
    glow_layer = Image.new('RGBA', (1920, 1080), (0, 0, 0, 0))
    glow_fill = Image.new('RGBA', main_im.size, (*style['glow'], 110))
    glow_layer.paste(glow_fill, (mx, my), alpha_mask)
    glow_layer = glow_layer.filter(ImageFilter.GaussianBlur(18))
    canvas = Image.alpha_composite(canvas, glow_layer)

    shadow_layer = Image.new('RGBA', (1920, 1080), (0, 0, 0, 0))
    shadow_fill = Image.new('RGBA', main_im.size, (0, 0, 0, 210))
    shadow_layer.paste(shadow_fill, (mx + 4, my + 6), alpha_mask)
    shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(8))
    canvas = Image.alpha_composite(canvas, shadow_layer)

    canvas.paste(main_im, (mx, my), main_im)

    # Thin metallic accent rule + subtitle
    rule_y = my + mh + 22
    draw = ImageDraw.Draw(canvas)
    rule_w = min(680, max(260, main_im.width // 2))
    draw.rectangle([(960 - rule_w // 2, rule_y), (960 + rule_w // 2, rule_y + 3)], fill=(*style['glow'], 210))

    sub_txt = str(subheading or '').strip() or 'A CINEMAFORGE STUDIO PRESENTATION'
    try:
        sub_font = 'Noto Sans Malayalam Bold 24' if has_malayalam(sub_txt) else 'Montserrat SemiBold 22'
        subprocess.run([
            'pango-view', '--font', sub_font,
            '--foreground', style['sub_hex'], '--background', 'transparent',
            '--width', '1400', '--align', 'center',
            '-q', '-o', raw_sub, '-t', sub_txt
        ], check=True)
        sub_im = Image.open(raw_sub).convert('RGBA')
        canvas.paste(sub_im, ((1920 - sub_im.width) // 2, rule_y + 18), sub_im)
    except Exception:
        pass

    canvas.save(out_png)
    for tmp in (raw_main, raw_sub):
        if os.path.exists(tmp):
            os.remove(tmp)

def make_title_card(filename, heading, subheading='', genre_text=''):
    bg = Image.new('RGB', (1920, 1080), (7, 10, 20))
    # Subtle radial spotlight in center
    spot = Image.new('RGBA', (1920, 1080), (0, 0, 0, 0))
    from PIL import ImageFilter
    spd = ImageDraw.Draw(spot)
    spd.ellipse([(360, 180), (1560, 900)], fill=(28, 36, 62, 130))
    spot = spot.filter(ImageFilter.GaussianBlur(120))
    bg_rgba = Image.alpha_composite(bg.convert('RGBA'), spot)
    if shutil.which('pango-view'):
        try:
            ov_png = filename.replace('.png', '_ov.png')
            build_cinematic_title_png(ov_png, heading, subheading, genre_text)
            ov = Image.open(ov_png).convert('RGBA')
            bg_rgba = Image.alpha_composite(bg_rgba, ov)
            os.remove(ov_png)
            out_rgb = bg_rgba.convert('RGB')
            d = ImageDraw.Draw(out_rgb)
            d.rectangle([(0, 0), (1920, 138)], fill=(0, 0, 0))
            d.rectangle([(0, 942), (1920, 1080)], fill=(0, 0, 0))
            out_rgb.save(filename)
            return
        except Exception as ce:
            print('make_title_card pango fallback:', ce)
    draw = ImageDraw.Draw(bg)
    draw.rectangle([(0, 0), (1920, 138)], fill=(0, 0, 0))
    draw.rectangle([(0, 942), (1920, 1080)], fill=(0, 0, 0))
    f_big = get_font(68, heading)
    f_small = get_font(34, subheading)
    draw.text((960, 480), heading[:55], fill=(251, 191, 36), font=f_big, anchor='mm')
    if subheading:
        draw.text((960, 580), subheading[:75], fill=(226, 232, 240), font=f_small, anchor='mm')
    bg.save(filename)

def generate_cloudflare_image(prompt, filename):
    if not (CF_ACCOUNT_ID and CF_API_TOKEN):
        return False
    cf_url = f"https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell"
    headers = {
        'Authorization': f'Bearer {CF_API_TOKEN}',
        'Content-Type': 'application/json'
    }
    try:
        r = requests.post(cf_url, headers=headers, json={'prompt': prompt[:900], 'steps': 8, 'width': 1280, 'height': 720}, timeout=75)
        if r.status_code == 400:
            r = requests.post(cf_url, headers=headers, json={'prompt': prompt[:900], 'steps': 8}, timeout=75)
        ctype = r.headers.get('content-type', '').lower()
        img_bytes = None
        if r.status_code == 200 and 'image' in ctype and len(r.content) > 8000:
            img_bytes = r.content
        elif r.status_code == 200 and 'json' in ctype:
            data = r.json()
            b64 = data.get('result', {}).get('image')
            if b64:
                img_bytes = base64.b64decode(b64)
        if img_bytes:
            im = Image.open(io.BytesIO(img_bytes)).convert('RGB')
            im = ImageOps.fit(im, (1280, 720), method=Image.Resampling.LANCZOS)
            im.save(filename, format='PNG')
            print(f"Cloudflare flux-1-schnell success: {filename}")
            time.sleep(1.0)
            return True
        print(f"Cloudflare status={r.status_code} ctype={ctype}")
    except Exception as e:
        print("Cloudflare err:", e)
    return False

HF_MODELS = [
    'black-forest-labs/FLUX.1-schnell',
    'stabilityai/stable-diffusion-xl-base-1.0'
]

def fetch_scene_image(prompt, filename, seed, fallback_title, ref_urls=None):
    clean_prompt = f"{prompt}, cinematic 16:9 film still, photorealistic, natural realistic framing without watermarks"
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'}
    if POLLINATIONS_KEY:
        headers['Authorization'] = f'Bearer {POLLINATIONS_KEY}'

    # Tier 1: Image-to-Image Character Consistency via Pollinations Kontext when uploaded character image exists
    if ref_urls:
        ref_url = ref_urls[0]
        kontext_prompt = f"Using the EXACT same person (identical face, hairstyle, skin tone, and fully clothed in appropriate casual/scene attire) from the reference image, generate this 16:9 cinematic movie still: {clean_prompt}"
        enc_k = urllib.parse.quote(kontext_prompt[:750])
        enc_ref = urllib.parse.quote(ref_url, safe='')
        k_url = (
            f"https://gen.pollinations.ai/image/{enc_k}?model=kontext&image={enc_ref}&width=1280&height=720&seed={seed}"
            if POLLINATIONS_KEY
            else f"https://image.pollinations.ai/prompt/{enc_k}?model=kontext&image={enc_ref}&width=1280&height=720&nologo=true&seed={seed}"
        )
        try:
            kr = requests.get(k_url, headers=headers, timeout=80)
            ktype = kr.headers.get('content-type', '')
            if kr.status_code == 200 and 'image' in ktype and len(kr.content) > 60000:
                with open(filename, 'wb') as f:
                    f.write(kr.content)
                print(f"Kontext char-ref success: {filename}")
                time.sleep(2.5)
                return True
            print(f"Kontext status={kr.status_code} len={len(kr.content)}")
        except Exception as e:
            print("Kontext err:", e)
    # Tier 2: High-quality watermark-free Cloudflare Workers AI (flux-1-schnell)
    if CF_ACCOUNT_ID and CF_API_TOKEN:
        if generate_cloudflare_image(clean_prompt, filename):
            return True

    if HF_TOKEN:
        for hf_model in HF_MODELS:
            for hf_try in range(2):
                try:
                    hf_res = requests.post(
                        f'https://router.huggingface.co/hf-inference/models/{hf_model}',
                        headers={'Authorization': f'Bearer {HF_TOKEN}'},
                        json={'inputs': clean_prompt[:450]},
                        timeout=75
                    )
                    if hf_res.status_code == 200 and hf_res.headers.get('content-type', '').startswith('image/') and len(hf_res.content) > 8000:
                        with open(filename, 'wb') as f:
                            f.write(hf_res.content)
                        time.sleep(1.5)
                        return True
                    print(f'HF {hf_model} status={hf_res.status_code}')
                    if hf_res.status_code in (429, 503):
                        time.sleep(8)
                    else:
                        break
                except Exception as e:
                    print(f'HF {hf_model} err:', e)
                    time.sleep(3)

    encoded = urllib.parse.quote(clean_prompt[:600])
    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'}
    if POLLINATIONS_KEY:
        headers['Authorization'] = f'Bearer {POLLINATIONS_KEY}'
    models_to_try = ['flux', 'flux', 'turbo', 'flux', 'turbo']
    for attempt, p_model in enumerate(models_to_try):
        url = (
            f"https://gen.pollinations.ai/image/{encoded}?model={p_model}&width=1280&height=720&seed={seed + attempt}"
            if POLLINATIONS_KEY
            else f"https://image.pollinations.ai/prompt/{encoded}?width=1280&height=720&nologo=true&model={p_model}&seed={seed + attempt}"
        )
        try:
            r = requests.get(url, headers=headers, timeout=75)
            ctype = r.headers.get('content-type', '')
            if r.status_code == 200 and 'image' in ctype and len(r.content) > 8000:
                with open(filename, 'wb') as f:
                    f.write(r.content)
                time.sleep(3.5)
                return True
            print(f'Pollinations {p_model} attempt {attempt+1} status={r.status_code}')
        except Exception as e:
            print(f'Pollinations {p_model} attempt {attempt+1}:', e)
        time.sleep(5 + attempt * 3)

    make_title_card(filename, fallback_title, prompt[:60])
    return False

def clean_spoken_text(text):
    clean = (text or '').strip()
    if re.search(r'none\s*\(', clean, flags=re.IGNORECASE):
        return ''
    quoted = re.search(r'"([^"]+)"', clean)
    if quoted:
        return quoted.group(1).strip()
    clean = re.sub(r'SPEAKER\s*\([^)]+\):\s*', '', clean, flags=re.IGNORECASE)
    clean = re.sub(r'ON-SCREEN CHARACTER STATUS:.*', '', clean, flags=re.IGNORECASE)
    clean = re.sub(r'(?:^|(?<=[.!?\\s]))(?:Voiceover\\s*)?(?:\\([^)]+\\)\\s*)?[A-Za-z\\u0D00-\\u0D7F ]{2,25}(?:says|replies)\\s*', '', clean)
    return clean.replace('"', '').replace("'", '').strip()

async def make_tts(text, out_mp3):
    clean = clean_spoken_text(text) or ' '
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

def fmt_srt_time(sec):
    ms = int(round((sec - int(sec)) * 1000))
    s = int(sec) % 60
    m = (int(sec) // 60) % 60
    h = int(sec) // 3600
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

import shutil
if os.path.isdir('ref_images'):
    for fn in os.listdir('ref_images'):
        if fn.lower().endswith('.png'):
            shutil.copy2(os.path.join('ref_images', fn), os.path.join('output/reference_images', fn))

ref_files = []
clip_files = []
clip_by_idx = {}

if not images_only or batch_start <= 1:
    for i, ch in enumerate(bible.get('characters', [])[:6]):
        p = f"output/reference_images/00A_Char_{i+1:02d}.png"
        if sheets_only or not (images_only and os.path.exists(p) and os.path.getsize(p) > 60000):
            c_name = str(ch.get('name', 'Character')).strip()
            c_app = str(ch.get('appearance', '')).strip()
            c_out = str(ch.get('outfit', '')).strip()
            c_gen = str(ch.get('gender', '')).strip().lower()
            low_app = f"{c_app} {c_out}".lower()
            # Use strict word-boundary regex so 'woman' never triggers 'man', 'the' never triggers 'he', 'person' never triggers 'son'!
            is_female = bool(re.search(r'\b(woman|women|female|girl|lady|saree|sari|kurti|churidar|salwar|dupatta|blouse|lehenga|skirt|mother|sister|wife|daughter|actress|she|her|hers|bindi|bangles)\b', low_app))
            is_male = bool(re.search(r'\b(man|men|male|boy|gentleman|beard|bearded|mustache|moustache|stubble|mundu|veshti|lungi|father|brother|husband|son|actor|he|him|his)\b', low_app))
            # Malayalam gender keywords in appearance/outfit
            if not is_female and any(w in f"{c_app} {c_out}" for w in ['സ്ത്രീ', 'യുവതി', 'പെൺകുട്ടി', 'പെണ്ണ്', 'ഭാര്യ', 'മകൾ', 'അമ്മ', 'സഹോദരി', 'സാരി', 'ചുരിദാർ', 'കുർത്തി', 'പട്ടുപാവാട', 'അവൾ', 'പൊട്ട്', 'വള', 'മുടി പിന്നി']):
                is_female = True
            if not is_male and any(w in f"{c_app} {c_out}" for w in ['പുരുഷൻ', 'യുവാവ്', 'ചെറുപ്പക്കാരൻ', 'അച്ഛൻ', 'മകൻ', 'സഹോദരൻ', 'ഭർത്താവ്', 'മുണ്ട്', 'താടി', 'മീശ', 'അവൻ']):
                is_male = True
            # Explicit gender field override
            if c_gen in ('female', 'f', 'woman'):
                is_female, is_male = True, False
            elif c_gen in ('male', 'm', 'man'):
                is_female, is_male = False, True
            # Fallback to name cues if both or neither matched
            if is_female == is_male:
                if any(k in c_name for k in ['മിന്നി', 'മിനി', 'ലക്ഷ്മി', 'രമ', 'സീത', 'മായ', 'അനിത', 'പ്രിയ', 'കവിത', 'രശ്മി', 'ദിവ്യ', 'സ്നേഹ', 'നിത്യ', 'അമ്മ', 'ദേവി', 'നന്ദിനി', 'മീര', 'കാവ്യ', 'അഞ്ജലി', 'ഗൗരി', 'രേഖ', 'സുജാത', 'വനിത', 'ജ്യോതി', 'രേവതി', 'ശാരദ', 'പാർവതി', 'സന്ധ്യ', 'ഉഷ', 'ലീല', 'മാല', 'രാധ']):
                    is_female, is_male = True, False
                elif any(k in c_name for k in ['വിജയ്', 'ശോഭൻ', 'രാജ്', 'അനിൽ', 'സുരേഷ്', 'മനോജ്', 'വിനോദ്', 'കൃഷ്ണൻ', 'അരുൺ', 'രവി', 'പ്രകാശ്', 'ദിനേശ്', 'സന്തോഷ്', 'ജോൺ', 'ജോസഫ്', 'അലക്സ്', 'മോഹൻ', 'രാജേഷ്', 'വിവേക്', 'ഗോപാൽ', 'ൻ']):
                    is_female, is_male = False, True
            region_hint = 'South Indian Kerala' if lang == 'ml' else 'realistic cinema'
            if is_female and not is_male:
                who_lbl = f"ONE {region_hint} woman"
                default_out = "modest cotton salwar kameez with dupatta"
            else:
                who_lbl = f"ONE {region_hint} man"
                default_out = "collared casual button-down cotton shirt and trousers"
            clean_out = c_out if c_out else default_out
            # SINGLE centered portrait (NO split 3-panel turnaround — free generators split faces & mix genders; Flow/Muse work 10x better with ONE clean portrait!)
            # ZERO negative buzzwords like 'bare back', 'tank top', 'shirtless', or 'nudity' in positive prompt.
            # Strip Malayalam script from English image prompt so Flux/Pollinations never hallucinates wrong gender/bindis
            eng_app = re.sub(r'[\u0D00-\u0D7F]+', ' ', c_app).strip(' ,;:-')
            eng_out = re.sub(r'[\u0D00-\u0D7F]+', ' ', clean_out).strip(' ,;:-')
            if not eng_app:
                eng_app = 'realistic everyday South Indian facial features'
            if not eng_out:
                eng_out = default_out
            if is_female and not is_male:
                prompt = (
                    f"Single centered photorealistic cinema portrait of ONE adult South Indian Kerala woman, centered head-and-shoulders close-up portrait, full face and entire head clearly visible with comfortable headroom above the hair, looking straight at camera. "
                    f"Details: {eng_app}. Wearing modest fully covered {eng_out}. "
                    f"Only one woman in frame, realistic Kerala facial features, natural hair, plain neutral grey studio background, soft 35mm cinema lighting, sharp focus."
                )
            else:
                prompt = (
                    f"Single centered photorealistic cinema portrait of ONE adult South Indian Kerala man, clean natural masculine face, centered head-and-shoulders close-up portrait, full face and entire head clearly visible with comfortable headroom above the hair, looking straight at camera. "
                    f"Details: {eng_app}. Wearing fully covered {eng_out}. "
                    f"Only one man in frame, realistic Kerala masculine features, plain neutral grey studio background, soft 35mm cinema lighting, sharp focus."
                )
            print(f"[CHAR_REF] {c_name} (c_gen={c_gen!r}) -> {'FEMALE' if (is_female and not is_male) else 'MALE'}")
            fetch_scene_image(prompt, p, 100 + i, ch.get('name', 'Character'))
        ref_files.append(p)

    for i, loc in enumerate(bible.get('locations', [])[:6]):
        p = f"output/reference_images/00B_Loc_{i+1:02d}.png"
        if sheets_only or not (images_only and os.path.exists(p) and os.path.getsize(p) > 60000):
            prompt = loc.get('refPrompt') or f"16:9 empty location reference shot of {loc.get('name', 'Location')}, {loc.get('visualStyle', '')}"
            fetch_scene_image(prompt, p, 300 + i, loc.get('name', 'Location'))
        ref_files.append(p)

    for i, pr in enumerate(bible.get('props', [])[:6]):
        p = f"output/reference_images/00C_Prop_{i+1:02d}.png"
        if sheets_only or not (images_only and os.path.exists(p) and os.path.getsize(p) > 60000):
            prompt = pr.get('refPrompt') or f"Isolated prop reference image on plain neutral background of {pr.get('name', 'Prop')}"
            fetch_scene_image(prompt, p, 500 + i, pr.get('name', 'Prop'))
        ref_files.append(p)

def split_2x2_grid(grid_path, out_paths):
    try:
        im = Image.open(grid_path).convert('RGB')
        w, h = im.size
        mx, my = int(w * 0.015), int(h * 0.015)
        boxes = [
            (mx, my, w // 2 - mx, h // 2 - my),
            (w // 2 + mx, my, w - mx, h // 2 - my),
            (mx, h // 2 + my, w // 2 - mx, h - my),
            (w // 2 + mx, h // 2 + my, w - mx, h - my),
        ]
        for idx_b, out_p in enumerate(out_paths[:4]):
            crop = ImageOps.fit(im.crop(boxes[idx_b]), (1280, 720), method=Image.Resampling.LANCZOS)
            crop.save(out_p, format='PNG')
        return True
    except Exception as e:
        print('Grid split err:', e)
        return False

if images_only:
    if not sheets_only:
        if grid_mode:
            indices = [i for i in range(batch_start - 1, batch_end) if not scenes[i].get('excluded') and not (i == len(scenes) - 1 or 'end credit' in scenes[i].get('title', '').lower())]
            for g_start in range(0, len(indices), 4):
                chunk = indices[g_start:g_start + 4]
                out_paths = [f"output/reference_images/{i+1:02d}_ref.png" for i in chunk]
                if not force_regen and all(os.path.exists(op) and os.path.getsize(op) > 60000 for op in out_paths):
                    ref_files.extend(out_paths)
                    continue
                chunk_chars = []
                for ci in chunk:
                    for ch_e in find_scene_chars(scenes[ci]):
                        if ch_e not in chunk_chars:
                            chunk_chars.append(ch_e)
                ref_urls = [c['raw_url'] for c in chunk_chars if os.path.exists(c['file']) and os.path.getsize(c['file']) > 10000]
                panel_labels = ['Top-Left', 'Top-Right', 'Bottom-Left', 'Bottom-Right']
                panel_desc = '; '.join([
                    f"{panel_labels[k]}: {apply_continuity_lock(scenes[ci].get('imagePrompt') or scenes[ci].get('title', ''), scenes[ci])}"
                    for k, ci in enumerate(chunk)
                ])
                grid_prompt = f"2x2 cinematic 4-panel storyboard grid, 4 equal 16:9 panels separated by thin black lines, NO text, NO labels, NO numbers, IDENTICAL character face, hair and skin tone across all 4 panels. {panel_desc}"
                grid_tmp = f"output/reference_images/_grid_{chunk[0]+1:02d}.png"
                if fetch_scene_image(grid_prompt, grid_tmp, 8000 + chunk[0], '2x2 Grid', ref_urls=ref_urls):
                    if split_2x2_grid(grid_tmp, out_paths):
                        try: os.remove(grid_tmp)
                        except Exception: pass
                        ref_files.extend(out_paths)
                        continue
                # Fallback to individual if grid fails
                for ci, op in zip(chunk, out_paths):
                    sc_i = scenes[ci]
                    pr_i = apply_continuity_lock(sc_i.get('imagePrompt') or sc_i.get('title', ''), sc_i)
                    fetch_scene_image(pr_i, op, 2000 + ci, f"{ci+1:02d}. {sc_i.get('title','')}", ref_urls=ref_urls)
                    ref_files.append(op)
        retry_queue = [] if not grid_mode else []
        if not grid_mode:

            for idx in range(batch_start - 1, batch_end):
                sc = scenes[idx]
                if sc.get('excluded'):
                    continue
                num = str(sc.get('clipNum') or f"{idx + 1:02d}").zfill(2)
                title = sc.get('title', f'Scene {num}')
                frame_path = f"output/reference_images/{num}_ref.png"
                is_bookend = idx == 0 or idx == len(scenes) - 1 or 'end credit' in title.lower()
                if is_bookend:
                    ep_tag = f"EPISODE {job.get('episodeNumber', 1)}  •  " if job.get('storyFormat') == 'series' else ''
                    sub = f"{ep_tag}{job.get('projectGenre', '')}" if idx == 0 else 'CinemaForge Studio'
                    heading = project_title if idx == 0 else title
                    make_title_card(frame_path, heading, sub, str(job.get('projectGenre', '')))
                else:
                    if not force_regen and os.path.exists(frame_path) and os.path.getsize(frame_path) > 60000:
                        print(f"Skipping already-good image: {frame_path}")
                    else:
                        matched_chars = find_scene_chars(sc)
                        ref_urls = [c['raw_url'] for c in matched_chars if os.path.exists(c['file']) and os.path.getsize(c['file']) > 10000]
                        prompt = apply_continuity_lock(sc.get('imagePrompt') or f"{title} at {sc.get('location', 'cinema set')}", sc)
                        ok = fetch_scene_image(prompt, frame_path, 2000 + idx, f"{num}. {title}", ref_urls=ref_urls)
                        if not ok:
                            retry_queue.append((idx, sc, frame_path, prompt, ref_urls, f"{num}. {title}"))
                ref_files.append(frame_path)

            if retry_queue:
                print(f"Retrying {len(retry_queue)} fallback scene(s) after cooldown...")
                time.sleep(8)
                for idx, sc, frame_path, prompt, ref_urls, fb in retry_queue:
                    fetch_scene_image(prompt, frame_path, 5000 + idx, fb, ref_urls=ref_urls)

    with zipfile.ZipFile('output/Reference_Images_Numbered.zip', 'w', zipfile.ZIP_DEFLATED) as zf:
        for rf in sorted(os.listdir('output/reference_images')):
            if rf.endswith('.png'):
                zf.write(os.path.join('output/reference_images', rf), rf)
    print(f"Images ready (sheets_only={sheets_only}): Scenes {batch_start}..{batch_end}")
    raise SystemExit(0)

def detect_smart_trim(src_path):
    """Auto-detect leading/trailing dead silence (>0.65s at -42dB) with safe breath margins."""
    try:
        total_dur = get_audio_duration(src_path)
        if not total_dur or total_dur < 3.0:
            return 0.0, None
        proc = subprocess.run(
            ['ffmpeg', '-i', src_path, '-af', 'silencedetect=noise=-42dB:d=0.65', '-f', 'null', '-'],
            capture_output=True, text=True, timeout=20
        )
        log = proc.stderr or ''
        starts = [float(x) for x in re.findall(r'silence_start:\s*([\d.]+)', log)]
        ends = [float(x) for x in re.findall(r'silence_end:\s*([\d.]+)', log)]
        auto_ss = 0.0
        auto_to = None
        if starts and ends and starts[0] < 0.25:
            lead = max(0.0, min(1.8, ends[0] - 0.15))
            if total_dur - lead >= 2.5:
                auto_ss = round(lead, 2)
        if starts:
            last_s = starts[-1]
            # Trailing silence extends to near clip end
            if last_s > auto_ss + 2.5 and (not ends or ends[-1] < last_s or abs(ends[-1] - total_dur) < 0.3):
                tail = min(total_dur, max(auto_ss + 2.5, last_s + 0.18))
                if total_dur - tail >= 0.4 and (total_dur - tail) <= 2.2:
                    auto_to = round(tail, 2)
        return auto_ss, auto_to
    except Exception as e:
        print(f"smart_trim skip ({src_path}): {e}")
        return 0.0, None

uploaded_map = {}
if os.path.isdir('uploaded_clips'):
    for fn in sorted(os.listdir('uploaded_clips')):
        if fn.lower().endswith('.mp4'):
            m = re.match(r'^(\d+)', fn)
            if m:
                uploaded_map[f"{int(m.group(1)):02d}"] = os.path.join('uploaded_clips', fn)

srt_entries = []
timeline_sec = 0.0

for idx, sc in enumerate(scenes):
    num = str(sc.get('clipNum') or f"{idx + 1:02d}").zfill(2)
    title = sc.get('title', f'Scene {num}')
    if sc.get('excluded'):
        print(f"Skipping excluded scene {num}: {title}")
        continue
    dialogue = sc.get('dialogue', '')
    prompt = sc.get('imagePrompt') or f"{title} at {sc.get('location', 'cinema set')}"

    frame_path = f"output/reference_images/{num}_ref.png"
    audio_path = f"output/audio/{num}_audio.mp3"
    clip_path = f"output/clips/{num}_clip.mp4"

    # If user uploaded a Google Flow clip for this scene number, clean start/end hums, optionally trim 1.2s ref flash & scale cleanly!
    if num in uploaded_map:
        src_clip = uploaded_map[num]
        cmd = ['ffmpeg', '-y']
        try:
            man_ss = float(sc.get('trimStart') or 0)
        except Exception:
            man_ss = 0.0
        try:
            raw_to = sc.get('trimEnd')
            man_to = float(raw_to) if raw_to not in (None, '', 0, '0') else None
        except Exception:
            man_to = None
        if man_ss > 0 or man_to is not None:
            use_ss = max(0.0, man_ss)
            use_to = man_to
            print(f"Manual trim Scene {num}: start={use_ss}s end={use_to}s")
        else:
            auto_ss, auto_to = detect_smart_trim(src_clip)
            use_ss = max(1.2, auto_ss) if trim_flash else auto_ss
            use_to = auto_to
            if use_ss > 0 or use_to is not None:
                print(f"Auto smart-trim Scene {num}: start={use_ss}s end={use_to}s")
        if use_ss and use_ss > 0:
            cmd += ['-ss', str(round(use_ss, 2))]
        if use_to is not None and use_to > (use_ss or 0) + 0.5:
            cmd += ['-to', str(round(use_to, 2))]
        vf_clip = 'setpts=PTS-STARTPTS,fps=24,scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,drawbox=x=0:y=0:w=1920:h=138:color=black@1:t=fill,drawbox=x=0:y=942:w=1920:h=138:color=black@1:t=fill'
        use_pango_title = False
        title_png_path = 'output/title_overlay.png'
        if idx == 0 and project_title:
            g_low = str(job.get('projectGenre', '')).lower()
            if any(k in g_low for k in ['thriller', 'horror', 'crime', 'mystery', 'suspense', 'dark']):
                title_bgr, title_hex = '&H003C2CE5', '#E52C3C'
            elif any(k in g_low for k in ['sci-fi', 'scifi', 'cyber', 'future', 'tech', 'ai', 'space']):
                title_bgr, title_hex = '&H00F8D238', '#38D2F8'
            elif any(k in g_low for k in ['drama', 'family', 'emotional', 'romance', 'friendship', 'feel-good', 'musical', 'biopic']):
                title_bgr, title_hex = '&H00F8FAFC', '#F8FAFC'
            else:
                title_bgr, title_hex = '&H0024BFFB', '#FBBF24'

            if shutil.which('pango-view'):
                try:
                    sub_line = str(job.get('projectGenre', '') or 'A CINEMAFORGE STUDIO FILM')
                    build_cinematic_title_png(title_png_path, project_title, sub_line, str(job.get('projectGenre', '')))
                    if os.path.exists(title_png_path):
                        use_pango_title = True
                except Exception as pe:
                    print('pango-view fallback to ASS:', pe)

            if not use_pango_title:
                ass_title_path = 'output/title_overlay.ass'
                t_font = 'Noto Sans Malayalam' if has_malayalam(project_title) else 'Arial'
                safe_title = project_title.replace('{', '').replace('}', '')
                ass_content = f"""[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: TitleMain,{t_font},92,{title_bgr},&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,2,0,1,4,4,5,60,60,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.80,0:00:07.50,TitleMain,,0,0,0,,{{\fad(700,500)}}{safe_title}
"""
                with open(ass_title_path, 'w', encoding='utf-8') as af:
                    af.write(ass_content)
                vf_clip += f",ass={ass_title_path}"

        if smooth_flow:
            af_clip = 'asetpts=PTS-STARTPTS,highpass=f=65,acompressor=threshold=-20dB:ratio=2.2:attack=15:release=180,apad'
        else:
            af_clip = 'asetpts=PTS-STARTPTS,silenceremove=start_periods=1:start_duration=0.12:start_threshold=-42dB,areverse,silenceremove=start_periods=1:start_duration=0.15:start_threshold=-42dB,areverse,afade=t=in:ss=0:d=0.08,areverse,afade=t=in:ss=0:d=0.12,areverse,loudnorm=I=-16:TP=-1.5:LRA=11'
        if use_pango_title:
            cmd += [
                '-i', src_clip, '-loop', '1', '-t', '7.5', '-i', title_png_path,
                '-filter_complex', f'[0:v]{vf_clip}[base];[1:v]format=rgba,fade=t=in:st=0.8:d=0.7:alpha=1,fade=t=out:st=6.8:d=0.6:alpha=1[ttl];[base][ttl]overlay=(W-w)/2:(H-h)/2:eof_action=pass[vout]',
                '-map', '[vout]', '-map', '0:a',
                '-af', af_clip,
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '24', '-g', '24', '-keyint_min', '24', '-sc_threshold', '0', '-video_track_timescale', '24000',
                '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-shortest', clip_path
            ]
        else:
            cmd += [
                '-i', src_clip,
                '-vf', vf_clip,
                '-af', af_clip,
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '24', '-g', '24', '-keyint_min', '24', '-sc_threshold', '0', '-video_track_timescale', '24000',
                '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-shortest', clip_path
            ]
        subprocess.run(cmd, check=True)
        subprocess.run(['ffmpeg', '-y', '-i', clip_path, '-vframes', '1', frame_path], check=False)
        clip_dur = get_audio_duration(clip_path)
    else:
        is_bookend = idx == len(scenes) - 1 or 'end credit' in title.lower()
        if is_bookend:
            sub = job.get('projectGenre', '') if idx == 0 else 'CinemaForge Studio'
            heading = project_title if idx == 0 else title
            make_title_card(frame_path, heading, sub)
            clip_dur = 6.0
            subprocess.run([
                'ffmpeg', '-y', '-loop', '1', '-i', frame_path,
                '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
                '-t', str(clip_dur),
                '-vf', 'scale=1920:1080,drawbox=x=0:y=0:w=1920:h=138:color=black@1:t=fill,drawbox=x=0:y=942:w=1920:h=138:color=black@1:t=fill',
                '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
                '-c:a', 'aac', '-shortest', clip_path
            ], check=True)
        else:
            fetch_scene_image(apply_continuity_lock(prompt), frame_path, 2000 + idx, f"{num}. {title}")
            bgm_low = str(sc.get('bgmCue', '') or '').lower()
            is_song_scene = 'song' in title.lower() or 'montage' in title.lower() or 'none (silent' in dialogue.lower() or 'silent audio' in bgm_low or 'no bgm' in bgm_low or (13 <= idx <= 17 and not clean_spoken_text(dialogue))
            has_audio = (not is_song_scene) and len(clean_spoken_text(dialogue)) > 1
            if has_audio:
                asyncio.run(make_tts(dialogue, audio_path))
                audio_dur = get_audio_duration(audio_path)
                clip_dur = min(20.0, max(6.0, audio_dur + 1.0))
                subprocess.run([
                    'ffmpeg', '-y', '-loop', '1', '-i', frame_path, '-i', audio_path,
                    '-t', str(clip_dur),
                    '-vf', "scale=1920:1080,zoompan=z='min(zoom+0.0006,1.10)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1920x1080,drawbox=x=0:y=0:w=1920:h=138:color=black@1:t=fill,drawbox=x=0:y=942:w=1920:h=138:color=black@1:t=fill",
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
                    '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-af', 'apad,loudnorm=I=-16:TP=-1.5:LRA=11', '-shortest', clip_path
                ], check=True)
            else:
                clip_dur = 8.0
                subprocess.run([
                    'ffmpeg', '-y', '-loop', '1', '-i', frame_path,
                    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100',
                    '-t', str(clip_dur),
                    '-vf', "scale=1920:1080,zoompan=z='min(zoom+0.0006,1.10)':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1920x1080,drawbox=x=0:y=0:w=1920:h=138:color=black@1:t=fill,drawbox=x=0:y=942:w=1920:h=138:color=black@1:t=fill",
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
                    '-c:a', 'aac', '-shortest', clip_path
                ], check=True)

    ref_files.append(frame_path)
    clip_files.append(clip_path)
    clip_by_idx[idx] = clip_path

# If song.mp3 is provided in repository root, master it (trim silence, warm EQ, -16 LUFS) and sync across Song Montage clips with smooth fade-in/out
if os.path.exists('song.mp3'):
    mastered_song = 'output/song_mastered.mp3'
    try:
        subprocess.run([
            'ffmpeg', '-y', '-i', 'song.mp3',
            '-af', 'silenceremove=start_periods=1:start_duration=0.1:start_threshold=-40dB,equalizer=f=120:width_type=o:width=1.5:g=1.5,acompressor=threshold=-18dB:ratio=2.5:attack=15:release=180,loudnorm=I=-16:TP=-1.5:LRA=11',
            '-ar', '44100', '-ac', '2', '-b:a', '192k', mastered_song
        ], check=True)
    except Exception:
        mastered_song = 'song.mp3'

    song_indices = []
    for idx, sc in enumerate(scenes):
        if sc.get('excluded') or idx not in clip_by_idx:
            continue
        t_low = (sc.get('title', '') + ' ' + sc.get('dialogue', '') + ' ' + sc.get('bgmCue', '')).lower()
        if 'song' in t_low or 'montage' in t_low or 'none (silent' in t_low or 'silent audio' in t_low or 'no bgm' in t_low or (13 <= idx <= 17 and not clean_spoken_text(sc.get('dialogue', ''))):
            song_indices.append(idx)

    song_offset = 0.0
    for pos, idx in enumerate(song_indices):
        c_path = clip_by_idx[idx]
        synced_path = c_path.replace('.mp4', '_song.mp4')
        clip_dur = get_audio_duration(c_path)
        af_parts = []
        if pos == 0:
            af_parts.append('afade=t=in:ss=0:d=0.6')
        if pos == len(song_indices) - 1:
            af_parts.append('areverse,afade=t=in:ss=0:d=1.0,areverse')
        cmd_song = ['ffmpeg', '-y', '-i', c_path, '-ss', str(song_offset), '-t', str(clip_dur), '-i', mastered_song, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy']
        if af_parts:
            cmd_song += ['-af', ','.join(af_parts)]
        cmd_song += ['-c:a', 'aac', '-ar', '44100', '-ac', '2', '-shortest', synced_path]
        subprocess.run(cmd_song, check=True)
        os.replace(synced_path, c_path)
        song_offset += clip_dur

def is_song_scene_item(sc, idx):
    t_low = (sc.get('title', '') + ' ' + sc.get('dialogue', '') + ' ' + sc.get('bgmCue', '')).lower()
    return ('song' in t_low or 'montage' in t_low or 'none (silent' in t_low or 'silent audio' in t_low or 'no bgm' in t_low or (13 <= idx <= 17 and not clean_spoken_text(sc.get('dialogue', ''))))

def pick_cinema_transition(item_a, item_b, is_first_boundary=False, is_last_boundary=False):
    if is_first_boundary:
        return ('fade', 0.65)
    if is_last_boundary:
        return ('fadeblack', 0.85)
    if item_a['is_song'] != item_b['is_song']:
        return ('fade', 0.55)
    loc_a = str(item_a['sc'].get('location', '') or '').strip().lower()
    loc_b = str(item_b['sc'].get('location', '') or '').strip().lower()
    title_b = str(item_b['sc'].get('title', '') or '').lower()
    jump_kw = ('new day', 'next day', 'later', 'night', 'morning', 'evening', 'court', 'act ', 'flashback', 'meanwhile', 'hours', 'days', 'years')
    if (loc_a and loc_b and loc_a != loc_b) or any(k in title_b for k in jump_kw):
        return ('fade', 0.42)
    return ('fade', 0.22)

active_items = []
for idx, sc in enumerate(scenes):
    if sc.get('excluded') or idx not in clip_by_idx:
        continue
    cp = clip_by_idx[idx]
    title_l = str(sc.get('title', '') or '').lower()
    is_bookend = (idx == len(scenes) - 1) or ('end credit' in title_l)
    active_items.append({
        'idx': idx,
        'sc': sc,
        'path': cp,
        'dur': get_audio_duration(cp),
        'is_bookend': is_bookend,
        'is_song': is_song_scene_item(sc, idx),
    })

# Build frame-accurate SRT subtitle file accounting for xfade overlaps
srt_entries = []
timeline_sec = 0.0
for k, item in enumerate(active_items):
    sc = item['sc']
    idx = item['idx']
    cdur = item['dur']
    spoken = clean_spoken_text(sc.get('dialogue', ''))
    if spoken and idx > 0 and not item['is_bookend']:
        srt_entries.append((len(srt_entries) + 1, timeline_sec + 0.3, timeline_sec + max(1.5, cdur - 0.3), spoken))
    timeline_sec += cdur
    if smooth_flow and k < len(active_items) - 1:
        _, tdur = pick_cinema_transition(item, active_items[k + 1], k == 0, active_items[k + 1]['is_bookend'])
        tdur = min(tdur, max(0.08, min(cdur, active_items[k + 1]['dur']) * 0.25))
        timeline_sec -= tdur

srt_path = 'output/Full_Movie_Subtitles.srt'
with open(srt_path, 'w', encoding='utf-8') as sf:
    for idx_s, start_s, end_s, txt in srt_entries:
        sf.write(f"{idx_s}\n{fmt_srt_time(start_s)} --> {fmt_srt_time(end_s)}\n{txt}\n\n")

def xfade_merge_batch(batch_items, out_path):
    if len(batch_items) == 1:
        shutil.copy2(batch_items[0]['path'], out_path)
        return out_path
    cmd = ['ffmpeg', '-y']
    for it in batch_items:
        cmd += ['-i', it['path']]
    fc = []
    for i in range(len(batch_items)):
        fc.append(f"[{i}:v]setpts=PTS-STARTPTS,fps=24,format=yuv420p[v{i}];[{i}:a]asetpts=PTS-STARTPTS,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a{i}]")
    cur_v = 'v0'
    cur_a = 'a0'
    cur_dur = batch_items[0]['dur']
    for i in range(1, len(batch_items)):
        ttype, tdur = batch_items[i]['_trans']
        tdur = round(min(tdur, max(0.08, min(cur_dur, batch_items[i]['dur']) * 0.25)), 3)
        offset = round(max(0.05, cur_dur - tdur), 3)
        nxt_v = f"vx{i}"
        nxt_a = f"ax{i}"
        fc.append(f"[{cur_v}][v{i}]xfade=transition={ttype}:duration={tdur}:offset={offset}[{nxt_v}]")
        fc.append(f"[{cur_a}][a{i}]acrossfade=d={tdur}:c1=qsin:c2=qsin[{nxt_a}]")
        cur_v = nxt_v
        cur_a = nxt_a
        cur_dur = cur_dur + batch_items[i]['dur'] - tdur
    cmd += [
        '-filter_complex', ';'.join(fc),
        '-map', f'[{cur_v}]', '-map', f'[{cur_a}]',
        '-c:v', 'libx264', '-crf', '14', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '24', '-g', '24',
        '-c:a', 'aac', '-b:a', '256k', out_path
    ]
    subprocess.run(cmd, check=True)
    return out_path

assembled_1080p = None
if smooth_flow and len(active_items) >= 2:
    try:
        for k in range(1, len(active_items)):
            active_items[k]['_trans'] = pick_cinema_transition(
                active_items[k - 1], active_items[k],
                is_first_boundary=(k - 1 == 0),
                is_last_boundary=active_items[k]['is_bookend']
            )
        stage_items = active_items
        pass_num = 0
        while len(stage_items) > 1:
            next_stage = []
            chunk_size = 8
            for c_idx in range(0, len(stage_items), chunk_size):
                chunk = stage_items[c_idx:c_idx + chunk_size]
                seg_out = f"output/flow_p{pass_num}_seg{c_idx // chunk_size:02d}.mp4"
                xfade_merge_batch(chunk, seg_out)
                seg_entry = {
                    'path': seg_out,
                    'dur': get_audio_duration(seg_out),
                    '_trans': chunk[0].get('_trans', ('fade', 0.2)),
                }
                next_stage.append(seg_entry)
            stage_items = next_stage
            pass_num += 1
        assembled_1080p = stage_items[0]['path']
        print(f"Cinema Smooth Flow assembled seamlessly: {assembled_1080p}")
    except Exception as fe:
        print("Smooth flow fallback to concat:", fe)
        assembled_1080p = None

vf_master = 'scale=3840:2160:flags=lanczos'
if film_grade:
    vf_master += ',eq=contrast=1.05:saturation=1.08,noise=alls=3:allf=t+u'
if burn_captions and os.path.exists(srt_path) and len(srt_entries) > 0:
    if subtitle_style == 'hotstar':
        sub_style = "FontName=Noto Sans Malayalam,FontSize=21,PrimaryColour=&H0038D4FF,OutlineColour=&H00000000,BackColour=&H60000000,Bold=1,BorderStyle=1,Outline=2.5,Shadow=1,MarginV=48"
    elif subtitle_style == 'short':
        sub_style = "FontName=Noto Sans Malayalam,FontSize=24,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BackColour=&H90000000,Bold=1,BorderStyle=3,Outline=3,Shadow=0,MarginV=78"
    else:
        sub_style = "FontName=Noto Sans Malayalam,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BackColour=&H40000000,Bold=0,BorderStyle=1,Outline=2,Shadow=1,MarginV=45"
    vf_master += f",subtitles={srt_path}:force_style='{sub_style}'"

master_raw = 'output/Full_Movie_4K_raw.mp4' if os.path.exists('bgm.mp3') else 'output/Full_Movie_4K.mp4'
if assembled_1080p and os.path.exists(assembled_1080p):
    total_assembled_dur = get_audio_duration(assembled_1080p)
    fade_out_st = round(max(1.0, total_assembled_dur - 1.1), 2)
    vf_master_flow = f"setpts=PTS-STARTPTS,{vf_master},fade=t=in:st=0:d=0.6,fade=t=out:st={fade_out_st}:d=1.0"
    af_master_flow = f"aresample=async=1:first_pts=0,loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:ss=0:d=0.4,afade=t=out:st={fade_out_st}:d=1.0"
    subprocess.run([
        'ffmpeg', '-y', '-i', assembled_1080p,
        '-vf', vf_master_flow,
        '-af', af_master_flow,
        '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '24', '-g', '24',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', master_raw
    ], check=True)
else:
    with open('output/concat.txt', 'w') as f:
        for c in clip_files:
            f.write(f"file '{os.path.abspath(c)}'\n")
    subprocess.run([
        'ffmpeg', '-y', '-fflags', '+genpts', '-f', 'concat', '-safe', '0', '-i', 'output/concat.txt',
        '-vf', f'setpts=PTS-STARTPTS,{vf_master}',
        '-af', 'aresample=async=1:first_pts=0',
        '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-r', '24', '-g', '24',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', master_raw
    ], check=True)


# ---- Optional Web Series "Previously On..." Opening Recap Card (5s) ----
if recap_text and os.path.exists(master_raw):
    try:
        from PIL import Image, ImageDraw, ImageFont
        import textwrap
        recap_png = 'tmp_recap_card.png'
        recap_mp4 = 'tmp_recap_card.mp4'
        img_r = Image.new('RGB', (1920, 1080), (4, 8, 20))
        dr = ImageDraw.Draw(img_r)
        # Subtle theatrical vignette border
        dr.rectangle([48, 48, 1872, 1032], outline=(245, 158, 11), width=3)
        f_path = None
        for cand in [
            '/usr/share/fonts/truetype/noto/NotoSansMalayalam-Bold.ttf',
            '/usr/share/fonts/truetype/noto/NotoSansMalayalam-Regular.ttf',
            '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
        ]:
            if os.path.exists(cand):
                f_path = cand
                break
        f_head = ImageFont.truetype(f_path, 48) if f_path else ImageFont.load_default()
        f_body = ImageFont.truetype(f_path, 38) if f_path else ImageFont.load_default()
        dr.text((960, 260), "PREVIOUSLY ON...", fill=(245, 158, 11), font=f_head, anchor='mm')
        wrapped = textwrap.wrap(recap_text[:340], width=42)[:6]
        y_pos = 400
        for ln in wrapped:
            dr.text((960, y_pos), ln, fill=(241, 245, 249), font=f_body, anchor='mm')
            y_pos += 68
        img_r.save(recap_png)
        subprocess.run([
            'ffmpeg', '-y', '-loop', '1', '-i', recap_png,
            '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
            '-t', '5.0',
            '-vf', 'scale=3840:2160:flags=lanczos,setsar=1,fade=t=in:st=0:d=0.6,fade=t=out:st=4.3:d=0.7',
            '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p', '-r', '24', '-g', '24',
            '-c:a', 'aac', '-b:a', '192k', '-shortest', recap_mp4
        ], check=True)
        with open('tmp_recap_concat.txt', 'w') as cf:
            cf.write(f"file '{os.path.abspath(recap_mp4)}'\nfile '{os.path.abspath(master_raw)}'\n")
        merged_tmp = 'tmp_master_with_recap.mp4'
        subprocess.run([
            'ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', 'tmp_recap_concat.txt',
            '-c', 'copy', '-movflags', '+faststart', merged_tmp
        ], check=True)
        os.replace(merged_tmp, master_raw)
        print("Prepended 5s Web Series Previously On recap card.")
    except Exception as _re:
        print("Recap card skipped:", _re)

if os.path.exists('bgm.mp3'):
    subprocess.run([
        'ffmpeg', '-y', '-i', master_raw, '-stream_loop', '-1', '-i', 'bgm.mp3',
        '-filter_complex', '[0:a]asplit=2[voice][sc];[1:a]volume=0.28[bgm_base];[bgm_base][sc]sidechaincompress=threshold=0.02:ratio=6:attack=120:release=600[bgm_ducked];[voice][bgm_ducked]amix=inputs=2:duration=first:dropout_transition=2[aout]',
        '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart', '-shortest', 'output/Full_Movie_4K.mp4'
    ], check=True)

probe = subprocess.check_output([
    'ffprobe', '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'json', 'output/Full_Movie_4K.mp4'
]).decode()
print('4K Audit:', probe)

with zipfile.ZipFile('output/clips.zip', 'w', zipfile.ZIP_DEFLATED) as zf:
    for c in clip_files:
        zf.write(c, os.path.basename(c))

with zipfile.ZipFile('output/Reference_Images_Numbered.zip', 'w', zipfile.ZIP_DEFLATED) as zf:
    for r in ref_files:
        if os.path.exists(r):
            zf.write(r, os.path.basename(r))

# Generate 9:16 Vertical YouTube Shorts / Reels Peak-Hook Teaser (20s) from Full_Movie_4K.mp4
try:
    total_dur = get_audio_duration('output/Full_Movie_4K.mp4')
    if total_dur >= 16.0:
        teaser_len = min(20.0, max(12.0, total_dur - 4.0))
        teaser_start = min(max(8.0, total_dur * 0.65), max(0.0, total_dur - teaser_len - 1.0))
        if active_items:
            peak_kw = ('climax', 'twist', 'reveal', 'truth', 'confront', 'hook', 'shock', 'secret', 'verdict', 'arrest', 'danger', 'scream', 'cry', 'fight', 'escape', 'betray', 'revenge', 'suspense', 'breaking')
            best_score = -1.0
            cur_t = 0.0
            for k, it in enumerate(active_items):
                sc_i = it['sc']
                cdur = it['dur']
                if it['idx'] > 0 and not it['is_bookend'] and cur_t <= max(0.0, total_dur - teaser_len - 2.0):
                    txt = f"{sc_i.get('title', '')} {sc_i.get('dialogue', '')} {sc_i.get('videoPrompt', '')}".lower()
                    score = 0.0
                    pos_ratio = cur_t / max(1.0, total_dur)
                    if 0.60 <= pos_ratio <= 0.86:
                        score += 3.0
                    elif 0.12 <= pos_ratio <= 0.25:
                        score += 2.0
                    for kw in peak_kw:
                        if kw in txt:
                            score += 2.5
                    dlg = clean_spoken_text(sc_i.get('dialogue', ''))
                    if dlg:
                        score += 2.0 + dlg.count('!') * 1.5 + dlg.count('?') * 1.5
                    if it['is_song']:
                        score -= 1.5
                    if score > best_score:
                        best_score = score
                        teaser_start = cur_t
                cur_t += cdur
                if smooth_flow and k < len(active_items) - 1:
                    _, td = pick_cinema_transition(it, active_items[k + 1], k == 0, active_items[k + 1]['is_bookend'])
                    cur_t -= min(td, max(0.08, min(cdur, active_items[k + 1]['dur']) * 0.25))
        fade_out_t = round(max(1.0, teaser_len - 0.5), 2)
        subprocess.run([
            'ffmpeg', '-y', '-ss', str(round(teaser_start, 2)), '-t', str(round(teaser_len, 2)),
            '-i', 'output/Full_Movie_4K.mp4',
            '-filter_complex', f'[0:v]split=2[bg][fg];[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:5[b];[fg]scale=1080:-2[f];[b][f]overlay=(W-w)/2:(H-h)/2,fade=t=in:st=0:d=0.25,fade=t=out:st={fade_out_t}:d=0.45[v]',
            '-af', f'afade=t=in:ss=0:d=0.25,afade=t=out:st={fade_out_t}:d=0.45',
            '-map', '[v]', '-map', '0:a', '-c:v', 'libx264', '-crf', '20', '-preset', 'fast', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', 'output/Shorts_Teaser_9x16.mp4'
        ], check=True)
        print(f'Generated Peak-Hook 20s 9:16 Shorts Teaser from {teaser_start:.2f}s!')

        # Auto-cut 3 distinct promotional 9:16 Shorts/Reels (Opening Hook, Mid-Twist, Climax Hook)
        promo_specs = [
            ('output/Shorts_01_OpeningHook_9x16.mp4', min(8.0, max(0.0, full_dur * 0.05)), 22.0),
            ('output/Shorts_02_MidTwist_9x16.mp4', max(0.0, full_dur * 0.45), 22.0),
            ('output/Shorts_03_ClimaxHook_9x16.mp4', max(0.0, full_dur * 0.75), 22.0),
        ]
        for out_p, p_start, p_len in promo_specs:
            if full_dur >= p_start + 10.0:
                actual_len = min(p_len, max(8.0, full_dur - p_start - 1.0))
                fo = max(0.5, actual_len - 0.45)
                try:
                    subprocess.run([
                        'ffmpeg', '-y', '-ss', str(round(p_start, 2)), '-t', str(round(actual_len, 2)),
                        '-i', 'output/Full_Movie_4K.mp4',
                        '-filter_complex', f'[0:v]split=2[bg][fg];[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=20:5[b];[fg]scale=1080:-2[f];[b][f]overlay=(W-w)/2:(H-h)/2,fade=t=in:st=0:d=0.25,fade=t=out:st={fo:.2f}:d=0.45[v]',
                        '-af', f'afade=t=in:ss=0:d=0.25,afade=t=out:st={fo:.2f}:d=0.45',
                        '-map', '[v]', '-map', '0:a', '-c:v', 'libx264', '-crf', '21', '-preset', 'fast', '-pix_fmt', 'yuv420p',
                        '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out_p
                    ], check=True)
                    print(f'Generated Promo Short: {out_p} ({p_start:.1f}s, {actual_len:.1f}s)')
                except Exception as pe:
                    print(f'Promo short skipped ({out_p}):', pe)
except Exception as se:
    print('Shorts Teaser skipped:', se)

thumb_prompt = yt.get('thumbnailConcept') or f"Dramatic cinematic movie poster scene for {project_title}"
thumb_clean_prompt = f"16:9 ultra-dramatic high-CTR YouTube movie thumbnail background, intense emotional close-up expression with vibrant rim lighting and dark atmospheric lower-third space, strictly NO text, NO letters, NO words, NO logos: {thumb_prompt}"
thumb_refs = [c['raw_url'] for c in char_entries[:1] if c.get('raw_url') and os.path.exists(c['file']) and os.path.getsize(c['file']) > 10000]
fetch_scene_image(thumb_clean_prompt, 'output/Thumbnail_bg.png', 9999, project_title, ref_urls=thumb_refs)
try:
    bg_im = ImageOps.fit(Image.open('output/Thumbnail_bg.png').convert('RGBA'), (1280, 720), method=Image.Resampling.LANCZOS)
    # Dark bottom vignette for crisp title readability on mobile YouTube feeds
    grad = Image.new('RGBA', (1280, 720), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(grad)
    for yy in range(360, 720):
        alpha = int(215 * ((yy - 360) / 360.0) ** 1.35)
        gdraw.line([(0, yy), (1280, yy)], fill=(6, 10, 20, alpha))
    bg_im = Image.alpha_composite(bg_im, grad)
    if project_title:
        ttl_png = 'output/thumb_title.png'
        sub_txt = f"{job.get('projectGenre', '4K AI Cinema')}  •  4K"
        build_cinematic_title_png(ttl_png, project_title, sub_txt, str(job.get('projectGenre', '')))
        if os.path.exists(ttl_png):
            ov = Image.open(ttl_png).convert('RGBA').resize((1280, 720), Image.Resampling.LANCZOS)
            # Shift title overlay slightly down into the lower third for YouTube Thumbnail composition
            shifted = Image.new('RGBA', (1280, 720), (0, 0, 0, 0))
            shifted.paste(ov, (0, 145), ov)
            bg_im = Image.alpha_composite(bg_im, shifted)
    bg_im.convert('RGB').save('output/Thumbnail.png', format='PNG')
    print('Generated High-CTR Theatrical Thumbnail.png!')
except Exception as te:
    print('Thumbnail composite fallback:', te)
    if os.path.exists('output/Thumbnail_bg.png'):
        shutil.copy2('output/Thumbnail_bg.png', 'output/Thumbnail.png')
print('4K Master Render Complete!')
