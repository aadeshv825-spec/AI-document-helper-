import './server/env.ts';
import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import {
  registerUser,
  authenticateUser,
  findOrCreateGoogleUser,
  getUserByToken,
  getUserById,
  getUserByEmail,
  updateUserProfile,
  updateUserPlan,
  deleteUserAccount,
  getUserDocuments,
  saveUserDocument,
  updateUserDocument,
  deleteUserDocument,
  clearUserDocuments,
  syncUserDocuments,
  checkRateLimit,
  getDailyUsage,
  reserveDailyUsage,
  releaseDailyUsage,
  invalidateSession,
  createSession,
  setUserPassword,
  verifyUserPassword,
  getAllUsers,
  isUserAdmin,
  isUserPro,
  OWNER_EMAIL,
  GOOGLE_PLAY_SKUS,
  isValidGooglePlaySku,
  findGooglePlayPurchaseByToken,
  recordGooglePlayPurchase,
  getUserGooglePlayPurchases,
  checkDatabaseReadiness,
  getStorageStatus,
  closeStore,
  getWriteMark,
  confirmPersisted,
  hasProcessedRtdnEvent,
  recordRtdnEvent,
  getLastRtdnEventTime,
  savePendingPurchase,
  getPendingPurchase,
  deletePendingPurchase,
  savePasswordResetToken,
  consumePasswordResetToken,
  completePasswordReset,
  claimRtdnEvent,
  deletePasswordResetToken,
  purgeExpiredPasswordResetTokens,
  storeReady,
} from './server/store.ts';
import type { StoredUser, GooglePlayPurchaseRecord } from './server/store.ts';
import {
  issueGoogleSignInNonce,
  verifyGoogleIdTokenForSignIn,
  verifyPubSubPushToken,
} from './server/googleIdToken.ts';
import {
  verifySubscriptionWithGooglePlay,
  PLAY_PACKAGE_NAME,
} from './server/googlePlayPublisher.ts';
import { verifyGoogleAccessToken } from './server/googleAccessToken.ts';

// Enforce database persistence in production when requested
if (process.env.REQUIRE_DATABASE === 'true' && (!process.env.DATABASE_URL || process.env.DATABASE_URL.trim() === '')) {
  console.error('ERROR: REQUIRE_DATABASE=true but DATABASE_URL is not set.');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);

// Baseline security headers applied to every response.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

const PORT = process.env.NGINX_PORT 
  ? (Number(process.env.DEFAULT_APP_PORT) || 3000) 
  : (Number(process.env.PORT) || 3000);

// Proper CORS Allowlist: Android WebViewAssetLoader, local dev, and explicitly allowed origins
const ALLOWED_ORIGINS = new Set<string>([
  'https://appassets.androidplatform.net',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);

if (process.env.APP_URL) {
  ALLOWED_ORIGINS.add(process.env.APP_URL.replace(/\/$/, ''));
}
if (process.env.PRODUCTION_WEB_URL) {
  ALLOWED_ORIGINS.add(process.env.PRODUCTION_WEB_URL.replace(/\/$/, ''));
}
if (process.env.ALLOWED_ORIGINS) {
  process.env.ALLOWED_ORIGINS.split(',').forEach((o) => {
    const trimmed = o.trim().replace(/\/$/, '');
    if (trimmed) ALLOWED_ORIGINS.add(trimmed);
  });
}

function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return false;
  return ALLOWED_ORIGINS.has(origin);
}

// Strict CORS middleware: never reflect arbitrary origins
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-client-id, Accept');

  if (req.method === 'OPTIONS') {
    if (origin && !isOriginAllowed(origin)) {
      return res.status(403).send('Forbidden: Origin not allowed');
    }
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true, limit: '30mb' }));

// Global API rate limiting middleware for abuse prevention
app.use('/api/', (req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';
  const { allowed, retryAfter } = checkRateLimit(ip, 120);
  if (!allowed) {
    return res.status(429).json({
      error: 'Too many requests. Please wait a moment before trying again.',
      retryAfter,
    });
  }
  next();
});

// Helper for extracting authenticated user & rate limiting identifier
function getAuthContext(req: express.Request): { user: StoredUser | null; identifier: string; isPro: boolean } {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const user = token ? getUserByToken(token) : null;
  const clientId = (req.headers['x-client-id'] as string) || '';
  const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';

  const identifier = user ? user.id : (clientId ? `client_${clientId}` : `ip_${ip}`);
  const isPro = isUserPro(user);

  // If user was marked pro but the subscription expired, sync state to free
  if (user && user.plan === 'pro' && !isPro) {
    try {
      updateUserPlan(user.id, 'free');
    } catch {
      // ignore
    }
  }

  return { user, identifier, isPro };
}

// Server-side AI usage check middleware helper.
// Reserves the daily free action atomically (check + increment in one step)
// so concurrent requests cannot exceed the free quota. A successful action
// keeps the reservation; a failed action refunds it via releaseDailyUsage.
function checkAiUsage(req: express.Request, res: express.Response): { user: StoredUser | null; identifier: string; isPro: boolean; usageKey: string } | null {
  const authCtx = getAuthContext(req);
  const reservation = reserveDailyUsage(authCtx.identifier, authCtx.isPro);
  if (!reservation.allowed) {
    const currentUsage = getDailyUsage(authCtx.identifier, authCtx.isPro);
    res.status(429).json({
      error: 'Daily free limit reached (5/5 actions used today). Upgrade to Pro for unlimited AI actions.',
      isLimitReached: true,
      usage: currentUsage,
    });
    return null;
  }
  return { ...authCtx, usageKey: reservation.key };
}

// Lazy initialization of Gemini API
let aiClient: GoogleGenAI | null = null;
function getAIClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY is not configured in the environment. Please add it to your project settings.');
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({ apiKey });
  }
  return aiClient;
}

// Health check endpoint
app.get('/api/health', (req, res) => {
  const key = process.env.GEMINI_API_KEY;
  const isConfigured = Boolean(key && key !== 'MY_GEMINI_API_KEY');
  const storage = getStorageStatus();
  res.json({
    status: 'ok',
    hasGeminiKey: isConfigured,
    storage,
  });
});

// Production Readiness endpoint (verifies database dependency when configured)
app.get('/api/health/ready', async (req, res) => {
  const dbStatus = await checkDatabaseReadiness();
  if (!dbStatus.ready) {
    return res.status(503).json({
      status: 'unhealthy',
      ready: false,
      database: dbStatus.configured ? 'down' : 'missing',
      error: dbStatus.error,
    });
  }
  res.json({
    status: 'ok',
    ready: true,
    database: dbStatus.configured ? 'connected' : 'not_configured',
  });
});

// Helper for cleaning markdown JSON fences if Gemini wraps in ```json ... ```
function parseJsonFromText(rawText: string): any {
  if (!rawText) return null;
  try {
    const cleaned = rawText
      .replace(/^```(?:json)?\s*/im, '')
      .replace(/\s*```$/m, '')
      .trim();
    return JSON.parse(cleaned);
  } catch (err) {
    // If direct parse fails, try extracting first { ... } block
    try {
      const match = rawText.match(/\{[\s\S]*\}/);
      if (match) {
        return JSON.parse(match[0]);
      }
    } catch {
      // ignore
    }
    return null;
  }
}

// Resilient helper with dynamic model selection and silent fallback across available models
let preferredModel = 'gemini-3.8-flash';

function getSafeAiErrorMessage(err: any, fallback: string): string {
  const msg = typeof err?.message === 'string' ? err.message : String(err || '');

  if (msg.includes('timed out') || msg.includes('timeout')) {
    return 'The request timed out. Please try again with a shorter document or simpler prompt.';
  }
  if (msg.includes('maximum length') || msg.includes('too large') || msg.includes('exceeds')) {
    return 'The provided content exceeds the maximum allowed size. Please shorten it and try again.';
  }
  if (msg.includes('quota') || msg.includes('rate limit') || msg.includes('RESOURCE_EXHAUSTED')) {
    return 'AI service is temporarily busy. Please wait a moment and try again.';
  }

  // Never return raw technical errors, stack traces, paths, or keys to the client
  return fallback || 'AI service is temporarily unavailable. Please try again.';
}

async function generateWithModelFallback(params: {
  contents: any;
  config?: any;
  timeoutMs?: number;
}): Promise<any> {
  const ai = getAIClient();
  const candidateList = [
    preferredModel,
    ...['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'].filter((m) => m !== preferredModel)
  ];
  let lastError: any = null;
  const timeoutMs = params.timeoutMs || 30000;

  for (const model of candidateList) {
    try {
      const generatePromise = ai.models.generateContent({
        model,
        contents: params.contents,
        config: params.config,
      });

      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`Model ${model} request timed out after ${timeoutMs / 1000}s`)), timeoutMs);
      });

      const response: any = await Promise.race([generatePromise, timeoutPromise]);
      preferredModel = model; // Cache successful model for future requests
      return response;
    } catch (err: any) {
      lastError = err;
      const msg = err?.message || String(err);
      console.log(`[AI Routing] ${model} unavailable, automatically routing to next model...`);
    }
  }

  throw lastError;
}

// 1. Photo to Text (Live OCR & Vision Intelligence)
app.post('/api/photo-to-text', async (req, res) => {
  const authCtx = checkAiUsage(req, res);
  if (!authCtx) return;

  try {
    const { imageBase64, mimeType = 'image/jpeg', promptHint = '' } = req.body;

    if (!imageBase64 && !promptHint) {
      return res.status(400).json({ error: 'Please provide an image or document photo.' });
    }

    let cleanBase64 = imageBase64 || '';
    let detectedMime = mimeType;

    const dataUriMatch = imageBase64?.match(/^data:([^;]+);base64,(.+)$/);
    if (dataUriMatch) {
      detectedMime = dataUriMatch[1];
      cleanBase64 = dataUriMatch[2];
    }

    const ALLOWED_IMAGE_MIMES = new Set([
      'image/jpeg',
      'image/jpg',
      'image/png',
      'image/webp',
      'image/heic',
      'image/heif',
      'application/pdf',
    ]);
    if (cleanBase64 && !ALLOWED_IMAGE_MIMES.has((detectedMime || '').toLowerCase())) {
      return res.status(415).json({
        error: `Unsupported media type: ${detectedMime}. Supported formats: JPEG, PNG, WEBP, HEIC, PDF.`,
      });
    }

    const parts: any[] = [];
    if (cleanBase64) {
      parts.push({
        inlineData: {
          data: cleanBase64,
          mimeType: detectedMime || 'image/jpeg',
        },
      });
    }

    parts.push({
      text: `You are an expert document OCR and data extraction system.
Analyze the provided document image thoroughly.
1. Transcribe ALL visible text accurately, preserving headings, bullet points, table lines, numbers, and structural layout.
2. Provide a 2-sentence summary of what this document is.
3. Extract 4 to 8 critical structured key-value attributes (e.g., Document Type, Organization/Issuer, Document ID/Ref, Dates, Names, Monetary Amounts, Status, Contact/Address).
${promptHint ? `User specific guidance: ${promptHint}` : ''}

Respond STRICTLY with valid JSON in this exact structure:
{
  "extractedText": "exact transcript of all text in the image",
  "detectedLanguage": "Primary language(s) found",
  "summary": "Brief 2-sentence summary of the document",
  "structuredDetails": [
    {"label": "Attribute name", "value": "Extracted detail"}
  ]
}`
    });

    const response = await generateWithModelFallback({
      contents: parts,
      config: {
        responseMimeType: 'application/json',
      },
      timeoutMs: 30000,
    });

    const parsed = parseJsonFromText(response.text || '');
    if (parsed) {
      const extractedText =
        parsed.extractedText !== undefined
          ? parsed.extractedText
          : (parsed.text || parsed.transcript || parsed.transcription || parsed.content || '');

      return res.json({
        extractedText: typeof extractedText === 'string' && extractedText.trim()
          ? extractedText
          : 'No readable text could be identified in the image.',
        detectedLanguage: parsed.detectedLanguage || 'Auto-detected',
        summary: parsed.summary || 'Text transcript extracted from document photo.',
        structuredDetails: Array.isArray(parsed.structuredDetails) ? parsed.structuredDetails : [],
      });
    }

    return res.json({
      extractedText: response.text || 'No readable text could be identified in the image.',
      detectedLanguage: 'Auto-detected',
      summary: 'Text transcript extracted from document image.',
      structuredDetails: [],
    });
  } catch (err: any) {
    console.error('Error in /api/photo-to-text:', err);
    if (authCtx.usageKey) releaseDailyUsage(authCtx.usageKey);
    res.status(500).json({
      error: getSafeAiErrorMessage(err, 'Failed to process document photo. Please verify image clarity and try again.'),
    });
  }
});

