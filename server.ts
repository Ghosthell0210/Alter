import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  handleTelegramWebhookRequest,
  setControlBotBootstrapAwaiter,
  startControlBot,
  stopControlBot,
} from './server/controlBotManager.ts';
import {
  deleteCorpusPairById,
  getCorpusTopicSamples,
  insertCorpusPairsBatch,
  queryCorpusPairs,
  searchRelevantCorpusPairs,
} from './src/db/repository.ts';
import {
  appendReplyLog,
  clearReplyLogs,
  deleteContactMemory,
  exportBrainBackup,
  flushDatabaseSync,
  getContactMemory,
  getFullState,
  getPublicSnapshot,
  hydrateStoreFromDatabase,
  importBrainBackup,
  recordCoachExchange,
  recordCorrectionLearning,
  refreshCorpusStatsCache,
  resetCoachConversation,
  runEmbeddingIndexing,
  savePersonalityTestAnswer,
  startTrainingJob,
  storeEvents,
  syncFromDatabaseIfNewer,
  updateContactMemoryFacts,
  updateCredentials,
  updatePersonalityBase,
  updateRuntimeStatus,
  updateSettings,
  updateStyleProfile,
  updateTrainingJob,
} from './server/store.ts';
import { adminAuth } from './src/lib/firebase-admin.ts';
import { requireAuth, requireSseAuth } from './src/middleware/auth.ts';
import {
  analyzeStyleWithGemini,
  createDefaultPersonalityBase,
  extractFromTelegramExport,
  generateAdaptivePersonalityQuestions,
  generateStyledReply,
  inspectTelegramExportSenders,
  learnFromSimulatorCorrection,
  normalizePersonalityBase,
  redactSensitiveInfo,
  runConversationalCoachTurn,
  sanitizeCatchphrases,
  synthesizePersonalityBaseWithGemini,
} from './server/styleEngine.ts';

const PORT = 3000;
const app = express();

app.use(express.json({ limit: '75mb' }));

let bootstrapPromise: Promise<void> | null = null;

function ensureBootstrapped(): Promise<void> {
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      await hydrateStoreFromDatabase().catch((err) => {
        console.error('[EchoMe] Error hidratando desde Cloud SQL:', err);
      });

      const { credentials } = getFullState();
      if (credentials.botToken) {
        await startControlBot().catch((err) => {
          console.error('[EchoMe] No se pudo iniciar Bot de Control al arranque:', err);
        });
      }
    })();
  }
  return bootstrapPromise;
}

app.get('/api/health', (_req, res) => {
  void ensureBootstrapped();
  res.json({
    ok: true,
    status: 'ready',
    uptimeSec: Math.round(process.uptime()),
  });
});

// Telegram Bot API Webhook Endpoint
app.post('/api/telegram/webhook', async (req, res) => {
  if (req.header('x-echome-webhook-probe') === '1') {
    res.json({ ok: true, probe: true });
    return;
  }
  await handleTelegramWebhookRequest(req, res);
});

// Wake Webhook (accepts either external wakeSecret or authenticated Firebase user)
app.post('/api/webhook/wake', async (req, res) => {
  await ensureBootstrapped();
  const { settings } = getFullState();
  const providedSecret =
    req.header('x-wake-secret') ||
    (typeof req.query.secret === 'string' ? req.query.secret : '') ||
    (typeof (req.body as { secret?: string })?.secret === 'string'
      ? (req.body as { secret?: string }).secret
      : '');

  let authorized = Boolean(providedSecret && providedSecret === settings.wakeSecret);
  if (!authorized) {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        await adminAuth.verifyIdToken(authHeader.split('Bearer ')[1]);
        authorized = true;
      } catch {
        authorized = false;
      }
    }
  }

  if (!authorized) {
    res.status(401).json({ ok: false, error: 'No autorizado para despertar el bot.' });
    return;
  }

  try {
    updateRuntimeStatus({
      sleepState: 'awake',
      lastActivityAt: new Date().toISOString(),
    });
    if (getFullState().credentials.botToken) {
      await startControlBot();
    }
    res.json({ ok: true, sleepState: 'awake', snapshot: getPublicSnapshot() });
  } catch (err: unknown) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/events', requireSseAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendSnapshot = (snapshot: unknown) => {
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };

  sendSnapshot(getPublicSnapshot());
  const handler = (snapshot: unknown) => sendSnapshot(snapshot);
  storeEvents.on('change', handler);

  const keepAlive = setInterval(() => {
    res.write(': ping\n\n');
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAlive);
    storeEvents.off('change', handler);
  });
});

// All remaining /api routes require Firebase Authentication
app.use('/api', requireAuth);

app.get('/api/state', async (_req, res) => {
  await syncFromDatabaseIfNewer(true);
  res.json(getPublicSnapshot());
});

