import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { createClient } from '@supabase/supabase-js';
import { createHash, randomUUID } from 'node:crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

const required = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'YOUTUBE_API_KEY'];
for (const key of required) if (!process.env[key]) console.warn(`Missing environment variable: ${key}`);
const app = Fastify({ logger: true, bodyLimit: 2 * 1024 * 1024 });
await app.register(cors, {
  origin: (origin, cb) => {
    const allowed = (process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!origin || allowed.includes(origin)) return cb(null, true);
    cb(new Error('Origin not allowed'), false);
  },
  credentials: false,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
});
await app.register(multipart, { limits: { fileSize: 12 * 1024 * 1024, files: 1, fields: 12 } });
await app.register(rateLimit, { max: 60, timeWindow: '1 minute' });

const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', processEntities: true });
const apiError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function videoIdFrom(input = '') {
  const value = String(input).trim();
  if (/^[\w-]{11}$/.test(value)) return value;
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtu.be') return u.pathname.split('/').filter(Boolean)[0]?.slice(0, 11) || null;
    if (host === 'youtube.com' || host === 'music.youtube.com') {
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const match = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/);
      if (match) return match[1];
    }
  } catch {}
  return null;
}

function playlistIdFrom(input = '') {
  const value = String(input).trim();
  if (/^[\w-]{10,}$/.test(value)) return value;
  try {
    const u = new URL(value);
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtube.com' || host === 'music.youtube.com') {
      const list = u.searchParams.get('list');
      if (list && /^[\w-]{10,}$/.test(list)) return list;
    }
  } catch {}
  return null;
}
async function youtubeApi(resource, params) {
  const endpoint = new URL(`https://youtube.googleapis.com/youtube/v3/${resource}`);
  endpoint.search = new URLSearchParams({ ...params, key: process.env.YOUTUBE_API_KEY });
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.json()).error?.message || ''; } catch {}
    throw apiError(502, `YouTube API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}.`);
  }
  return response.json();
}
function videoPayload(item) {
  const id = item.id;
  const s = item.snippet || {};
  const thumbs = s.thumbnails || {};
  const thumbnail = thumbs.maxres?.url || thumbs.standard?.url || thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url || null;
  return {
    video_id: id,
    url: `https://www.youtube.com/watch?v=${id}`,
    title: s.title || '',
    channel_name: s.channelTitle || '',
    description: s.description || '',
    thumbnail_url: thumbnail,
    links: extractLinks(s.description || '')
  };
}

function classifyUrl(raw) {
  let u; try { u = new URL(raw); } catch { return 'other'; }
  const h = u.hostname.toLowerCase();
  if (/komoot\./.test(h)) return 'komoot';
  if (/(^|\.)strava\.com$/.test(h)) return 'strava';
  if (/(^|\.)ridewithgps\.com$/.test(h)) return 'ridewithgps';
  if (/(^|\.)wikiloc\.com$/.test(h)) return 'wikiloc';
  if (/(^|\.)garmin\.com$/.test(h) || /connect\.garmin\./.test(h)) return 'garmin';
  if (/\.gpx(?:$|[?#])/i.test(raw) || /\.gpx$/i.test(u.pathname)) return 'direct-gpx';
  return 'other';
}
function extractLinks(description = '') {
  const found = new Map();
  const candidates = description.match(/https?:\/\/[^\s<>"']+/gi) || [];
  for (let raw of candidates) {
    raw = raw.replace(/[),.;\]}]+$/g, '');
    try {
      const u = new URL(raw);
      if (!['http:', 'https:'].includes(u.protocol)) continue;
      const source = classifyUrl(u.href);
       if (source !== 'other' && !found.has(u.href)) found.set(u.href, { url: u.href, source });
    } catch {}
  }
  return [...found.values()];
}
function inspectGpx(buffer) {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (text.length > 12 * 1024 * 1024) throw apiError(413, 'GPX file is too large (12 MB maximum).');
  if (!/<(?:\w+:)?gpx\b/i.test(text) || XMLValidator.validate(text) !== true) throw apiError(400, 'The uploaded file is not valid GPX XML.');
  const parsed = xmlParser.parse(text);
  const gpx = parsed.gpx;
  if (!gpx) throw apiError(400, 'The uploaded XML does not contain a GPX document.');
  const points = [];
  const push = p => { if (!p) return; for (const x of (Array.isArray(p) ? p : [p])) if (x && Number.isFinite(Number(x['@_lat'])) && Number.isFinite(Number(x['@_lon']))) points.push(x); };
  const tracks = Array.isArray(gpx.trk) ? gpx.trk : gpx.trk ? [gpx.trk] : [];
  for (const trk of tracks) for (const seg of (Array.isArray(trk.trkseg) ? trk.trkseg : trk.trkseg ? [trk.trkseg] : [])) push(seg.trkpt);
  if (!points.length) push(gpx.rte?.rtept);
  if (points.length < 2) throw apiError(400, 'No usable GPX track points found.');
  const rad = n => n * Math.PI / 180;
  let distance = 0, ascent = 0, eleCount = 0, timeCount = 0, previous = null;
  for (const p of points) {
    const lat = Number(p['@_lat']), lon = Number(p['@_lon']);
    if (previous) {
      const dLat = rad(lat - previous.lat), dLon = rad(lon - previous.lon);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(previous.lat)) * Math.cos(rad(lat)) * Math.sin(dLon / 2) ** 2;
      distance += 6371008.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      if (Number.isFinite(previous.ele) && Number.isFinite(Number(p.ele)) && Number(p.ele) > previous.ele) ascent += Number(p.ele) - previous.ele;
    }
    const ele = p.ele == null ? NaN : Number(p.ele);
    if (Number.isFinite(ele)) eleCount++;
    if (p.time && !Number.isNaN(Date.parse(p.time))) timeCount++;
    previous = { lat, lon, ele };
  }
  return { distance_m: Math.round(distance), elevation_gain_m: Math.round(ascent), has_elevation: eleCount >= points.length * 0.5, has_timestamps: timeCount >= points.length * 0.9, point_count: points.length };
}

async function userContext(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw apiError(401, 'Sign in to use your Catalog.');
  const client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    global: { headers: { Authorization: `Bearer ${token}` } }
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data?.user) throw apiError(401, 'Your session has expired. Please sign in again.');
  return { client, user: data.user };
}