// 2. PDF & Document Summary (Live Multimodal and Text Summarization)
app.post('/api/pdf-summary', async (req, res) => {
  const authCtx = checkAiUsage(req, res);
  if (!authCtx) return;

  try {
    const { documentText, fileBase64, mimeType = 'application/pdf', title = 'Document', language = 'English' } = req.body;

    if ((!documentText || !documentText.trim()) && !fileBase64) {
      return res.status(400).json({ error: 'Please provide document text or upload a file to summarize.' });
    }

    const parts: any[] = [];

    // Support real PDF uploads via Gemini's native PDF understanding
    if (fileBase64) {
      let cleanBase64 = fileBase64;
      let actualMime = mimeType;
      const dataUriMatch = fileBase64.match(/^data:([^;]+);base64,(.+)$/);
      if (dataUriMatch) {
        actualMime = dataUriMatch[1];
        cleanBase64 = dataUriMatch[2];
      }

      parts.push({
        inlineData: {
          data: cleanBase64,
          mimeType: actualMime,
        },
      });
    }

    const promptInstructions = `You are a premier executive document analyst. Analyze this document thoroughly and generate a crisp, highly actionable summary in ${language}.
Document Title/Context: ${title}
${documentText ? `Document Text Content:\n${documentText.slice(0, 45000)}` : ''}

Output STRICTLY valid JSON with this exact schema:
{
  "title": "Clear, informative document title",
  "summary": "Comprehensive 2-3 paragraph executive summary explaining the core purpose, obligations, and key terms",
  "keyPoints": [
    "Crucial point 1",
    "Crucial point 2",
    "Crucial point 3",
    "Crucial point 4"
  ],
  "actionItems": [
    "Immediate action or obligation required",
    "Secondary requirement or compliance check"
  ],
  "importantDatesOrNumbers": [
    "Key date, financial figure, or deadline with context",
    "Another critical number or period"
  ]
}`;

    parts.push({ text: promptInstructions });

    const response = await generateWithModelFallback({
      contents: parts,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const parsed = parseJsonFromText(response.text || '');
    if (parsed && parsed.summary) {
      return res.json(parsed);
    }

    return res.json({
      title: title || 'Document Summary',
      summary: response.text || 'Summary generated.',
      keyPoints: [],
      actionItems: [],
      importantDatesOrNumbers: [],
    });
  } catch (err: any) {
    console.error('Error in /api/pdf-summary:', err);
    if (authCtx.usageKey) releaseDailyUsage(authCtx.usageKey);
    res.status(500).json({
      error: getSafeAiErrorMessage(err, 'Failed to summarize document. Please ensure document contents are readable.'),
    });
  }
});

// 3. Ask Document (Live Interactive Document Q&A)
app.post('/api/ask-document', async (req, res) => {
  const authCtx = checkAiUsage(req, res);
  if (!authCtx) return;

  try {
    const { documentContext, question, conversation = [] } = req.body;

    if (!question || !question.trim()) {
      return res.status(400).json({ error: 'Please enter a question to ask.' });
    }

    if (!documentContext || !documentContext.trim()) {
      return res.status(400).json({ error: 'Document context is required to answer questions.' });
    }

    const prompt = `You are an expert AI Document Intelligence assistant.
Answer the user's inquiry strictly and truthfully based on the provided document context.

Rules:
1. If the answer is in the document, explain it clearly and provide 1-3 direct quotes/citations in "relevantExcerpts".
2. If the document does not mention the answer, clearly say so without hallucinating or making up facts.
3. Suggest 3 useful follow-up questions the user can ask next about this specific document.

Document Context:
${documentContext.slice(0, 40000)}

User Question:
${question}

Return STRICTLY valid JSON:
{
  "answer": "Direct, structured and clear answer to the user's question",
  "relevantExcerpts": [
    "Exact citation or quote from the text that proves the answer"
  ],
  "suggestedQuestions": [
    "Follow-up question 1",
    "Follow-up question 2",
    "Follow-up question 3"
  ]
}`;

    const response = await generateWithModelFallback({
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const parsed = parseJsonFromText(response.text || '');
    if (parsed && parsed.answer) {
      return res.json(parsed);
    }

    return res.json({
      answer: response.text || 'Unable to generate answer from document.',
      relevantExcerpts: [],
      suggestedQuestions: [],
    });
  } catch (err: any) {
    console.error('Error in /api/ask-document:', err);
    if (authCtx.usageKey) releaseDailyUsage(authCtx.usageKey);
    res.status(500).json({
      error: getSafeAiErrorMessage(err, 'Failed to answer question on document.'),
    });
  }
});

// 4. Hindi-English Translation (Live Bilingual Document Translation)
app.post('/api/hindi-translation', async (req, res) => {
  const authCtx = checkAiUsage(req, res);
  if (!authCtx) return;

  try {
    const { text, sourceLang = 'Auto', targetLang = 'Hindi' } = req.body;

    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Please provide text to translate.' });
    }

    if (text.length > 20000) {
      return res.status(413).json({ error: 'Text exceeds maximum length of 20,000 characters.' });
    }

    const prompt = `You are a certified Hindi-English legal, official, and technical translator.
Translate the text faithfully and accurately, maintaining appropriate formal tone (administrative/legal/academic).

Source Language: ${sourceLang}
Target Language: ${targetLang}

Input Text to translate:
${text}

Requirements:
1. "translatedText": Professional, high-quality translation in appropriate Devanagari Hindi or English.
2. "sourceLang": The actual detected source language.
3. "targetLang": "${targetLang}".
4. "romanizedPronunciation": If the target is Hindi, provide the phonetic Roman script (Hinglish) transliteration to help English speakers pronounce it correctly. If target is English, provide a brief phonetic guide if relevant or omit.
5. "glossary": Extract 2 to 5 key official/administrative/legal terminology items found in the text with plain-language explanations in both languages.

Output STRICTLY valid JSON:
{
  "translatedText": "Full translation",
  "sourceLang": "Detected source language",
  "targetLang": "${targetLang}",
  "romanizedPronunciation": "Phonetic transliteration",
  "glossary": [
    {"term": "Term in source/target", "explanation": "Clear explanation of meaning"}
  ]
}`;

    const response = await generateWithModelFallback({
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const parsed = parseJsonFromText(response.text || '');
    if (parsed && parsed.translatedText) {
      return res.json(parsed);
    }

    return res.json({
      translatedText: response.text || '',
      sourceLang,
      targetLang,
      glossary: [],
    });
  } catch (err: any) {
    console.error('Error in /api/hindi-translation:', err);
    if (authCtx.usageKey) releaseDailyUsage(authCtx.usageKey);
    res.status(500).json({
      error: getSafeAiErrorMessage(err, 'Failed to translate document text.'),
    });
  }
});

// 5. AI Writer (Live Professional Document & Letter Drafting)
app.post('/api/ai-writer', async (req, res) => {
  const authCtx = checkAiUsage(req, res);
  if (!authCtx) return;

  try {
    const {
      docType = 'Formal Letter',
      topic = '',
      keyPoints = '',
      recipient = '',
      tone = 'Formal & Respectful',
      language = 'English'
    } = req.body;

    if (!topic.trim() && !keyPoints.trim()) {
      return res.status(400).json({ error: 'Please enter a topic or key points for the document.' });
    }

    const prompt = `You are a professional legal, corporate, and administrative drafting expert.
Draft a complete, official, ready-to-use document based on the following specifications:

Document Type: ${docType}
Subject / Core Purpose: ${topic}
Recipient / Addressing Authority: ${recipient || 'Appropriate Authority'}
Tone: ${tone}
Target Language: ${language} (If Hindi, draft in formal Devanagari Hindi with appropriate official honorifics and closing)
Specific Details & Points to Include:
${keyPoints || 'Standard professional requirements for this document type'}

Instructions:
- Include proper document structure: Header, Date placeholder, Recipient block, Subject line, Salutation, clear structured body paragraphs, polite closing, and Signature block with brackets like [Your Name], [Contact Information].
- Add 2 to 4 practical, actionable tips for submitting or filing this document (e.g. required enclosures, stamp duty, proof of service, or record keeping).

Return STRICTLY valid JSON:
{
  "title": "Document Title",
  "content": "Complete ready-to-use text of the letter/document",
  "tips": [
    "Practical submission or filing tip 1",
    "Practical submission or filing tip 2"
  ]
}`;

    const response = await generateWithModelFallback({
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const parsed = parseJsonFromText(response.text || '');
    if (parsed && parsed.content) {
      return res.json(parsed);
    }

    return res.json({
      title: `${docType}: ${topic}`,
      content: response.text || '',
      tips: ['Review placeholders before printing or sending.'],
    });
  } catch (err: any) {
    console.error('Error in /api/ai-writer:', err);
    if (authCtx.usageKey) releaseDailyUsage(authCtx.usageKey);
    res.status(500).json({
      error: getSafeAiErrorMessage(err, 'Failed to draft document with AI.'),
    });
  }
});

// 6. Universal Quick Actions: Key Points, Notes, Find Dates/Names/Amounts
app.post('/api/quick-action', async (req, res) => {
  const authCtx = checkAiUsage(req, res);
  if (!authCtx) return;

  try {
    const { action, text, title = 'Document' } = req.body;

    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Text content is required for quick action.' });
    }

    let prompt = '';

    if (action === 'extract-points') {
      prompt = `You are an expert document analyst. Extract 4 to 7 crucial key points from this document.
Document: ${title}
Content:
${text.slice(0, 30000)}

Return STRICTLY valid JSON:
{
  "title": "Key Points: ${title}",
  "headline": "One sentence executive verdict",
  "keyPoints": [
    "Crucial point 1",
    "Crucial point 2"
  ]
}`;
    } else if (action === 'make-notes') {
      prompt = `You are a professional note-taking assistant. Convert this document text into organized, clean study/action notes.
Document: ${title}
Content:
${text.slice(0, 30000)}

Return STRICTLY valid JSON:
{
  "title": "Meeting & Document Notes: ${title}",
  "takeaway": "Core takeaway message",
  "sections": [
    {"heading": "Section Heading", "notes": ["Note bullet 1", "Note bullet 2"]}
  ],
  "checklist": [
    "Actionable to-do or compliance item 1",
    "Actionable to-do item 2"
  ]
}`;
    } else if (action === 'find-entities' || action === 'smart-extract') {
      prompt = `You are a forensic document data extractor and entity recognition specialist.
Extract ALL relevant structured entities from this document:
1. Names: People, companies, institutions, authorities with their role (e.g. Tenant, Landlord, Branch Manager, Beneficiary).
2. Dates & Deadlines: Effective dates, termination dates, due dates, notice periods, payment schedules with context.
3. Monetary Amounts: Rent, security deposits, fees, penalties, taxes, salary, totals with currency symbols.
4. Contacts: Phone numbers, mobile numbers, emergency contacts, emails, web URLs.
5. Addresses: Property addresses, registered office locations, correspondence addresses.
6. Key Identifiers: Document/Agreement numbers, Invoice numbers, Account/Meter numbers, Govt IDs (PAN, GSTIN, Aadhaar references, etc.).
7. Key Information: 2-4 critical rules, terms, or obligations.

Document: ${title}
Content:
${text.slice(0, 35000)}

Return STRICTLY valid JSON:
{
  "title": "Smart Extraction: ${title}",
  "names": [
    {"value": "Full Name / Organization", "role": "Party role / title"}
  ],
  "dates": [
    {"value": "Date / Period", "context": "Significance of this date"}
  ],
  "amounts": [
    {"value": "₹ / $ Amount", "description": "Purpose of payment or charge"}
  ],
  "contacts": [
    {"type": "phone", "value": "+91 98765 43210", "label": "Direct / Helpline"},
    {"type": "email", "value": "support@example.com", "label": "Official contact email"}
  ],
  "addresses": [
    {"value": "Full address string", "type": "Property / Office / Billing"}
  ],
  "identifiers": [
    {"type": "ID Type (e.g. Agreement ID, Meter No, GSTIN)", "value": "ID Value", "description": "What this refers to"}
  ],
  "keyInformation": [
    {"category": "Category name", "detail": "Specific term, condition, or clause"}
  ]
}`;
    } else {
      return res.status(400).json({ error: 'Invalid quick action type.' });
    }

    const response = await generateWithModelFallback({
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const parsed = parseJsonFromText(response.text || '');
    if (parsed) {
      return res.json({ success: true, data: parsed });
    }

    return res.json({
      success: true,
      data: {
        title: `${action}: ${title}`,
        rawText: response.text,
      },
    });
  } catch (err: any) {
    console.error('Error in /api/quick-action:', err);
    if (authCtx.usageKey) releaseDailyUsage(authCtx.usageKey);
    res.status(500).json({
      error: getSafeAiErrorMessage(err, 'Failed to execute quick action.'),
    });
  }
});

// -------------------------------------------------------------
// AUTH & USER ACCOUNT ROUTES
// -------------------------------------------------------------

const failedLoginAttempts = new Map<string, { count: number; firstAttempt: number }>();

function serializeUser(user: StoredUser | null | undefined) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    plan: user.plan,
    role: isUserAdmin(user) ? 'admin' : 'user',
    isAdmin: isUserAdmin(user),
    hasPassword: Boolean(user.passwordHash && user.passwordHash.length > 0),
    proUntil: user.proUntil,
    createdAt: user.createdAt,
    preferredLanguage: user.preferredLanguage,
    avatarUrl: user.avatarUrl,
    authProvider: user.authProvider || (user.googleId ? 'google' : 'password'),
  };
}

app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const mark = getWriteMark();
    const { user, token } = registerUser(name || '', email, password);

    // Confirm the account (and its session) reached PostgreSQL before
    // reporting success, so a restart can never silently lose a new account.
    const persisted = await confirmPersisted(mark, 8000);
    if (!persisted) {
      return res.status(503).json({
        error: 'Your account was created but could not be saved to the database yet. Please wait a moment and try signing in; if sign-in fails, try registering again.',
        persistenceFailed: true,
      });
    }

    const usage = getDailyUsage(user.id, user.plan === 'pro');
    res.json({
      token,
      user: serializeUser(user),
      usage,
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to register account.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const clientIp = typeof req.headers['x-forwarded-for'] === 'string'
      ? req.headers['x-forwarded-for'].split(',')[0].trim()
      : (req.socket.remoteAddress || '127.0.0.1');
    const bruteKey = `${clientIp}:${String(email).toLowerCase().trim()}`;
    const now = Date.now();
    const record = failedLoginAttempts.get(bruteKey);
    if (record && record.count >= 10 && now - record.firstAttempt < 5 * 60 * 1000) {
      return res.status(429).json({ error: 'Too many failed login attempts. Please wait 5 minutes before trying again.' });
    }

    try {
      const mark = getWriteMark();
      const { user, token } = authenticateUser(email, password);
      failedLoginAttempts.delete(bruteKey);

      // Confirm the session reached PostgreSQL before reporting success, so
      // users are never handed a token that a restart would silently drop.
      const persisted = await confirmPersisted(mark, 8000);
      if (!persisted) {
        return res.status(503).json({
          error: 'Signed in, but the session could not be saved to the database. Please try again in a moment.',
          persistenceFailed: true,
        });
      }

      const usage = getDailyUsage(user.id, user.plan === 'pro');
      res.json({
        token,
        user: serializeUser(user),
        usage,
      });
    } catch (authErr: any) {
      if (!record || now - record.firstAttempt >= 5 * 60 * 1000) {
        failedLoginAttempts.set(bruteKey, { count: 1, firstAttempt: now });
      } else {
        record.count += 1;
      }
      return res.status(401).json({ error: authErr.message || 'Authentication failed.' });
    }
  } catch (err: any) {
    res.status(401).json({ error: err.message || 'Authentication failed.' });
  }
});

// Authenticated password change endpoint
app.post('/api/auth/change-password', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
  }

  if (!verifyUserPassword(user.id, currentPassword)) {
    return res.status(400).json({ error: 'Current password is incorrect.' });
  }

  try {
    const mark = getWriteMark();
    setUserPassword(user.id, newPassword);

    // Do not hand out a new session until the password change is durably
    // persisted; otherwise a database outage could leave the user signed in
    // with a password that silently reverts on the next restart.
    const persisted = await confirmPersisted(mark, 8000);
    if (!persisted) {
      // Keep the user signed in: hand back a fresh session token even though
      // the change could not be confirmed yet (the queued write still lands
      // once the database recovers).
      const recoveryToken = createSession(user.id);
      return res.status(503).json({
        error: 'The password was updated but could not yet be confirmed with the database. Please try again in a moment; you remain signed in.',
        persistenceFailed: true,
        token: recoveryToken,
        user: serializeUser(getUserByToken(recoveryToken)),
      });
    }

    const newToken = createSession(user.id);
    const updated = getUserByToken(newToken);
    res.json({
      success: true,
      token: newToken,
      user: serializeUser(updated),
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update password.' });
  }
});

// Reset tokens are persisted by the store layer (PostgreSQL when configured,
// otherwise an in-memory map). Drop expired ones periodically.
const passwordResetCleanupTimer = setInterval(() => {
  void purgeExpiredPasswordResetTokens();
}, 5 * 60 * 1000);
if (typeof passwordResetCleanupTimer.unref === 'function') passwordResetCleanupTimer.unref();

// Password reset email delivery via Resend (https://resend.com).
// Returns { sent: false, error } when delivery is not configured or fails, so a
// caller can never report success without a real provider response.
const RESEND_API_KEY = (process.env.RESEND_API_KEY || '').trim();
const PASSWORD_RESET_EMAIL_FROM = (process.env.PASSWORD_RESET_EMAIL_FROM || '').trim();
// Trusted public base URL used to build reset links. This must be an explicitly
// configured production value; it is never derived from the request Host header.
const PASSWORD_RESET_APP_URL = (process.env.APP_URL || '').replace(/\/+$/, '').trim();
// Resend API endpoint. Overridable so tests (and self-hosted setups) can point
// at a mock or alternate endpoint instead of the public Resend service.
const RESEND_API_URL = (process.env.RESEND_API_URL || 'https://api.resend.com/emails').trim();
// Lifetime of a reset token. Overridable so the expiry behaviour can be tested
// without waiting the full default of 15 minutes.
const PASSWORD_RESET_TTL_MS =
  Number(process.env.PASSWORD_RESET_TTL_MS) > 0 ? Number(process.env.PASSWORD_RESET_TTL_MS) : 15 * 60 * 1000;

function isPasswordResetEmailConfigured(): boolean {
  // The reset-link base must be HTTPS, so a reset token is never sent in clear
  // text over an insecure link. This matches what .env.example documents.
  return Boolean(
    RESEND_API_KEY &&
      PASSWORD_RESET_EMAIL_FROM &&
      PASSWORD_RESET_APP_URL.startsWith('https://')
  );
}

async function sendPasswordResetEmail(
  toEmail: string,
  resetUrl: string
): Promise<{ sent: boolean; error?: string }> {
  if (!isPasswordResetEmailConfigured()) {
    return { sent: false, error: 'email-provider-not-configured' };
  }
  try {
    const response = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: PASSWORD_RESET_EMAIL_FROM,
        to: [toEmail],
        subject: 'Reset your AI Document Helper password',
        html:
          '<p>We received a request to reset your AI Document Helper password.</p>' +
          `<p><a href="${resetUrl}">Choose a new password</a> (this link expires in 15 minutes).</p>` +
          '<p>If you did not request this, you can safely ignore this email.</p>',
      }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return {
        sent: false,
        error: `resend-http-${response.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`,
      };
    }
    return { sent: true };
  } catch (err: any) {
    return { sent: false, error: `resend-request-failed: ${err?.message || String(err)}` };
  }
}

app.get('/api/auth/password-reset/status', (req, res) => {
  // Report availability for the provider that is actually implemented (Resend).
  // The previous version also treated SMTP_HOST as "available" even though no
  // SMTP code path exists, advertising a flow that could not send anything.
  const isAvailable = isPasswordResetEmailConfigured();
  res.json({
    available: isAvailable,
    configured: isAvailable,
  });
});

async function issuePasswordResetForUser(user: { id: string; email: string }): Promise<void> {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const now = Date.now();
  const stored = await savePasswordResetToken({
    tokenHash,
    userId: user.id,
    email: user.email,
    createdAt: now,
    expiresAt: now + PASSWORD_RESET_TTL_MS,
  });
  if (!stored) {
    // A link that was never persisted would be a lie, so do not send one.
    console.warn(`[Auth] Password reset token could not be persisted for ${user.email}; no email sent.`);
    return;
  }
  // Build the reset link only from the trusted, explicitly configured APP_URL.
  // It must never fall back to the request Host header, which an attacker can
  // control in order to redirect the reset link to their own domain.
  // Put the token in the URL fragment so it is never sent to the server, kept
  // out of access logs and never leaked through the Referer header.
  const resetUrl = `${PASSWORD_RESET_APP_URL}/reset-password#token=${rawToken}`;
  const delivery = await sendPasswordResetEmail(user.email, resetUrl);
  if (delivery.sent) {
    console.log(`[Auth] Password reset email sent to ${user.email}`);
  } else {
    // Discard the token if it could not be delivered, so we never leave an
    // undeliverable reset token lying around.
    await deletePasswordResetToken(tokenHash);
    console.warn(`[Auth] Password reset email NOT sent for ${user.email}: ${delivery.error}`);
  }
}

// -------------------------------------------------------------
// Dedicated password-reset request rate limiting
// -------------------------------------------------------------
// Reset emails are a flooding vector: an attacker can spam a victim's inbox
// (or burn the email provider's quota) by requesting resets repeatedly. Two
// independent counters apply: one per client IP and one per normalized email
// address. The response is identical whether or not the account exists, so
// the limits never leak account existence.
const PASSWORD_RESET_IP_LIMIT =
  Number(process.env.PASSWORD_RESET_IP_RATE_LIMIT) > 0 ? Number(process.env.PASSWORD_RESET_IP_RATE_LIMIT) : 5;
const PASSWORD_RESET_EMAIL_LIMIT =
  Number(process.env.PASSWORD_RESET_EMAIL_RATE_LIMIT) > 0 ? Number(process.env.PASSWORD_RESET_EMAIL_RATE_LIMIT) : 3;
const PASSWORD_RESET_WINDOW_MS = 60 * 60 * 1000; // one hour

const passwordResetAttempts = new Map<string, { count: number; resetAt: number }>();

setInterval(() => {
  const now = Date.now();
  for (const [key, rec] of passwordResetAttempts.entries()) {
    if (now > rec.resetAt) passwordResetAttempts.delete(key);
  }
}, 10 * 60 * 1000).unref?.();

function checkPasswordResetLimit(key: string, limit: number): { allowed: boolean; retryAfter?: number } {
  const now = Date.now();
  const rec = passwordResetAttempts.get(key);
  if (!rec || now > rec.resetAt) {
    passwordResetAttempts.set(key, { count: 1, resetAt: now + PASSWORD_RESET_WINDOW_MS });
    return { allowed: true };
  }
  if (rec.count >= limit) {
    return { allowed: false, retryAfter: Math.ceil((rec.resetAt - now) / 1000) };
  }
  rec.count += 1;
  return { allowed: true };
}

app.post('/api/auth/password-reset/request', async (req, res) => {
  if (!isPasswordResetEmailConfigured()) {
    return res.status(503).json({
      error: 'Password reset via email is currently unavailable because an email delivery service has not been configured in the production environment. Please sign in with Google or contact support.',
      available: false,
    });
  }

  const { email } = req.body;
  if (!email || typeof email !== 'string') {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }

  const normalizedEmail = String(email).trim().toLowerCase();

  // Dedicated abuse protection for reset emails (independent of the generic
  // API rate limit): one counter per client IP, one per normalized address.
  const clientIp = typeof req.headers['x-forwarded-for'] === 'string'
    ? (req.headers['x-forwarded-for'] as string).split(',')[0].trim()
    : (req.ip || req.socket.remoteAddress || '127.0.0.1');
  const ipLimit = checkPasswordResetLimit(`ip:${clientIp}`, PASSWORD_RESET_IP_LIMIT);
  if (!ipLimit.allowed) {
    return res.status(429).json({ error: 'Too many password reset requests. Please try again later.', retryAfter: ipLimit.retryAfter });
  }
  const emailLimit = checkPasswordResetLimit(`email:${normalizedEmail}`, PASSWORD_RESET_EMAIL_LIMIT);
  if (!emailLimit.allowed) {
    return res.status(429).json({ error: 'Too many password reset requests. Please try again later.', retryAfter: emailLimit.retryAfter });
  }

  const user = getUserByEmail(normalizedEmail);
  if (user) {
    try {
      await issuePasswordResetForUser(user);
    } catch (err: any) {
      console.error('[Auth] Password reset request failed:', err?.message || err);
    }
  }

  // Always the same response, whether or not the account exists and whether or
  // not delivery succeeded, to avoid leaking account existence.
  res.json({
    success: true,
    message: 'If an account exists for this email address, password reset instructions have been sent.',
  });
});

app.post('/api/auth/password-reset/confirm', async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
    return res.status(400).json({ error: 'Invalid reset token or password too short (minimum 6 characters).' });
  }

  try {
    const tokenHash = crypto.createHash('sha256').update(String(token).trim()).digest('hex');

    // Atomic consume + update: in PostgreSQL the token claim, the password
    // update and the session revocation commit in a single transaction, so a
    // valid token is never burned when the update cannot be committed and
    // concurrent confirmations of the same link cannot both succeed. The
    // response is sent only after the new password is durably persisted.
    const result = await completePasswordReset(tokenHash, newPassword);

    switch (result.status) {
      case 'ok':
        return res.json({
          success: true,
          message: 'Your password has been reset successfully. Please sign in with your new password.',
        });
      case 'db-unavailable':
        console.error('[Auth] Password reset could not be committed; token left unconsumed for retry.');
        return res.status(503).json({
          error: 'Could not reset your password right now because the database is temporarily unavailable. Your reset link is still valid; please try again in a moment.',
          retryable: true,
        });
      default:
        // invalid-token (used, expired or unknown) and user-missing both get
        // the same public message so nothing about accounts leaks.
        return res.status(400).json({ error: 'This password reset link is invalid or has expired. Please request a new one.' });
    }
  } catch (err: any) {
    console.error('[Auth] Password reset confirmation failed:', err?.message || err);
    res.status(500).json({ error: 'Could not reset your password right now. Please try again.' });
  }
});

app.get('/reset-password', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Reset Password - AI Document Helper</title>
<style>
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background:#0f172a; color:#e2e8f0; margin:0; display:flex; min-height:100vh; align-items:center; justify-content:center; }
  main { width:100%; max-width:360px; padding:24px; }
  h1 { font-size:1.25rem; margin:0 0 16px; }
  label { display:block; font-size:.85rem; margin:12px 0 4px; color:#94a3b8; }
  input { width:100%; box-sizing:border-box; padding:12px; border-radius:10px; border:1px solid #334155; background:#1e293b; color:#e2e8f0; font-size:1rem; }
  button { width:100%; margin-top:20px; padding:13px; border:0; border-radius:10px; background:#6366f1; color:#fff; font-size:1rem; font-weight:600; }
  button:disabled { opacity:.6; }
  #msg { margin-top:16px; font-size:.9rem; line-height:1.4; }
  .ok { color:#4ade80; } .err { color:#f87171; }
</style>
</head>
<body>
<main>
  <h1>Choose a new password</h1>
  <form id="reset-form" novalidate>
    <label for="pw">New password (min 6 characters)</label>
    <input id="pw" type="password" autocomplete="new-password" minlength="6" required />
    <label for="pw2">Confirm new password</label>
    <input id="pw2" type="password" autocomplete="new-password" minlength="6" required />
    <button id="submit" type="submit">Set new password</button>
  </form>
  <p id="msg" role="status"></p>
</main>
<script>
  // The token is read from the URL fragment client-side, so it never reaches
  // the server (fall back to the query string for older links).
  var TOKEN = (function () {
    var m = (location.hash || '').match(/token=([A-Za-z0-9_-]+)/);
    if (m) return m[1];
    try { return new URLSearchParams(location.search).get('token') || ''; } catch (e) { return ''; }
  })();
  var form = document.getElementById('reset-form');
  var msg = document.getElementById('msg');
  var submit = document.getElementById('submit');
  function setMsg(text, ok) { msg.textContent = text; msg.className = ok ? 'ok' : 'err'; }
  if (!TOKEN) setMsg('This reset link is missing its token. Please request a new reset email.', false);
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (!TOKEN) return;
    var pw = document.getElementById('pw').value;
    var pw2 = document.getElementById('pw2').value;
    if (pw.length < 6) { setMsg('Password must be at least 6 characters.', false); return; }
    if (pw !== pw2) { setMsg('The two passwords do not match.', false); return; }
    submit.disabled = true;
    setMsg('Updating your password...', true);
    fetch('/api/auth/password-reset/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN, newPassword: pw })
    })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
      .then(function (r) {
        if (r.ok && r.body && r.body.success) {
          setMsg('Your password has been reset. You can now sign in with your new password.', true);
          form.reset();
        } else {
          setMsg((r.body && r.body.error) || 'Could not reset your password. Please request a new link.', false);
          submit.disabled = false;
        }
      })
      .catch(function () { setMsg('Network error. Please try again.', false); submit.disabled = false; });
  });
</script>
</body>
</html>`);
});

// --- GOOGLE OAUTH 2.0 INTEGRATION ---
interface OAuthStateData {
  redirectUri: string;
  createdAt: number;
}
const googleOAuthStates = new Map<string, OAuthStateData>();

// Clean up expired states every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [state, data] of googleOAuthStates.entries()) {
    if (now - data.createdAt > 15 * 60 * 1000) {
      googleOAuthStates.delete(state);
    }
  }
}, 5 * 60 * 1000);

// Google OAuth 2.0 Client Credentials
const GOOGLE_WEB_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || process.env.CLIENT_ID || '358349564336-v9fq2to3b94q8482en0pt9f3b58scfgs.apps.googleusercontent.com').trim();
const GOOGLE_ANDROID_CLIENT_ID = '358349564336-onvft9bdjre63q7gttnlbosfr3ll68ss.apps.googleusercontent.com';

// Status check for Google OAuth configuration
app.get('/api/auth/google/status', (req, res) => {
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.CLIENT_SECRET;
  const isConfigured = Boolean(GOOGLE_WEB_CLIENT_ID && clientSecret && clientSecret.trim() !== '');
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '') || `${req.protocol}://${req.get('host')}`;
  res.json({
    configured: isConfigured,
    clientId: GOOGLE_WEB_CLIENT_ID,
    // Exposed so the Android client can detect a client-id mismatch with the
    // backend instead of failing with an opaque token-verification error.
    androidClientId: GOOGLE_ANDROID_CLIENT_ID,
    authorizedOrigin: appUrl,
    redirectUri: `${appUrl}/auth/google/callback`,
    isNativeSupported: true,
  });
});

// Generate Google authorization URL with CSRF state
app.get('/api/auth/google/url', (req, res) => {
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.CLIENT_SECRET;

  if (!GOOGLE_WEB_CLIENT_ID || !clientSecret || clientSecret.trim() === '') {
    return res.status(400).json({
      configured: false,
      error: 'Google OAuth Web credentials (GOOGLE_CLIENT_ID & GOOGLE_CLIENT_SECRET) are not fully configured in environment settings.',
    });
  }

  const requestedRedirectUri = (req.query.redirect_uri as string) || '';
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const redirectUri = requestedRedirectUri || (appUrl ? `${appUrl}/auth/google/callback` : `${req.protocol}://${req.get('host')}/auth/google/callback`);

  const state = crypto.randomBytes(24).toString('hex');
  googleOAuthStates.set(state, { redirectUri, createdAt: Date.now() });

  const params = new URLSearchParams({
    client_id: GOOGLE_WEB_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    access_type: 'offline',
    prompt: 'select_account',
    state,
  });

  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  res.json({
    configured: true,
    url: authUrl,
    state,
  });
});

// Single-use nonce generator for Google Sign-In (Credential Manager / Google Identity)
app.post('/api/auth/google/nonce', (req, res) => {
  // Nonces are a bounded server resource; stop one client from churning the
  // pool faster than legitimate sign-ins can consume it.
  const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';
  const { allowed, retryAfter } = checkRateLimit(`nonce:${ip}`, 20);
  if (!allowed) {
    return res.status(429).json({ error: 'Too many sign-in attempts. Please wait a moment and try again.', retryAfter });
  }
  const nonce = issueGoogleSignInNonce();
  res.json({ nonce });
});

// Authoritative Native Android Credential Manager / Google Sign-In Token Exchange
app.post('/api/auth/google/native', async (req, res) => {
  try {
    const { idToken } = req.body;

    if (!idToken || typeof idToken !== 'string' || idToken.trim().length === 0) {
      return res.status(400).json({ error: 'Missing required Google ID token from Credential Manager.' });
    }

    const check = await verifyGoogleIdTokenForSignIn(idToken.trim(), [
      GOOGLE_WEB_CLIENT_ID,
      GOOGLE_ANDROID_CLIENT_ID,
    ]);

    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }

    const payload = check.payload;
    const verifiedEmail = payload.email?.toLowerCase().trim();
    if (!verifiedEmail || !verifiedEmail.includes('@')) {
      return res.status(400).json({ error: 'Google did not return a valid verified email address.' });
    }

    const verifiedSub = payload.sub;
    const verifiedName = payload.name || payload.given_name || verifiedEmail.split('@')[0] || 'Google User';
    const verifiedPicture = payload.picture || undefined;

    // Securely resolve or register the user with verified claims
    const { user, token } = findOrCreateGoogleUser({
      googleId: verifiedSub,
      email: verifiedEmail,
      name: verifiedName,
      avatarUrl: verifiedPicture,
    });

    const usage = getDailyUsage(user.id, user.plan === 'pro');
    console.log(`[GoogleAuth] Cryptographically verified and authenticated Android user: ${user.email}`);

    res.json({
      success: true,
      token,
      user: serializeUser(user),
      usage,
    });
  } catch (err: any) {
    console.error('Android Google auth error:', err);
    res.status(500).json({ error: 'Failed to authenticate with verified Google account.' });
  }
});

