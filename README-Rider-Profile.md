# Ridesync — Rider Profile & Route Readiness

This update is based on the latest supplied Ridesync frontend (`index.html`) and keeps the existing player, QZ, Catalog, playlist inspection, GPX, lap, fullscreen, ride recording and Intervals.icu upload flows in place.

## What's added

- A per-account Rider Profile section backed by Supabase Postgres.
- Rider weight, bike weight, height, FTP, LTHR, max HR, power-zone and HR-zone fields.
- Manual zone configuration for users who do not connect Intervals.icu.
- Import of cycling athlete/sport settings from Intervals.icu using the existing browser-stored API key.
- A route readiness estimate shown after loading a GPX, using distance, elevation gain, climbing density, steep sections, FTP/rider W/kg and combined rider+bike weight.
- Height is stored as profile information but does not directly affect the route score.

## Supabase migration (required once)

In Supabase → SQL Editor, run:

`supabase/rider-profile-migration.sql`

This creates `public.rider_profiles` with one row per authenticated user and Row Level Security policies restricting read/write access to that user's own row. It does not change the existing `rides` table or Storage bucket.

Users must sign in to their existing Ridesync Catalog account to save and sync their Rider Profile across devices. The app does not expose a service-role key.

## Intervals.icu import

1. Open Intervals.icu settings in Ridesync.
2. Enter the existing API key and athlete ID (or leave athlete ID as `0`).
3. Test the connection if desired.
4. Click **Import cycling profile & zones** in the Intervals.icu section.

The import reads the athlete endpoint and the `Ride` sport-settings endpoint. FTP and power-zone percentages are converted to watt boundaries; HR-zone boundaries are retained in bpm. Rider weight is imported when the athlete response supplies it. Bike weight and height remain manual profile fields.

Intervals.icu's sport-settings API exposes FTP, LTHR, max HR, power zones and HR zones. Power-zone boundaries are percentages of FTP, so the app converts them to watts for display and storage. References: Intervals.icu API access guide and sport-settings API reference.

## Route readiness model

The score is an advisory five-level heuristic, not a medical assessment or exact prediction of ride time/fatigue. It considers route distance, total ascent, ascent per kilometre, distance on gradients at/above 6%, maximum gradient, FTP/rider W/kg (when configured), and combined rider+bike mass. Routes without elevation data are marked as less reliable. The score is not sent to QZ and does not change trainer resistance.

## Deployment

- Replace the GitHub Pages `index.html` with the updated `index.html` in this package.
- No backend `server.js`, Dockerfile or package.json change is required for this feature; profile reads/writes use the existing Supabase JS client and RLS.
- Run the SQL migration before testing profile save/import.

No existing API routes are changed by this update.