app.get('/health', async () => ({ ok: true, service: 'ridesync-catalog-api', version: '0.1.0' }));
app.post('/api/youtube/inspect', async (req, reply) => {
  await userContext(req);
  const id = videoIdFrom(req.body?.url || req.body?.videoId);
  if (!id) throw apiError(400, 'Enter a valid YouTube video URL or 11-character video ID.');
  if (!process.env.YOUTUBE_API_KEY) throw apiError(503, 'YouTube API is not configured on the server yet.');
  const body = await youtubeApi('videos', { part: 'snippet', id });
  const item = body.items?.[0];
  if (!item) throw apiError(404, 'YouTube could not find public metadata for that video.');
  return reply.send(videoPayload(item));
});

app.post('/api/youtube/playlist', async (req, reply) => {
  await userContext(req);
  if (!process.env.YOUTUBE_API_KEY) throw apiError(503, 'YouTube API is not configured on the server yet.');
  const playlistId = playlistIdFrom(req.body?.url || req.body?.playlistId);
  if (!playlistId) throw apiError(400, 'Enter a valid YouTube playlist URL containing a valid playlist ID in its list= parameter.');

  // Inspect up to 200 playlist entries to keep API quota and response size predictable.
  const maxItems = 200;
  const videoIds = [];
  let pageToken;
  let truncated = false;
  do {
    const params = { part: 'snippet,contentDetails', playlistId, maxResults: '50' };
    if (pageToken) params.pageToken = pageToken;
    const page = await youtubeApi('playlistItems', params);
    for (const entry of (page.items || [])) {
      const id = entry.contentDetails?.videoId || entry.snippet?.resourceId?.videoId;
      if (id && !videoIds.includes(id)) videoIds.push(id);
      if (videoIds.length >= maxItems) break;
    }
    pageToken = page.nextPageToken;
    if (videoIds.length >= maxItems) {
      truncated = !!pageToken;
      break;
    }
  } while (pageToken);

  if (!videoIds.length) throw apiError(404, 'No accessible videos were found in that playlist.');

  // YouTube videos.list accepts up to 50 IDs per request.
  const details = [];
  for (let i = 0; i < videoIds.length; i += 50) {
    const batch = videoIds.slice(i, i + 50);
    const body = await youtubeApi('videos', { part: 'snippet', id: batch.join(',') });
    details.push(...(body.items || []));
  }
  const byId = new Map(details.map(item => [item.id, videoPayload(item)]));
  const items = videoIds.map(id => byId.get(id)).filter(Boolean);
  return reply.send({ playlist_id: playlistId, items, total: items.length, truncated });
});