// Endpoint for popup token client validation with Google UserInfo
app.post('/api/auth/google/token', async (req, res) => {
  try {
    const { accessToken } = req.body;
    if (!accessToken || typeof accessToken !== 'string') {
      return res.status(400).json({ error: 'Missing Google access token.' });
    }

    // SECURITY: any email/sub/name/picture in the request body is NEVER
    // trusted. Identity comes exclusively from Google for this exact token:
    // tokeninfo proves the token is Google-issued, unexpired and minted for
    // this web client; UserInfo supplies the verified identity bound to it.
    // An attacker with their own valid token therefore cannot authenticate as
    // another account by editing request-body fields.
    const check = await verifyGoogleAccessToken(accessToken, GOOGLE_WEB_CLIENT_ID);
    if (!check.ok) {
      return res.status(check.status ?? 401).json({ error: check.error ?? 'Google sign-in could not be verified.' });
    }

    const { user, token } = findOrCreateGoogleUser({
      googleId: check.profile.sub,
      email: check.profile.email,
      name: check.profile.name || check.profile.email.split('@')[0] || 'Google User',
      avatarUrl: check.profile.picture,
    });

    const usage = getDailyUsage(user.id, user.plan === 'pro');
    res.json({
      success: true,
      token,
      user: serializeUser(user),
      usage,
    });
  } catch (err: any) {
    console.error('OAuth token verification error:', err);
    res.status(500).json({ error: 'Failed to verify Google access token.' });
  }
});

