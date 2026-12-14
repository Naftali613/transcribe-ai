// Receives an audio file from the app and transcribes it.
// Order of engines (first one that works wins):
//   1. Gemini 3.5 Transcribe   – dedicated speech-to-text model, best for Hebrew
//   2. Gemini Flash            – general model with a strict "transcribe only" prompt
//   3. Groq Whisper large-v3   – the original engine, kept as a backup
// API keys live only in Netlify env vars (GEMINI_API_KEY, GROQ_API_KEY) — never in the browser.

const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const GEMINI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
const GEMINI_FLASH_MODEL = 'gemini-flash-latest';
const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_MODEL = 'whisper-large-v3';

const TOTAL_BUDGET_MS = 54_000; // Netlify sync functions stop at 60s
const GROQ_RESERVE_MS = 14_000; // keep time for the backup engine

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });

const env = (k) => Netlify.env.get(k) || process.env[k];

class EngineError extends Error {
  constructor(engine, status, detail) {
    super(`${engine} ${status}`);
    this.engine = engine;
    this.status = status;
    this.detail = detail;
  }
}

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), Math.max(1000, ms));
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// WhatsApp voice notes come as .opus / "audio/ogg; codecs=opus"; app recordings as webm.
function normalize(file) {
  let name = file.name || 'audio.ogg';
  if (/\.opus$/i.test(name)) name = name.replace(/\.opus$/i, '.ogg');
  if (!/\.[a-z0-9]{2,4}$/i.test(name)) name += '.ogg';
  let mime = (file.type || '').split(';')[0].trim().toLowerCase();
  const ext = name.split('.').pop().toLowerCase();
  const byExt = { ogg: 'audio/ogg', oga: 'audio/ogg', webm: 'audio/webm', m4a: 'audio/mp4', mp4: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac', flac: 'audio/flac', amr: 'audio/amr' };
  if (!mime || mime === 'application/octet-stream' || mime === 'application/ogg' || mime === 'audio/opus') mime = byExt[ext] || 'audio/ogg';
  return { name, mime };
}

function textFromGemini(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  let text = parts.map((p) => p.text || '').join('').trim();
  if (!text) {
    // Some responses carry the transcript under audioTranscription instead of text
    const tx = parts.find((p) => p.audioTranscription)?.audioTranscription;
    if (tx?.text) text = String(tx.text).trim();
    else if (Array.isArray(tx?.words)) text = tx.words.map((w) => w.word).join(' ').trim();
  }
  return text;
}

async function geminiCall(model, body, key, ms) {
  const res = await fetchWithTimeout(
    `${GEMINI_BASE}/v1beta/models/${model}:generateContent`,
    { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    ms,
  );
  const raw = await res.text();
  if (!res.ok) throw new EngineError(model, res.status, raw.slice(0, 400));
  let data;
  try { data = JSON.parse(raw); } catch { throw new EngineError(model, 502, 'bad json'); }
  const text = textFromGemini(data);
  if (!text) {
    const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || 'empty';
    throw new EngineError(model, 502, `no text (${reason})`);
  }
  return text;
}

// Upload through the Files API (the documented way to pass audio to gemini-3.5-transcribe).
async function geminiUpload(bytes, mime, key, ms) {
  const start = await fetchWithTimeout(
    `${GEMINI_BASE}/upload/v1beta/files`,
    {
      method: 'POST',
      headers: {
        'x-goog-api-key': key,
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(bytes.byteLength),
        'X-Goog-Upload-Header-Content-Type': mime,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ file: { display_name: 'voice-note' } }),
    },
    ms,
  );
  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!start.ok || !uploadUrl) throw new EngineError('files-api', start.status, (await start.text().catch(() => '')).slice(0, 300));
  const up = await fetchWithTimeout(
    uploadUrl,
    {
      method: 'POST',
      headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize', 'Content-Length': String(bytes.byteLength) },
      body: bytes,
    },
    ms,
  );
  const info = await up.json().catch(() => null);
  if (!up.ok || !info?.file?.uri) throw new EngineError('files-api', up.status, JSON.stringify(info).slice(0, 300));
  return info.file; // { uri, name, mimeType, state }
}

