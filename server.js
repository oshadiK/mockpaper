require('dotenv').config({ quiet: true });
const express = require('express');
const multer = require('multer');
const path = require('path');
const AdmZip = require('adm-zip');
const mammoth = require('mammoth');
const { extractText, getDocumentProxy } = require('unpdf');
const Anthropic = require('@anthropic-ai/sdk');

const PORT = process.env.PORT || 3000;
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const MAX_CHARS = 120000;               // how much lecture text we send to Claude
const MAX_UNZIPPED_BYTES = 300 * 1024 * 1024; // zip-bomb guard

if (!process.env.ANTHROPIC_API_KEY) {require('dotenv').config({ quiet: true });
const express = require('express');
const multer = require('multer');
const path = require('path');
const AdmZip = require('adm-zip');
const mammoth = require('mammoth');
const { extractText, getDocumentProxy } = require('unpdf');
const { GoogleGenAI } = require('@google/genai');

const PORT = process.env.PORT || 3000;
const MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const MAX_CHARS = 120000;               // how much lecture text we send to Gemini
const MAX_UNZIPPED_BYTES = 300 * 1024 * 1024; // zip-bomb guard

if (!process.env.GEMINI_API_KEY) {
  console.warn('\n  GEMINI_API_KEY missing. Add it to your .env file.\n');
}

const ai = new GoogleGenAI();
const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 10 },
});

app.use(express.static(path.join(__dirname, 'public')));

/* ---------- 1. Pull text out of each kind of file ---------- */

const decodeXml = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
   .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function pptxToText(buffer) {
  const zip = new AdmZip(buffer);
  const slides = zip.getEntries()
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.entryName))
    .sort((a, b) => parseInt(a.entryName.match(/\d+/)[0]) - parseInt(b.entryName.match(/\d+/)[0]));
  return slides.map((e, i) => {
    const xml = e.getData().toString('utf8');
    // each paragraph <a:p> becomes a line, text lives in <a:t>
    const paras = xml.split('</a:p>').map((p) =>
      [...p.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => decodeXml(m[1])).join('')
    ).filter(Boolean);
    return `[Slide ${i + 1}]\n${paras.join('\n')}`;
  }).join('\n\n');
}

async function extract(name, buffer, depth, out, skipped, budget) {
  const ext = path.extname(name).toLowerCase();
  try {
    if (ext === '.pdf') {
      const pdf = await getDocumentProxy(new Uint8Array(buffer));
      const r = await extractText(pdf, { mergePages: true });
      out.push({ name, text: String(r.text) });
    } else if (ext === '.docx') {
      const r = await mammoth.extractRawText({ buffer });
      out.push({ name, text: r.value });
    } else if (ext === '.pptx') {
      out.push({ name, text: pptxToText(buffer) });
    } else if (ext === '.txt' || ext === '.md') {
      out.push({ name, text: buffer.toString('utf8') });
    } else if (ext === '.zip' && depth < 2) {
      const zip = new AdmZip(buffer);
      for (const e of zip.getEntries()) {
        if (e.isDirectory || e.entryName.startsWith('__MACOSX') || path.basename(e.entryName).startsWith('.')) continue;
        budget.used += e.header.size;
        if (budget.used > MAX_UNZIPPED_BYTES) throw new Error('Zip is too large when unpacked');
        await extract(e.entryName, e.getData(), depth + 1, out, skipped, budget);
      }
    } else {
      skipped.push(name);
    }
  } catch (err) {
    skipped.push(`${name} (${err.message})`);
  }
}

function combine(files) {
  const clean = files
    .map((f) => ({ ...f, text: f.text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() }))
    .filter((f) => f.text.length > 40);
  const total = clean.reduce((n, f) => n + f.text.length, 0);
  let truncated = false;
  const parts = clean.map((f) => {
    let t = f.text;
    if (total > MAX_CHARS) {
      const share = Math.floor((MAX_CHARS * f.text.length) / total);
      if (t.length > share) { t = t.slice(0, share); truncated = true; }
    }
    return `=== ${f.name} ===\n${t}`;
  });
  return { text: parts.join('\n\n'), fileCount: clean.length, truncated };
}

/* ---------- 2. Ask Gemini for the practice paper ---------- */