// OAuth Callback Handler (supports /auth/google/callback and /auth/callback)
app.get(['/auth/google/callback', '/auth/google/callback/', '/auth/callback', '/auth/callback/'], async (req, res) => {
  const { code, state, error: oauthError } = req.query;

  if (oauthError) {
    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><title>Sign-In Cancelled</title></head>
        <body style="background:#0f172a;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
          <div style="text-align:center;padding:24px;background:#1e293b;border-radius:12px;border:1px solid #334155;max-width:340px;">
            <h3 style="margin:0 0 8px 0;color:#f87171;">Sign-In Cancelled</h3>
            <p style="color:#94a3b8;font-size:13px;margin:0 0 16px 0;">Google sign-in was cancelled or access was denied.</p>
            <button onclick="window.close()" style="background:#3b82f6;color:#fff;border:none;padding:8px 16px;border-radius:8px;cursor:pointer;font-weight:600;">Close</button>
          </div>
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'GOOGLE_AUTH_ERROR', error: 'Google sign-in was cancelled.' }, '*');
              setTimeout(() => { window.close(); }, 1200);
            } else {
              window.location.href = '/';
            }
          </script>
        </body>
      </html>
    `);
  }

  if (!code || typeof code !== 'string') {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html>
        <head><title>Authorization Failed</title></head>
        <body style="background:#0f172a;color:#f8fafc;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
          <div style="text-align:center;padding:24px;background:#1e293b;border-radius:12px;border:1px solid #ef4444;max-width:340px;">
            <h3 style="margin:0 0 8px 0;color:#f87171;">Authorization Failed</h3>
            <p style="color:#94a3b8;font-size:13px;margin:0;">Missing authorization code from Google.</p>
          </div>
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'GOOGLE_AUTH_ERROR', error: 'Missing authorization code from Google.' }, '*');
              setTimeout(() => { window.close(); }, 1500);
            } else {
              window.location.href = '/';
            }
          </script>
        </body>
      </html>
    `);
  }

  const clientId = process.env.GOOGLE_CLIENT_ID || process.env.CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    return res.status(500).send(`
      <!DOCTYPE html>
      <html>
        <head><title>Configuration Missing</title></head>
        <body style="background:#0f172a;color:#f8fafc;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
          <div style="text-align:center;padding:24px;background:#1e293b;border-radius:12px;border:1px solid #ef4444;max-width:340px;">
            <h3 style="margin:0 0 8px 0;color:#f87171;">Configuration Missing</h3>
            <p style="color:#94a3b8;font-size:13px;margin:0;">GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured in environment.</p>
          </div>
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'GOOGLE_AUTH_ERROR', error: 'Server is missing GOOGLE_CLIENT_SECRET.' }, '*');
              setTimeout(() => { window.close(); }, 2000);
            }
          </script>
        </body>
      </html>
    `);
  }

  // Retrieve stored redirectUri from state. The state is REQUIRED and
  // single-use: without it the callback could be driven without the CSRF
  // token the sign-in URL issued, and with a stale one the redirect_uri
  // could be guessed. Missing, reused or expired states are refused.
  const stateData = typeof state === 'string' && state ? googleOAuthStates.get(state) || null : null;
  if (typeof state === 'string' && state) {
    googleOAuthStates.delete(state);
  }
  if (!stateData || Date.now() - stateData.createdAt > 15 * 60 * 1000) {
    return res.status(400).send(
      `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in failed</title>` +
      `<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}` +
      `main{text-align:center;padding:32px}button{margin-top:16px;padding:10px 24px;border:0;border-radius:8px;background:#6366f1;color:#fff;font-size:1rem}</style></head>` +
      `<body><main><h1>Sign-in session expired</h1><p>This sign-in link is no longer valid. Please start again.</p>` +
      `<button onclick="location.href='/'">Back to the app</button></main></body></html>`
    );
  }

  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  const callbackPath = req.path.endsWith('/') ? req.path.slice(0, -1) : req.path;
  const redirectUri = stateData?.redirectUri || (appUrl ? `${appUrl}${callbackPath}` : `${req.protocol}://${req.get('host')}${callbackPath}`);

  try {
    // 1. Exchange authorization code with Google token endpoint
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      console.error('Google token exchange failed:', errText);
      throw new Error(`Google token exchange failed: ${tokenRes.status}`);
    }

    const tokenPayload = (await tokenRes.json()) as any;
    const accessToken = tokenPayload.access_token;

    // 2. Fetch user information from Google UserInfo endpoint
    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!userRes.ok) {
      throw new Error('Failed to retrieve user profile from Google.');
    }

    const profile = (await userRes.json()) as any;
    // Identity comes only from Google's UserInfo response for this exact
    // authorization code: the subject must exist and the email must be
    // verified before an account can be found or created.
    if (!profile.sub || typeof profile.sub !== 'string') {
      throw new Error('Google did not return a valid account identifier.');
    }
    if (!profile.email || typeof profile.email !== 'string') {
      throw new Error('Google did not provide an email address.');
    }
    if (profile.email_verified !== true && profile.email_verified !== 'true') {
      throw new Error('Google account email is not verified.');
    }

    // 3. Find or create user in our secure server store
    const { user, token } = findOrCreateGoogleUser({
      googleId: profile.sub,
      email: profile.email,
      name: profile.name || profile.given_name || 'Google User',
      avatarUrl: profile.picture,
    });

    const usage = getDailyUsage(user.id, user.plan === 'pro');

    res.send(`
      <!DOCTYPE html>
      <html>
        <head>
          <title>Google Sign-In Successful</title>
          <style>
            body {
              font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
              background-color: #0f172a;
              color: #f8fafc;
              display: flex;
              align-items: center;
              justify-content: center;
              height: 100vh;
              margin: 0;
            }
            .card {
              text-align: center;
              padding: 24px;
              background: #1e293b;
              border: 1px solid #334155;
              border-radius: 16px;
              max-width: 320px;
              box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.5);
            }
            .icon {
              width: 44px;
              height: 44px;
              margin: 0 auto 12px;
              background: rgba(16, 185, 129, 0.2);
              border: 1px solid rgba(16, 185, 129, 0.4);
              border-radius: 50%;
              display: flex;
              align-items: center;
              justify-content: center;
              color: #34d399;
              font-size: 22px;
            }
          </style>
        </head>
        <body>
          <div class="card">
            <div class="icon">✓</div>
            <h3 style="margin: 0 0 6px 0; font-size: 17px; font-weight: 600;">Welcome, ${user.name}!</h3>
            <p style="color: #94a3b8; font-size: 13px; margin: 0 0 12px 0;">Google account connected. Closing this window...</p>
          </div>
          <script>
            try {
              if (window.opener) {
                window.opener.postMessage({
                  type: 'GOOGLE_AUTH_SUCCESS',
                  token: ${JSON.stringify(token)},
                  user: ${JSON.stringify(serializeUser(user))},
                  usage: ${JSON.stringify(usage)},
                }, '*');
                setTimeout(() => { window.close(); }, 500);
              } else {
                window.location.href = '/';
              }
            } catch (e) {
              console.error(e);
              window.location.href = '/';
            }
          </script>
        </body>
      </html>
    `);
  } catch (err: any) {
    console.error('Google OAuth error:', err);
    res.status(500).send(`
      <!DOCTYPE html>
      <html>
        <head><title>Authentication Failed</title></head>
        <body style="background:#0f172a;color:#f8fafc;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;">
          <div style="text-align:center;padding:24px;background:#1e293b;border-radius:12px;border:1px solid #ef4444;max-width:340px;">
            <h3 style="margin:0 0 8px 0;color:#f87171;">Sign-In Failed</h3>
            <p style="color:#94a3b8;font-size:13px;margin:0 0 16px 0;">${err.message || 'Unable to complete Google authentication.'}</p>
            <button onclick="window.close()" style="background:#475569;color:#fff;border:none;padding:8px 16px;border-radius:8px;cursor:pointer;">Close</button>
          </div>
          <script>
            if (window.opener) {
              window.opener.postMessage({
                type: 'GOOGLE_AUTH_ERROR',
                error: ${JSON.stringify(err.message || 'Google authentication failed.')}
              }, '*');
              setTimeout(() => { window.close(); }, 2500);
            }
          </script>
        </body>
      </html>
    `);
  }
});

