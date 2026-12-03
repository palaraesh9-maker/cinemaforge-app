# CinemaForge Full-Stack (GitHub + Render.com + Cron Job + APK)

## 1. Push to GitHub
Create a new GitHub repository and push all files in this folder.

## 2. Deploy Free on Render.com
1. Create a new **Web Service** on Render.com connected to your GitHub repo.
2. Build Command: `npm install`
3. Start Command: `npm start`
4. (Optional) Add environment variable `YOUTUBE_API_KEY` (free from Google Cloud Console) so the built-in Cron Job fetches live Indian YouTube Film & Animation trends every 6 hours.

## 3. Build Android APK
Once your Render URL is live (e.g. `https://cinemaforge-studio.onrender.com`), open any free PWA/WebView APK builder (such as PWABuilder or Capacitor) with your live URL and `public/manifest.json` to generate your Android `.apk`.