const LANG = {
  auto: 'Write in the same language as the lecture material.',
  en: 'Write everything in English.',
  si: 'Write everything in Sinhala (Unicode). Keep technical terms, names and formulas in English where students normally use them.',
};
const DIFF = {
  easy: 'Mostly recall and definition questions.',
  mixed: 'A balanced mix of recall, understanding and application questions.',
  hard: 'Mostly application, analysis and "why/how" questions that need real understanding.',
};

function buildPrompt(count, difficulty, language) {
  const mcq = Math.round(count * 0.55);
  const tf = Math.round(count * 0.18);
  const short = count - mcq - tf;
  return `You are an experienced university examiner. Using ONLY the lecture material the user provides, write a practice exam of exactly ${count} questions that a lecturer could realistically ask.

Mix: ${mcq} multiple-choice (4 options), ${tf} true/false, ${short} short-answer (answer in 1-3 sentences).
Difficulty: ${DIFF[difficulty] || DIFF.mixed}
${LANG[language] || LANG.auto}
Cover the whole material evenly, favour the most important concepts, never invent facts that are not in the material, and spread the correct option position across A-D.

Reply with JSON only, no markdown fences, in this exact shape:
{"title": "short title of the subject",
 "questions": [
  {"type": "mcq", "topic": "2-4 word topic", "question": "...", "options": ["A text","B text","C text","D text"], "correctIndex": 0, "explanation": "one or two sentences why"},
  {"type": "tf", "topic": "...", "question": "statement to judge", "options": ["True","False"], "correctIndex": 0, "explanation": "..."},
  {"type": "short", "topic": "...", "question": "...", "answer": "model answer", "explanation": "extra context or marking hint"}
 ]}
For "tf" and "mcq", correctIndex is the zero-based index of the right option.`;
}

function parsePaper(raw) {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < 0) throw new Error('No JSON in model reply');
  const data = JSON.parse(raw.slice(start, end + 1));
  const questions = (data.questions || []).map((q) => {
    const base = {
      type: q.type === 'short' ? 'short' : 'mcq',
      topic: String(q.topic || 'General'),
      question: String(q.question || '').trim(),
      explanation: String(q.explanation || '').trim(),
    };
    if (base.type === 'short') return { ...base, answer: String(q.answer || '').trim() };
    const options = Array.isArray(q.options) ? q.options.map(String) : [];
    const correctIndex = Number.isInteger(q.correctIndex) ? q.correctIndex : 0;
    return { ...base, options, correctIndex, isTF: q.type === 'tf' };
  }).filter((q) =>
    q.question && (q.type === 'short' ? q.answer : q.options.length >= 2 && q.options[q.correctIndex] !== undefined)
  );
  if (questions.length < 5) throw new Error('Too few valid questions');
  return { title: String(data.title || 'Practice paper'), questions };
}

/* ---------- 3. The one API route ---------- */

app.post('/api/generate', upload.array('files', 10), async (req, res) => {
  try {
    if (!req.files || !req.files.length) return res.status(400).json({ error: 'Upload at least one file first.' });

    const count = Math.min(25, Math.max(20, parseInt(req.body.count, 10) || 22));
    const difficulty = ['easy', 'mixed', 'hard'].includes(req.body.difficulty) ? req.body.difficulty : 'mixed';
    const language = ['auto', 'en', 'si'].includes(req.body.language) ? req.body.language : 'auto';

    const extracted = [];
    const skipped = [];
    const budget = { used: 0 };
    for (const f of req.files) {
      const name = Buffer.from(f.originalname, 'latin1').toString('utf8'); // keeps non-English filenames intact
      await extract(name, f.buffer, 0, extracted, skipped, budget);
    }

    const { text, fileCount, truncated } = combine(extracted);
    if (!text) {
      return res.status(422).json({
        error: 'Could not find readable text. Scanned PDFs (photos of pages) have no text layer. Try a text-based PDF, DOCX or PPTX.',
        skipped,
      });
    }

    const response = await ai.models.generateContent({
      model: MODEL,
      contents: `Lecture material:\n\n${text}`,
      config: {
        systemInstruction: buildPrompt(count, difficulty, language),
        maxOutputTokens: 8000,
        responseMimeType: 'application/json',
      },
    });
    const raw = response.text || '';

    let paper;
    try { paper = parsePaper(raw); }
    catch { return res.status(502).json({ error: 'The AI reply was not in the expected format. Please try again.' }); }

    res.json({ ...paper, meta: { fileCount, skipped, truncated } });
  } catch (err) {
    console.error(err);
    const authIssue = err && (err.status === 401 || err.status === 403 || /api key|authentication|permission_denied/i.test(String(err.message)));
    res.status(500).json({ error: authIssue ? 'API key problem. Check GEMINI_API_KEY in your .env file.' : 'Something went wrong while making the paper.' });
  }
});

