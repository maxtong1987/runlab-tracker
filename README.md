# RunLab Tracker

A lightweight, self-hosted, single-user running & endurance analytics dashboard powered directly by the **Google Health API v4** (Fitbit & Pixel Watch).

- **Dashboard**: Daily readiness (RHR, HRV, sleep stages, skin temp, VO2max), fitness/fatigue/form (CTL/ATL/TSB), aerobic efficiency (`EF_HRR`), and running dynamics (cadence, stride length, vertical oscillation, ground contact time).
- **Workout Inspector**: Per-second GPS route, pace/HR charts (with LTTB smoothing), 1 km splits, and 1-minute cadence/stride breakdown.
- **Multi-Year Career Archive**: Full Fitbit / Google Health history, all-time PR board, yearly/monthly mileage, quarterly `EF_HRR` arc, and multi-year cardiac & fitness remodeling.
- **Race Prep & IG Share Studio**: Half marathon negative-split & fueling planner, plus Strava-style 1080p PNG cards and transparent story stickers.
- **Zero cloud backend**: Pure Python 3 stdlib container (~124 MB). All credentials, workouts, and caches stay locally in `./data/`.

---

## Screenshots

*(Captured with synthetic demo data in Dark / Stride Ember theme — 5 visual themes and Dark/Light mode are switchable in real time.)*

### Dashboard — Readiness, Fitness/Fatigue (TRIMP) & Sleep Stages
![RunLab Dashboard](docs/screenshots/dashboard.png)

### Workout Inspector — Per-Second Pace/HR & Intraday Running Dynamics
![RunLab Workout Inspector](docs/screenshots/inspector.png)

### Multi-Year Career Archive — Lifetime Volume, PR Board & EF_HRR Arc
![RunLab Career Archive](docs/screenshots/career.png)

### Instagram Share Studio — 1080p Strava-Style Cards & Transparent Stickers
![RunLab Instagram Share Studio](docs/screenshots/share-studio.png)

---

## 1. Quick Start (Docker)

```bash
# Optional: set your local timezone (default: Asia/Taipei)
export TZ="America/Los_Angeles"

docker compose up -d --build
```

Open **http://localhost:8765** in your browser.

*(Also works over LAN / Tailscale since the container binds `0.0.0.0:8765`. Note: Google OAuth sign-in itself must be initiated from `http://localhost:8765` unless you add additional redirect URIs.)*

### Using Podman instead of Docker
```bash
podman build --format docker -t runlab-tracker:latest .
podman run -d --name runlab-tracker --restart=unless-stopped \
  -p 0.0.0.0:8765:8765 \
  -e TZ="Asia/Taipei" \
  -v "$PWD/data:/app/data" \
  runlab-tracker:latest
```

---

## 2. Connect Google Health API

RunLab reads your Fitbit / Pixel Watch workouts and biometrics directly from `health.googleapis.com/v4` using OAuth 2.0.

### Option A — Joining a Friend's Google Cloud App (Fastest)
1. Ask the app owner to add your Gmail address under **Google Cloud Console → APIs & Services → OAuth consent screen → Test users**.
2. Ask them for their `google_oauth_client.json` file *(contains only the app client ID/secret—never their personal tokens)*.
3. In RunLab, click the **Settings (gear)** icon → **Upload OAuth JSON** → select `google_oauth_client.json`.

### Option B — Create Your Own Google Cloud App (Fully Independent)
1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create a free project.
2. Enable **Google Health API** (`health.googleapis.com`).
3. Configure **OAuth consent screen** (External → Testing) and add your own Gmail address under **Test users**.
4. Under **Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized redirect URI: `http://localhost:8765/api/google-health/callback`
5. Download the client JSON and upload it in RunLab via **Settings (gear) → Upload OAuth JSON** (or save it directly to `./data/google_oauth_client.json`).

---

## 3. First-Run Sync

1. Open **http://localhost:8765** and click **Connect Google Health** to authorize read-only access (activity, health metrics, GPS location, and sleep).
2. RunLab automatically syncs your last 30 days of workouts and biometrics.
3. Open the **Career** tab (or **Settings → Backfill Career**) and click **Backfill Full Career History** to import your entire multi-year Fitbit/Google Health archive and cardiac remodeling trends.
4. In **Settings → Athlete & Goal Profile**, set your race goal, annual mileage target, age, and fallback resting HR.

> **Note on Google OAuth Testing Mode:** Google expires Testing-mode refresh tokens after 7 days. When that happens, just click **Connect Google Health** again—all previously cached workouts and career data remain intact.

---

## 4. Data & Privacy

Everything is stored locally in `./data/` (mounted to `/app/data` inside the container, never baked into the Docker image):

- `google_oauth_client.json` & `google_health_tokens.json` (`chmod 600`)
- `workouts.json`, `plan.json`, `biometrics.json`
- `gh_archive_meta.json`, `career_biometrics.json`, and `tcx/`

To back up or move RunLab to another machine, simply copy the `./data/` folder. To share the app with a friend, share the repository **without** `./data/`.

> **Security & Network Note:** RunLab is designed as an unauthenticated single-user app for a trusted home LAN or private Tailscale network. If you run it on untrusted or public Wi-Fi, change the port binding in `docker-compose.yml` from `0.0.0.0:8765:8765` to `127.0.0.1:8765:8765` so only your local machine can reach it.

---

## 5. Install as an App (PWA)

RunLab includes full Progressive Web App support (`manifest.webmanifest`, standard + maskable PNG icons, app shortcuts, and an offline-capable Service Worker):

- **Desktop (Chrome / Edge / Brave)**: Open `http://localhost:8765` and click the **Install** button in the top bar (or the browser address bar install icon).
- **Mobile (Android / iOS)**: Browsers require HTTPS for remote PWA install — expose RunLab over HTTPS via Tailscale Serve (`tailscale serve --bg http://127.0.0.1:8765`) or a reverse proxy, then choose **Install app** (Android) or **Share → Add to Home Screen** (iOS Safari).