app.get('/api/auth/me', (req, res) => {
  const authHeader = req.headers.authorization;
  const presentedToken = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const { user, identifier, isPro } = getAuthContext(req);
  if (!user) {
    // A request that presented a token which is no longer valid (expired,
    // signed out, or revoked by a password reset) is an unauthorized
    // request, so the client learns it must re-authenticate. Anonymous
    // requests without a token keep the usage-only response.
    if (presentedToken) {
      return res.status(401).json({ error: 'Unauthorized.', authenticated: false, user: null });
    }
    const usage = getDailyUsage(identifier, isPro);
    return res.json({
      authenticated: false,
      user: null,
      usage,
    });
  }

  const usage = getDailyUsage(user.id, user.plan === 'pro');
  res.json({
    authenticated: true,
    user: serializeUser(user),
    usage,
  });
});

app.put('/api/auth/profile', (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });

  try {
    const { name, preferredLanguage } = req.body;
    const updated = updateUserProfile(user.id, { name, preferredLanguage });
    res.json({
      user: serializeUser(updated),
    });
  } catch (err: any) {
    res.status(400).json({ error: err.message || 'Failed to update profile.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (token) {
    invalidateSession(token);
  }
  res.json({ status: 'ok' });
});

app.delete('/api/auth/account', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });

  const mark = getWriteMark();
  deleteUserAccount(user.id);

  // Account deletion is a destructive request: never claim it succeeded
  // until the database confirms every row is gone, otherwise a restart
  // could resurrect the account.
  const persisted = await confirmPersisted(mark, 8000);
  if (!persisted) {
    return res.status(503).json({
      status: 'pending',
      error: 'Your account has been removed from the active service and the deletion is queued for the database. It will complete once the database is reachable again.',
      persistenceFailed: true,
    });
  }

  res.json({ status: 'ok', message: 'Account and all associated documents deleted.' });
});