// multer errors (file too big, too many files)
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'A file is over 50 MB.' : 'Too many files (max 10).' });
  }
  next(err);
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`MockPaper running at http://localhost:${PORT}`));
}
module.exports = { extract, combine, parsePaper };
  console.warn('\n  ANTHROPIC_API_KEY missing. Copy .env.example to .env and add your key.\n');
}

const client = new Anthropic();
const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 10 },
});

app.use(express.static(path.join(__dirname, 'public')));

/* ---------- 1. Pull text out of each kind of file ---------- */

const decodeXml = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
   .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function pptxToText(buffer) {
  const zip = new AdmZip(buffer);
  const slides = zip.getEntries()
    .filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.entryName))
    .sort((a, b) => parseInt(a.entryName.match(/\d+/)[0]) - parseInt(b.entryName.match(/\d+/)[0]));
  return slides.map((e, i) => {
    const xml = e.getData().toString('utf8');
    // each paragraph <a:p> becomes a line, text lives in <a:t>
    const paras = xml.split('</a:p>').map((p) =>
      [...p.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => decodeXml(m[1])).join('')
    ).filter(Boolean);
    return `[Slide ${i + 1}]\n${paras.join('\n')}`;
  }).join('\n\n');
}

async function extract(name, buffer, depth, out, skipped, budget) {
  const ext = path.extname(name).toLowerCase();
  try {
    if (ext === '.pdf') {
      const pdf = await getDocumentProxy(new Uint8Array(buffer));
      const r = await extractText(pdf, { mergePages: true });
      out.push({ name, text: String(r.text) });
    } else if (ext === '.docx') {
      const r = await mammoth.extractRawText({ buffer });
      out.push({ name, text: r.value });
    } else if (ext === '.pptx') {
      out.push({ name, text: pptxToText(buffer) });
    } else if (ext === '.txt' || ext === '.md') {
      out.push({ name, text: buffer.toString('utf8') });
    } else if (ext === '.zip' && depth < 2) {
      const zip = new AdmZip(buffer);
      for (const e of zip.getEntries()) {
        if (e.isDirectory || e.entryName.startsWith('__MACOSX') || path.basename(e.entryName).startsWith('.')) continue;
        budget.used += e.header.size;
        if (budget.used > MAX_UNZIPPED_BYTES) throw new Error('Zip is too large when unpacked');
        await extract(e.entryName, e.getData(), depth + 1, out, skipped, budget);
      }
    } else {
      skipped.push(name);
    }
  } catch (err) {
    skipped.push(`${name} (${err.message})`);
  }
}

function combine(files) {
  const clean = files
    .map((f) => ({ ...f, text: f.text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim() }))
    .filter((f) => f.text.length > 40);
  const total = clean.reduce((n, f) => n + f.text.length, 0);
  let truncated = false;
  const parts = clean.map((f) => {
    let t = f.text;
    if (total > MAX_CHARS) {
      const share = Math.floor((MAX_CHARS * f.text.length) / total);
      if (t.length > share) { t = t.slice(0, share); truncated = true; }
    }
    return `=== ${f.name} ===\n${t}`;
  });
  return { text: parts.join('\n\n'), fileCount: clean.length, truncated };
}

/* ---------- 2. Ask Claude for the practice paper ---------- */

const LANG = {
  auto: 'Write in the same language as the lecture material.',
  en: 'Write everything in English.',
  si: 'Write everything in Sinhala (Unicode). Keep technical terms, names and formulas in English where students normally use them.',
};
const DIFF = {
  easy: 'Mostly recall and definition questions.',
  mixed: 'A balanced mix of recall, understanding and application questions.',
  hard: 'Mostly application, analysis and "why/how" questions that need real understanding.',
};