app.post('/api/webhook/sleep', async (_req, res) => {
  updateRuntimeStatus({ sleepState: 'sleeping' });
  res.json({ ok: true, snapshot: getPublicSnapshot() });
});

app.post('/api/credentials', async (req, res) => {
  try {
    const body = req.body as {
      botToken?: string;
      ownerTelegramId?: string;
    };

    const current = getFullState().credentials;
    const nextBotToken =
      typeof body.botToken === 'string' && body.botToken.trim()
        ? body.botToken.trim()
        : current.botToken;
    const nextOwnerId =
      typeof body.ownerTelegramId === 'string'
        ? body.ownerTelegramId.trim()
        : current.ownerTelegramId;

    const botTokenChanged = nextBotToken !== current.botToken;

    updateCredentials({
      botToken: nextBotToken,
      ownerTelegramId: nextOwnerId,
    });

    if (nextBotToken && (botTokenChanged || body.botToken)) {
      await startControlBot();
    }

    res.json({ ok: true, snapshot: getPublicSnapshot() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(400).json({ ok: false, error: msg, snapshot: getPublicSnapshot() });
  }
});

app.post('/api/bot/restart', async (_req, res) => {
  try {
    await startControlBot();
    res.json({ ok: true, snapshot: getPublicSnapshot() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(400).json({ ok: false, error: msg, snapshot: getPublicSnapshot() });
  }
});

app.post('/api/bot/stop', async (_req, res) => {
  await stopControlBot();
  res.json({ ok: true, snapshot: getPublicSnapshot() });
});

app.post('/api/settings', async (req, res) => {
  const prevSettings = getFullState().settings;
  const body = req.body as Record<string, unknown>;
  const patch: Record<string, unknown> = {};

  if (typeof body.userbotEnabled === 'boolean') patch.userbotEnabled = body.userbotEnabled;
  if (typeof body.replyInPrivate === 'boolean') patch.replyInPrivate = body.replyInPrivate;
  if (typeof body.minDelayMs === 'number') patch.minDelayMs = Math.max(300, body.minDelayMs);
  if (typeof body.maxDelayMs === 'number') patch.maxDelayMs = Math.max(500, body.maxDelayMs);
  if (typeof body.cooldownSec === 'number') patch.cooldownSec = Math.max(0, body.cooldownSec);
  if (typeof body.ownerTakeoverPauseSec === 'number' && !Number.isNaN(body.ownerTakeoverPauseSec)) {
    patch.ownerTakeoverPauseSec = Math.min(3600, Math.max(0, Math.round(body.ownerTakeoverPauseSec)));
  }
  if (typeof body.contextWindowMessages === 'number') {
    patch.contextWindowMessages = Math.min(20, Math.max(2, body.contextWindowMessages));
  }
  if (body.botMode === 'polling' || body.botMode === 'webhook') {
    patch.botMode = body.botMode;
  }
  if (typeof body.webhookBaseUrl === 'string') {
    patch.webhookBaseUrl = body.webhookBaseUrl.trim();
  }
  if (typeof body.debounceMs === 'number') {
    patch.debounceMs = Math.min(10000, Math.max(0, body.debounceMs));
  }
  if (body.activeSchedule && typeof body.activeSchedule === 'object') {
    const sched = body.activeSchedule as Record<string, unknown>;
    patch.activeSchedule = {
      enabled:
        typeof sched.enabled === 'boolean' ? sched.enabled : prevSettings.activeSchedule.enabled,
      startHour:
        typeof sched.startHour === 'string' && /^\d{2}:\d{2}$/.test(sched.startHour)
          ? sched.startHour
          : prevSettings.activeSchedule.startHour,
      endHour:
        typeof sched.endHour === 'string' && /^\d{2}:\d{2}$/.test(sched.endHour)
          ? sched.endHour
          : prevSettings.activeSchedule.endHour,
      timezone:
        typeof sched.timezone === 'string' && sched.timezone.trim()
          ? sched.timezone.trim()
          : prevSettings.activeSchedule.timezone,
    };
  }
  if (typeof body.enableSemanticMemory === 'boolean') {
    patch.enableSemanticMemory = body.enableSemanticMemory;
  }
  if (typeof body.enableMultimodalMedia === 'boolean') {
    patch.enableMultimodalMedia = body.enableMultimodalMedia;
  }
  if (typeof body.humanReadDelayEnabled === 'boolean') {
    patch.humanReadDelayEnabled = body.humanReadDelayEnabled;
  }
  if (typeof body.multiBubbleEnabled === 'boolean') {
    patch.multiBubbleEnabled = body.multiBubbleEnabled;
  }
  if (typeof body.maxBubblesPerReply === 'number') {
    patch.maxBubblesPerReply = Math.min(4, Math.max(1, Math.round(body.maxBubblesPerReply)));
  }
  if (typeof body.interBubbleDelayMs === 'number') {
    patch.interBubbleDelayMs = Math.min(3000, Math.max(300, Math.round(body.interBubbleDelayMs)));
  }

  updateSettings(patch);

  const botTransportChanged =
    (patch.botMode !== undefined && patch.botMode !== prevSettings.botMode) ||
    (patch.webhookBaseUrl !== undefined && patch.webhookBaseUrl !== prevSettings.webhookBaseUrl);

  if (botTransportChanged && getFullState().credentials.botToken) {
    try {
      await startControlBot();
    } catch {
      // runtime already records error
    }
  }

  res.json({ ok: true, snapshot: getPublicSnapshot() });
});



app.post('/api/train/inspect-json', (req, res) => {
  try {
    const { jsonData } = req.body as { jsonData: unknown };
    const senders = inspectTelegramExportSenders(jsonData);
    res.json({ ok: true, senders });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(400).json({ ok: false, error: msg, senders: [] });
  }
});

app.post('/api/train/json', async (req, res) => {
  const { jsonData, ownerHint, fileName, fileSizeBytes } = req.body as {
    jsonData: unknown;
    ownerHint?: string;
    fileName?: string;
    fileSizeBytes?: number;
  };

  const job = startTrainingJob({
    source: 'json',
    status: 'parsing',
    stageLabel: 'Leyendo estructura del archivo JSON',
    progressPct: 20,
    fileName: fileName || 'result.json',
    fileSizeBytes,
    messagesAnalyzed: 0,
    pairsExtracted: 0,
    piiRedactedCount: 0,
  });

  try {
    updateTrainingJob(job.id, {
      status: 'extracting',
      stageLabel: 'Extrayendo turnos y limpiando datos sensibles (PII)',
      progressPct: 45,
    });

    const extracted = extractFromTelegramExport(jsonData, ownerHint);
    if (extracted.ownerMessages.length < 3) {
      throw new Error(
        `Solo se encontraron ${extracted.ownerMessages.length} mensajes de "${extracted.detectedOwner}". Elige otro remitente o sube un chat con más mensajes.`
      );
    }

    updateTrainingJob(job.id, {
      status: 'analyzing',
      stageLabel: 'Analizando estilo lingüístico con Gemini',
      progressPct: 75,
      detectedOwner: extracted.detectedOwner,
      messagesAnalyzed: extracted.ownerMessages.length,
      pairsExtracted: extracted.pairs.length,
      piiRedactedCount: extracted.piiRedactedCount,
    });

    const { styleProfile } = getFullState();
    if (extracted.pairs.length > 0) {
      await insertCorpusPairsBatch(
        extracted.pairs.map((p) => ({
          chatId: fileName || 'json-export',
          chatTitle: extracted.detectedOwner || fileName || 'Export JSON',
          chatType: 'PV',
          incomingText: p.incoming,
          yourReply: p.yourReply,
          source: 'json',
        }))
      ).catch(() => 0);
      await refreshCorpusStatsCache().catch(() => {});
    }

    const updated = await analyzeStyleWithGemini({
      messages: extracted.ownerMessages,
      pairs: extracted.pairs,
      manualRules: styleProfile.manualRules,
      existingCatchphrases: styleProfile.catchphrases,
      source: 'json',
      existingProfile: styleProfile,
    });
    updateStyleProfile(updated);

    updateTrainingJob(job.id, {
      status: 'completed',
      stageLabel: 'Completado',
      progressPct: 100,
      detectedOwner: extracted.detectedOwner,
      messagesAnalyzed: extracted.ownerMessages.length,
      pairsExtracted: extracted.pairs.length,
      piiRedactedCount: extracted.piiRedactedCount,
    });

    void runEmbeddingIndexing();

    res.json({
      ok: true,
      detectedOwner: extracted.detectedOwner,
      analyzedCount: extracted.ownerMessages.length,
      pairsCount: extracted.pairs.length,
      piiRedactedCount: extracted.piiRedactedCount,
      jobId: job.id,
      snapshot: getPublicSnapshot(),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    updateTrainingJob(job.id, {
      status: 'error',
      stageLabel: 'Error entrenando desde JSON',
      errorMessage: msg,
    });
    res.status(400).json({ ok: false, error: msg });
  }
});



app.post('/api/train/manual', async (req, res) => {
  const job = startTrainingJob({
    source: 'manual',
    status: 'extracting',
    stageLabel: 'Limpiando muestras manuales',
    progressPct: 30,
    messagesAnalyzed: 0,
    pairsExtracted: 0,
    piiRedactedCount: 0,
  });

  try {
    const { sampleMessages } = req.body as { sampleMessages?: string[] };
    let piiRedactedCount = 0;
    const clean: string[] = [];
    for (const raw of sampleMessages || []) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const resPii = redactSensitiveInfo(trimmed);
      piiRedactedCount += resPii.redactedCount;
      if (resPii.cleaned) clean.push(resPii.cleaned);
    }

    if (clean.length < 3) {
      throw new Error('Ingresa al menos 3 mensajes de ejemplo tuyos para analizar tu estilo.');
    }

    updateTrainingJob(job.id, {
      status: 'analyzing',
      stageLabel: 'Analizando ejemplos con Gemini',
      progressPct: 70,
      messagesAnalyzed: clean.length,
      piiRedactedCount,
    });

    const { styleProfile } = getFullState();
    const updated = await analyzeStyleWithGemini({
      messages: clean,
      pairs: [],
      manualRules: styleProfile.manualRules,
      existingCatchphrases: styleProfile.catchphrases,
      source: 'manual',
      existingProfile: styleProfile,
    });
    updateStyleProfile(updated);

    updateTrainingJob(job.id, {
      status: 'completed',
      stageLabel: 'Completado',
      progressPct: 100,
      messagesAnalyzed: clean.length,
      piiRedactedCount,
      detectedOwner: 'Entrada manual',
    });

    void runEmbeddingIndexing();

    res.json({
      ok: true,
      analyzedCount: clean.length,
      snapshot: getPublicSnapshot(),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    updateTrainingJob(job.id, {
      status: 'error',
      stageLabel: 'Error en ejemplos manuales',
      errorMessage: msg,
    });
    res.status(400).json({ ok: false, error: msg });
  }
});

app.get('/api/backup/export', (_req, res) => {
  const payload = exportBrainBackup();
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="echome-brain-${stamp}.json"`);
  res.send(JSON.stringify(payload, null, 2));
});

app.post('/api/backup/import', (req, res) => {
  const job = startTrainingJob({
    source: 'backup_restore',
    status: 'parsing',
    stageLabel: 'Restaurando respaldo de estilo',
    progressPct: 50,
    fileName: (req.body as { fileName?: string })?.fileName || 'echome-brain.json',
    messagesAnalyzed: 0,
    pairsExtracted: 0,
    piiRedactedCount: 0,
  });

  try {
    const payload = (req.body as { backupData?: unknown })?.backupData ?? req.body;
    const result = importBrainBackup(payload);
    updateTrainingJob(job.id, {
      status: 'completed',
      stageLabel: 'Respaldo restaurado',
      progressPct: 100,
      messagesAnalyzed: result.restoredSamples,
      pairsExtracted: result.restoredExamples,
      detectedOwner: 'Respaldo EchoMe',
    });
    res.json({ ok: true, ...result, snapshot: getPublicSnapshot() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    updateTrainingJob(job.id, {
      status: 'error',
      stageLabel: 'Error restaurando respaldo',
      errorMessage: msg,
    });
    res.status(400).json({ ok: false, error: msg });
  }
});

app.post('/api/style/config', (req, res) => {
  const body = req.body as {
    manualRules?: string[];
    catchphrases?: string[];
    summaryTone?: string;
    addExample?: { incoming: string; yourReply: string };
    removeExampleId?: string;
  };

  const current = getFullState().styleProfile;
  const patch: Record<string, unknown> = {};

  if (Array.isArray(body.manualRules)) {
    patch.manualRules = body.manualRules.map((r) => r.trim()).filter(Boolean);
  }
  if (Array.isArray(body.catchphrases)) {
    patch.catchphrases = body.catchphrases.map((c) => c.trim()).filter(Boolean);
  }
  if (typeof body.summaryTone === 'string') {
    patch.summaryTone = body.summaryTone.trim();
  }
  if (body.addExample && body.addExample.incoming.trim() && body.addExample.yourReply.trim()) {
    patch.fewShotExamples = [
      {
        id: crypto.randomUUID(),
        incoming: body.addExample.incoming.trim(),
        yourReply: body.addExample.yourReply.trim(),
        source: 'manual',
        createdAt: new Date().toISOString(),
      },
      ...current.fewShotExamples,
    ].slice(0, 120);
  }
  if (body.removeExampleId) {
    patch.fewShotExamples = current.fewShotExamples.filter(
      (ex) => ex.id !== body.removeExampleId
    );
  }

  updateStyleProfile(patch);
  if (body.addExample) {
    void runEmbeddingIndexing();
  }
  res.json({ ok: true, snapshot: getPublicSnapshot() });
});

app.post('/api/embeddings/reindex', async (_req, res) => {
  try {
    const result = await runEmbeddingIndexing();
    res.json({ ok: true, ...result, snapshot: getPublicSnapshot() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

app.post('/api/style/clean-catchphrases', (_req, res) => {
  const current = getFullState().styleProfile;
  const cleaned = sanitizeCatchphrases(current.catchphrases);
  updateStyleProfile({ catchphrases: cleaned });
  res.json({ ok: true, catchphrases: cleaned, snapshot: getPublicSnapshot() });
});

// Interactive Contextual Personality Test & PersonalityBase endpoints
app.post('/api/personality/answer', async (req, res) => {
  try {
    const { questionId, userAnswer } = req.body as {
      questionId?: string;
      userAnswer?: string;
    };
    if (!questionId) {
      res.status(400).json({ ok: false, error: 'Falta questionId.' });
      return;
    }
    const saved = savePersonalityTestAnswer({
      questionId,
      userAnswer: userAnswer || '',
    });

    await insertCorpusPairsBatch([
      {
        chatId: 'personality-test',
        chatTitle: 'Test Contextual de Personalidad',
        chatType: saved.savedPair.chatType,
        incomingText: saved.savedPair.incoming,
        yourReply: saved.savedPair.yourReply,
        source: 'test',
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    ]).catch(() => 0);
    await refreshCorpusStatsCache().catch(() => {});
    void runEmbeddingIndexing();

    let autoSynthesized = false;
    if (saved.shouldAutoSynthesize) {
      try {
        const currentProfile = getFullState().styleProfile;
        const corpusSamples = await getCorpusTopicSamples(20).catch(() => []);
        const synth = await synthesizePersonalityBaseWithGemini({
          styleProfile: currentProfile,
          corpusSamples,
        });
        updateStyleProfile({
          personalityBase: synth.personalityBase,
          catchphrases: synth.cleanedCatchphrases,
          summaryTone: synth.refinedSummaryTone,
          writingTraits: synth.refinedWritingTraits,
        });
        autoSynthesized = true;
      } catch {
        // lightweight auto-synthesis skipped on transient quota/API error; answers & pairs are still active
      }
    }

    await flushDatabaseSync().catch(() => {});
    res.json({
      ok: true,
      autoSynthesized,
      personalityBase: getFullState().styleProfile.personalityBase,
      snapshot: getPublicSnapshot(),
    });
  } catch (err: unknown) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/personality/generate-adaptive', async (req, res) => {
  try {
    const { rotateUnanswered } = (req.body || {}) as { rotateUnanswered?: boolean };
    const currentBase = normalizePersonalityBase(getFullState().styleProfile.personalityBase);
    const answeredIds = new Set(currentBase.testAnswers.map((a) => a.questionId));
    const baseQuestions = rotateUnanswered
      ? currentBase.testQuestions.filter(
          (q) => q.origin !== 'mtproto_adaptive' || answeredIds.has(q.id)
        )
      : currentBase.testQuestions;

    const samples = await getCorpusTopicSamples(32);
    const newQuestions = await generateAdaptivePersonalityQuestions({
      corpusSamples: samples,
      existingQuestions: baseQuestions,
      existingAnswers: currentBase.testAnswers,
    });
    if (newQuestions.length === 0) {
      throw new Error('No se pudieron generar escenarios adicionales en este momento.');
    }
    const updatedBase = updatePersonalityBase({
      testQuestions: [...baseQuestions, ...newQuestions],
    });
    res.json({
      ok: true,
      addedCount: newQuestions.length,
      rotated: Boolean(rotateUnanswered),
      personalityBase: updatedBase,
      snapshot: getPublicSnapshot(),
    });
  } catch (err: unknown) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/personality/synthesize', async (_req, res) => {
  const job = startTrainingJob({
    source: 'personality_test',
    status: 'analyzing',
    stageLabel: 'Sintetizando Base de Personalidad con Gemini',
    progressPct: 60,
    messagesAnalyzed: 0,
    pairsExtracted: 0,
    piiRedactedCount: 0,
  });

  try {
    const currentProfile = getFullState().styleProfile;
    const corpusSamples = await getCorpusTopicSamples(24);
    const {
      personalityBase,
      cleanedCatchphrases,
      refinedSummaryTone,
      refinedWritingTraits,
    } = await synthesizePersonalityBaseWithGemini({
      styleProfile: currentProfile,
      corpusSamples,
    });

    updateStyleProfile({
      personalityBase,
      catchphrases: cleanedCatchphrases,
      summaryTone: refinedSummaryTone,
      writingTraits: refinedWritingTraits,
    });

    updateTrainingJob(job.id, {
      status: 'completed',
      stageLabel: 'Base de Personalidad compilada',
      progressPct: 100,
      messagesAnalyzed: personalityBase.testAnswers.length,
      detectedOwner: 'Test Contextual',
    });

    await flushDatabaseSync().catch(() => {});

    res.json({
      ok: true,
      personalityBase,
      snapshot: getPublicSnapshot(),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    updateTrainingJob(job.id, {
      status: 'error',
      stageLabel: 'Error sintetizando personalidad',
      errorMessage: msg,
    });
    res.status(400).json({ ok: false, error: msg });
  }
});

app.post('/api/personality/update', (req, res) => {
  const body = req.body as {
    coreIdentity?: string;
    pvVsGroupBehavior?: string;
    realInterestsAndTopics?: string[];
    evasionProtocol?: string;
    evasionExamples?: string[];
    forbiddenBehaviors?: string[];
    situationalRules?: string[];
    personalityFacets?: {
      humorAndBanter?: string;
      emotionalRange?: string;
      debateAndOpinions?: string;
      socialEnergyAndRhythm?: string;
      spontaneousHabits?: string;
    };
  };

  const patch: Record<string, unknown> = {};
  if (typeof body.coreIdentity === 'string') patch.coreIdentity = body.coreIdentity.trim();
  if (typeof body.pvVsGroupBehavior === 'string')
    patch.pvVsGroupBehavior = body.pvVsGroupBehavior.trim();
  if (Array.isArray(body.realInterestsAndTopics)) {
    patch.realInterestsAndTopics = body.realInterestsAndTopics.map((s) => s.trim()).filter(Boolean);
  }
  if (typeof body.evasionProtocol === 'string') patch.evasionProtocol = body.evasionProtocol.trim();
  if (Array.isArray(body.evasionExamples)) {
    patch.evasionExamples = body.evasionExamples.map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(body.forbiddenBehaviors)) {
    patch.forbiddenBehaviors = body.forbiddenBehaviors.map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(body.situationalRules)) {
    patch.situationalRules = body.situationalRules.map((s) => s.trim()).filter(Boolean);
  }
  if (body.personalityFacets && typeof body.personalityFacets === 'object') {
    const f = body.personalityFacets;
    patch.personalityFacets = {
      humorAndBanter: typeof f.humorAndBanter === 'string' ? f.humorAndBanter.trim() : '',
      emotionalRange: typeof f.emotionalRange === 'string' ? f.emotionalRange.trim() : '',
      debateAndOpinions: typeof f.debateAndOpinions === 'string' ? f.debateAndOpinions.trim() : '',
      socialEnergyAndRhythm:
        typeof f.socialEnergyAndRhythm === 'string' ? f.socialEnergyAndRhythm.trim() : '',
      spontaneousHabits: typeof f.spontaneousHabits === 'string' ? f.spontaneousHabits.trim() : '',
    };
  }

  const updated = updatePersonalityBase(patch);
  res.json({ ok: true, personalityBase: updated, snapshot: getPublicSnapshot() });
});

app.post('/api/personality/reset-test', (_req, res) => {
  const fresh = createDefaultPersonalityBase();
  const updated = updatePersonalityBase({
    testQuestions: fresh.testQuestions,
    testAnswers: [],
    pendingBotQuestionId: null,
  });
  res.json({ ok: true, personalityBase: updated, snapshot: getPublicSnapshot() });
});

app.post('/api/personality/coach/message', async (req, res) => {
  try {
    const { message, startNew } = (req.body || {}) as {
      message?: string;
      startNew?: boolean;
    };
    const userMsg = startNew ? '' : (message || '').trim();
    if (!startNew && !userMsg) {
      res.status(400).json({ ok: false, error: 'Escribe un mensaje para conversar con tu entrenador.' });
      return;
    }

    const currentProfile = getFullState().styleProfile;
    const corpusSamples = await getCorpusTopicSamples(16).catch(() => []);
    const turn = await runConversationalCoachTurn({
      styleProfile: currentProfile,
      userMessage: userMsg || undefined,
      corpusSamples,
    });

    const recorded = recordCoachExchange({
      userText: userMsg || undefined,
      botText: turn.botMessage,
      scenarioContext: turn.scenarioContext,
      extractedInsight: turn.extractedInsight,
      extractedRule: turn.extractedRule,
      extractedCatchphrase: turn.extractedCatchphrase,
      extractedInterest: turn.extractedInterest,
      extractedEvasionExample: turn.extractedEvasionExample,
      pairToSave: turn.pairToSave,
    });

    if (turn.pairToSave) {
      await insertCorpusPairsBatch([
        {
          chatId: 'coach-web',
          chatTitle: 'Entrenamiento Conversacional',
          chatType: 'PV',
          incomingText: turn.pairToSave.incoming,
          yourReply: turn.pairToSave.yourReply,
          source: 'coach',
          messageTimestamp: Math.floor(Date.now() / 1000),
        },
      ]).catch(() => 0);
      await refreshCorpusStatsCache().catch(() => {});
      void runEmbeddingIndexing();
    }

    let evolved = false;
    if (recorded.shouldAutoEvolve) {
      try {
        const evoSamples = await getCorpusTopicSamples(20).catch(() => []);
        const evo = await synthesizePersonalityBaseWithGemini({
          styleProfile: getFullState().styleProfile,
          corpusSamples: evoSamples,
        });
        updateStyleProfile({
          personalityBase: evo.personalityBase,
          catchphrases: evo.cleanedCatchphrases,
          summaryTone: evo.refinedSummaryTone,
          writingTraits: evo.refinedWritingTraits,
        });
        evolved = true;
      } catch {
        // lightweight evolution skipped on transient API limit
      }
    }

    await flushDatabaseSync().catch(() => {});

    res.json({
      ok: true,
      botMessage: turn.botMessage,
      insight: turn.extractedInsight,
      evolved,
      snapshot: getPublicSnapshot(),
    });
  } catch (err: unknown) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/personality/coach/reset', (_req, res) => {
  const updated = resetCoachConversation();
  res.json({ ok: true, personalityBase: updated, snapshot: getPublicSnapshot() });
});

app.post('/api/personality/correction', async (req, res) => {
  try {
    const { incomingText, badReply, betterReply, chatType } = (req.body || {}) as {
      incomingText?: string;
      badReply?: string;
      betterReply?: string;
      chatType?: 'PV' | 'Grupo' | 'Simulador';
    };
    const cleanIn = (incomingText || '').trim();
    const cleanBad = (badReply || '').trim();
    const cleanBetter = (betterReply || '').trim();
    if (!cleanIn || !cleanBetter) {
      res.status(400).json({ ok: false, error: 'Indica el mensaje entrante y cómo debió responder.' });
      return;
    }

    const currentProfile = getFullState().styleProfile;
    const learned = await learnFromSimulatorCorrection({
      styleProfile: currentProfile,
      incomingText: cleanIn,
      badReply: cleanBad || '(respuesta anterior)',
      betterReply: cleanBetter,
      chatType: chatType || 'Simulador',
    });

    const recorded = recordCorrectionLearning({
      incomingText: cleanIn,
      betterReply: cleanBetter,
      extractedRule: learned.extractedRule,
      extractedCatchphrase: learned.extractedCatchphrase,
      extractedEvasionExample: learned.extractedEvasionExample,
    });

    await insertCorpusPairsBatch([
      {
        chatId: 'simulator-correction',
        chatTitle: 'Corrección del Simulador',
        chatType: chatType === 'Grupo' ? 'Grupo' : 'PV',
        incomingText: cleanIn,
        yourReply: cleanBetter,
        source: 'correction',
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    ]).catch(() => 0);
    await refreshCorpusStatsCache().catch(() => {});
    void runEmbeddingIndexing();

    let evolved = false;
    if (recorded.shouldAutoEvolve) {
      try {
        const evoSamples = await getCorpusTopicSamples(20).catch(() => []);
        const evo = await synthesizePersonalityBaseWithGemini({
          styleProfile: getFullState().styleProfile,
          corpusSamples: evoSamples,
        });
        updateStyleProfile({
          personalityBase: evo.personalityBase,
          catchphrases: evo.cleanedCatchphrases,
          summaryTone: evo.refinedSummaryTone,
          writingTraits: evo.refinedWritingTraits,
        });
        evolved = true;
      } catch {
        // ignore transient error
      }
    }

    await flushDatabaseSync().catch(() => {});

    res.json({
      ok: true,
      extractedRule: learned.extractedRule,
      insight: learned.insight,
      evolved,
      snapshot: getPublicSnapshot(),
    });
  } catch (err: unknown) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

// Cloud SQL 57k Corpus Explorer routes
app.get('/api/corpus', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const rawChatType = typeof req.query.chatType === 'string' ? req.query.chatType : 'all';
    const chatType: 'PV' | 'Grupo' | 'all' =
      rawChatType === 'PV' || rawChatType === 'Grupo' ? rawChatType : 'all';
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 25;
    const offset = typeof req.query.offset === 'string' ? Number(req.query.offset) : 0;

    const [result, stats] = await Promise.all([
      queryCorpusPairs({ query: q, chatType, limit, offset }),
      refreshCorpusStatsCache().catch(() => getFullState() && undefined),
    ]);

    res.json({
      ok: true,
      items: result.items,
      total: result.total,
      stats,
    });
  } catch (err: unknown) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.delete('/api/corpus/:id', async (req, res) => {
  try {
    await deleteCorpusPairById(req.params.id);
    await refreshCorpusStatsCache().catch(() => {});
    res.json({ ok: true, snapshot: getPublicSnapshot() });
  } catch (err: unknown) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/memories', (_req, res) => {
  res.json({ ok: true, contactMemories: getFullState().contactMemories });
});

app.post('/api/memories/:chatId', (req, res) => {
  const { chatId } = req.params;
  const body = req.body as {
    relationshipHint?: string;
    toneOverride?: string;
    facts?: string[];
  };
  const updated = updateContactMemoryFacts(chatId, body);
  if (!updated) {
    res.status(404).json({ ok: false, error: 'Contacto no encontrado en memoria.' });
    return;
  }
  res.json({ ok: true, memory: updated, snapshot: getPublicSnapshot() });
});

app.delete('/api/memories/:chatId', (req, res) => {
  deleteContactMemory(req.params.chatId);
  res.json({ ok: true, snapshot: getPublicSnapshot() });
});

app.post('/api/test-reply', async (req, res) => {
  const start = Date.now();
  try {
    const { chatType, chatTitle, senderName, incomingText, recentContext, contactChatId } =
      req.body as {
        chatType?: 'PV' | 'Grupo' | 'Simulador';
        chatTitle?: string;
        senderName?: string;
        incomingText?: string;
        recentContext?: Array<{ sender: string; text: string; isSelf: boolean }>;
        contactChatId?: string;
      };

    const cleanIncoming = (incomingText || '').trim();
    if (!cleanIncoming) {
      res.status(400).json({ ok: false, error: 'Escribe un mensaje entrante para simular.' });
      return;
    }

    await syncFromDatabaseIfNewer(false).catch(() => {});
    const { styleProfile, settings } = getFullState();
    const contactMemory =
      contactChatId && settings.enableSemanticMemory
        ? getContactMemory(contactChatId)
        : undefined;

    const recentCtx = Array.isArray(recentContext) ? recentContext : [];
    const recentSelfReplies = recentCtx
      .filter((c) => c.isSelf)
      .slice(-5)
      .map((c) => c.text);

    const corpusMatches = await searchRelevantCorpusPairs({
      incomingText: cleanIncoming,
      recentContextText: recentCtx.slice(-2).map((c) => c.text).join(' '),
      chatType: chatType || 'Simulador',
      limit: 10,
      excludeReplies: recentSelfReplies,
    }).catch(() => []);

    const generated = await generateStyledReply({
      styleProfile,
      chatType: chatType || 'Simulador',
      chatTitle: chatTitle || 'Simulador Web',
      senderName: senderName || 'Amigo',
      incomingText: cleanIncoming,
      recentContext: recentCtx,
      contactMemory,
      corpusMatches,
      enableSemanticMemory: settings.enableSemanticMemory,
      multiBubbleEnabled: settings.multiBubbleEnabled,
      maxBubblesPerReply: settings.maxBubblesPerReply,
    });

    const latencyMs = Date.now() - start;
    appendReplyLog({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      chatType: chatType || 'Simulador',
      chatId: contactChatId || 'web-sim',
      chatTitle: chatTitle || 'Simulador Web',
      senderName: senderName || 'Amigo',
      incomingText: cleanIncoming,
      generatedReply: generated.reply,
      latencyMs,
      status: 'simulated',
      bubblesCount: generated.bubbles.length,
    });

    res.json({
      ok: true,
      reply: generated.reply,
      bubbles: generated.bubbles,
      usedSemanticCount: generated.usedSemanticCount,
      usedCorpusPairsCount: generated.usedCorpusPairsCount,
      antiLoopTriggered: generated.antiLoopTriggered,
      driftGuardTriggered: Boolean(generated.driftGuardTriggered),
      usedPersonalityBase: generated.usedPersonalityBase,
      contactMemoryUsed: Boolean(contactMemory),
      latencyMs,
      snapshot: getPublicSnapshot(),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ ok: false, error: msg });
  }
});

app.delete('/api/logs', (_req, res) => {
  clearReplyLogs();
  res.json({ ok: true, snapshot: getPublicSnapshot() });
});

async function startServer() {
  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'Ruta API no encontrada.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(
        '/assets',
        express.static(path.join(distDir, 'assets'), {
          maxAge: '7d',
          immutable: true,
        })
      );
      app.use(
        express.static(distDir, {
          index: false,
          maxAge: '1h',
        })
      );
      app.get('*', (_req, res) => {
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  setControlBotBootstrapAwaiter(ensureBootstrapped);

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[EchoMe] Servidor activo en http://0.0.0.0:${PORT}`);
    void ensureBootstrapped();
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[EchoMe] Señal ${signal} recibida, cerrando conexiones limpiamente...`);
    await Promise.allSettled([stopControlBot(), flushDatabaseSync()]);
    httpServer.close(() => {
      process.exit(0);
    });
    httpServer.closeAllConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('[EchoMe] Error fatal al iniciar servidor:', err);
  process.exit(1);
});