// -------------------------------------------------------------
// USER USAGE & PRO PLAN ROUTES
// -------------------------------------------------------------

app.get('/api/user/usage', (req, res) => {
  const { user, identifier, isPro } = getAuthContext(req);
  const usage = getDailyUsage(identifier, isPro);
  res.json({
    usage,
    plan: user ? user.plan : 'free',
  });
});

// User self-serve plan route:
// Note: per security requirements, normal users cannot self-upgrade to Pro; only downgrading to 'free' is permitted,
// or upgrading if caller is the verified admin.
app.post('/api/user/plan', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) return res.status(401).json({ error: 'Please sign in to manage your plan.' });

  const { plan } = req.body;
  if (plan !== 'free' && plan !== 'pro') {
    return res.status(400).json({ error: 'Invalid plan selected.' });
  }

  // Requirement 7: Normal user must NEVER be able to make their account Pro via API request
  if (plan === 'pro' && !isUserAdmin(user)) {
    return res.status(403).json({
      error: 'Pro upgrades are currently available by invitation. Please contact the owner (aadeshv825@gmail.com).',
      invitationOnly: true,
    });
  }

  const mark = getWriteMark();
  const updated = updateUserPlan(user.id, plan);
  const usage = getDailyUsage(user.id, plan === 'pro');
  const persisted = await confirmPersisted(mark, 8000);
  if (!persisted) {
    return res.status(503).json({
      error: 'Plan change could not yet be saved to the database. It will apply once the database recovers.',
      persistenceFailed: true,
    });
  }
  res.json({
    user: serializeUser(updated),
    usage,
  });
});

// -------------------------------------------------------------
// GOOGLE PLAY BILLING FOR ANDROID APP RELEASE
// -------------------------------------------------------------

// Digital Asset Links for Android Trusted Web Activity / Play Store App
const DEFAULT_ASSET_LINKS = [
  {
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'com.aidocumenthelper.app',
      sha256_cert_fingerprints: [
        'A3:6E:D2:90:95:41:40:7C:79:D9:03:F3:AB:54:6D:0D:C4:4A:99:9D:4B:84:DC:74:78:2C:D1:A3:85:96:48:F3',
        '14:6D:E9:7A:0F:7B:6C:54:9F:8B:2A:8B:E7:8F:6E:9A:B3:2F:1D:6A:4C:8B:7E:9A:1D:3B:5C:7E:9F:2A:4B:6C',
      ],
    },
  },
];

app.get(['/.well-known/assetlinks.json', '/.well-known/assetlinks'], (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.json(DEFAULT_ASSET_LINKS);
});

// Google Play Billing configuration for Android app
app.get('/api/billing/google-play/config', (req, res) => {
  res.json({
    enabled: true,
    platform: 'google_play',
    packageName: 'com.aidocumenthelper.app',
    supportEmail: OWNER_EMAIL,
    products: [
      {
        sku: GOOGLE_PLAY_SKUS.MONTHLY,
        type: 'subs',
        title: 'Document Helper Pro - Monthly',
        description: 'Unlimited document scans, priority Gemini AI OCR, Hindi translation & PDF tools.',
        formattedPrice: '₹99/month',
        period: 'monthly',
      },
      {
        sku: GOOGLE_PLAY_SKUS.ANNUAL,
        type: 'subs',
        title: 'Document Helper Pro - Annual',
        description: 'Unlimited document scans, priority Gemini AI OCR, Hindi translation & PDF tools. Save 41%.',
        formattedPrice: '₹699/year',
        period: 'annual',
      },
    ],
  });
});

// Google Play Purchase Verification & Automatic Pro Activation
app.post('/api/billing/google-play/verify-purchase', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) {
    return res.status(401).json({
      error: 'Please sign in or register before completing your Google Play purchase so Pro can be linked to your account.',
    });
  }

  const { purchaseToken, sku, packageName } = req.body;

  if (!purchaseToken || typeof purchaseToken !== 'string' || purchaseToken.trim().length === 0) {
    return res.status(400).json({ error: 'Valid Google Play purchase token is required.' });
  }

  const cleanToken = purchaseToken.trim();

  // Enforce package name
  const targetPackage = packageName || PLAY_PACKAGE_NAME;
  if (targetPackage !== PLAY_PACKAGE_NAME) {
    return res.status(400).json({ error: `Invalid package name: "${targetPackage}". Expected "${PLAY_PACKAGE_NAME}".` });
  }

  if (!sku || !isValidGooglePlaySku(sku)) {
    return res.status(400).json({
      error: `Invalid product SKU: "${sku}". Must be one of: ${Object.values(GOOGLE_PLAY_SKUS).join(', ')}.`,
    });
  }

  // Cross-account token replay check: ensure token is never transferred to another user
  const existingRecord = findGooglePlayPurchaseByToken(cleanToken);
  if (existingRecord && existingRecord.userId !== user.id) {
    return res.status(409).json({
      error: 'This Google Play purchase token has already been associated with another user account.',
    });
  }

  // Query authoritative current state from Google Play Subscriptions V2 API
  const verification = await verifySubscriptionWithGooglePlay(
    PLAY_PACKAGE_NAME,
    sku,
    cleanToken
  );

  // Cross-account external account identity check
  if (verification.obfuscatedExternalAccountId && verification.obfuscatedExternalAccountId !== user.id) {
    return res.status(403).json({
      error: 'This Google Play purchase was made by a different account. Cross-account purchase transfer is not allowed.',
    });
  }

  // Pending purchase bound to another account check
  const pending = await getPendingPurchase(cleanToken);
  if (pending && pending.obfuscatedExternalAccountId && pending.obfuscatedExternalAccountId !== user.id) {
    return res.status(403).json({
      error: 'This Google Play purchase is bound to another user account.',
    });
  }

  if (!verification.valid || !verification.isProEntitled) {
    return res.status(400).json({
      error: verification.errorMessage || `Subscription status "${verification.status}" does not entitle active Pro access.`,
      status: verification.status,
    });
  }

  const now = Date.now();
  if (verification.expiryTimeMillis <= now) {
    return res.status(400).json({
      error: 'Subscription has expired according to Google Play records.',
      status: 'EXPIRED',
    });
  }

  // Authoritative expiry time from Google Play
  const proUntil = verification.expiryTimeMillis;

  // Handle replaced previous purchase token if upgrade/downgrade/resubscribe
  if (verification.linkedPurchaseToken) {
    const oldPurchase = findGooglePlayPurchaseByToken(verification.linkedPurchaseToken);
    if (oldPurchase && oldPurchase.userId === user.id) {
      oldPurchase.state = 'REPLACED';
      recordGooglePlayPurchase(oldPurchase);
    }
  }

  await deletePendingPurchase(cleanToken);

  // Confirm the Pro grant, the purchase audit record and the pending-record
  // cleanup reach PostgreSQL before reporting success: losing a paid
  // subscription on restart is never acceptable.
  const mark = getWriteMark();

  // 1. Activate Pro on user profile using authoritative Google expiry
  const updated = updateUserPlan(user.id, 'pro', proUntil);

  // 2. Persist verified purchase audit record
  const purchaseRecord: GooglePlayPurchaseRecord = {
    id: existingRecord?.id || `gp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    userId: user.id,
    purchaseToken: cleanToken,
    sku: verification.subscriptionId,
    orderId: verification.orderId,
    packageName: verification.packageName,
    purchaseTime: verification.purchaseTimeMillis,
    expiryTime: proUntil,
    state: verification.status === 'CANCELLED_ACTIVE' ? 'CANCELLED_ACTIVE' : 'VERIFIED',
    verifiedAt: now,
  };
  recordGooglePlayPurchase(purchaseRecord);

  const usage = getDailyUsage(user.id, true);

  console.log(`[Google Play Billing] Verified purchase for user ${user.id}, SKU: ${verification.subscriptionId}, Order: ${verification.orderId}`);

  const persisted = await confirmPersisted(mark, 8000);
  if (!persisted) {
    return res.status(503).json({
      error: 'Purchase verified, but Pro could not yet be saved to the database. Your Pro access will activate automatically once the database recovers, or verify the purchase again in a moment.',
      persistenceFailed: true,
    });
  }

  res.json({
    success: true,
    message: 'Google Play subscription verified successfully! Pro membership is now active on your account.',
    user: serializeUser(updated),
    usage,
    purchase: purchaseRecord,
  });
});

// Restore Google Play Purchases (Real Server-to-Server Verification)
app.post('/api/billing/google-play/restore-purchases', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) {
    return res.status(401).json({ error: 'Please sign in to restore your purchases.' });
  }

  const { purchaseTokens, purchases: devicePurchases } = req.body;
  const tokensToVerify = new Set<string>();

  if (Array.isArray(purchaseTokens)) {
    for (const t of purchaseTokens) {
      if (typeof t === 'string' && t.trim()) tokensToVerify.add(t.trim());
    }
  }

  if (Array.isArray(devicePurchases)) {
    for (const dp of devicePurchases) {
      const t = (dp?.purchaseToken || dp?.token || '').trim();
      if (t) tokensToVerify.add(t);
    }
  }

  // Also verify previously recorded purchase tokens for this user
  const userExistingPurchases = getUserGooglePlayPurchases(user.id);
  for (const p of userExistingPurchases) {
    if (p.purchaseToken) tokensToVerify.add(p.purchaseToken);
  }

  let activePurchase: GooglePlayPurchaseRecord | null = null;
  const now = Date.now();

  for (const token of tokensToVerify) {
    // Cross-account protection: do not allow restoring tokens owned by another user
    const existing = findGooglePlayPurchaseByToken(token);
    if (existing && existing.userId !== user.id) {
      continue;
    }

    // Determine SKU to query with Google Play
    let candidateSku = existing?.sku;
    if (!candidateSku && Array.isArray(devicePurchases)) {
      const match = devicePurchases.find((dp) => (dp?.purchaseToken || dp?.token || '').trim() === token);
      candidateSku = Array.isArray(match?.products) ? match.products[0] : (match?.sku || match?.productId || '');
    }

    const skusToCheck = candidateSku && isValidGooglePlaySku(candidateSku)
      ? [candidateSku]
      : [GOOGLE_PLAY_SKUS.MONTHLY, GOOGLE_PLAY_SKUS.ANNUAL];

    for (const sku of skusToCheck) {
      const result = await verifySubscriptionWithGooglePlay(PLAY_PACKAGE_NAME, sku, token);
      // Verify external account binding: do not restore if bound to a different user
      if (result.obfuscatedExternalAccountId && result.obfuscatedExternalAccountId !== user.id) {
        continue;
      }

      if (result.isProEntitled && result.expiryTimeMillis > now) {
        if (result.linkedPurchaseToken) {
          const oldPurchase = findGooglePlayPurchaseByToken(result.linkedPurchaseToken);
          if (oldPurchase && oldPurchase.userId === user.id) {
            oldPurchase.state = 'REPLACED';
            recordGooglePlayPurchase(oldPurchase);
          }
        }
        await deletePendingPurchase(token);

        const record: GooglePlayPurchaseRecord = {
          id: existing?.id || `gp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          userId: user.id,
          purchaseToken: token,
          sku: result.subscriptionId,
          orderId: result.orderId,
          packageName: result.packageName,
          purchaseTime: result.purchaseTimeMillis,
          expiryTime: result.expiryTimeMillis,
          state: result.status === 'CANCELLED_ACTIVE' ? 'CANCELLED_ACTIVE' : 'VERIFIED',
          verifiedAt: now,
        };
        recordGooglePlayPurchase(record);
        if (!activePurchase || (record.expiryTime && (!activePurchase.expiryTime || record.expiryTime > activePurchase.expiryTime))) {
          activePurchase = record;
        }
        break;
      } else if (existing && (result.status === 'EXPIRED' || result.status === 'REVOKED' || result.status === 'ON_HOLD' || result.status === 'PAUSED')) {
        existing.state = result.status;
        existing.expiryTime = result.expiryTimeMillis;
        recordGooglePlayPurchase(existing);
      }
    }
  }

  if (activePurchase && activePurchase.expiryTime && activePurchase.expiryTime > now) {
    const mark = getWriteMark();
    const updated = updateUserPlan(user.id, 'pro', activePurchase.expiryTime);
    const usage = getDailyUsage(user.id, true);
    const persisted = await confirmPersisted(mark, 8000);
    if (!persisted) {
      return res.status(503).json({
        error: 'Purchase verified, but Pro could not yet be saved to the database. Try restoring again in a moment.',
        persistenceFailed: true,
      });
    }
    return res.json({
      success: true,
      restored: true,
      message: 'Active Google Play Pro subscription restored successfully!',
      user: serializeUser(updated),
      usage,
      purchase: activePurchase,
    });
  }

  // If no active purchase is found, ensure user is not marked Pro if their previous subscription expired
  if (user.plan === 'pro' && (!user.proUntil || user.proUntil <= now)) {
    updateUserPlan(user.id, 'free');
  }

  res.json({
    success: true,
    restored: false,
    message: 'No active Google Play Pro subscription found for this account.',
  });
});