function buildPrompt(count, difficulty, language) {
  const mcq = Math.round(count * 0.55);
  const tf = Math.round(count * 0.18);
  const short = count - mcq - tf;
  return `You are an experienced university examiner. Using ONLY the lecture material the user provides, write a practice exam of exactly ${count} questions that a lecturer could realistically ask.

Mix: ${mcq} multiple-choice (4 options), ${tf} true/false, ${short} short-answer (answer in 1-3 sentences).
Difficulty: ${DIFF[difficulty] || DIFF.mixed}
${LANG[language] || LANG.auto}
Cover the whole material evenly, favour the most important concepts, never invent facts that are not in the material, and spread the correct option position across A-D.

Reply with JSON only, no markdown fences, in this exact shape:
{"title": "short title of the subject",
 "questions": [
  {"type": "mcq", "topic": "2-4 word topic", "question": "...", "options": ["A text","B text","C text","D text"], "correctIndex": 0, "explanation": "one or two sentences why"},
  {"type": "tf", "topic": "...", "question": "statement to judge", "options": ["True","False"], "correctIndex": 0, "explanation": "..."},
  {"type": "short", "topic": "...", "question": "...", "answer": "model answer", "explanation": "extra context or marking hint"}
 ]}
For "tf" and "mcq", correctIndex is the zero-based index of the right option.`;
}

function parsePaper(raw) {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < 0) throw new Error('No JSON in model reply');
  const data = JSON.parse(raw.slice(start, end + 1));
  const questions = (data.questions || []).map((q) => {
    const base = {
      type: q.type === 'short' ? 'short' : 'mcq',
      topic: String(q.topic || 'General'),
      question: String(q.question || '').trim(),
      explanation: String(q.explanation || '').trim(),
    };
    if (base.type === 'short') return { ...base, answer: String(q.answer || '').trim() };
    const options = Array.isArray(q.options) ? q.options.map(String) : [];
    const correctIndex = Number.isInteger(q.correctIndex) ? q.correctIndex : 0;
    return { ...base, options, correctIndex, isTF: q.type === 'tf' };
  }).filter((q) =>
    q.question && (q.type === 'short' ? q.answer : q.options.length >= 2 && q.options[q.correctIndex] !== undefined)
  );
  if (questions.length < 5) throw new Error('Too few valid questions');
  return { title: String(data.title || 'Practice paper'), questions };
}

/* ---------- 3. The one API route ---------- */

app.post('/api/generate', upload.array('files', 10), async (req, res) => {
  try {
    if (!req.files || !req.files.length) return res.status(400).json({ error: 'Upload at least one file first.' });

    const count = Math.min(25, Math.max(20, parseInt(req.body.count, 10) || 22));
    const difficulty = ['easy', 'mixed', 'hard'].includes(req.body.difficulty) ? req.body.difficulty : 'mixed';
    const language = ['auto', 'en', 'si'].includes(req.body.language) ? req.body.language : 'auto';

    const extracted = [];
    const skipped = [];
    const budget = { used: 0 };
    for (const f of req.files) {
      const name = Buffer.from(f.originalname, 'latin1').toString('utf8'); // keeps non-English filenames intact
      await extract(name, f.buffer, 0, extracted, skipped, budget);
    }

    const { text, fileCount, truncated } = combine(extracted);
    if (!text) {
      return res.status(422).json({
        error: 'Could not find readable text. Scanned PDFs (photos of pages) have no text layer. Try a text-based PDF, DOCX or PPTX.',
        skipped,
      });
    }

    const msg = await client.messages.create({
      model: MODEL,
      max_tokens: 8000,
      system: buildPrompt(count, difficulty, language),
      messages: [{ role: 'user', content: `Lecture material:\n\n${text}` }],
    });
    const raw = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');

    let paper;
    try { paper = parsePaper(raw); }
    catch { return res.status(502).json({ error: 'The AI reply was not in the expected format. Please try again.' }); }

    res.json({ ...paper, meta: { fileCount, skipped, truncated } });
  } catch (err) {
    console.error(err);
    const authIssue = err && (err.status === 401 || /api key|authentication/i.test(String(err.message)));
    res.status(500).json({ error: authIssue ? 'API key problem. Check ANTHROPIC_API_KEY in your .env file.' : 'Something went wrong while making the paper.' });
  }
});

// multer errors (file too big, too many files)
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'A file is over 50 MB.' : 'Too many files (max 10).' });
  }
  next(err);
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`MockPaper running at http://localhost:${PORT}`));
}
module.exports = { extract, combine, parsePaper };