app.get('/api/catalog', async req => {
  const { client } = await userContext(req);
  const { data, error } = await client.from('rides').select('id,youtube_video_id,youtube_url,title,channel_name,thumbnail_url,route_source,route_source_url,distance_m,elevation_gain_m,has_elevation,has_timestamps,created_at,updated_at').order('created_at', { ascending: false });
  if (error) throw apiError(400, error.message);
  return { rides: data || [] };
});

app.post('/api/catalog', async (req, reply) => {
  const { client, user } = await userContext(req);
  const fields = {};
  let file = null;
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      if (part.fieldname !== 'gpx') { await part.toBuffer(); continue; }
      file = { filename: part.filename, mimetype: part.mimetype, buffer: await part.toBuffer() };
    } else fields[part.fieldname] = part.value;
  }
  if (!file?.buffer?.length) throw apiError(400, 'Choose a GPX file before saving.');
  const videoId = videoIdFrom(fields.youtube_url || fields.youtube_video_id);
  if (!videoId) throw apiError(400, 'A valid YouTube video URL is required.');
  const stats = inspectGpx(file.buffer);
  const hash = createHash('sha256').update(file.buffer).digest('hex');
  const id = randomUUID();
  const path = `${user.id}/${id}.gpx`;
  const { error: uploadError } = await client.storage.from('gpx-routes').upload(path, file.buffer, { contentType: 'application/gpx+xml', upsert: false });
  if (uploadError) throw apiError(400, `GPX upload failed: ${uploadError.message}`);
  const record = {
    id, user_id: user.id, youtube_video_id: videoId, youtube_url: `https://www.youtube.com/watch?v=${videoId}`,
    title: String(fields.title || 'Untitled ride').slice(0, 180), channel_name: String(fields.channel_name || '').slice(0, 180),
    thumbnail_url: fields.thumbnail_url || null, route_source: String(fields.route_source || 'manual').slice(0, 40),
    route_source_url: fields.route_source_url || null, gpx_storage_path: path, gpx_sha256: hash,
    distance_m: stats.distance_m, elevation_gain_m: stats.elevation_gain_m,
    has_elevation: stats.has_elevation, has_timestamps: stats.has_timestamps, point_count: stats.point_count
  };
  const { data, error } = await client.from('rides').insert(record).select('id,youtube_video_id,youtube_url,title,channel_name,thumbnail_url,route_source,route_source_url,distance_m,elevation_gain_m,has_elevation,has_timestamps,created_at,updated_at').single();
  if (error) {
    await client.storage.from('gpx-routes').remove([path]);
    if (error.code === '23505') throw apiError(409, 'That video is already in your Catalog.');
    throw apiError(400, error.message);
  }
  return reply.code(201).send({ ride: data });
});

app.get('/api/catalog/:id/gpx', async req => {
  const { client } = await userContext(req);
  const { data: row, error } = await client.from('rides').select('gpx_storage_path').eq('id', req.params.id).single();
  if (error || !row) throw apiError(404, 'Catalog ride not found.');
  const { data, error: signedError } = await client.storage.from('gpx-routes').createSignedUrl(row.gpx_storage_path, 60);
  if (signedError) throw apiError(400, signedError.message);
  return { url: data.signedUrl };
});

app.patch('/api/catalog/:id', async req => {
  const { client } = await userContext(req);
  const allowed = {};
  if (typeof req.body?.title === 'string') allowed.title = req.body.title.slice(0, 180);
  if (!Object.keys(allowed).length) throw apiError(400, 'No editable fields supplied.');
  const { data, error } = await client.from('rides').update(allowed).eq('id', req.params.id).select('id,title').single();
  if (error || !data) throw apiError(404, error?.message || 'Catalog ride not found.');
  return { ride: data };
});

app.delete('/api/catalog/:id', async req => {
  const { client } = await userContext(req);
  const { data: row, error: findError } = await client.from('rides').select('id,gpx_storage_path').eq('id', req.params.id).single();
  if (findError || !row) throw apiError(404, 'Catalog ride not found.');
  const { error } = await client.from('rides').delete().eq('id', req.params.id);
  if (error) throw apiError(400, error.message);
  if (row.gpx_storage_path) {
    const { error: storageError } = await client.storage.from('gpx-routes').remove([row.gpx_storage_path]);
    if (storageError) req.log.error({ err: storageError }, 'Catalog row deleted but GPX cleanup failed');
  }
  return { ok: true };
});

app.setErrorHandler((error, req, reply) => {
  req.log.error(error);
  reply.code(error.statusCode || 500).send({ error: error.statusCode ? error.message : 'Unexpected server error.' });
});
const port = Number(process.env.PORT || 8787);
await app.listen({ port, host: '0.0.0.0' });