async function geminiTranscribe({ bytes, mime, lang, key, deadline, cleanup }) {
  const languageCodes = [lang === 'en' ? 'en-US' : 'he-IL'];
  const transcriptionConfig = { languageCodes, mode: 'SMART' };
  const left = () => deadline - Date.now() - GROQ_RESERVE_MS;
  const b64 = Buffer.from(bytes).toString('base64');
  const errors = [];

  // 1a. Dedicated model, audio inline (single request – fastest when supported)
  try {
    return await geminiCall(GEMINI_TRANSCRIBE_MODEL, {
      contents: [{ parts: [{ inlineData: { mimeType: mime, data: b64 } }] }],
      generationConfig: { audioTranscriptionConfig: transcriptionConfig },
    }, key, left());
  } catch (e) { errors.push(e); }

  // 1b. Dedicated model via Files API – only if 1a was refused as a bad request
  const refused = errors[0] instanceof EngineError && errors[0].status === 400;
  if (refused && left() > 8000) {
    try {
      const f = await geminiUpload(bytes, mime, key, left());
      cleanup.push(f.name);
      return await geminiCall(GEMINI_TRANSCRIBE_MODEL, {
        contents: [{ parts: [{ fileData: { fileUri: f.uri, mimeType: f.mimeType || mime } }] }],
        generationConfig: { audioTranscriptionConfig: transcriptionConfig },
      }, key, left());
    } catch (e) { errors.push(e); }
  }

  // 2. General Flash model with a strict prompt
  if (left() > 6000) {
    try {
      const langName = lang === 'en' ? 'English' : 'Hebrew';
      return await geminiCall(GEMINI_FLASH_MODEL, {
        contents: [{
          parts: [
            { inlineData: { mimeType: mime, data: b64 } },
            { text: `Transcribe this ${langName} audio exactly, word for word, in ${langName}. Add normal punctuation. Output ONLY the transcript text — no speaker labels, no timestamps, no translation, no summary, no comments. If there is no speech, output nothing.` },
          ],
        }],
        generationConfig: { temperature: 0 },
      }, key, left());
    } catch (e) { errors.push(e); }
  }

  const last = errors[errors.length - 1] || new EngineError('gemini', 504, 'no time left');
  last.all = errors;
  throw last;
}

async function groqTranscribe({ file, name, lang, key, deadline }) {
  const out = new FormData();
  const ext = (name.split('.').pop() || 'ogg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'ogg';
  out.append('file', file, `audio.${ext}`);
  out.append('model', GROQ_MODEL);
  out.append('language', lang);
  out.append('response_format', 'json');
  out.append('temperature', '0');
  const res = await fetchWithTimeout(GROQ_URL, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: out }, deadline - Date.now());
  if (!res.ok) throw new EngineError('groq', res.status, (await res.text().catch(() => '')).slice(0, 400));
  const data = await res.json();
  return (data.text || '').trim();
}

async function deleteGeminiFiles(names, key) {
  await Promise.all(names.map((n) =>
    fetch(`${GEMINI_BASE}/v1beta/${n}`, { method: 'DELETE', headers: { 'x-goog-api-key': key } }).catch(() => {}),
  ));
}

export default async (req, context) => {
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });
  const deadline = Date.now() + TOTAL_BUDGET_MS;

  const geminiKey = env('GEMINI_API_KEY');
  const groqKey = env('GROQ_API_KEY');
  if (!geminiKey && !groqKey) return json(500, { error: 'מפתח ה-API לא הוגדר בשרת.' });

  let form;
  try {
    form = await req.formData();
  } catch {
    return json(400, { error: 'הקובץ לא התקבל כראוי.' });
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') return json(400, { error: 'לא נשלח קובץ.' });
  const lang = form.get('lang') === 'en' ? 'en' : 'he';
  const { name, mime } = normalize(file);

  const cleanup = [];
  let lastErr = null;
  const trace = [];
  const note = (e) => trace.push(`${e.engine || '?'}:${e.status || e.name || '?'}:${String(e.detail || e.message || '').slice(0, 160)}`);
  console.log('[engine] request', mime, file.size, name.replace(/[^\x20-\x7e]/g, '?'));

  if (geminiKey) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const text = await geminiTranscribe({ bytes, mime, lang, key: geminiKey, deadline, cleanup });
      console.log('[engine] gemini ok', mime, file.size);
      return json(200, { text, engine: 'gemini' });
    } catch (e) {
      lastErr = e;
      (e.all && e.all.length ? e.all : [e]).forEach(note);
      console.error('[engine] gemini failed:', e.engine || '', e.status || '', e.detail || e.message);
    } finally {
      if (cleanup.length) {
        const p = deleteGeminiFiles(cleanup, geminiKey);
        if (context?.waitUntil) context.waitUntil(p);
      }
    }
  }

  if (groqKey) {
    try {
      const text = await groqTranscribe({ file, name, lang, key: groqKey, deadline });
      console.log('[engine] groq ok', mime, file.size);
      return json(200, { text, engine: 'groq' });
    } catch (e) {
      lastErr = e;
      note(e);
      console.error('[engine] groq failed:', e.status || '', e.detail || e.message);
    }
  }

  const status = lastErr?.status;
  if (status === 429) return json(429, { error: 'הגעת למגבלת השימוש החינמית. נסה שוב בעוד כמה דקות.', trace });
  if (status === 413) return json(413, { error: 'הקובץ גדול מדי לתמלול.', trace });
  if (lastErr?.name === 'AbortError') return json(504, { error: 'התמלול לקח יותר מדי זמן. נסה הקלטה קצרה יותר.', trace });
  return json(502, { error: 'התמלול נכשל. נסה שוב.', trace });
};

export const config = { path: '/api/transcribe' };