// Get User's Google Play Purchase History
app.get('/api/billing/google-play/purchases', (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  const list = getUserGooglePlayPurchases(user.id);
  res.json({
    purchases: list,
  });
});

// -------------------------------------------------------------
// OWNER & ADMIN USER MANAGEMENT ROUTES
// -------------------------------------------------------------

// List all registered accounts (Owner / Admin only)
app.get('/api/admin/users', (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (!isUserAdmin(user)) {
    return res.status(403).json({ error: 'Access denied. Only the app owner/admin can access user management.' });
  }

  const allUsers = getAllUsers();
  const usersWithUsage = allUsers.map((u) => ({
    ...u,
    usage: getDailyUsage(u.id, u.plan === 'pro'),
  }));

  res.json({
    users: usersWithUsage,
    ownerEmail: OWNER_EMAIL,
  });
});

// Grant or Revoke Pro status for a user (Owner / Admin only)
app.post('/api/admin/users/:userId/plan', async (req, res) => {
  const { user: caller } = getAuthContext(req);
  if (!caller) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (!isUserAdmin(caller)) {
    return res.status(403).json({ error: 'Access denied. Only the app owner/admin can modify user plans.' });
  }

  const { userId } = req.params;
  const { plan } = req.body;
  if (plan !== 'free' && plan !== 'pro') {
    return res.status(400).json({ error: 'Invalid plan. Must be "free" or "pro".' });
  }

  try {
    const mark = getWriteMark();
    const updated = updateUserPlan(userId, plan);
    const usage = getDailyUsage(updated.id, plan === 'pro');
    const persisted = await confirmPersisted(mark, 8000);
    if (!persisted) {
      return res.status(503).json({
        error: 'Plan change could not yet be saved to the database. It will apply once the database recovers.',
        persistenceFailed: true,
      });
    }
    res.json({
      success: true,
      message: plan === 'pro'
        ? `Pro access granted to ${updated.name} (${updated.email}). Unlimited AI limits active.`
        : `Pro access removed for ${updated.name} (${updated.email}). Free limits restored.`,
      user: serializeUser(updated),
      usage,
    });
  } catch (err: any) {
    res.status(404).json({ error: err.message || 'User not found.' });
  }
});

// -------------------------------------------------------------
// CLOUD DOCUMENT STORAGE & CROSS-DEVICE SYNC ROUTES
// -------------------------------------------------------------

app.get('/api/documents', (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) {
    return res.json({ documents: [] });
  }

  const docs = getUserDocuments(user.id);
  res.json({ documents: docs });
});

app.post('/api/documents', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });

  try {
    const { id, title, type, snippet, fullContent, isFavorite, category, timestamp } = req.body;
    if (!fullContent) return res.status(400).json({ error: 'Document content is required.' });

    const mark = getWriteMark();
    const doc = saveUserDocument(user.id, {
      id,
      title,
      type,
      snippet,
      fullContent,
      isFavorite,
      category,
      timestamp,
    });

    const persisted = await confirmPersisted(mark, 2500);
    if (!persisted) {
      return res.status(503).json({
        error: 'Storage unavailable; document saved to cache and queued for persistence once database recovers.',
        persistenceFailed: true,
        document: doc,
      });
    }

    res.json({ document: doc });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to save document.' });
  }
});

app.put('/api/documents/:id', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });

  try {
    const { title, isFavorite, category } = req.body;
    const mark = getWriteMark();
    const doc = updateUserDocument(user.id, req.params.id, { title, isFavorite, category });
    const persisted = await confirmPersisted(mark, 2500);
    if (!persisted) {
      return res.status(503).json({
        error: 'Storage unavailable; document update queued for persistence once database recovers.',
        persistenceFailed: true,
        document: doc,
      });
    }
    res.json({ document: doc });
  } catch (err: any) {
    res.status(404).json({ error: err.message || 'Document not found.' });
  }
});

app.delete('/api/documents/:id', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });

  const mark = getWriteMark();
  deleteUserDocument(user.id, req.params.id);
  const persisted = await confirmPersisted(mark, 2500);
  if (!persisted) {
    return res.status(503).json({
      error: 'Storage unavailable; document deletion queued for persistence once database recovers.',
      persistenceFailed: true,
    });
  }
  res.json({ status: 'ok' });
});

app.delete('/api/documents', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });

  const mark = getWriteMark();
  clearUserDocuments(user.id);
  const persisted = await confirmPersisted(mark, 2500);
  if (!persisted) {
    return res.status(503).json({
      error: 'Storage unavailable; clearing documents queued for persistence once database recovers.',
      persistenceFailed: true,
    });
  }
  res.json({ status: 'ok' });
});

