# Ridesync Catalog — personal hybrid starter

This package adds a private, persistent video + GPX Catalog to the existing single-file Ridesync app.

## What is implemented

- A Catalog panel in `index.html` with Supabase email/password sign-in and account creation.
- Authenticated YouTube inspection using the YouTube Data API `videos.list` endpoint (`part=snippet`).
- Description URL extraction and basic classification (Komoot, Strava, Ride with GPS, Wikiloc, Garmin, direct GPX, other).
- Manual GPX upload, server-side XML/GPX validation and route statistics.
- Private GPX storage in Supabase Storage and personal ride metadata in Supabase Postgres.
- Catalog list, load, refresh and delete. Loading a ride feeds its GPX back into the existing `parseGpx()`/`buildGrid()` path and loads its YouTube video into the existing player.
- Per-user row-level security and per-user storage paths.

**Not implemented in this first slice:** automatic GPX downloads from Komoot/Strava/etc. The app detects links but does not bypass authentication, access controls, or provider terms. Manual GPX upload is the reliable first import path. Provider-specific OAuth/export integrations can be added later.

## 1. Create Supabase project

1. Create a Supabase project.
2. In **SQL Editor**, run `supabase/schema.sql`.
3. In **Project Settings → API**, copy the Project URL and publishable key (or legacy anon key). Never use a secret/service-role key in the browser.
4. In **Authentication → Providers → Email**, enable email/password sign-in. Configure the site's URL and allowed redirect URLs for your Ridesync domain. If email confirmation is enabled, new users must confirm before signing in.
5. Keep the `gpx-routes` bucket private. The SQL creates it and its user-folder policies.

## 2. Configure the frontend

Open `index.html` and replace the public config near the top of the scripts:

```js
window.RIDESYNC_CONFIG = window.RIDESYNC_CONFIG || {
  supabaseUrl: 'https://YOUR_PROJECT.supabase.co',
  supabaseAnonKey: 'YOUR_SUPABASE_PUBLISHABLE_OR_ANON_KEY',
  apiBase: ''
};
```

Leave `apiBase` empty if Caddy proxies `/api/*` on the same origin to the API container. Otherwise set it to the API origin, e.g. `https://api.example.com` (then configure CORS accordingly).

The Supabase URL and publishable/anon key are public client credentials. **Never place a Supabase secret/service-role key or YouTube API key in this HTML file.**

## 3. Create YouTube Data API key

In Google Cloud Console, create/select a project, enable **YouTube Data API v3**, and create an API key. Restrict it to YouTube Data API v3. Put it only in the API container's `.env` file.

Public video metadata lookup by video ID can use an API key; private video/owner-only data requires OAuth and is not part of this feature.

## 4. Deploy API on the Proxmox Docker VM

Copy this directory to your Ubuntu Docker VM, then:

```bash
cp .env.example .env
nano .env
```

Set:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY` (same publishable/anon key used by the frontend)
- `YOUTUBE_API_KEY`
- `CORS_ORIGINS` to your exact Ridesync website origin, e.g. `https://ridesync.example.com`

Then start it:

```bash
docker compose up -d --build
docker compose logs -f ridesync-api
curl http://127.0.0.1:8787/health
```

The Compose file publishes port 8787 on the VM. Since your Caddy may run in a separate LXC, restrict access to this port with your firewall to the Caddy LXC's IP. Do not expose port 8787 directly to the public internet.

## 5. Caddy reverse proxy

Add this inside the existing Ridesync site's Caddy site block. Replace the upstream IP with the Docker VM's LAN IP:

```caddy
handle /api/* {
    reverse_proxy 192.168.1.50:8787
}
```

Keep your existing static-file handler for the Ridesync frontend. This preserves the `/api` prefix expected by the Fastify server and lets the browser use same-origin requests with `apiBase: ''`.

If Caddy and Docker run on the same host, use `127.0.0.1:8787` instead.

## 6. First test

1. Open Ridesync and expand **Catalog**.
2. Create an account or sign in.
3. Paste a public YouTube URL and select **Inspect**.
4. Check the detected links and choose the route source.
5. Select the corresponding GPX file and save.
6. Confirm the new ride appears under **My rides**.
7. Select **Load**. The video and GPX should load into the existing app; check the elevation profile before starting a ride.

## API endpoints

- `GET /health`
- `POST /api/youtube/inspect`
- `GET /api/catalog`
- `POST /api/catalog` (multipart: `gpx` plus metadata fields)
- `GET /api/catalog/:id/gpx` (returns a short-lived signed URL)
- `PATCH /api/catalog/:id` (title only in this starter)
- `DELETE /api/catalog/:id`

All `/api/*` endpoints require a Supabase access token. The API validates the token with Supabase Auth and uses the user's JWT for database and Storage requests so RLS remains active.

## Notes / limitations

- One Catalog entry per YouTube video per user in this first version.
- The GPX is stored as the original uploaded file; route statistics are calculated server-side.
- The Catalog is private per account. No public/community catalog is created.
- API key quotas apply to YouTube Data API requests.
- Set strong Supabase Auth password/rate-limit policies and keep the API reachable only through Caddy/firewall rules.