app.post('/api/documents/sync', async (req, res) => {
  const { user } = getAuthContext(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized.' });

  const { documents: clientDocs } = req.body;
  if (!Array.isArray(clientDocs)) {
    return res.status(400).json({ error: 'Invalid document payload.' });
  }

  const mark = getWriteMark();
  const synced = syncUserDocuments(user.id, clientDocs);
  const persisted = await confirmPersisted(mark, 2500);
  if (!persisted) {
    return res.status(503).json({
      error: 'Storage unavailable; documents synced to cache and queued for persistence once database recovers.',
      persistenceFailed: true,
      documents: synced,
    });
  }
  res.json({ documents: synced });
});

// Serialize RTDN processing per purchase token: two DIFFERENT events for the
// same subscription must never interleave (for example a renewal racing a
// cancellation), so each token gets an in-process async mutex. Exact
// duplicates are rejected earlier by the atomic claim.
const rtdnTokenLocks = new Map<string, Promise<unknown>>();

async function withRtdnTokenLock<T>(token: string, fn: () => Promise<T>): Promise<T> {
  const prev = rtdnTokenLocks.get(token) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  rtdnTokenLocks.set(token, next);
  void (next as Promise<unknown>).catch(() => undefined).then(() => {
    if (rtdnTokenLocks.get(token) === next) rtdnTokenLocks.delete(token);
  });
  return next;
}

// Google Play Real-Time Developer Notifications (RTDN via Google Cloud Pub/Sub)
app.post('/api/billing/google-play/rtdn', async (req, res) => {
  const pushAudience = process.env.RTDN_PUSH_AUDIENCE || '';
  const pushServiceAccount = process.env.RTDN_PUSH_SERVICE_ACCOUNT || '';
  if (!pushAudience || !pushServiceAccount) {
    return res.status(401).json({ error: 'RTDN push verification not configured.' });
  }

  const isVerified = await verifyPubSubPushToken(req.headers.authorization, {
    audience: pushAudience,
    serviceAccountEmail: pushServiceAccount,
  });

  if (!isVerified) {
    return res.status(401).json({ error: 'Invalid Pub/Sub push authentication token.' });
  }

  const message = req.body?.message;
  if (!message || !message.data) {
    return res.status(400).json({ error: 'Missing Pub/Sub message data.' });
  }

  let notificationData: any;
  try {
    const decoded = Buffer.from(message.data, 'base64').toString('utf8');
    notificationData = JSON.parse(decoded);
  } catch (err: any) {
    console.error('[RTDN] Failed to parse Pub/Sub payload:', err?.message);
    return res.status(400).json({ error: 'Malformed notification data.' });
  }

  // 1. Persistent message deduplication
  const rawMsgId = message.messageId || `msg_${notificationData.eventTimeMillis || Date.now()}_${notificationData.subscriptionNotification?.purchaseToken || 'gen'}`;
  const messageId = String(rawMsgId).trim();
  const claimTime = Number(notificationData.eventTimeMillis) || Date.now();

  // Atomic deduplication claim: the INSERT ... ON CONFLICT DO NOTHING either
  // wins (this caller processes the event) or loses (it was already
  // recorded), so concurrent duplicate notifications can never both pass a
  // has-processed check and both apply.
  let claimed: boolean;
  try {
    claimed = await claimRtdnEvent(messageId, claimTime);
  } catch (err: any) {
    console.error('[RTDN] Could not record event claim; asking Pub/Sub to redeliver:', err?.message || err);
    return res.status(503).json({ error: 'Temporary storage failure; the notification will be redelivered.' });
  }

  if (!claimed) {
    return res.status(200).json({ success: true, duplicate: true });
  }

  // 2. Test notification handling
  if (notificationData.testNotification) {
    await recordRtdnEvent(messageId, Date.now());
    return res.status(200).json({ success: true, test: true });
  }

  // 3. Package verification
  if (notificationData.packageName && notificationData.packageName !== PLAY_PACKAGE_NAME) {
    console.warn(`[RTDN] Ignoring notification for external package: ${notificationData.packageName}`);
    await recordRtdnEvent(messageId, Date.now());
    return res.status(200).json({ success: true, ignored: true });
  }

  // 4. Process Subscription Notification
  const subNotification = notificationData.subscriptionNotification;
  if (subNotification) {
    const { notificationType, purchaseToken, subscriptionId } = subNotification;
    if (!purchaseToken) {
      await recordRtdnEvent(messageId, Date.now());
      return res.status(200).json({ success: true, ignored: true });
    }

    const cleanToken = String(purchaseToken).trim();
    const cleanSku = subscriptionId ? String(subscriptionId).trim() : '';
    const eventTimeMillis = Number(notificationData.eventTimeMillis) || Date.now();

    // Serialize all processing for this purchase token, so two different
    // notifications for the same subscription (a renewal racing a
    // cancellation, say) can never interleave their read-modify-write steps.
    await withRtdnTokenLock(cleanToken, async () => {

    // Out-of-order delivery protection: do not process if an event with a newer timestamp was already processed
    const lastEventTime = await getLastRtdnEventTime(cleanToken);
    if (eventTimeMillis > 0 && lastEventTime > 0 && eventTimeMillis < lastEventTime) {
      console.warn(`[RTDN] Ignoring out-of-order event for ${cleanToken} (eventTime: ${eventTimeMillis} < last: ${lastEventTime})`);
      await recordRtdnEvent(messageId, eventTimeMillis, cleanToken, notificationType);
      return res.status(200).json({ success: true, ignoredOutOfOrder: true });
    }

    // Re-verify authoritative current state from Google Play Subscriptions V2 API
    const verification = await verifySubscriptionWithGooglePlay(
      PLAY_PACKAGE_NAME,
      cleanSku || GOOGLE_PLAY_SKUS.MONTHLY,
      cleanToken
    );

    const existingRecord = findGooglePlayPurchaseByToken(cleanToken);
    const now = Date.now();

    if (existingRecord) {
      if (verification.isProEntitled && verification.expiryTimeMillis > now) {
        // Active / Renewed
        existingRecord.state = verification.status === 'CANCELLED_ACTIVE' ? 'CANCELLED_ACTIVE' : 'VERIFIED';
        existingRecord.expiryTime = verification.expiryTimeMillis;
        existingRecord.orderId = verification.orderId || existingRecord.orderId;
        existingRecord.sku = verification.subscriptionId || existingRecord.sku;
        recordGooglePlayPurchase(existingRecord);

        updateUserPlan(existingRecord.userId, 'pro', verification.expiryTimeMillis);
        console.log(`[RTDN] User ${existingRecord.userId} Pro renewed until ${new Date(verification.expiryTimeMillis).toISOString()}`);
      } else {
        // Expired / Canceled / Revoked / On Hold / Paused
        existingRecord.state = verification.status;
        if (verification.expiryTimeMillis) existingRecord.expiryTime = verification.expiryTimeMillis;
        recordGooglePlayPurchase(existingRecord);

        // Check if user has any other active Pro purchase before downgrading
        const userOtherPurchases = getUserGooglePlayPurchases(existingRecord.userId);
        const hasOtherActive = userOtherPurchases.some(
          (p) => p.purchaseToken !== cleanToken && p.state === 'VERIFIED' && p.expiryTime && p.expiryTime > now
        );
        if (!hasOtherActive) {
          updateUserPlan(existingRecord.userId, 'free');
          console.log(`[RTDN] User ${existingRecord.userId} Pro status removed (status: ${verification.status}, notificationType: ${notificationType})`);
        }
      }
    } else {
      // Purchase not yet in app database: check if external account identity matches a registered user
      const accountId = verification.obfuscatedExternalAccountId;
      const accountUser = accountId ? getUserById(accountId) : null;

      if (accountUser && verification.isProEntitled && verification.expiryTimeMillis > now) {
        const newRecord: GooglePlayPurchaseRecord = {
          id: `gp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          userId: accountUser.id,
          purchaseToken: cleanToken,
          sku: verification.subscriptionId,
          orderId: verification.orderId,
          packageName: PLAY_PACKAGE_NAME,
          purchaseTime: verification.purchaseTimeMillis,
          expiryTime: verification.expiryTimeMillis,
          state: verification.status === 'CANCELLED_ACTIVE' ? 'CANCELLED_ACTIVE' : 'VERIFIED',
          verifiedAt: now,
        };
        recordGooglePlayPurchase(newRecord);
        updateUserPlan(accountUser.id, 'pro', verification.expiryTimeMillis);
      } else {
        // Save to pending purchases bound to obfuscatedExternalAccountId so only that account can claim it later
        await savePendingPurchase({
          purchaseToken: cleanToken,
          obfuscatedExternalAccountId: accountId || undefined,
          sku: verification.subscriptionId,
          orderId: verification.orderId,
          expiryTime: verification.expiryTimeMillis,
          status: verification.status,
          isProEntitled: verification.isProEntitled,
          createdAt: now,
        });
      }
    }

    await recordRtdnEvent(messageId, eventTimeMillis, cleanToken, notificationType);
    }); // end withRtdnTokenLock
  } else {
    await recordRtdnEvent(messageId, Date.now());
  }

  res.status(200).json({ success: true, processed: true });
});

// Fallback for API routes that do not match: return clean JSON 404 instead of HTML
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `API endpoint ${req.method} ${req.path} not found.` });
});

// Vite middleware & production static setup
async function startServer() {
  // Do not accept traffic until the store (migrations + cache hydration) is
  // ready; if a required database is unreachable this rejects and startup fails.
  await storeReady;

  if (process.env.SERVE_FRONTEND === 'false') {
    // API-only mode (used in test suite)
  } else {
    const isProduction = process.env.NODE_ENV === 'production' || (fs.existsSync(path.join(process.cwd(), 'dist', 'index.html')) && process.env.NODE_ENV !== 'development');
    const distPath = path.join(process.cwd(), 'dist');

    if (isProduction) {
      app.use(express.static(distPath));
      app.get('*', (req, res) => {
        const indexPath = path.join(distPath, 'index.html');
        if (fs.existsSync(indexPath)) {
          res.sendFile(indexPath);
        } else {
          res.status(200).send('<!doctype html><html><head><title>AI Document Helper</title></head><body><div id="root"></div></body></html>');
        }
      });
    } else {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    }
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Document Helper server running at http://0.0.0.0:${PORT}`);
  });

  let isShuttingDown = false;

  // Inform clients that connection should not be reused once shutting down
  app.use((req, res, next) => {
    if (isShuttingDown) {
      res.setHeader('Connection', 'close');
    }
    next();
  });

  const shutdown = async (signal = 'SIGTERM') => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[Server] Graceful shutdown initiated (${signal})...`);

    // Safety timeout: bounded maximum time for entire shutdown process
    const forceExitTimer = setTimeout(async () => {
      console.warn('[Server] Graceful shutdown deadline exceeded; forcing storage closure...');
      try {
        await closeStore(3000);
      } catch (err) {
        console.error('[Server] Error during forced store closure:', err);
      }
      const st = getStorageStatus();
      if (st.failedWrites > 0 || st.pendingWrites > 0) {
        console.error(`[Server] Exiting with unpersisted writes (pending: ${st.pendingWrites}, failed: ${st.failedWrites})`);
        process.exit(1);
      }
      process.exit(0);
    }, 12000);
    forceExitTimer.unref();

    // Close idle keep-alive connections so server.close() doesn't hang on idle sockets
    if (typeof (server as any).closeIdleConnections === 'function') {
      (server as any).closeIdleConnections();
    }

    server.close(async (err) => {
      if (err) {
        console.error('[Server] Error closing HTTP server listener:', err);
      }
      try {
        // Bounded flush of pending database writes
        await closeStore(8000);
      } catch (closeErr) {
        console.error('[Server] Error closing storage during shutdown:', closeErr);
      }
      clearTimeout(forceExitTimer);
      const st = getStorageStatus();
      if (st.failedWrites > 0 || st.pendingWrites > 0) {
        console.error(`[Server] Graceful shutdown finished with unpersisted writes (pending: ${st.pendingWrites}, failed: ${st.failedWrites})`);
        process.exit(1);
      }
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('SIGINT', () => { void shutdown('SIGINT'); });

  server.on('error', (err: any) => {
    if (err && err.code === 'EADDRINUSE' && PORT !== 3000 && process.env.DISABLE_PORT_FALLBACK !== 'true') {
      console.warn(`[Server] Port ${PORT} already in use, falling back to port 3000...`);
      app.listen(3000, '0.0.0.0', () => {
        console.log(`Document Helper server running at http://0.0.0.0:3000`);
      });
    } else {
      console.error('[Server] Listen error:', err);
      // In tests the port fallback is disabled so a port collision fails fast
      // instead of silently binding a different port (which would leave the
      // harness talking to the wrong server).
      if (process.env.DISABLE_PORT_FALLBACK === 'true') process.exit(1);
    }
  });
}

process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[Server] Unhandled Rejection at:', promise, 'reason:', reason);
});

startServer().catch((err) => {
  console.error('[Server] Failed to start server:', err);
  process.exit(1);
});
