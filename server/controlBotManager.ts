import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { Bot, type Context, InlineKeyboard, InputFile, webhookCallback } from 'grammy';
import {
  getCorpusTopicSamples,
  getLatestIncomingForChatFromDb,
  getRecentChatTurnsFromDb,
  insertCorpusPairsBatch,
  searchRelevantCorpusPairs,
} from '../src/db/repository.ts';
import {
  appendReplyLog,
  clearReplyLogs,
  deleteContactMemory,
  exportBrainBackup,
  flushDatabaseSync,
  getContactMemory,
  getCorpusStatsSnapshot,
  getFullState,
  getRuntimeStatus,
  importBrainBackup,
  patchReplyLog,
  recordCoachExchange,
  recordCorrectionLearning,
  refreshCorpusStatsCache,
  resetCoachConversation,
  runEmbeddingIndexing,
  savePersonalityTestAnswer,
  startTrainingJob,
  syncFromDatabaseIfNewer,
  updateBusinessConnection,
  updateContactMemoryFacts,
  updateCredentials,
  updatePersonalityBase,
  updateRuntimeStatus,
  updateSettings,
  updateStyleProfile,
  updateTrainingJob,
  upsertContactMemory,
  upsertReplyLog,
} from './store.ts';
import {
  analyzeStyleWithGemini,
  extractContactMemoryFromTurn,
  extractFromTelegramExport,
  generateAdaptivePersonalityQuestions,
  generateStyledReply,
  getGeminiQuotaCooldownUntil,
  type IncomingMediaAttachment,
  isWithinActiveSchedule,
  learnFromSimulatorCorrection,
  normalizePersonalityBase,
  redactSensitiveInfo,
  runConversationalCoachTurn,
  synthesizePersonalityBaseWithGemini,
} from './styleEngine.ts';
import {
  consumeBotEchoIfMatching,
  getChatAbortEpoch,
  getLastContactIncomingText,
  getRollingChatHistory,
  hydrateChatHistoryIfEmpty,
  isBotSentMessageId,
  isOwnerActivelyParticipating,
  markBotWillSend,
  recordBotSentMessage,
  recordChatHistoryTurn,
  recordOwnerManualActivity,
  registerOwnerInterruptHandler,
  removeChatHistoryTurnByMsgIds,
  updateChatHistoryTurnByMsgId,
} from './chatActivityTracker.ts';

type BotInputMode =
  | 'idle'
  | 'awaiting_rule'
  | 'awaiting_catchphrase'
  | 'awaiting_pair'
  | 'awaiting_manual_samples'
  | 'awaiting_schedule'
  | 'awaiting_memory_fact'
  | 'awaiting_test_prompt'
  | 'awaiting_test_correction'
  | 'awaiting_personality_answer'
  | 'awaiting_coach_chat';

type LogsFilter = 'all' | 'sent' | 'simulated' | 'error';

let bot: Bot | null = null;
let activeWebhookHandler: ((req: Request, res: Response) => unknown) | null = null;
let inputMode: BotInputMode = 'idle';
let pendingMemoryChatId = '';
let startLock: Promise<void> = Promise.resolve();
let bootstrapAwaiter: (() => Promise<void>) | null = null;

export function setControlBotBootstrapAwaiter(fn: () => Promise<void>) {
  bootstrapAwaiter = fn;
}

function resolveWebhookBaseUrl(configuredUrl: string): string {
  const manual = configuredUrl.trim().replace(/\/+$/, '');
  if (manual.startsWith('https://')) {
    return manual;
  }
  const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  // Preview URLs (ais-dev-*) require Google IAP login and cannot accept unauthenticated Telegram POSTs
  if (appUrl.startsWith('https://') && !appUrl.includes('ais-dev-')) {
    return appUrl;
  }
  return '';
}

async function verifyPublicWebhookReachable(
  fullWebhookUrl: string
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const res = await fetch(fullWebhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-echome-webhook-probe': '1',
      },
      body: '{}',
      redirect: 'manual',
      signal: AbortSignal.timeout(4500),
    });

    if (res.status >= 300 && res.status < 400) {
      return { ok: false, reason: `HTTP ${res.status} (redirección a login/proxy)` };
    }
    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }

    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      return { ok: false, reason: 'La URL devolvió HTML o página de acceso en lugar de JSON' };
    }
    const data = (await res.json()) as { probe?: boolean };
    if (!data?.probe) {
      return { ok: false, reason: 'Respuesta inesperada del endpoint webhook' };
    }
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

const recentWebhookUpdateIds = new Set<number>();
const activeChatProcessing = new Map<string, number>();

export async function handleTelegramWebhookRequest(req: Request, res: Response) {
  if (bootstrapAwaiter) {
    await bootstrapAwaiter().catch(() => {});
  }
  await startLock.catch(() => {});

  if (!bot || !activeWebhookHandler) {
    const { credentials, settings } = getFullState();
    if (credentials.botToken && settings.botMode === 'webhook') {
      await startControlBot().catch(() => {});
    }
  }

  if (!bot || !activeWebhookHandler) {
    res.status(503).json({ ok: false, error: 'Bot en modo Polling o no iniciado.' });
    return;
  }

  await syncFromDatabaseIfNewer(true).catch(() => {});

  const updateBody = (req.body || {}) as {
    update_id?: number;
    message?: { chat?: { id?: number }; text?: string };
    callback_query?: { message?: { chat?: { id?: number } }; data?: string };
    business_message?: { chat?: { id?: number }; text?: string };
    business_connection?: { id?: string };
    edited_business_message?: { chat?: { id?: number } };
    deleted_business_messages?: { chat?: { id?: number } };
  };

  const isBusinessUpdate = Boolean(
    updateBody.business_message ||
    updateBody.business_connection ||
    updateBody.edited_business_message ||
    updateBody.deleted_business_messages
  );

  const updateId = updateBody.update_id;
  if (updateId) {
    if (recentWebhookUpdateIds.has(updateId)) {
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }
    recentWebhookUpdateIds.add(updateId);
    if (recentWebhookUpdateIds.size > 300) {
      const firstId = recentWebhookUpdateIds.values().next().value;
      if (firstId !== undefined) recentWebhookUpdateIds.delete(firstId);
    }
  }

  // Regular control bot chats use a quick 1200ms debounce to prevent repeated command processing.
  // Business messages bypass this drop so conversational bursts are captured and debounced in handleIncomingBusinessMessage.
  const chatId = !isBusinessUpdate
    ? String(
        updateBody.message?.chat?.id ||
        updateBody.callback_query?.message?.chat?.id ||
        ''
      )
    : '';
  if (chatId) {
    const lastProcessed = activeChatProcessing.get(chatId) ?? 0;
    const now = Date.now();
    if (now - lastProcessed < 1200) {
      res.status(200).json({ ok: true, debounced: true });
      return;
    }
    activeChatProcessing.set(chatId, now);
    if (activeChatProcessing.size > 200) {
      const oldestKey = activeChatProcessing.keys().next().value;
      if (oldestKey !== undefined) activeChatProcessing.delete(oldestKey);
    }
  }

  const msgText = (updateBody.message?.text || '').trim();
  const cbData = updateBody.callback_query?.data || '';
  const isSleepOrOffCommand =
    /^\/(dormir|off)\b/i.test(msgText) || cbData === 'toggle_sleep';

  if (
    !isBusinessUpdate &&
    !isSleepOrOffCommand &&
    getFullState().settings.userbotEnabled &&
    getRuntimeStatus().sleepState === 'sleeping'
  ) {
    updateRuntimeStatus({ sleepState: 'awake', lastActivityAt: new Date().toISOString() });
  }

  const dummyRes = {
    headersSent: false,
    setHeader: () => {},
    status: () => ({ json: () => {}, send: () => {} }),
    json: () => {},
    send: () => {},
  } as unknown as Response;

  // Run update handler & flush Cloud SQL writes BEFORE sending HTTP 200.
  // Prevents Cloud Run from throttling CPU mid-turn while still preventing Telegram retries on huge scans.
  const processPromise = Promise.resolve(activeWebhookHandler(req, dummyRes))
    .catch((err) => {
      console.error('[ControlBot] Error procesando webhook update:', err);
    })
    .finally(async () => {
      await flushDatabaseSync().catch(() => {});
    });

  await Promise.race([
    processPromise,
    new Promise<void>((resolve) => setTimeout(resolve, isBusinessUpdate ? 35_000 : 15_000)),
  ]);

  if (!res.headersSent) {
    res.status(200).json({ ok: true });
  }
}

export async function stopControlBot() {
  activeWebhookHandler = null;
  for (const [, buf] of pendingBusinessDebounce) {
    clearTimeout(buf.timer);
    buf.waiters.forEach((w) => w());
  }
  pendingBusinessDebounce.clear();
  if (bot) {
    try {
      await bot.stop();
    } catch {
      // ignore stop errors
    }
    bot = null;
  }
  inputMode = 'idle';
  pendingMemoryChatId = '';
  updateRuntimeStatus({
    controlBotStatus: 'stopped',
    controlBotUsername: null,
    controlBotError: null,
    webhookActive: false,
    webhookUrl: null,
  });
}

function clearBotPendingModes() {
  inputMode = 'idle';
  pendingMemoryChatId = '';
  const pBase = getFullState().styleProfile.personalityBase;
  if (pBase?.pendingBotQuestionId || pBase?.botCoachingActive || pBase?.pendingBotCorrection?.awaitingText) {
    updatePersonalityBase({
      pendingBotQuestionId: null,
      botCoachingActive: false,
      pendingBotCorrection: pBase?.pendingBotCorrection
        ? { ...pBase.pendingBotCorrection, awaitingText: false }
        : null,
    });
  }
}

function toValidUtf8(text: string): string {
  const str = String(text ?? '');
  const withToWellFormed = str as string & { toWellFormed?: () => string };
  const wellFormed =
    typeof withToWellFormed.toWellFormed === 'function'
      ? withToWellFormed.toWellFormed()
      : str.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
  return wellFormed.replace(/\0/g, '').trim();
}

function safeTruncateUtf8(text: string, maxCodePoints: number): string {
  const clean = toValidUtf8(text);
  const chars = Array.from(clean);
  if (chars.length <= maxCodePoints) return clean;
  if (maxCodePoints <= 1) return chars.slice(0, maxCodePoints).join('');
  return `${chars.slice(0, maxCodePoints - 1).join('')}…`;
}

function formatTransportLabel(): string {
  const { settings } = getFullState();
  const rt = getRuntimeStatus();
  if (rt.webhookActive) return 'Webhook HTTPS (activo)';
  if (settings.botMode === 'webhook') return 'Webhook HTTPS (en espera)';
  return 'Polling';
}

function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return 'Nunca';
  try {
    return new Date(iso).toLocaleString('es-ES', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function formatDurationMs(ms: number): string {
  if (!ms || ms < 0) return '—';
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

async function safeAnswerCallback(ctx: Context, text?: string): Promise<void> {
  try {
    await ctx.answerCallbackQuery(text ? { text: safeTruncateUtf8(text, 180) } : undefined);
  } catch {
    // ignore expired/duplicate callback query errors
  }
}

async function safeEditMessageText(
  ctx: Context,
  text: string,
  replyMarkup?: InlineKeyboard
): Promise<void> {
  const safeText = safeTruncateUtf8(text, 3950);
  try {
    await ctx.editMessageText(safeText, {
      reply_markup: replyMarkup,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes('message is not modified')) {
      return;
    }
    if (msg.toLowerCase().includes("message can't be edited")) {
      await ctx.reply(safeText, { reply_markup: replyMarkup });
      return;
    }
    throw err;
  }
}

async function replySafe(ctx: Context, text: string, replyMarkup?: InlineKeyboard) {
  await ctx.reply(safeTruncateUtf8(text, 3950), replyMarkup ? { reply_markup: replyMarkup } : undefined);
}

function formatSleepLabel(): string {
  const rt = getRuntimeStatus();
  if (rt.sleepState === 'sleeping') return 'Durmiendo (reposo)';
  if (rt.sleepState === 'outside_schedule') return 'Durmiendo (fuera de horario)';
  return 'Despierto';
}

function buildPanelText(): string {
  const { settings, styleProfile, contactMemories, replyLogs } = getFullState();
  const rt = getRuntimeStatus();
  const corpus = getCorpusStatsSnapshot();
  const pBase = normalizePersonalityBase(styleProfile.personalityBase);

  const botStateLabel = settings.userbotEnabled ? 'ACTIVO' : 'PAUSADO';
  const indexedCount = styleProfile.fewShotExamples.filter(
    (e) => Array.isArray(e.embedding) && e.embedding.length > 0
  ).length;

  const schedLabel = settings.activeSchedule.enabled
    ? `${settings.activeSchedule.startHour}–${settings.activeSchedule.endHour} (${settings.activeSchedule.timezone})`
    : '24h (sin límite)';

  const persStatus = pBase.completedAt && pBase.coreIdentity ? 'ACTIVA' : 'PENDIENTE';
  const bc = rt.businessConnection;
  const businessLabel = bc?.isEnabled
    ? `Automatización de chats (PV): VINCULADO (${bc.businessName || (bc.businessUsername ? `@${bc.businessUsername}` : bc.connectionId)}) · ${bc.canReply ? 'Con permiso' : 'Sin permiso responder'}`
    : 'Automatización de chats (PV): Sin vincular (Ajustes > Cuenta > Automatización de chats)';

  const lines = [
    'AlterEgo — Panel Principal (Bot API Oficial PV)',
    '',
    `Asistente IA: ${botStateLabel} · ${formatSleepLabel()}`,
    `Bot de Control: ${rt.controlBotUsername ? `@${rt.controlBotUsername} · ` : ''}${formatTransportLabel()}`,
    businessLabel,
    `Alcance: Chats Privados (PV Oficial) ${settings.replyInPrivate ? 'ON' : 'OFF'} · Grupos desactivados (solo Bot API oficial)`,
    `Ritmo: ${(settings.minDelayMs / 1000).toFixed(1)}–${(settings.maxDelayMs / 1000).toFixed(1)}s | Cooldown ${settings.cooldownSec}s | Debounce ${(settings.debounceMs / 1000).toFixed(1)}s`,
    `Silencio si respondes tú: ${(settings.ownerTakeoverPauseSec ?? 120) > 0 ? `${settings.ownerTakeoverPauseSec ?? 120}s` : 'OFF'}`,
    `IA y Cadencia: Multi-burbuja ${settings.multiBubbleEnabled ? `ON (máx ${settings.maxBubblesPerReply})` : 'OFF'} | Lectura humana ${settings.humanReadDelayEnabled ? 'ON' : 'OFF'}`,
    `Multimodal (Voz/Foto): ${settings.enableMultimodalMedia ? 'ON' : 'OFF'} | Memoria Semántica: ${settings.enableSemanticMemory ? 'ON' : 'OFF'}`,
    `Horario activo: ${schedLabel}`,
    `Base Personalidad: ${persStatus} (Test ${pBase.testAnswers.length}/${pBase.testQuestions.length})`,
    `Corpus Cloud SQL: ${corpus.totalPairs.toLocaleString('es-ES')} pares (${corpus.pvPairs} PV / ${corpus.groupPairs} histórico)`,
    `Cerebro: ${styleProfile.sampleCount} muestras · ${styleProfile.fewShotExamples.length} pares rápidos (${indexedCount} vectorizados)`,
    `Memoria: ${contactMemories.length} contactos · Reglas: ${styleProfile.manualRules.length} · Muletillas: ${styleProfile.catchphrases.length} · Logs: ${replyLogs.length}`,
  ];

  if (rt.activeTrainingJob) {
    const job = rt.activeTrainingJob;
    lines.push(
      '',
      `Entrenamiento activo (${job.progressPct}%): ${job.stageLabel} · ${job.messagesAnalyzed} msgs`
    );
  }

  return lines.join('\n');
}

function buildMainKeyboard(): InlineKeyboard {
  const { settings } = getFullState();
  const rt = getRuntimeStatus();

  return new InlineKeyboard()
    .text(
      settings.userbotEnabled ? 'Pausar Asistente' : 'Encender Asistente',
      'toggle_userbot'
    )
    .text(rt.sleepState === 'awake' ? 'Dormir Bot' : 'Despertar Bot', 'toggle_sleep')
    .row()
    .text('Conexión y Webhook', 'menu_connection')
    .text('Entrenamiento', 'menu_train')
    .row()
    .text('Personalidad (Test)', 'menu_personality')
    .text('Alcance PV, Ritmo y Horario', 'menu_scope')
    .row()
    .text('Estilo, Reglas y Pares', 'menu_rules')
    .text('Memoria y Embeddings', 'menu_memory')
    .row()
    .text('Registro (Logs)', 'menu_logs:all')
    .text('Probar Clon', 'start_test')
    .row()
    .text('Respaldo (.json)', 'send_backup')
    .text('Actualizar', 'refresh_panel');
}

function buildConnectionText(): string {
  const { credentials, settings } = getFullState();
  const rt = getRuntimeStatus();
  const bc = rt.businessConnection;
  const cleanBase = resolveWebhookBaseUrl(settings.webhookBaseUrl);
  const webhookUrl = cleanBase ? `${cleanBase}/api/telegram/webhook` : 'Sin URL pública HTTPS';
  const wakeUrl = cleanBase
    ? `${cleanBase}/api/webhook/wake?secret=${settings.wakeSecret}`
    : `/api/webhook/wake?secret=${settings.wakeSecret}`;

  const lines = [
    '1. Conexión Webhook y Automatización Oficial de Telegram',
    '',
    `Bot de Control: ${rt.controlBotUsername ? `@${rt.controlBotUsername}` : 'Activo'} (${rt.controlBotStatus})`,
    `Modo configurado: ${settings.botMode === 'webhook' ? 'Webhook HTTPS (Cloud Run)' : 'Polling (24/7)'}`,
    `Estado transporte: ${formatTransportLabel()}`,
    `Webhook URL: ${webhookUrl}`,
    `Wake POST URL: ${wakeUrl}`,
    `Dueño Telegram ID: ${credentials.ownerTelegramId || 'Sin asignar'}`,
    '',
    'Automatización de chats (Ajustes > Cuenta > Automatización de chats):',
    `• Estado: ${bc?.isEnabled ? 'VINCULADO' : 'No vinculado / En espera'}`,
    `• ID Conexión: ${bc?.connectionId || 'Ninguna'}`,
    `• Permiso responder: ${bc?.canReply ? 'Permitido (can_reply)' : 'Sin permiso (actívalo en Telegram)'}`,
    `• Última interacción: ${formatDateShort(bc?.lastInteractionAt)}`,
    `• Estado reposo: ${formatSleepLabel()}`,
  ];

  if (rt.controlBotError) {
    lines.push('', `Nota Bot: ${toValidUtf8(rt.controlBotError)}`);
  }

  return lines.join('\n');
}

function buildConnectionKeyboard(): InlineKeyboard {
  const { settings } = getFullState();
  const rt = getRuntimeStatus();
  return new InlineKeyboard()
    .text(
      settings.botMode === 'webhook' ? 'Cambiar a Polling' : 'Cambiar a Webhook HTTPS',
      'toggle_bot_mode'
    )
    .text('Re-registrar Webhook', 'reregister_webhook')
    .row()
    .text('Guía Automatización de chats', 'business_guide')
    .text(rt.sleepState === 'awake' ? 'Dormir Bot' : 'Despertar Bot', 'toggle_sleep')
    .row()
    .text('Actualizar', 'menu_connection')
    .text('Volver al Panel', 'refresh_panel');
}

function buildTrainingText(): string {
  const { styleProfile, trainingHistory } = getFullState();
  const rt = getRuntimeStatus();
  const corpus = getCorpusStatsSnapshot();
  const pBase = normalizePersonalityBase(styleProfile.personalityBase);
  const indexedCount = styleProfile.fewShotExamples.filter(
    (e) => Array.isArray(e.embedding) && e.embedding.length > 0
  ).length;
  const m = styleProfile.metrics;

  const lines = [
    '2. Entrenamiento y Perfil Lingüístico',
    '',
    `Base de Personalidad: ${pBase.completedAt && pBase.coreIdentity ? 'ACTIVA' : 'PENDIENTE'} (Test ${pBase.testAnswers.length}/${pBase.testQuestions.length})`,
    `Corpus Cloud SQL: ${corpus.totalPairs.toLocaleString('es-ES')} pares (${corpus.pvPairs} PV / ${corpus.groupPairs} histórico)`,
    `Aprendizaje en vivo: Cada mensaje que escribes manualmente en PV se guarda automáticamente en Cloud SQL.`,
    `Muestras procesadas: ${styleProfile.sampleCount}`,
    `Pares ejemplo rápidos: ${styleProfile.fewShotExamples.length} (${indexedCount} vectorizados)`,
    `Último entrenamiento: ${formatDateShort(styleProfile.lastTrainedAt)}`,
    '',
    `Tono detectado: ${toValidUtf8(styleProfile.summaryTone || '') || 'Pendiente de entrenar'}`,
    `Rasgos: ${styleProfile.writingTraits.length ? styleProfile.writingTraits.slice(0, 5).map(toValidUtf8).join(', ') : '—'}`,
    `Métricas: ${m.avgWordsPerMessage ? `${m.avgWordsPerMessage.toFixed(1)} palabras/msg` : '—'} · ${Math.round(m.lowercaseRate * 100)}% minúsculas · ${Math.round(m.trailingPunctuationRate * 100)}% punto final · ${Math.round(m.questionMarkRate * 100)}% preguntas`,
    `Emojis top: ${m.topEmojis.length ? m.topEmojis.slice(0, 6).join(' ') : 'ninguno'}`,
  ];

  if (rt.activeTrainingJob) {
    const job = rt.activeTrainingJob;
    lines.push(
      '',
      `PROCESANDO (${job.progressPct}%): ${job.stageLabel}`,
      `Mensajes: ${job.messagesAnalyzed} · Pares: ${job.pairsExtracted}`
    );
  }

  if (trainingHistory.length > 0) {
    lines.push('', 'Historial reciente:');
    for (const h of trainingHistory.slice(0, 4)) {
      lines.push(
        `· [${h.status}] ${h.source} · ${jobMsgLabel(h.messagesAnalyzed)} · ${formatDurationMs(h.durationMs)} (${formatDateShort(h.startedAt)})`
      );
    }
  }

  return lines.join('\n');
}

function jobMsgLabel(count: number): string {
  return `${count} msgs`;
}

function buildTrainKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('Personalidad (Test Contextual)', 'menu_personality')
    .row()
    .text('+ Ejemplos manuales', 'start_manual_train')
    .text('Re-indexar Embeddings', 'reindex_embeddings')
    .row()
    .text('Subir result.json', 'train_json_help')
    .text('Actualizar', 'menu_train')
    .row()
    .text('Volver al Panel', 'refresh_panel');
}

function buildPersonalityText(): string {
  const { styleProfile } = getFullState();
  const pBase = normalizePersonalityBase(styleProfile.personalityBase);
  const corpus = getCorpusStatsSnapshot();
  const status = pBase.completedAt && pBase.coreIdentity ? 'ACTIVA' : 'PENDIENTE';

  const learnedCount = pBase.learnedTurnsCount ?? 0;

  const lines = [
    'Base de Personalidad y Entrenamiento Continuo (/personalidad)',
    '',
    `Estado de Base: ${status}${pBase.completedAt ? ` · Compilada ${formatDateShort(pBase.completedAt)}` : ''}`,
    `Test Contextual: ${pBase.testAnswers.length} de ${pBase.testQuestions.length} escenarios respondidos`,
    `Aprendizaje Conversacional: ${learnedCount} turnos/correcciones${pBase.lastEvolvedAt ? ` · Evolucionada ${formatDateShort(pBase.lastEvolvedAt)}` : ''}`,
    `Corpus histórico en Cloud SQL: ${corpus.totalPairs.toLocaleString('es-ES')} pares (${corpus.pvPairs} PV / ${corpus.groupPairs} Grupo)`,
    '',
  ];

  if (pBase.coreIdentity) {
    const f = pBase.personalityFacets;
    lines.push(
      `Identidad Base: ${safeTruncateUtf8(pBase.coreIdentity, 280)}`,
      `PV vs Grupo: ${safeTruncateUtf8(pBase.pvVsGroupBehavior || 'Directo y adaptado al chat', 200)}`,
      ...(f?.humorAndBanter ? [`Humor: ${safeTruncateUtf8(f.humorAndBanter, 130)}`] : []),
      ...(f?.emotionalRange ? [`Ánimo/energía: ${safeTruncateUtf8(f.emotionalRange, 130)}`] : []),
      ...(f?.debateAndOpinions ? [`Opiniones: ${safeTruncateUtf8(f.debateAndOpinions, 130)}`] : []),
      `Evasión (datos desconocidos): ${safeTruncateUtf8(pBase.evasionProtocol, 200)}`,
      `Ejemplos evasión: ${pBase.evasionExamples.slice(0, 4).map((e) => `"${e}"`).join(', ') || '—'}`,
      `Intereses reales: ${pBase.realInterestsAndTopics.slice(0, 6).join(', ') || 'No especificados'}`
    );
    if (pBase.situationalRules.length > 0) {
      lines.push(
        '',
        'Reglas aprendidas:',
        ...pBase.situationalRules.slice(-4).map((r) => `· ${safeTruncateUtf8(r, 110)}`)
      );
    }
  } else {
    lines.push(
      'Aún no compilaste tu Base de Personalidad.',
      'Pulsa "Conversar para Entrenar" (/entrenar_chat) o responde escenarios del Test Contextual para que el clon aprenda cómo hablas, evades y bromeas.'
    );
  }

  return lines.join('\n');
}

function buildPersonalityKeyboard(): InlineKeyboard {
  const pBase = normalizePersonalityBase(getFullState().styleProfile.personalityBase);
  const hasUnanswered = pBase.testQuestions.some(
    (q) => !pBase.testAnswers.some((a) => a.questionId === q.id)
  );
  const startLabel =
    pBase.testAnswers.length === 0
      ? 'Test Contextual (Fijo)'
      : hasUnanswered
        ? `Continuar Test (${pBase.testAnswers.length}/${pBase.testQuestions.length})`
        : 'Reiniciar Test Fijo';

  return new InlineKeyboard()
    .text('Conversar para Entrenar', 'pers_coach_start')
    .text(startLabel, hasUnanswered ? 'pers_start_test' : 'pers_reset_test')
    .row()
    .text('Generar escenarios con mis chats', 'pers_gen_adaptive')
    .text('Sintetizar Base', 'pers_synthesize')
    .row()
    .text('Probar Clon', 'start_test')
    .text('Volver al Panel', 'refresh_panel');
}

function buildScopeAndRhythmText(): string {
  const { settings } = getFullState();

  return [
    '3. Alcance PV Oficial, Ritmo, Multimodal y Horario',
    '',
    `Mensajes Privados (PV Automatización Oficial): ${settings.replyInPrivate ? 'ACTIVADO' : 'DESACTIVADO'}`,
    'Grupos: Desactivados (la API oficial de Automatización de chats solo opera en PV)',
    '',
    `Ritmo humano: espera ${(settings.minDelayMs / 1000).toFixed(1)}–${(settings.maxDelayMs / 1000).toFixed(1)}s | cooldown ${settings.cooldownSec}s`,
    `Silencio si respondes tú: ${(settings.ownerTakeoverPauseSec ?? 120) > 0 ? `${settings.ownerTakeoverPauseSec ?? 120}s sin escribir` : 'OFF (siempre responde)'}`,
    `Debounce ráfagas: ${(settings.debounceMs / 1000).toFixed(1)}s`,
    `Lectura humana (pausa antes de visto): ${settings.humanReadDelayEnabled ? 'ON' : 'OFF'}`,
    `Multi-burbuja: ${settings.multiBubbleEnabled ? `ON (máx ${settings.maxBubblesPerReply}, pausa ${settings.interBubbleDelayMs}ms)` : 'OFF'}`,
    `Multimodal (voz y fotos): ${settings.enableMultimodalMedia ? 'ON' : 'OFF'}`,
    `Memoria semántica por contacto: ${settings.enableSemanticMemory ? 'ON' : 'OFF'}`,
    '',
    `Horario activo: ${settings.activeSchedule.enabled ? `ON (${settings.activeSchedule.startHour} a ${settings.activeSchedule.endHour} · ${settings.activeSchedule.timezone})` : 'OFF (24h)'}`,
    '',
    'Comandos finos: /ritmo <minMs> <maxMs> <cooldownSeg> <debounceMs> | /silencio <seg> | /horario <HH:MM> <HH:MM> <Zona>',
  ].join('\n');
}

function buildScopeAndRhythmKeyboard(): InlineKeyboard {
  const { settings } = getFullState();
  const pauseVal = settings.ownerTakeoverPauseSec ?? 120;
  return new InlineKeyboard()
    .text(`PV Oficial: ${settings.replyInPrivate ? 'ON' : 'OFF'}`, 'scope_toggle_pv')
    .text('Perfil Ritmo (Rápido/Normal)', 'cycle_rhythm_preset')
    .row()
    .text(`Multimodal: ${settings.enableMultimodalMedia ? 'ON' : 'OFF'}`, 'toggle_multimodal')
    .text(`Lectura: ${settings.humanReadDelayEnabled ? 'ON' : 'OFF'}`, 'toggle_human_read')
    .row()
    .text(`Burbujas: ${settings.multiBubbleEnabled ? 'ON' : 'OFF'}`, 'toggle_multibubble')
    .text(`Máx Burbujas: ${settings.maxBubblesPerReply}`, 'cycle_max_bubbles')
    .row()
    .text(`Memoria: ${settings.enableSemanticMemory ? 'ON' : 'OFF'}`, 'toggle_sem_mem')
    .text(
      `Silencio si hablas: ${pauseVal > 0 ? `${pauseVal}s` : 'OFF'}`,
      'cycle_owner_pause'
    )
    .row()
    .text(
      `Horario: ${settings.activeSchedule.enabled ? 'ON' : '24h'}`,
      'toggle_schedule'
    )
    .text('Editar Horas', 'start_schedule_edit')
    .row()
    .text('Actualizar', 'menu_scope')
    .text('Volver al Panel', 'refresh_panel');
}

function buildRulesSummaryText(): string {
  const profile = getFullState().styleProfile;
  const corpus = getCorpusStatsSnapshot();
  const rulesText = profile.manualRules.length
    ? profile.manualRules.map((r, i) => `${i + 1}. ${toValidUtf8(r)}`).join('\n')
    : '(ninguna regla manual aún)';
  const catchText = profile.catchphrases.length
    ? profile.catchphrases.map((c) => `"${toValidUtf8(c)}"`).join(', ')
    : '(ninguna)';

  return [
    '4. Estilo, Reglas Manuales y Muletillas',
    '',
    `Reglas Manuales (${profile.manualRules.length}):`,
    rulesText,
    '',
    `Muletillas (${profile.catchphrases.length}):`,
    catchText,
    '',
    `Pares rápidos: ${profile.fewShotExamples.length} · Corpus Cloud SQL: ${corpus.totalPairs.toLocaleString('es-ES')} pares`,
    'Comandos: /regla <texto> | /delregla <num> | /muletilla <frase> | /pares',
  ].join('\n');
}

function buildRulesKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('+ Añadir Regla', 'add_rule')
    .text('Borrar Regla', 'menu_del_rules')
    .row()
    .text('+ Añadir Muletilla', 'add_catchphrase')
    .text('Borrar Muletilla', 'menu_del_catch')
    .row()
    .text('Limpiar Muletillas Basura', 'clean_catchphrases')
    .text('Ver / Gestionar Pares', 'menu_pairs')
    .row()
    .text('Volver al Panel', 'refresh_panel');
}

function buildPairsText(): string {
  const examples = getFullState().styleProfile.fewShotExamples;
  const lines = [
    `Pares de Ejemplo (${examples.length} guardados, mostrando últimos 8):`,
    '',
  ];
  if (examples.length === 0) {
    lines.push('Aún no hay pares guardados. Usa "+ Añadir Par" o escanea tus chats.');
  } else {
    examples.slice(0, 8).forEach((ex, idx) => {
      lines.push(
        `${idx + 1}. [${ex.source}${ex.embedding?.length ? ' · vec' : ''}]`,
        `   Entrada: "${safeTruncateUtf8(ex.incoming, 70)}"`,
        `   Respuesta: "${safeTruncateUtf8(ex.yourReply, 70)}"`
      );
    });
  }
  lines.push('', 'Para añadir un par escribe: texto entrante || tu respuesta');
  return lines.join('\n');
}

function buildPairsKeyboard(): InlineKeyboard {
  const examples = getFullState().styleProfile.fewShotExamples.slice(0, 8);
  const kb = new InlineKeyboard().text('+ Añadir Par', 'add_pair').row();
  examples.forEach((ex, idx) => {
    kb.text(`Borrar #${idx + 1}`, `del_pair:${idx}`);
    if ((idx + 1) % 4 === 0) kb.row();
  });
  if (examples.length % 4 !== 0) kb.row();
  kb.text('Reglas y Muletillas', 'menu_rules').text('Volver al Panel', 'refresh_panel');
  return kb;
}

function buildMemoriesOverviewText(): string {
  const { styleProfile, contactMemories, settings } = getFullState();
  const indexedCount = styleProfile.fewShotExamples.filter(
    (e) => Array.isArray(e.embedding) && e.embedding.length > 0
  ).length;

  const lines = [
    '5. Memoria Semántica por Contacto e Índice Vectorial',
    '',
    `Memoria Semántica: ${settings.enableSemanticMemory ? 'ACTIVA' : 'DESACTIVADA'}`,
    `Índice vectorial: ${indexedCount} / ${styleProfile.fewShotExamples.length} pares vectorizados`,
    `Contactos recordados: ${contactMemories.length}`,
    '',
  ];

  if (contactMemories.length === 0) {
    lines.push(
      'Aún no hay contactos guardados. Cuando el asistente converse en PV, extraerá hechos clave automáticamente.'
    );
  } else {
    contactMemories.slice(0, 8).forEach((m, i) => {
      const name = toValidUtf8(m.contactName) || 'Contacto';
      const rel = m.relationshipHint ? ` (${toValidUtf8(m.relationshipHint)})` : '';
      const factsPreview = m.facts.length
        ? m.facts.slice(0, 2).map((f) => `  · ${safeTruncateUtf8(f, 70)}`).join('\n')
        : '  · Sin hechos específicos aún';
      lines.push(
        `${i + 1}. ${name}${rel} [${m.chatType} · ${m.interactionCount} interacc.]`,
        factsPreview
      );
    });
  }
  return lines.join('\n');
}

function buildMemoriesOverviewKeyboard(): InlineKeyboard {
  const memories = getFullState().contactMemories.slice(0, 8);
  const kb = new InlineKeyboard().text('Re-indexar Embeddings', 'reindex_embeddings').row();
  memories.forEach((m, idx) => {
    const label = `${idx + 1}. ${safeTruncateUtf8(m.contactName || 'Contacto', 18)}`;
    kb.text(label, `mem_view:${idx}`);
    if ((idx + 1) % 2 === 0) kb.row();
  });
  if (memories.length % 2 !== 0) kb.row();
  kb.text('Actualizar', 'menu_memory').text('Volver al Panel', 'refresh_panel');
  return kb;
}

function buildSingleMemoryText(idx: number): string {
  const mem = getFullState().contactMemories[idx];
  if (!mem) return 'Contacto no encontrado (la lista se actualizó).';
  const lines = [
    `Contacto: ${toValidUtf8(mem.contactName)} [${mem.chatType}]`,
    `ID: ${mem.chatId}`,
    `Interacciones: ${mem.interactionCount} · Última: ${formatDateShort(mem.lastInteractionAt)}`,
    `Relación: ${toValidUtf8(mem.relationshipHint) || '—'}`,
    `Tono específico: ${toValidUtf8(mem.toneOverride) || '—'}`,
    '',
    `Hechos recordados (${mem.facts.length}):`,
  ];
  if (mem.facts.length === 0) {
    lines.push('(sin hechos guardados)');
  } else {
    mem.facts.forEach((f, i) => lines.push(`${i + 1}. ${toValidUtf8(f)}`));
  }
  return lines.join('\n');
}

function buildSingleMemoryKeyboard(idx: number): InlineKeyboard {
  const mem = getFullState().contactMemories[idx];
  const kb = new InlineKeyboard();
  if (mem) {
    kb.text('+ Añadir Hecho', `mem_addfact:${idx}`)
      .text('Olvidar Contacto', `mem_del:${idx}`)
      .row();
  }
  return kb.text('Volver a Memoria', 'menu_memory').text('Panel Principal', 'refresh_panel');
}

function buildLogsText(filter: LogsFilter): string {
  const allLogs = getFullState().replyLogs;
  const sentCount = allLogs.filter((l) => l.status === 'sent').length;
  const simCount = allLogs.filter((l) => l.status === 'simulated').length;
  const errCount = allLogs.filter((l) => l.status === 'error').length;
  const avgLatency = allLogs.length
    ? Math.round(allLogs.reduce((acc, l) => acc + (l.latencyMs || 0), 0) / allLogs.length)
    : 0;

  const filtered =
    filter === 'all' ? allLogs : allLogs.filter((l) => l.status === filter);

  const filterTitle =
    filter === 'all'
      ? 'Todos'
      : filter === 'sent'
        ? 'Enviados'
        : filter === 'simulated'
          ? 'Simulados'
          : 'Errores';

  const lines = [
    `6. Registro de Respuestas (Filtro: ${filterTitle})`,
    `Total: ${allLogs.length} · Enviados: ${sentCount} · Simulados: ${simCount} · Errores: ${errCount} · Latencia media: ${avgLatency}ms`,
    '',
  ];

  if (filtered.length === 0) {
    lines.push('No hay entradas en esta categoría.');
  } else {
    filtered.slice(0, 7).forEach((l, idx) => {
      const badge =
        l.status === 'error' ? 'ERROR' : l.status === 'simulated' ? 'SIM' : 'ENVIADO';
      const mediaTag = l.mediaKind ? ` · ${l.mediaKind}` : '';
      const bubbleTag = l.bubblesCount && l.bubblesCount > 1 ? ` · ${l.bubblesCount} burbujas` : '';
      lines.push(
        `${idx + 1}. [${badge} · ${l.chatType}${mediaTag}${bubbleTag}] ${toValidUtf8(l.chatTitle)} (${toValidUtf8(l.senderName)}) · ${formatDateShort(l.timestamp)} · ${l.latencyMs}ms`,
        `   Entró: "${safeTruncateUtf8(l.incomingText, 65)}"`,
        `   Respondió: "${safeTruncateUtf8(
          l.generatedReply || l.errorMessage || '(Solo guardado en historial — sin respuesta automática)',
          85
        )}"`
      );
    });
  }

  return lines.join('\n');
}

function buildLogsKeyboard(filter: LogsFilter): InlineKeyboard {
  return new InlineKeyboard()
    .text(filter === 'all' ? '· Todos ·' : 'Todos', 'menu_logs:all')
    .text(filter === 'sent' ? '· Enviados ·' : 'Enviados', 'menu_logs:sent')
    .text(filter === 'simulated' ? '· Simulados ·' : 'Simulados', 'menu_logs:simulated')
    .text(filter === 'error' ? '· Errores ·' : 'Errores', 'menu_logs:error')
    .row()
    .text('Limpiar Registro', 'clear_logs')
    .text('Actualizar', `menu_logs:${filter}`)
    .row()
    .text('Volver al Panel', 'refresh_panel');
}

export const REQUIRED_TELEGRAM_UPDATES = [
  'message',
  'edited_message',
  'callback_query',
  'business_connection',
  'business_message',
  'edited_business_message',
  'deleted_business_messages',
] as const;

interface BusinessChatBuffer {
  connectionId: string;
  chatId: number;
  chatTitle: string;
  senderName: string;
  messages: string[];
  messageIds: number[];
  lastMessageId: number;
  mediaKind?: 'voice' | 'photo';
  mediaFileId?: string;
  mediaMimeType?: string;
  requeueCount?: number;
  timer: NodeJS.Timeout;
  waiters: Array<() => void>;
}

const pendingBusinessDebounce = new Map<string, BusinessChatBuffer>();
const businessChatCooldowns = new Map<string, number>();
const inFlightBusinessChats = new Set<string>();

registerOwnerInterruptHandler((chatKey) => {
  const existing = pendingBusinessDebounce.get(chatKey);
  if (existing) {
    clearTimeout(existing.timer);
    pendingBusinessDebounce.delete(chatKey);
    existing.waiters.forEach((w) => w());
  }
});

async function handleBusinessConnectionUpdate(ctx: Context) {
  const bc = ctx.businessConnection;
  if (!bc) return;
  const connectionId = bc.id;
  const userId = String(bc.user.id);
  const userChatId = bc.user_chat_id;
  const canReply = Boolean(
    bc.rights?.can_reply ?? (bc as { can_reply?: boolean }).can_reply
  );
  const isEnabled = Boolean(bc.is_enabled);
  const username = bc.user.username ?? null;
  const fullName = [bc.user.first_name, bc.user.last_name].filter(Boolean).join(' ') || null;

  updateBusinessConnection({
    connectionId,
    businessUserId: userId,
    userChatId,
    canReply,
    isEnabled,
    businessUsername: username,
    businessName: fullName,
    connectedAt: isEnabled ? new Date().toISOString() : null,
  });

  const ownerId = getFullState().credentials.ownerTelegramId.trim() || String(userChatId);
  if (ownerId && bot) {
    const statusMsg = isEnabled
      ? `Automatización de chats vinculada con éxito.\n• ID Conexión: ${connectionId}\n• Usuario: ${fullName || (username ? `@${username}` : userId)}\n• Puede responder: ${canReply ? 'SÍ (can_reply)' : 'NO (falta permiso)'}\n\nLos mensajes privados (PV) ahora se guardan y responden oficialmente vía Bot API.`
      : `Automatización de chats desvinculada o pausada.\nID Conexión: ${connectionId}`;
    await bot.api.sendMessage(ownerId, statusMsg).catch(() => {});
  }
}

async function ensureChatHistoryHydrated(rawChatId: string): Promise<void> {
  if (getRollingChatHistory(rawChatId, 1).length > 0) return;
  const dbTurns = await getRecentChatTurnsFromDb(rawChatId, 16).catch(() => []);
  if (dbTurns.length > 0) {
    hydrateChatHistoryIfEmpty(rawChatId, dbTurns);
  }
}

function isBusinessMsgFromOwner(
  bm: NonNullable<Context['businessMessage']>,
  ownerNumericId: number | null
): boolean {
  const byOwnerId = Boolean(bm.from && ownerNumericId && bm.from.id === ownerNumericId);
  const byPrivateChat = Boolean(
    bm.chat?.type === 'private' && bm.from && !bm.from.is_bot && bm.from.id !== bm.chat.id
  );
  return byOwnerId || byPrivateChat;
}

async function handleEditedBusinessMessage(ctx: Context): Promise<void> {
  const bm = ctx.editedBusinessMessage;
  if (!bm) return;
  const rawChatId = String(bm.chat.id);
  const newText = (bm.text || bm.caption || '').trim();
  if (!newText) return;

  const { credentials } = getFullState();
  const rt = getRuntimeStatus();
  const ownerNumericId = rt.businessConnection?.businessUserId
    ? Number(rt.businessConnection.businessUserId)
    : credentials.ownerTelegramId
      ? Number(credentials.ownerTelegramId)
      : null;
  const isFromSelf = isBusinessMsgFromOwner(bm, ownerNumericId);

  updateChatHistoryTurnByMsgId(rawChatId, bm.message_id, newText);

  const buffered = pendingBusinessDebounce.get(rawChatId);
  if (!isFromSelf && buffered) {
    const msgIdx = buffered.messageIds.indexOf(bm.message_id);
    if (msgIdx !== -1 && buffered.messages[msgIdx] !== undefined) {
      buffered.messages[msgIdx] = newText;
    }
  }

  const logId = isFromSelf ? `manual:${rawChatId}:${bm.message_id}` : `biz:${rawChatId}:${bm.message_id}`;
  patchReplyLog(logId, isFromSelf ? { generatedReply: newText } : { incomingText: newText });

  if (isFromSelf && !isBotSentMessageId(rawChatId, bm.message_id) && !newText.startsWith('/')) {
    const lastContactMsg =
      getLastContactIncomingText(rawChatId) ||
      (await getLatestIncomingForChatFromDb(rawChatId).catch(() => null)) ||
      '';
    if (lastContactMsg) {
      const chatTitle = bm.chat.first_name
        ? [bm.chat.first_name, bm.chat.last_name].filter(Boolean).join(' ')
        : bm.chat.username || rawChatId;
      await insertCorpusPairsBatch([
        {
          chatId: rawChatId,
          chatTitle,
          chatType: 'PV',
          incomingText: lastContactMsg,
          yourReply: newText,
          source: 'manual',
          messageTimestamp: bm.edit_date || bm.date || Math.floor(Date.now() / 1000),
        },
      ]).catch(() => 0);
      void refreshCorpusStatsCache().catch(() => {});
    }
  }
}

async function handleIncomingBusinessMessage(ctx: Context): Promise<void> {
  const bm = ctx.businessMessage;
  if (!bm) return;
  const connId = bm.business_connection_id || getRuntimeStatus().businessConnection?.connectionId || '';
  if (!connId) return;
  const rawChatId = String(bm.chat.id);
  const { credentials, settings } = getFullState();
  let rt = getRuntimeStatus();

  // Hydrate full connection metadata via getBusinessConnection if bot was linked before webhook captured business_connection
  if (
    connId &&
    (rt.businessConnection?.connectionId !== connId || !rt.businessConnection?.businessUserId)
  ) {
    try {
      const fetched = await ctx.api.getBusinessConnection(connId);
      const canReplyFetched = Boolean(
        fetched.rights?.can_reply ?? (fetched as { can_reply?: boolean }).can_reply
      );
      const fetchedName =
        [fetched.user?.first_name, fetched.user?.last_name].filter(Boolean).join(' ') || null;
      updateBusinessConnection({
        connectionId: fetched.id || connId,
        businessUserId: fetched.user?.id ? String(fetched.user.id) : rt.businessConnection?.businessUserId || null,
        userChatId: fetched.user_chat_id ?? rt.businessConnection?.userChatId ?? null,
        canReply: canReplyFetched,
        isEnabled: Boolean(fetched.is_enabled),
        businessUsername: fetched.user?.username ?? null,
        businessName: fetchedName,
        connectedAt: rt.businessConnection?.connectedAt || new Date().toISOString(),
      });
    } catch {
      if (!rt.businessConnection?.connectionId) {
        updateBusinessConnection({
          connectionId: connId,
          isEnabled: true,
          canReply: true,
          connectedAt: rt.businessConnection?.connectedAt || new Date().toISOString(),
        });
      }
    }
    rt = getRuntimeStatus();
  }

  await ensureChatHistoryHydrated(rawChatId);

  const ownerNumericId = rt.businessConnection?.businessUserId
    ? Number(rt.businessConnection.businessUserId)
    : credentials.ownerTelegramId
      ? Number(credentials.ownerTelegramId)
      : null;
  const isFromSelf = isBusinessMsgFromOwner(bm, ownerNumericId);

  const chatTitle = bm.chat.first_name
    ? [bm.chat.first_name, bm.chat.last_name].filter(Boolean).join(' ')
    : bm.chat.username ||
      ([bm.from?.first_name, bm.from?.last_name].filter(Boolean).join(' ') || bm.from?.username || 'Contacto');

  const rawOwnText = (bm.text || bm.caption || '').trim();
  const msgDateSec = bm.date || Math.floor(Date.now() / 1000);
  const msgTimestampIso = new Date(msgDateSec * 1000).toISOString();

  // 3b. Manual message written by the real human owner -> save to DB for continuous learning, trigger silence, STOP execution (prevent loops)
  if (isFromSelf) {
    if (consumeBotEchoIfMatching(rawChatId, bm.message_id, rawOwnText)) {
      return;
    }

    const lastContactMsg =
      getLastContactIncomingText(rawChatId) ||
      (await getLatestIncomingForChatFromDb(rawChatId).catch(() => null)) ||
      '';

    recordOwnerManualActivity(rawChatId, rawOwnText, msgDateSec * 1000);
    const existing = pendingBusinessDebounce.get(rawChatId);
    if (existing) {
      clearTimeout(existing.timer);
      pendingBusinessDebounce.delete(rawChatId);
      existing.waiters.forEach((w) => w());
    }
    businessChatCooldowns.set(rawChatId, Date.now());
    updateBusinessConnection({ lastInteractionAt: new Date().toISOString() });

    if (rawOwnText) {
      upsertReplyLog({
        id: `manual:${rawChatId}:${bm.message_id}`,
        timestamp: msgTimestampIso,
        chatType: 'PV',
        chatId: rawChatId,
        chatTitle,
        senderName: 'Tú (Manual)',
        incomingText: lastContactMsg || '(Conversación previa)',
        generatedReply: rawOwnText,
        latencyMs: 0,
        status: 'sent',
      });

      if (lastContactMsg && !rawOwnText.startsWith('/')) {
        await insertCorpusPairsBatch([
          {
            chatId: rawChatId,
            chatTitle,
            chatType: 'PV',
            incomingText: lastContactMsg,
            yourReply: rawOwnText,
            source: 'manual',
            messageTimestamp: msgDateSec,
          },
        ]).catch(() => 0);
        void refreshCorpusStatsCache().catch(() => {});
      }

      if (settings.enableSemanticMemory) {
        upsertContactMemory({
          chatId: rawChatId,
          contactName: chatTitle,
          chatType: 'PV',
          incrementInteraction: true,
        });
      }
    }
    return;
  }

  if (bm.from?.is_bot) return;

  let incomingText = (bm.text || bm.caption || '').trim();
  let mediaKind: 'voice' | 'photo' | undefined;
  let mediaFileId: string | undefined;
  let mediaMimeType: string | undefined;

  if (bm.voice) {
    mediaKind = 'voice';
    mediaFileId = bm.voice.file_id;
    mediaMimeType = bm.voice.mime_type || 'audio/ogg';
    if (!incomingText) incomingText = '[Nota de voz recibida]';
  } else if (bm.photo && bm.photo.length > 0) {
    mediaKind = 'photo';
    const largest = bm.photo[bm.photo.length - 1];
    mediaFileId = largest.file_id;
    mediaMimeType = 'image/jpeg';
    if (!incomingText) incomingText = '[Foto recibida]';
  }

  if (!incomingText) return;

  const senderName =
    [bm.from?.first_name, bm.from?.last_name].filter(Boolean).join(' ') ||
    bm.from?.username ||
    chatTitle;

  // 3a. Immediately persist incoming contact message into live context & Cloud SQL before checking auto-reply gates
  recordChatHistoryTurn(rawChatId, {
    sender: senderName,
    text: incomingText,
    isSelf: false,
    msgId: bm.message_id,
    ts: msgDateSec * 1000,
  });
  upsertReplyLog({
    id: `biz:${rawChatId}:${bm.message_id}`,
    timestamp: msgTimestampIso,
    chatType: 'PV',
    chatId: rawChatId,
    chatTitle,
    senderName,
    incomingText,
    generatedReply: '',
    latencyMs: 0,
    status: 'sent',
    mediaKind,
  });

  // Check auto-reply permissions and pause/schedule/silence gates
  if (
    rt.businessConnection?.connectionId === connId &&
    (!rt.businessConnection.isEnabled || !rt.businessConnection.canReply)
  ) {
    return;
  }

  if (!settings.userbotEnabled || !settings.replyInPrivate || rt.sleepState === 'sleeping') {
    return;
  }

  if (settings.activeSchedule.enabled && !isWithinActiveSchedule(settings.activeSchedule)) {
    return;
  }

  if (isOwnerActivelyParticipating(rawChatId, settings.ownerTakeoverPauseSec ?? 120)) {
    return;
  }

  const now = Date.now();
  const lastReplyTime = businessChatCooldowns.get(rawChatId) ?? 0;
  const cooldownMs = (settings.cooldownSec ?? 0) * 1000;
  const remainingCooldownMs = Math.max(0, cooldownMs - (now - lastReplyTime));
  if (remainingCooldownMs > 15_000) {
    return;
  }
  if (getGeminiQuotaCooldownUntil() > now) {
    return;
  }

  const baseDebounce = Math.max(800, Math.min(10000, settings.debounceMs || 2200));
  const debounceDelay = Math.max(baseDebounce, remainingCooldownMs);

  return new Promise<void>((resolve) => {
    const existing = pendingBusinessDebounce.get(rawChatId);
    if (existing) {
      clearTimeout(existing.timer);
      if (existing.messages.length < 6) {
        existing.messages.push(incomingText);
        existing.messageIds.push(bm.message_id);
      }
      existing.lastMessageId = bm.message_id;
      if (mediaKind && mediaFileId) {
        existing.mediaKind = mediaKind;
        existing.mediaFileId = mediaFileId;
        existing.mediaMimeType = mediaMimeType;
      }
      existing.waiters.push(resolve);
      existing.timer = setTimeout(() => {
        void processBufferedBusinessChat(ctx, rawChatId);
      }, debounceDelay);
    } else {
      const buf: BusinessChatBuffer = {
        connectionId: connId,
        chatId: bm.chat.id,
        chatTitle,
        senderName,
        messages: [incomingText],
        messageIds: [bm.message_id],
        lastMessageId: bm.message_id,
        mediaKind,
        mediaFileId,
        mediaMimeType,
        requeueCount: 0,
        waiters: [resolve],
        timer: setTimeout(() => {
          void processBufferedBusinessChat(ctx, rawChatId);
        }, debounceDelay),
      };
      pendingBusinessDebounce.set(rawChatId, buf);
    }
  });
}

async function processBufferedBusinessChat(ctx: Context, rawChatId: string) {
  const buf = pendingBusinessDebounce.get(rawChatId);
  if (!buf) return;
  pendingBusinessDebounce.delete(rawChatId);

  const startEpoch = getChatAbortEpoch(rawChatId);
  const initialPauseSec = getFullState().settings.ownerTakeoverPauseSec ?? 120;
  if (isOwnerActivelyParticipating(rawChatId, initialPauseSec)) {
    buf.waiters.forEach((w) => w());
    return;
  }

  // Never drop follow-up messages while a previous reply for this chat is in-flight — re-queue until ready
  if (inFlightBusinessChats.has(rawChatId)) {
    const retries = buf.requeueCount ?? 0;
    if (retries >= 25) {
      buf.waiters.forEach((w) => w());
      return;
    }
    const newer = pendingBusinessDebounce.get(rawChatId);
    if (newer) {
      clearTimeout(newer.timer);
      buf.messages = [...buf.messages, ...newer.messages].slice(-6);
      buf.messageIds = [...buf.messageIds, ...newer.messageIds].slice(-6);
      buf.lastMessageId = newer.lastMessageId;
      if (newer.mediaKind && newer.mediaFileId) {
        buf.mediaKind = newer.mediaKind;
        buf.mediaFileId = newer.mediaFileId;
        buf.mediaMimeType = newer.mediaMimeType;
      }
      buf.waiters.push(...newer.waiters);
    }
    buf.requeueCount = retries + 1;
    buf.timer = setTimeout(() => {
      void processBufferedBusinessChat(ctx, rawChatId);
    }, 1200);
    pendingBusinessDebounce.set(rawChatId, buf);
    return;
  }

  const isInterrupted = (pauseSec: number) =>
    getChatAbortEpoch(rawChatId) !== startEpoch ||
    isOwnerActivelyParticipating(rawChatId, pauseSec);

  inFlightBusinessChats.add(rawChatId);
  const startMs = Date.now();
  const combinedIncomingText = buf.messages.join('\n').trim();
  const logId = `biz:${rawChatId}:${buf.lastMessageId}`;

  try {
    await syncFromDatabaseIfNewer(false).catch(() => {});
    const { settings, styleProfile, credentials } = getFullState();
    const activePauseSec = settings.ownerTakeoverPauseSec ?? 120;
    if (
      !combinedIncomingText ||
      !settings.userbotEnabled ||
      !settings.replyInPrivate ||
      getRuntimeStatus().sleepState === 'sleeping' ||
      isInterrupted(activePauseSec)
    ) {
      return;
    }

    // Build prior context excluding the current incoming burst already recorded on arrival
    const fullRolling = getRollingChatHistory(
      rawChatId,
      Math.max(12, settings.contextWindowMessages) + buf.messages.length
    );
    let trimTail = fullRolling.length;
    for (let i = buf.messages.length - 1; i >= 0 && trimTail > 0; i--) {
      if (!fullRolling[trimTail - 1].isSelf && fullRolling[trimTail - 1].text === buf.messages[i]) {
        trimTail -= 1;
      }
    }
    const priorContext = fullRolling.slice(0, trimTail).slice(-Math.max(12, settings.contextWindowMessages));
    const recentSelfReplies = priorContext
      .filter((c) => c.isSelf)
      .slice(-6)
      .map((c) => c.text);
    const existingContactMemory = settings.enableSemanticMemory ? getContactMemory(rawChatId) : undefined;

    // Run human-like reading pause, media download, and Cloud SQL corpus search concurrently to cut total latency
    const readPausePromise = settings.humanReadDelayEnabled
      ? (async () => {
          const readPauseMs = Math.min(1100, 350 + combinedIncomingText.length * 8);
          await new Promise((r) => setTimeout(r, readPauseMs));
          if (!isInterrupted(activePauseSec)) {
            void ctx.api
              .readBusinessMessage(buf.connectionId, buf.chatId, buf.lastMessageId)
              .catch(() => {});
          }
        })()
      : Promise.resolve();

    const mediaPromise = (async (): Promise<IncomingMediaAttachment | undefined> => {
      if (!settings.enableMultimodalMedia || !buf.mediaFileId || !buf.mediaKind || !ctx.api) {
        return undefined;
      }
      try {
        const file = await ctx.api.getFile(buf.mediaFileId);
        if (file.file_path) {
          const fileUrl = `https://api.telegram.org/file/bot${credentials.botToken}/${file.file_path}`;
          const res = await fetch(fileUrl, { signal: AbortSignal.timeout(5000) });
          if (res.ok) {
            const ab = await res.arrayBuffer();
            const nodeBuf = Buffer.from(ab);
            if (nodeBuf.length > 0 && nodeBuf.length <= 8 * 1024 * 1024) {
              return {
                buffer: nodeBuf,
                mimeType: buf.mediaMimeType || (buf.mediaKind === 'voice' ? 'audio/ogg' : 'image/jpeg'),
                kind: buf.mediaKind,
              };
            }
          }
        }
      } catch (mediaErr) {
        console.warn('[BusinessBot] Error descargando media para Gemini:', mediaErr);
      }
      return undefined;
    })();

    const corpusPromise = searchRelevantCorpusPairs({
      incomingText: combinedIncomingText,
      recentContextText: priorContext.slice(-2).map((c) => c.text).join(' '),
      chatType: 'PV',
      limit: 10,
      excludeReplies: recentSelfReplies,
    }).catch(() => []);

    let [, mediaAttachment, corpusMatches] = await Promise.all([
      readPausePromise,
      mediaPromise,
      corpusPromise,
    ]);

    if (isInterrupted(activePauseSec)) {
      mediaAttachment = undefined;
      return;
    }

    const generated = await generateStyledReply({
      styleProfile,
      chatType: 'PV',
      chatTitle: buf.chatTitle,
      senderName: buf.senderName,
      incomingText: combinedIncomingText,
      recentContext: priorContext,
      contactMemory: existingContactMemory,
      corpusMatches,
      media: mediaAttachment,
      enableSemanticMemory: settings.enableSemanticMemory,
      multiBubbleEnabled: settings.multiBubbleEnabled,
      maxBubblesPerReply: settings.maxBubblesPerReply,
    });

    mediaAttachment = undefined;

    if (generated.bubbles.length === 0 || isInterrupted(activePauseSec)) return;

    const minD = Math.max(400, settings.minDelayMs);
    const maxD = Math.max(minD, settings.maxDelayMs);
    const interBubbleBase = Math.max(300, settings.interBubbleDelayMs || 950);
    const sentTexts: string[] = [];
    let lastSentMsgId: number | undefined;

    for (let idx = 0; idx < generated.bubbles.length; idx++) {
      if (isInterrupted(activePauseSec)) break;
      const bubble = generated.bubbles[idx];
      try {
        await ctx.api.sendChatAction(buf.chatId, 'typing', {
          business_connection_id: buf.connectionId,
        });
      } catch {
        // ignore typing indicator error
      }

      const bubbleDelay =
        idx === 0
          ? Math.min(maxD, minD + bubble.length * 24)
          : Math.min(2600, interBubbleBase + bubble.length * 16);
      await new Promise((r) => setTimeout(r, bubbleDelay));

      if (isInterrupted(activePauseSec)) break;

      markBotWillSend(rawChatId, bubble);
      const sentMsg = await ctx.api.sendMessage(buf.chatId, bubble, {
        business_connection_id: buf.connectionId,
      });
      lastSentMsgId = sentMsg?.message_id;
      recordBotSentMessage(rawChatId, sentMsg?.message_id, bubble);
      sentTexts.push(bubble);
    }

    if (sentTexts.length === 0) return;

    const finalSentReply = sentTexts.join('\n');
    // 3c. Persist bot reply into conversation history and Cloud SQL reply_logs
    recordChatHistoryTurn(rawChatId, {
      sender: 'Tú',
      text: finalSentReply,
      isSelf: true,
      msgId: lastSentMsgId,
    });

    businessChatCooldowns.set(rawChatId, Date.now());
    updateBusinessConnection({ lastInteractionAt: new Date().toISOString() });
    updateRuntimeStatus({
      lastActivityAt: new Date().toISOString(),
      sleepState: 'awake',
    });

    upsertReplyLog({
      id: logId,
      timestamp: new Date().toISOString(),
      chatType: 'PV',
      chatId: rawChatId,
      chatTitle: buf.chatTitle,
      senderName: buf.senderName,
      incomingText: combinedIncomingText,
      generatedReply: finalSentReply,
      latencyMs: Date.now() - startMs,
      status: 'sent',
      mediaKind: buf.mediaKind,
      bubblesCount: sentTexts.length,
    });

    if (settings.enableSemanticMemory) {
      void extractContactMemoryFromTurn({
        senderName: buf.senderName,
        chatType: 'PV',
        incomingText: combinedIncomingText,
        replyText: finalSentReply,
        existingMemory: existingContactMemory,
      }).then((mem) => {
        upsertContactMemory({
          chatId: rawChatId,
          contactName: buf.senderName,
          chatType: 'PV',
          relationshipHint: mem.relationshipHint,
          toneOverride: mem.toneOverride,
          newFacts: mem.newFacts,
          incrementInteraction: true,
        });
      });
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error('[BusinessBot] Error respondiendo mensaje Business:', errMsg);
    // Remove errored incoming turns from live rolling context so unrelated future messages don't inherit stale failed topics
    removeChatHistoryTurnByMsgIds(rawChatId, buf.messageIds);
    upsertReplyLog({
      id: logId,
      timestamp: new Date().toISOString(),
      chatType: 'PV',
      chatId: rawChatId,
      chatTitle: buf.chatTitle,
      senderName: buf.senderName,
      incomingText: combinedIncomingText,
      generatedReply: '',
      latencyMs: Date.now() - startMs,
      status: 'error',
      errorMessage: errMsg,
      mediaKind: buf.mediaKind,
    });
  } finally {
    inFlightBusinessChats.delete(rawChatId);
    buf.waiters.forEach((w) => w());
  }
}

function isAuthorizedOwner(ctx: Context): boolean {
  const { credentials } = getFullState();
  const senderId = ctx.from?.id ? String(ctx.from.id) : '';
  if (!senderId) return false;
  const configured = credentials.ownerTelegramId.trim().replace(/^-/, '');
  if (!configured) return false;
  return senderId === configured;
}

async function handleUnauthorized(ctx: Context) {
  const { credentials } = getFullState();
  const senderId = ctx.from?.id ? String(ctx.from.id) : 'desconocido';
  if (!credentials.ownerTelegramId.trim()) {
    await ctx.reply(
      `Este bot aún no tiene dueño asignado.\n\nTu ID numérico es: ${senderId}\n\nEnvía /reclamar para vincularte como único administrador del bot.`
    );
  } else {
    await ctx.reply(`Acceso denegado. Tu ID (${senderId}) no coincide con el dueño configurado.`);
  }
}

export function startControlBot(): Promise<void> {
  const run = startLock.then(
    () => startControlBotInternal(0),
    () => startControlBotInternal(0)
  );
  startLock = run.catch(() => {});
  return run;
}

async function startControlBotInternal(conflictRetryCount: number): Promise<void> {
  const { credentials, settings } = getFullState();
  const token = credentials.botToken.trim();
  if (!token) {
    await stopControlBot();
    return;
  }

  // Only stop an active polling loop immediately; in webhook mode keep current handler alive until replacement is ready
  if (bot && !activeWebhookHandler) {
    await stopControlBot();
  }
  updateRuntimeStatus({
    controlBotStatus: 'starting',
    controlBotError: null,
  });

  try {
    const newBot = new Bot(token);
    await newBot.init();
    const me = newBot.botInfo;

    // Keep state in sync with Cloud SQL before every command/callback across Cloud Run instances
    newBot.use(async (_ctx, next) => {
      await syncFromDatabaseIfNewer(true).catch(() => {});
      await next();
    });

    void newBot.api
      .setMyCommands([
        { command: 'panel', description: 'Panel principal completo (espejo de la web)' },
        { command: 'estado', description: 'Resumen de estado en vivo' },
        { command: 'on', description: 'Encender asistente IA (PV)' },
        { command: 'off', description: 'Pausar asistente IA' },
        { command: 'despertar', description: 'Activar estado despierto' },
        { command: 'dormir', description: 'Poner asistente en reposo' },
        { command: 'conexion', description: 'Webhook y Automatización oficial (PV)' },
        { command: 'personalidad', description: 'Test contextual y Base de Personalidad' },
        { command: 'entrenar_chat', description: 'Conversar con el bot para mejorar tu clon' },
        { command: 'entrenamiento', description: 'Métricas de estilo, tono e historial' },
        { command: 'ajustes', description: 'Alcance PV, ritmo, multimodal y horario' },
        { command: 'reglas', description: 'Reglas manuales y muletillas' },
        { command: 'pares', description: 'Ver o añadir pares de ejemplo' },
        { command: 'memoria', description: 'Memoria por contacto y embeddings' },
        { command: 'ultimos', description: 'Registro completo de respuestas' },
        { command: 'probar', description: 'Simular respuesta con tu estilo' },
        { command: 'backup', description: 'Exportar respaldo portable .json' },
      ])
      .catch(() => {});

    newBot.command('reclamar', async (ctx) => {
      const current = getFullState().credentials.ownerTelegramId.trim();
      const senderId = ctx.from?.id ? String(ctx.from.id) : '';
      if (!senderId) return;
      if (current && current !== senderId) {
        await ctx.reply('Este bot ya tiene un dueño asignado.');
        return;
      }
      updateCredentials({ ownerTelegramId: senderId });
      await replySafe(
        ctx,
        `Listo. Tu ID (${senderId}) quedó guardado como dueño exclusivo.\n\nUsa /panel para abrir el control completo.`,
        buildMainKeyboard()
      );
    });

    newBot.command(['start', 'panel', 'estado'], async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      clearBotPendingModes();
      await refreshCorpusStatsCache().catch(() => {});
      await replySafe(ctx, buildPanelText(), buildMainKeyboard());
    });

    newBot.command('conexion', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      clearBotPendingModes();
      await replySafe(ctx, buildConnectionText(), buildConnectionKeyboard());
    });

    newBot.command('personalidad', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      clearBotPendingModes();
      await refreshCorpusStatsCache().catch(() => {});
      await replySafe(ctx, buildPersonalityText(), buildPersonalityKeyboard());
    });

    newBot.command('entrenar_chat', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      await startConversationalCoachFromBot(ctx, false);
    });

    newBot.command('entrenamiento', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      clearBotPendingModes();
      await refreshCorpusStatsCache().catch(() => {});
      await replySafe(ctx, buildTrainingText(), buildTrainKeyboard());
    });

    newBot.command('ajustes', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      clearBotPendingModes();
      await replySafe(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
    });

    newBot.command('on', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      updateSettings({ userbotEnabled: true });
      updateRuntimeStatus({
        sleepState: 'awake',
        lastActivityAt: new Date().toISOString(),
      });
      await replySafe(
        ctx,
        'Asistente IA encendido y despierto. Responderá tus chats privados (PV) vía Automatización oficial según tu horario y silencio.',
        buildMainKeyboard()
      );
    });

    newBot.command('off', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      updateSettings({ userbotEnabled: false });
      await replySafe(ctx, 'Asistente IA pausado (se sigue guardando el historial PV).', buildMainKeyboard());
    });

    newBot.command('despertar', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      updateRuntimeStatus({
        sleepState: 'awake',
        lastActivityAt: new Date().toISOString(),
      });
      const bizOk = Boolean(getRuntimeStatus().businessConnection?.isEnabled);
      await replySafe(
        ctx,
        `Asistente despierto. Automatización PV: ${bizOk ? 'Vinculada' : 'Pendiente de vincular'}.`,
        buildMainKeyboard()
      );
    });

    newBot.command('dormir', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      updateRuntimeStatus({ sleepState: 'sleeping' });
      await replySafe(
        ctx,
        'Asistente puesto en reposo (durmiendo). Usa /despertar o el webhook wake para reanudar.',
        buildMainKeyboard()
      );
    });

    newBot.command('pv', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const next = !getFullState().settings.replyInPrivate;
      updateSettings({ replyInPrivate: next });
      await replySafe(
        ctx,
        `Respuestas en mensajes privados (PV): ${next ? 'ACTIVADO' : 'DESACTIVADO'}.`,
        buildScopeAndRhythmKeyboard()
      );
    });

    newBot.command('ritmo', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const parts = (ctx.match || '').toString().trim().split(/\s+/).filter(Boolean);
      if (parts.length < 2) {
        await ctx.reply(
          'Uso: /ritmo <minDelayMs> <maxDelayMs> [cooldownSec] [debounceMs]\nEjemplo: /ritmo 1200 3200 6 2400'
        );
        return;
      }
      const minD = Number(parts[0]);
      const maxD = Number(parts[1]);
      const cool = parts[2] !== undefined ? Number(parts[2]) : undefined;
      const deb = parts[3] !== undefined ? Number(parts[3]) : undefined;
      if (Number.isNaN(minD) || Number.isNaN(maxD)) {
        await ctx.reply('Los valores de tiempo deben ser números en milisegundos.');
        return;
      }
      updateSettings({
        minDelayMs: Math.max(300, Math.round(minD)),
        maxDelayMs: Math.max(500, Math.round(maxD)),
        ...(cool !== undefined && !Number.isNaN(cool) ? { cooldownSec: Math.max(0, Math.round(cool)) } : {}),
        ...(deb !== undefined && !Number.isNaN(deb)
          ? { debounceMs: Math.min(10000, Math.max(0, Math.round(deb))) }
          : {}),
      });
      await replySafe(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
    });

    newBot.command('silencio', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const raw = (ctx.match || '').toString().trim();
      if (!raw) {
        const curr = getFullState().settings.ownerTakeoverPauseSec ?? 120;
        await ctx.reply(
          `Silencio si escribes tú manualmente: ${curr > 0 ? `${curr} segundos` : 'OFF'}.\n\nUso: /silencio <segundos> (ej. /silencio 120 o /silencio 0 para desactivar)`
        );
        return;
      }
      const val = Number(raw);
      if (Number.isNaN(val) || val < 0 || val > 3600) {
        await ctx.reply('Indica un número entre 0 y 3600 segundos (ej. /silencio 120).');
        return;
      }
      const clean = Math.round(val);
      updateSettings({ ownerTakeoverPauseSec: clean });
      await replySafe(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
    });

    newBot.command('horario', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const parts = (ctx.match || '').toString().trim().split(/\s+/).filter(Boolean);
      if (parts.length < 2) {
        await ctx.reply('Uso: /horario 08:00 23:30 America/Havana (o /horario off)');
        return;
      }
      if (parts[0].toLowerCase() === 'off') {
        updateSettings({
          activeSchedule: { ...getFullState().settings.activeSchedule, enabled: false },
        });
        await replySafe(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }
      const [startHour, endHour, tz] = parts;
      if (!/^\d{2}:\d{2}$/.test(startHour) || !/^\d{2}:\d{2}$/.test(endHour)) {
        await ctx.reply('Formato de horas inválido. Usa HH:MM, ej: /horario 09:00 23:00 America/Havana');
        return;
      }
      const prev = getFullState().settings.activeSchedule;
      updateSettings({
        activeSchedule: {
          enabled: true,
          startHour,
          endHour,
          timezone: tz || prev.timezone || 'America/Havana',
        },
      });
      await replySafe(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
    });

    newBot.command('backup', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      await sendBrainBackupDocument(ctx);
    });

    newBot.command('reglas', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      await replySafe(ctx, buildRulesSummaryText(), buildRulesKeyboard());
    });

    newBot.command('pares', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      await replySafe(ctx, buildPairsText(), buildPairsKeyboard());
    });

    newBot.command('regla', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const text = (ctx.match || '').toString().trim();
      if (!text) {
        await ctx.reply('Uso: /regla escribe todo en minúsculas y sin punto final');
        return;
      }
      const profile = getFullState().styleProfile;
      updateStyleProfile({ manualRules: [...profile.manualRules, text] });
      await replySafe(
        ctx,
        `Regla añadida (#${profile.manualRules.length + 1}): ${text}`,
        buildRulesKeyboard()
      );
    });

    newBot.command('delregla', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const idx = Number((ctx.match || '').toString().trim()) - 1;
      const profile = getFullState().styleProfile;
      if (Number.isNaN(idx) || idx < 0 || idx >= profile.manualRules.length) {
        await ctx.reply('Indica un número válido. Usa /reglas para ver la lista.');
        return;
      }
      const removed = profile.manualRules[idx];
      const next = profile.manualRules.filter((_, i) => i !== idx);
      updateStyleProfile({ manualRules: next });
      await replySafe(ctx, `Regla eliminada: ${removed}`, buildRulesKeyboard());
    });

    newBot.command('muletilla', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const phrase = (ctx.match || '').toString().trim();
      if (!phrase) {
        await ctx.reply('Uso: /muletilla bro');
        return;
      }
      const profile = getFullState().styleProfile;
      const next = Array.from(new Set([...profile.catchphrases, phrase]));
      updateStyleProfile({ catchphrases: next });
      await replySafe(ctx, `Muletilla guardada: "${phrase}"`, buildRulesKeyboard());
    });

    newBot.command('probar', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const prompt = (ctx.match || '').toString().trim();
      if (!prompt) {
        inputMode = 'awaiting_test_prompt';
        await ctx.reply('Envíame cualquier mensaje de prueba y responderé imitando tu estilo.');
        return;
      }
      await runClonedTestReply(ctx, prompt);
    });

    newBot.command('ultimos', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      await replySafe(ctx, buildLogsText('all'), buildLogsKeyboard('all'));
    });

    newBot.command('memoria', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      await replySafe(ctx, buildMemoriesOverviewText(), buildMemoriesOverviewKeyboard());
    });

    newBot.command('reindexar', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      await ctx.reply('Indexando ejemplos con Gemini Embeddings...');
      const res = await runEmbeddingIndexing();
      await replySafe(
        ctx,
        `Índice semántico listo: ${res.indexed} de ${res.total} pares vectorizados.`,
        buildMainKeyboard()
      );
    });

    // Inline buttons (1-to-1 mirror of Web)
    newBot.on('callback_query:data', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) {
        await safeAnswerCallback(ctx, 'No autorizado');
        return;
      }
      const data = ctx.callbackQuery.data;

      if (data === 'toggle_userbot') {
        const next = !getFullState().settings.userbotEnabled;
        updateSettings({ userbotEnabled: next });
        if (next) {
          updateRuntimeStatus({
            sleepState: 'awake',
            lastActivityAt: new Date().toISOString(),
          });
        }
        await safeAnswerCallback(ctx, next ? 'Asistente encendido' : 'Asistente pausado');
        await safeEditMessageText(ctx, buildPanelText(), buildMainKeyboard());
        return;
      }

      if (data === 'toggle_sleep') {
        const rt = getRuntimeStatus();
        if (rt.sleepState === 'awake') {
          updateRuntimeStatus({ sleepState: 'sleeping' });
          await safeAnswerCallback(ctx, 'Bot en reposo');
        } else {
          updateRuntimeStatus({
            sleepState: 'awake',
            lastActivityAt: new Date().toISOString(),
          });
          await safeAnswerCallback(ctx, 'Bot despierto');
        }
        await safeEditMessageText(ctx, buildPanelText(), buildMainKeyboard());
        return;
      }

      if (data === 'refresh_panel') {
        clearBotPendingModes();
        await refreshCorpusStatsCache().catch(() => {});
        await safeAnswerCallback(ctx, 'Panel actualizado');
        await safeEditMessageText(ctx, buildPanelText(), buildMainKeyboard());
        return;
      }

      // 1. Connection & Webhook
      if (data === 'menu_connection') {
        clearBotPendingModes();
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildConnectionText(), buildConnectionKeyboard());
        return;
      }

      if (data === 'toggle_bot_mode') {
        const curr = getFullState().settings.botMode;
        const nextMode = curr === 'webhook' ? 'polling' : 'webhook';
        updateSettings({ botMode: nextMode });
        await safeAnswerCallback(
          ctx,
          nextMode === 'webhook' ? 'Cambiando a Webhook HTTPS...' : 'Cambiando a Polling...'
        );
        void startControlBot().catch(() => {});
        await safeEditMessageText(ctx, buildConnectionText(), buildConnectionKeyboard());
        return;
      }

      if (data === 'reregister_webhook') {
        updateSettings({ botMode: 'webhook' });
        await safeAnswerCallback(ctx, 'Re-verificando Webhook HTTPS...');
        void startControlBot().catch(() => {});
        await safeEditMessageText(ctx, buildConnectionText(), buildConnectionKeyboard());
        return;
      }

      if (data === 'business_guide') {
        await safeAnswerCallback(ctx);
        const me = bot?.botInfo;
        const botUser = me?.username ? `@${me.username}` : 'este bot';
        await ctx.reply(
          'Pasos para vincular Automatización de chats (sin Telegram Premium):\n\n' +
          '1. Ve a @BotFather en Telegram y escribe /setbusinessmode.\n' +
          `2. Selecciona ${botUser} y toca "Turn Business Mode ON".\n` +
          '3. En tu app de Telegram ve a:\n' +
          '   Ajustes > Cuenta > Automatización de chats\n' +
          '   (o Ajustes > Telegram Business > Chatbots si usas cuenta Business).\n' +
          `4. Añade a ${botUser} y activa los permisos para leer y responder mensajes.\n\n` +
          'Al conectarse con Webhook HTTPS (o Polling) activo, el bot responderá tus chats privados (PV) de forma oficial sin depender de sockets MTProto.'
        );
        return;
      }

      // 1B. Personality Base & Contextual Test
      if (data === 'menu_personality') {
        clearBotPendingModes();
        await refreshCorpusStatsCache().catch(() => {});
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildPersonalityText(), buildPersonalityKeyboard());
        return;
      }

      if (data === 'pers_start_test') {
        await safeAnswerCallback(ctx, 'Abriendo test contextual...');
        await sendNextPersonalityQuestion(ctx, -1);
        return;
      }

      if (data === 'pers_reset_test') {
        const current = normalizePersonalityBase(getFullState().styleProfile.personalityBase);
        updatePersonalityBase({
          testQuestions: current.testQuestions,
          testAnswers: [],
          pendingBotQuestionId: null,
        });
        await safeAnswerCallback(ctx, 'Test reiniciado');
        await sendNextPersonalityQuestion(ctx, -1);
        return;
      }

      if (data.startsWith('pers_skip:')) {
        const skippedIdx = Number(data.slice('pers_skip:'.length));
        await safeAnswerCallback(ctx, 'Pregunta omitida');
        await sendNextPersonalityQuestion(ctx, Number.isNaN(skippedIdx) ? -1 : skippedIdx);
        return;
      }

      if (data === 'pers_gen_adaptive') {
        await safeAnswerCallback(ctx, 'Analizando tus chats para crear escenarios...');
        await ctx.reply('Buscando contextos reales en tu historial Cloud SQL para generar nuevas preguntas...');
        try {
          const currentBase = normalizePersonalityBase(getFullState().styleProfile.personalityBase);
          const samples = await getCorpusTopicSamples(32);
          const newQuestions = await generateAdaptivePersonalityQuestions({
            corpusSamples: samples,
            existingQuestions: currentBase.testQuestions,
            existingAnswers: currentBase.testAnswers,
          });
          if (newQuestions.length === 0) {
            await replySafe(
              ctx,
              'No se pudieron generar escenarios adicionales aún. Sube un result.json o conversa más en PV primero.',
              buildPersonalityKeyboard()
            );
            return;
          }
          updatePersonalityBase({
            testQuestions: [...currentBase.testQuestions, ...newQuestions],
          });
          await replySafe(
            ctx,
            `Se añadieron ${newQuestions.length} escenarios reales sacados de tu historial.\nAhora tienes ${currentBase.testQuestions.length + newQuestions.length} escenarios disponibles.`,
            buildPersonalityKeyboard()
          );
        } catch (err: unknown) {
          await replySafe(
            ctx,
            `Error generando escenarios: ${err instanceof Error ? err.message : String(err)}`,
            buildPersonalityKeyboard()
          );
        }
        return;
      }

      if (data === 'pers_synthesize') {
        clearBotPendingModes();
        await safeAnswerCallback(ctx, 'Compilando Base de Personalidad...');
        await runSynthesizePersonalityFromBot(ctx);
        return;
      }

      if (data === 'pers_coach_start') {
        await safeAnswerCallback(ctx, 'Abriendo entrenador conversacional...');
        await startConversationalCoachFromBot(ctx, false);
        return;
      }

      if (data === 'pers_coach_next') {
        await safeAnswerCallback(ctx, 'Buscando otro tema...');
        await startConversationalCoachFromBot(ctx, true);
        return;
      }

      if (data === 'pers_coach_reset') {
        resetCoachConversation();
        inputMode = 'idle';
        await safeAnswerCallback(ctx, 'Historial de charla limpiado');
        await safeEditMessageText(ctx, buildPersonalityText(), buildPersonalityKeyboard());
        return;
      }

      if (data === 'test_fix_last') {
        const pBase = normalizePersonalityBase(getFullState().styleProfile.personalityBase);
        if (!pBase.pendingBotCorrection?.incomingText) {
          await safeAnswerCallback(ctx, 'Primero ejecuta una prueba con /probar');
          return;
        }
        updatePersonalityBase({
          botCoachingActive: false,
          pendingBotQuestionId: null,
          pendingBotCorrection: { ...pBase.pendingBotCorrection, awaitingText: true },
        });
        inputMode = 'awaiting_test_correction';
        await safeAnswerCallback(ctx, 'Escribe cómo debí responder');
        await replySafe(
          ctx,
          `Mensaje original: "${safeTruncateUtf8(pBase.pendingBotCorrection.incomingText, 160)}"\nLo que respondí: "${safeTruncateUtf8(pBase.pendingBotCorrection.badReply, 160)}"\n\nEscríbeme abajo exactamente cómo habrías respondido tú para aprenderlo:`
        );
        return;
      }

      // 2. Training
      if (data === 'menu_train') {
        clearBotPendingModes();
        await refreshCorpusStatsCache().catch(() => {});
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildTrainingText(), buildTrainKeyboard());
        return;
      }

      if (data === 'start_manual_train') {
        await safeAnswerCallback(ctx);
        clearBotPendingModes();
        inputMode = 'awaiting_manual_samples';
        await ctx.reply(
          'Envíame al menos 3 mensajes reales tuyos (uno por línea) para analizar tu estilo y añadirlos al entrenamiento.'
        );
        return;
      }

      // 3. Scope, Rhythm & Schedule
      if (data === 'menu_scope') {
        inputMode = 'idle';
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'scope_toggle_pv' || data === 'toggle_pv') {
        const next = !getFullState().settings.replyInPrivate;
        updateSettings({ replyInPrivate: next });
        await safeAnswerCallback(ctx, `PV ${next ? 'activado' : 'desactivado'}`);
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'toggle_multimodal') {
        const next = !getFullState().settings.enableMultimodalMedia;
        updateSettings({ enableMultimodalMedia: next });
        await safeAnswerCallback(ctx, `Multimodal ${next ? 'ON' : 'OFF'}`);
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'toggle_human_read') {
        const next = !getFullState().settings.humanReadDelayEnabled;
        updateSettings({ humanReadDelayEnabled: next });
        await safeAnswerCallback(ctx, `Lectura humana ${next ? 'ON' : 'OFF'}`);
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'toggle_multibubble') {
        const next = !getFullState().settings.multiBubbleEnabled;
        updateSettings({ multiBubbleEnabled: next });
        await safeAnswerCallback(ctx, `Multi-burbuja ${next ? 'ON' : 'OFF'}`);
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'cycle_max_bubbles') {
        const curr = getFullState().settings.maxBubblesPerReply;
        const next = curr >= 4 ? 1 : curr + 1;
        updateSettings({ maxBubblesPerReply: next });
        await safeAnswerCallback(ctx, `Máx burbujas: ${next}`);
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'toggle_sem_mem') {
        const next = !getFullState().settings.enableSemanticMemory;
        updateSettings({ enableSemanticMemory: next });
        await safeAnswerCallback(ctx, `Memoria semántica ${next ? 'ON' : 'OFF'}`);
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'cycle_rhythm_preset') {
        const s = getFullState().settings;
        if (s.minDelayMs <= 900) {
          updateSettings({ minDelayMs: 1400, maxDelayMs: 3600, cooldownSec: 6, debounceMs: 2400 });
          await safeAnswerCallback(ctx, 'Ritmo: Natural (1.4–3.6s)');
        } else if (s.minDelayMs <= 1800) {
          updateSettings({ minDelayMs: 2500, maxDelayMs: 6000, cooldownSec: 12, debounceMs: 3500 });
          await safeAnswerCallback(ctx, 'Ritmo: Pausado (2.5–6.0s)');
        } else {
          updateSettings({ minDelayMs: 600, maxDelayMs: 1600, cooldownSec: 3, debounceMs: 1200 });
          await safeAnswerCallback(ctx, 'Ritmo: Rápido (0.6–1.6s)');
        }
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'cycle_owner_pause') {
        const opts = [0, 60, 120, 300, 600];
        const curr = getFullState().settings.ownerTakeoverPauseSec ?? 120;
        const idx = opts.indexOf(curr);
        const next = opts[(idx + 1) % opts.length];
        updateSettings({ ownerTakeoverPauseSec: next });
        await safeAnswerCallback(
          ctx,
          next === 0 ? 'Silencio si hablas tú: OFF' : `Silencio si hablas tú: ${next}s`
        );
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'toggle_schedule') {
        const prev = getFullState().settings.activeSchedule;
        const next = !prev.enabled;
        updateSettings({ activeSchedule: { ...prev, enabled: next } });
        await safeAnswerCallback(ctx, next ? 'Horario activado' : 'Modo 24h');
        await safeEditMessageText(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (data === 'start_schedule_edit') {
        await safeAnswerCallback(ctx);
        inputMode = 'awaiting_schedule';
        await ctx.reply(
          'Escribe el rango horario y zona (ejemplo: 08:00 23:30 America/Havana).'
        );
        return;
      }

      // 4. Rules, Catchphrases & Pairs
      if (data === 'menu_rules') {
        clearBotPendingModes();
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildRulesSummaryText(), buildRulesKeyboard());
        return;
      }

      if (data === 'clean_catchphrases') {
        const before = getFullState().styleProfile.catchphrases;
        updateStyleProfile({ catchphrases: before });
        const after = getFullState().styleProfile.catchphrases;
        await safeAnswerCallback(
          ctx,
          `Limpieza lista: ${before.length - after.length} descartadas`
        );
        await safeEditMessageText(ctx, buildRulesSummaryText(), buildRulesKeyboard());
        return;
      }

      if (data === 'menu_del_rules') {
        await safeAnswerCallback(ctx);
        const rules = getFullState().styleProfile.manualRules;
        if (rules.length === 0) {
          await safeEditMessageText(ctx, buildRulesSummaryText(), buildRulesKeyboard());
          return;
        }
        const kb = new InlineKeyboard();
        rules.slice(0, 12).forEach((r, idx) => {
          kb.text(`Borrar #${idx + 1}: ${safeTruncateUtf8(r, 22)}`, `del_rule:${idx}`).row();
        });
        kb.text('Volver a Reglas', 'menu_rules');
        await safeEditMessageText(ctx, 'Elige la regla que deseas eliminar:', kb);
        return;
      }

      if (data.startsWith('del_rule:')) {
        const idx = Number(data.slice('del_rule:'.length));
        const rules = getFullState().styleProfile.manualRules;
        if (!Number.isNaN(idx) && idx >= 0 && idx < rules.length) {
          updateStyleProfile({ manualRules: rules.filter((_, i) => i !== idx) });
          await safeAnswerCallback(ctx, 'Regla eliminada');
        } else {
          await safeAnswerCallback(ctx);
        }
        await safeEditMessageText(ctx, buildRulesSummaryText(), buildRulesKeyboard());
        return;
      }

      if (data === 'menu_del_catch') {
        await safeAnswerCallback(ctx);
        const phrases = getFullState().styleProfile.catchphrases;
        if (phrases.length === 0) {
          await safeEditMessageText(ctx, buildRulesSummaryText(), buildRulesKeyboard());
          return;
        }
        const kb = new InlineKeyboard();
        phrases.slice(0, 16).forEach((p, idx) => {
          kb.text(`× ${safeTruncateUtf8(p, 18)}`, `del_catch:${idx}`);
          if ((idx + 1) % 2 === 0) kb.row();
        });
        if (phrases.length % 2 !== 0) kb.row();
        kb.text('Volver a Reglas', 'menu_rules');
        await safeEditMessageText(ctx, 'Elige la muletilla que deseas quitar:', kb);
        return;
      }

      if (data.startsWith('del_catch:')) {
        const idx = Number(data.slice('del_catch:'.length));
        const phrases = getFullState().styleProfile.catchphrases;
        if (!Number.isNaN(idx) && idx >= 0 && idx < phrases.length) {
          updateStyleProfile({ catchphrases: phrases.filter((_, i) => i !== idx) });
          await safeAnswerCallback(ctx, 'Muletilla eliminada');
        } else {
          await safeAnswerCallback(ctx);
        }
        await safeEditMessageText(ctx, buildRulesSummaryText(), buildRulesKeyboard());
        return;
      }

      if (data === 'menu_pairs') {
        inputMode = 'idle';
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildPairsText(), buildPairsKeyboard());
        return;
      }

      if (data === 'add_pair') {
        await safeAnswerCallback(ctx);
        inputMode = 'awaiting_pair';
        await ctx.reply(
          'Envía el nuevo par separado con "||".\nEjemplo:\noye estás libre hoy? || depende la hora bro, dime q plan'
        );
        return;
      }

      if (data.startsWith('del_pair:')) {
        const idx = Number(data.slice('del_pair:'.length));
        const examples = getFullState().styleProfile.fewShotExamples;
        if (!Number.isNaN(idx) && idx >= 0 && idx < examples.length) {
          updateStyleProfile({ fewShotExamples: examples.filter((_, i) => i !== idx) });
          await safeAnswerCallback(ctx, 'Par eliminado');
        } else {
          await safeAnswerCallback(ctx);
        }
        await safeEditMessageText(ctx, buildPairsText(), buildPairsKeyboard());
        return;
      }

      // 5. Semantic Memory & Embeddings
      if (data === 'menu_memory') {
        inputMode = 'idle';
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildMemoriesOverviewText(), buildMemoriesOverviewKeyboard());
        return;
      }

      if (data.startsWith('mem_view:')) {
        const idx = Number(data.slice('mem_view:'.length));
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildSingleMemoryText(idx), buildSingleMemoryKeyboard(idx));
        return;
      }

      if (data.startsWith('mem_addfact:')) {
        const idx = Number(data.slice('mem_addfact:'.length));
        const mem = getFullState().contactMemories[idx];
        await safeAnswerCallback(ctx);
        if (!mem) {
          await safeEditMessageText(ctx, buildMemoriesOverviewText(), buildMemoriesOverviewKeyboard());
          return;
        }
        pendingMemoryChatId = mem.chatId;
        inputMode = 'awaiting_memory_fact';
        await ctx.reply(
          `Escribe el nuevo hecho a recordar para ${toValidUtf8(mem.contactName)} (ej. "es mi primo, háblale de tú"):`
        );
        return;
      }

      if (data.startsWith('mem_del:')) {
        const idx = Number(data.slice('mem_del:'.length));
        const mem = getFullState().contactMemories[idx];
        if (mem) {
          deleteContactMemory(mem.chatId);
          await safeAnswerCallback(ctx, `Memoria de ${mem.contactName} eliminada`);
        } else {
          await safeAnswerCallback(ctx);
        }
        await safeEditMessageText(ctx, buildMemoriesOverviewText(), buildMemoriesOverviewKeyboard());
        return;
      }

      if (data === 'reindex_embeddings') {
        await safeAnswerCallback(ctx, 'Vectorizando ejemplos...');
        const res = await runEmbeddingIndexing();
        await replySafe(
          ctx,
          `Embeddings actualizados: ${res.indexed} de ${res.total} pares vectorizados.`,
          buildMainKeyboard()
        );
        return;
      }

      // 6. Logs
      if (data.startsWith('menu_logs:') || data === 'show_logs') {
        const filterRaw = data.startsWith('menu_logs:') ? data.slice('menu_logs:'.length) : 'all';
        const filter: LogsFilter =
          filterRaw === 'sent' || filterRaw === 'simulated' || filterRaw === 'error'
            ? filterRaw
            : 'all';
        await safeAnswerCallback(ctx);
        await safeEditMessageText(ctx, buildLogsText(filter), buildLogsKeyboard(filter));
        return;
      }

      if (data === 'clear_logs') {
        clearReplyLogs();
        await safeAnswerCallback(ctx, 'Registro limpiado');
        await safeEditMessageText(ctx, buildLogsText('all'), buildLogsKeyboard('all'));
        return;
      }

      await safeAnswerCallback(ctx);

      if (data === 'train_json_help') {
        await replySafe(
          ctx,
          'Cómo entrenar con historial exportado:\n\n1. En Telegram Desktop abre un chat o Ajustes > Avanzado > Exportar datos de Telegram.\n2. Elige formato JSON (solo mensajes de texto).\n3. Envíame el archivo result.json aquí mismo como documento (hasta 20 MB).\n\nSi pesa más de 20 MB, súbelo desde la pestaña Entrenamiento en la Consola Web.',
          buildTrainKeyboard()
        );
        return;
      }

      if (data === 'send_backup') {
        await sendBrainBackupDocument(ctx);
        return;
      }

      if (data === 'add_rule') {
        inputMode = 'awaiting_rule';
        await ctx.reply(
          'Escribe la nueva regla de escritura (ejemplo: "nunca pongas punto final ni uses signos de apertura").'
        );
        return;
      }

      if (data === 'add_catchphrase') {
        inputMode = 'awaiting_catchphrase';
        await ctx.reply(
          'Escribe la muletilla o expresión que quieres añadir (ejemplo: "wey", "tipo", "jaja").'
        );
        return;
      }

      if (data === 'start_test') {
        inputMode = 'awaiting_test_prompt';
        await ctx.reply(
          'Modo prueba activo. Envíame un mensaje cualquiera y te responderé como tu clon.'
        );
      }
    });

    // Handle uploaded result.json or echome-brain-*.json backup documents
    newBot.on('message:document', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const doc = ctx.message.document;
      if (!doc.file_name?.toLowerCase().endsWith('.json')) {
        await ctx.reply(
          'Envíame un archivo .json exportado desde Telegram Desktop (result.json) o un respaldo EchoMe (.json).'
        );
        return;
      }
      if (doc.file_size && doc.file_size > 20 * 1024 * 1024) {
        await ctx.reply(
          'El archivo supera el límite de 20 MB de Bot API. Súbelo directamente en la pestaña Entrenamiento de la Consola Web.'
        );
        return;
      }

      await ctx.reply('Descargando y procesando archivo JSON...');
      let jobId: string | null = null;
      try {
        const file = await ctx.getFile();
        if (!file.file_path) throw new Error('Telegram no devolvió ruta del archivo.');
        const fileUrl = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
        const res = await fetch(fileUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status} al descargar el archivo.`);
        const jsonData = (await res.json()) as Record<string, unknown>;

        if (jsonData && typeof jsonData === 'object' && 'styleProfile' in jsonData) {
          const restoreJob = startTrainingJob({
            source: 'backup_restore',
            status: 'parsing',
            stageLabel: 'Restaurando respaldo desde Telegram',
            progressPct: 50,
            fileName: doc.file_name,
            fileSizeBytes: doc.file_size,
            messagesAnalyzed: 0,
            pairsExtracted: 0,
            piiRedactedCount: 0,
          });
          const restored = importBrainBackup(jsonData);
          updateTrainingJob(restoreJob.id, {
            status: 'completed',
            stageLabel: 'Respaldo restaurado',
            progressPct: 100,
            messagesAnalyzed: restored.restoredSamples,
            pairsExtracted: restored.restoredExamples,
            detectedOwner: 'Respaldo EchoMe',
          });
          await replySafe(
            ctx,
            `Respaldo restaurado con éxito.\n\nMuestras: ${restored.restoredSamples}\nPares de ejemplo: ${restored.restoredExamples}`,
            buildMainKeyboard()
          );
          return;
        }

        const job = startTrainingJob({
          source: 'json',
          status: 'extracting',
          stageLabel: 'Extrayendo mensajes desde Telegram JSON',
          progressPct: 35,
          fileName: doc.file_name,
          fileSizeBytes: doc.file_size,
          messagesAnalyzed: 0,
          pairsExtracted: 0,
          piiRedactedCount: 0,
        });
        jobId = job.id;

        const rt = getRuntimeStatus();
        const ownerHint =
          rt.businessConnection?.businessName || rt.businessConnection?.businessUsername || undefined;
        const extracted = extractFromTelegramExport(jsonData, ownerHint);

        updateTrainingJob(job.id, {
          status: 'analyzing',
          stageLabel: 'Analizando estilo con Gemini',
          progressPct: 75,
          detectedOwner: extracted.detectedOwner,
          messagesAnalyzed: extracted.ownerMessages.length,
          pairsExtracted: extracted.pairs.length,
          piiRedactedCount: extracted.piiRedactedCount,
        });

        const { styleProfile } = getFullState();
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

        await replySafe(
          ctx,
          [
            `Estilo aprendido desde ${extracted.detectedOwner}`,
            `Mensajes propios analizados: ${extracted.ownerMessages.length}`,
            `Pares conversación extraídos: ${extracted.pairs.length}`,
            `Datos sensibles ocultados (PII): ${extracted.piiRedactedCount}`,
            '',
            `Tono detectado: ${updated.summaryTone}`,
            `Muletillas: ${updated.catchphrases.slice(0, 8).join(', ') || 'ninguna'}`,
          ].join('\n'),
          buildMainKeyboard()
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (jobId) {
          updateTrainingJob(jobId, {
            status: 'error',
            stageLabel: 'Error procesando JSON',
            errorMessage: msg,
          });
        }
        await ctx.reply(`No se pudo procesar el JSON: ${msg}`);
      }
    });

    // Conversational inputs when in a specific inputMode
    newBot.on('message:text', async (ctx) => {
      if (!isAuthorizedOwner(ctx)) return handleUnauthorized(ctx);
      const text = ctx.message.text.trim();
      if (text.startsWith('/')) return;

      if (inputMode === 'awaiting_rule') {
        const profile = getFullState().styleProfile;
        updateStyleProfile({ manualRules: [...profile.manualRules, text] });
        inputMode = 'idle';
        await replySafe(ctx, `Regla añadida: "${text}"`, buildRulesKeyboard());
        return;
      }

      if (inputMode === 'awaiting_catchphrase') {
        const profile = getFullState().styleProfile;
        const next = Array.from(new Set([...profile.catchphrases, text]));
        updateStyleProfile({ catchphrases: next });
        inputMode = 'idle';
        await replySafe(ctx, `Muletilla añadida: "${text}"`, buildRulesKeyboard());
        return;
      }

      if (inputMode === 'awaiting_pair') {
        const sepIdx = text.indexOf('||');
        if (sepIdx === -1) {
          await ctx.reply(
            'Separa el mensaje entrante y tu respuesta usando "||". Ejemplo:\nqué haces? || nada aquí chill bro'
          );
          return;
        }
        const incoming = text.slice(0, sepIdx).trim();
        const yourReply = text.slice(sepIdx + 2).trim();
        if (!incoming || !yourReply) {
          await ctx.reply('Tanto la entrada como tu respuesta deben tener texto.');
          return;
        }
        const current = getFullState().styleProfile;
        updateStyleProfile({
          fewShotExamples: [
            {
              id: crypto.randomUUID(),
              incoming,
              yourReply,
              source: 'manual' as const,
              createdAt: new Date().toISOString(),
            },
            ...current.fewShotExamples,
          ].slice(0, 200),
        });
        inputMode = 'idle';
        void runEmbeddingIndexing();
        await replySafe(ctx, 'Par de ejemplo guardado e indexado.', buildPairsKeyboard());
        return;
      }

      if (inputMode === 'awaiting_manual_samples') {
        const lines = text
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        let piiRedactedCount = 0;
        const clean: string[] = [];
        for (const raw of lines) {
          const resPii = redactSensitiveInfo(raw);
          piiRedactedCount += resPii.redactedCount;
          if (resPii.cleaned) clean.push(resPii.cleaned);
        }
        if (clean.length < 3) {
          await ctx.reply(
            'Envía al menos 3 líneas de ejemplo reales tuyas (separadas por salto de línea).'
          );
          return;
        }
        inputMode = 'idle';
        const job = startTrainingJob({
          source: 'manual',
          status: 'analyzing',
          stageLabel: 'Analizando ejemplos manuales con Gemini',
          progressPct: 70,
          messagesAnalyzed: clean.length,
          pairsExtracted: 0,
          piiRedactedCount,
        });
        try {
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
            detectedOwner: 'Entrada manual (Bot)',
          });
          void runEmbeddingIndexing();
          await replySafe(
            ctx,
            `Analizados ${clean.length} ejemplos manuales.\nTono: ${updated.summaryTone}`,
            buildTrainKeyboard()
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          updateTrainingJob(job.id, {
            status: 'error',
            stageLabel: 'Error en ejemplos manuales',
            errorMessage: msg,
          });
          await ctx.reply(`Error analizando ejemplos: ${msg}`);
        }
        return;
      }

      if (inputMode === 'awaiting_schedule') {
        const parts = text.split(/\s+/).filter(Boolean);
        if (parts.length < 2 || !/^\d{2}:\d{2}$/.test(parts[0]) || !/^\d{2}:\d{2}$/.test(parts[1])) {
          await ctx.reply('Formato esperado: HH:MM HH:MM Zona (ej. 08:00 23:30 America/Havana)');
          return;
        }
        const prev = getFullState().settings.activeSchedule;
        updateSettings({
          activeSchedule: {
            enabled: true,
            startHour: parts[0],
            endHour: parts[1],
            timezone: parts[2] || prev.timezone || 'America/Havana',
          },
        });
        inputMode = 'idle';
        await replySafe(ctx, buildScopeAndRhythmText(), buildScopeAndRhythmKeyboard());
        return;
      }

      if (inputMode === 'awaiting_memory_fact') {
        const idx = getFullState().contactMemories.findIndex(
          (m) => m.chatId === pendingMemoryChatId
        );
        const target = idx >= 0 ? getFullState().contactMemories[idx] : undefined;
        inputMode = 'idle';
        pendingMemoryChatId = '';
        if (!target) {
          await replySafe(
            ctx,
            'Contacto no encontrado.',
            buildMemoriesOverviewKeyboard()
          );
          return;
        }
        updateContactMemoryFacts(target.chatId, {
          facts: [text, ...target.facts],
        });
        await replySafe(
          ctx,
          buildSingleMemoryText(idx),
          buildSingleMemoryKeyboard(idx)
        );
        return;
      }

      const activePersBase = normalizePersonalityBase(getFullState().styleProfile.personalityBase);
      const activePersQuestionId = activePersBase.pendingBotQuestionId || null;

      if (
        inputMode === 'awaiting_test_correction' ||
        (inputMode === 'idle' && activePersBase.pendingBotCorrection?.awaitingText)
      ) {
        await handleCorrectionReplyFromBot(ctx, text);
        return;
      }

      if (
        inputMode === 'awaiting_personality_answer' ||
        (inputMode === 'idle' && activePersQuestionId)
      ) {
        const qId = activePersBase.pendingBotQuestionId;
        if (qId) {
          try {
            const qIndex = activePersBase.testQuestions.findIndex((q) => q.id === qId);
            const saved = savePersonalityTestAnswer({ questionId: qId, userAnswer: text });
            await flushDatabaseSync().catch(() => {});

            await insertCorpusPairsBatch([
              {
                chatId: 'personality-test-bot',
                chatTitle: 'Test Contextual (Bot)',
                chatType: saved.savedPair.chatType,
                incomingText: saved.savedPair.incoming,
                yourReply: saved.savedPair.yourReply,
                source: 'test',
                messageTimestamp: Math.floor(Date.now() / 1000),
              },
            ]).catch(() => 0);
            await refreshCorpusStatsCache().catch(() => {});
            void runEmbeddingIndexing();

            let synthesizedInTurn = false;
            if (saved.shouldAutoSynthesize) {
              try {
                const evoSamples = await getCorpusTopicSamples(20).catch(() => []);
                const synth = await synthesizePersonalityBaseWithGemini({
                  styleProfile: getFullState().styleProfile,
                  corpusSamples: evoSamples,
                });
                updateStyleProfile({
                  personalityBase: {
                    ...synth.personalityBase,
                    pendingBotQuestionId: qId,
                  },
                  catchphrases: synth.cleanedCatchphrases,
                  summaryTone: synth.refinedSummaryTone,
                  writingTraits: synth.refinedWritingTraits,
                });
                await flushDatabaseSync().catch(() => {});
                synthesizedInTurn = true;
              } catch {
                // continue smoothly; answer & pair are already saved and active
              }
            }

            await sendNextPersonalityQuestion(ctx, qIndex, synthesizedInTurn);
            return;
          } catch (err: unknown) {
            await ctx.reply(
              `No se pudo guardar la respuesta: ${err instanceof Error ? err.message : String(err)}`
            );
            return;
          }
        }
        inputMode = 'idle';
      }

      if (
        inputMode === 'awaiting_coach_chat' ||
        (inputMode === 'idle' && activePersBase.botCoachingActive)
      ) {
        await handleCoachUserMessageFromBot(ctx, text);
        return;
      }

      if (inputMode === 'awaiting_test_prompt') {
        await runClonedTestReply(ctx, text);
        return;
      }

      await replySafe(
        ctx,
        'Usa /panel para abrir los botones de control, /entrenar_chat para conversar y mejorar tu clon, /personalidad para tu test o /probar <texto> para probar.',
        buildMainKeyboard()
      );
    });

    // Native Telegram Chat Automation / Business Chatbot integration (Bot API 10.0)
    newBot.on('business_connection', async (ctx) => {
      await handleBusinessConnectionUpdate(ctx);
    });

    newBot.on('business_message', async (ctx) => {
      await handleIncomingBusinessMessage(ctx);
    });

    newBot.on('edited_business_message', async (ctx) => {
      await handleEditedBusinessMessage(ctx);
    });

    newBot.catch((err) => {
      console.error('[ControlBot] Error en update:', err.error);
      updateRuntimeStatus({
        controlBotError: err.error instanceof Error ? err.message : String(err.error),
      });
    });

    bot = newBot;

    // Strict Webhook mode: NEVER fall back to Polling or mutate botMode in Cloud SQL.
    if (settings.botMode === 'webhook') {
      activeWebhookHandler = webhookCallback(newBot, 'express', {
        secretToken: settings.webhookSecret,
      });

      const cleanBase = resolveWebhookBaseUrl(settings.webhookBaseUrl);
      if (!cleanBase) {
        updateRuntimeStatus({
          controlBotStatus: 'running',
          controlBotUsername: me.username ?? null,
          controlBotError:
            'Modo Webhook activo (sin Polling). Configura la URL HTTPS pública publicada para registrar el webhook en Telegram.',
          webhookActive: false,
          webhookUrl: null,
        });
        return;
      }

      if (cleanBase.includes('ais-dev-')) {
        updateRuntimeStatus({
          controlBotStatus: 'running',
          controlBotUsername: me.username ?? null,
          controlBotError:
            'La URL ais-dev es privada de vista previa. Usa la URL pública publicada (ais-pre) como Webhook HTTPS.',
          webhookActive: false,
          webhookUrl: `${cleanBase}/api/telegram/webhook`,
        });
        return;
      }

      const fullWebhookUrl = `${cleanBase}/api/telegram/webhook`;
      updateRuntimeStatus({
        controlBotStatus: 'running',
        controlBotUsername: me.username ?? null,
        controlBotError: null,
        webhookActive: false,
        webhookUrl: fullWebhookUrl,
      });

      try {
        const info = await newBot.api.getWebhookInfo().catch(() => null);
        const hasBusinessUpdates =
          Array.isArray(info?.allowed_updates) && info.allowed_updates.includes('business_message');
        if (info?.url === fullWebhookUrl && !info.last_error_message && hasBusinessUpdates) {
          updateRuntimeStatus({
            controlBotStatus: 'running',
            controlBotUsername: me.username ?? null,
            controlBotError: null,
            webhookActive: true,
            webhookUrl: fullWebhookUrl,
          });
          return;
        }

        const probe = await verifyPublicWebhookReachable(fullWebhookUrl);
        if (!probe.ok) {
          throw new Error(probe.reason || 'Endpoint aún no accesible');
        }

        await newBot.api.setWebhook(fullWebhookUrl, {
          secret_token: settings.webhookSecret,
          drop_pending_updates: false,
          allowed_updates: [...REQUIRED_TELEGRAM_UPDATES],
        });
        updateRuntimeStatus({
          controlBotStatus: 'running',
          controlBotUsername: me.username ?? null,
          controlBotError: null,
          webhookActive: true,
          webhookUrl: fullWebhookUrl,
        });
      } catch (whErr: unknown) {
        const msg = whErr instanceof Error ? whErr.message : String(whErr);
        console.warn('[ControlBot] Webhook en espera de URL pública:', msg);
        updateRuntimeStatus({
          controlBotStatus: 'running',
          controlBotUsername: me.username ?? null,
          controlBotError: `Modo Webhook guardado para ${fullWebhookUrl} (Polling desactivado). Esperando que esa URL responda (${msg}).`,
          webhookActive: false,
          webhookUrl: fullWebhookUrl,
        });
      }
      return;
    }

    // Explicit Polling mode (only when user manually sets botMode === 'polling')
    activeWebhookHandler = null;
    await newBot.api.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
    updateRuntimeStatus({
      controlBotStatus: 'running',
      controlBotUsername: me.username ?? null,
      controlBotError: null,
      webhookActive: false,
      webhookUrl: null,
    });

    const pollingStartedAt = Date.now();
    void newBot
      .start({
        drop_pending_updates: true,
        allowed_updates: [...REQUIRED_TELEGRAM_UPDATES],
      })
      .catch(async (err: unknown) => {
        if (bot !== newBot) return;
        const msg = err instanceof Error ? err.message : String(err);
        const is409 = msg.includes('409') || msg.toLowerCase().includes('conflict');

        if (is409) {
          bot = null;
          if (conflictRetryCount === 0 && Date.now() - pollingStartedAt < 6000) {
            console.warn(
              '[ControlBot] Conflicto 409 transitorio al reiniciar; reintentando en 3.5s...'
            );
            await new Promise((r) => setTimeout(r, 3500));
            if (!bot && getFullState().credentials.botToken.trim() === token) {
              await startControlBotInternal(1).catch(() => {});
            }
            return;
          }

          console.warn(
            '[ControlBot] Polling pausado (409 Conflict): otra instancia está usando este Bot Token.'
          );
          updateRuntimeStatus({
            controlBotStatus: 'stopped',
            controlBotUsername: null,
            controlBotError:
              'Polling pausado (409): otra instancia activa está usando el mismo Bot Token. Mantén solo una instancia activa o cambia a Webhook HTTPS.',
            webhookActive: false,
            webhookUrl: null,
          });
          return;
        }

        console.error('[ControlBot] Polling detenido:', msg);
        updateRuntimeStatus({
          controlBotStatus: 'error',
          controlBotError: msg,
        });
      });
  } catch (err: unknown) {
    activeWebhookHandler = null;
    const msg = err instanceof Error ? err.message : String(err);
    updateRuntimeStatus({
      controlBotStatus: 'error',
      controlBotUsername: null,
      controlBotError: msg,
      webhookActive: false,
      webhookUrl: null,
    });
    throw err;
  }
}

async function sendBrainBackupDocument(ctx: Context) {
  const payload = exportBrainBackup();
  const buffer = Buffer.from(JSON.stringify(payload, null, 2), 'utf-8');
  const stamp = new Date().toISOString().slice(0, 10);
  await ctx.replyWithDocument(new InputFile(buffer, `echome-brain-${stamp}.json`), {
    caption: `Respaldo portátil de tu estilo EchoMe (${payload.styleProfile.sampleCount} muestras, ${payload.styleProfile.fewShotExamples.length} pares). Si alguna vez despiertas sin datos, reenvía este archivo aquí.`,
  });
}

async function sendNextPersonalityQuestion(
  ctx: Context,
  afterIndex: number,
  synthesizedInTurn = false
) {
  const pBase = normalizePersonalityBase(getFullState().styleProfile.personalityBase);
  const answeredIds = new Set(pBase.testAnswers.map((a) => a.questionId));

  let nextIdx = -1;
  for (let i = afterIndex + 1; i < pBase.testQuestions.length; i++) {
    if (!answeredIds.has(pBase.testQuestions[i].id)) {
      nextIdx = i;
      break;
    }
  }

  if (nextIdx === -1 && afterIndex >= 0) {
    // Check if any earlier unanswered questions remain
    const firstEarlier = pBase.testQuestions.findIndex((q) => !answeredIds.has(q.id));
    if (firstEarlier !== -1) {
      updatePersonalityBase({ pendingBotQuestionId: null });
      inputMode = 'idle';
      await flushDatabaseSync().catch(() => {});
      if (pBase.testAnswers.length >= 3 && !pBase.completedAt && !synthesizedInTurn) {
        await ctx.reply(
          `Llegaste al final (${pBase.testAnswers.length}/${pBase.testQuestions.length} respondidas). Compilando tu Base de Personalidad automáticamente...`
        );
        await runSynthesizePersonalityFromBot(ctx);
        return;
      }
      const kb = new InlineKeyboard()
        .text('Responder pendientes', 'pers_start_test')
        .text('Sintetizar Base ahora', 'pers_synthesize')
        .row()
        .text('Volver a Personalidad', 'menu_personality');
      await replySafe(
        ctx,
        `Llegaste al final de las preguntas (${pBase.testAnswers.length}/${pBase.testQuestions.length} respondidas). Puedes sintetizar tu Base ahora o responder las que dejaste pendientes.`,
        kb
      );
      return;
    }
  }

  if (nextIdx === -1) {
    updatePersonalityBase({ pendingBotQuestionId: null });
    inputMode = 'idle';
    await flushDatabaseSync().catch(() => {});
    if (synthesizedInTurn) {
      await replySafe(
        ctx,
        [
          `¡Test completado (${pBase.testAnswers.length}/${pBase.testQuestions.length})! Base de Personalidad compilada y activa.`,
          '',
          buildPersonalityText(),
        ].join('\n'),
        buildPersonalityKeyboard()
      );
    } else if (pBase.testAnswers.length > 0) {
      await ctx.reply(
        `¡Test completado (${pBase.testAnswers.length}/${pBase.testQuestions.length})! Compilando tu Base de Personalidad con Gemini...`
      );
      await runSynthesizePersonalityFromBot(ctx);
    } else {
      await replySafe(ctx, buildPersonalityText(), buildPersonalityKeyboard());
    }
    return;
  }

  const q = pBase.testQuestions[nextIdx];
  updatePersonalityBase({ pendingBotQuestionId: q.id });
  inputMode = 'awaiting_personality_answer';
  await flushDatabaseSync().catch(() => {});

  const catLabels: Record<string, string> = {
    identidad: 'Identidad',
    humor: 'Humor / Vacile',
    evasion: 'Evasión (sin inventar)',
    limites: 'Límites / Rechazo',
    grupo_vs_pv: 'Grupo vs PV',
    cierre_tema: 'Cierre de tema / Anti-bucle',
    intereses: 'Intereses reales',
    adaptativo: 'Caso real de tus chats',
  };

  const lines = [
    `Escenario ${nextIdx + 1} de ${pBase.testQuestions.length} · ${catLabels[q.category] || q.category}`,
    '',
    `Contexto: ${q.context}`,
    `Te escriben: "${q.incomingPrompt}"`,
  ];
  if (q.hint) {
    lines.push(`Pista: ${q.hint}`);
  }
  lines.push('', 'Escríbeme abajo exactamente cómo responderías tú:');

  const kb = new InlineKeyboard()
    .text('Saltar pregunta', `pers_skip:${nextIdx}`)
    .text('Sintetizar ahora', 'pers_synthesize')
    .row()
    .text('Cancelar', 'menu_personality');

  await replySafe(ctx, lines.join('\n'), kb);
}

async function runSynthesizePersonalityFromBot(ctx: Context) {
  const job = startTrainingJob({
    source: 'personality_test',
    status: 'analyzing',
    stageLabel: 'Sintetizando Base de Personalidad desde Telegram',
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
      detectedOwner: 'Test Contextual (Bot)',
    });
    await flushDatabaseSync().catch(() => {});

    await replySafe(
      ctx,
      [
        'Base de Personalidad compilada y activa.',
        '',
        buildPersonalityText(),
      ].join('\n'),
      buildPersonalityKeyboard()
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    updateTrainingJob(job.id, {
      status: 'error',
      stageLabel: 'Error sintetizando personalidad',
      errorMessage: msg,
    });
    await replySafe(
      ctx,
      `No se pudo sintetizar la Base de Personalidad: ${msg}`,
      buildPersonalityKeyboard()
    );
  }
}

function buildCoachKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('Otro tema / reto', 'pers_coach_next')
    .text('Sintetizar Base ahora', 'pers_synthesize')
    .row()
    .text('Limpiar charla', 'pers_coach_reset')
    .text('Salir a Personalidad', 'menu_personality');
}

async function startConversationalCoachFromBot(ctx: Context, forceNewPrompt: boolean) {
  const currentProfile = getFullState().styleProfile;
  const pBase = normalizePersonalityBase(currentProfile.personalityBase);
  updatePersonalityBase({
    pendingBotQuestionId: null,
    botCoachingActive: true,
    pendingBotCorrection: null,
  });
  inputMode = 'awaiting_coach_chat';

  const history = pBase.coachConversation ?? [];
  const lastMsg = history[history.length - 1];

  if (!forceNewPrompt && lastMsg && lastMsg.role === 'bot') {
    await replySafe(
      ctx,
      [
        `Modo Entrenamiento Conversacional activo (turnos aprendidos: ${pBase.learnedTurnsCount ?? 0}).`,
        'Todo lo que me respondas aquí entrena tu clon y se sincroniza con la Web.',
        '',
        lastMsg.text,
      ].join('\n'),
      buildCoachKeyboard()
    );
    return;
  }

  try {
    const corpusSamples = await getCorpusTopicSamples(16).catch(() => []);
    const turn = await runConversationalCoachTurn({
      styleProfile: currentProfile,
      corpusSamples,
    });
    const recorded = recordCoachExchange({
      botText: turn.botMessage,
      scenarioContext: turn.scenarioContext,
      extractedInsight: turn.extractedInsight,
      keepBotCoachingActive: true,
    });
    await replySafe(
      ctx,
      [
        `Entrenador Activo (turnos: ${recorded.personalityBase.learnedTurnsCount ?? 0})`,
        '',
        turn.botMessage,
      ].join('\n'),
      buildCoachKeyboard()
    );
  } catch (err: unknown) {
    await replySafe(
      ctx,
      `No se pudo iniciar la charla: ${err instanceof Error ? err.message : String(err)}`,
      buildPersonalityKeyboard()
    );
  }
}

async function handleCoachUserMessageFromBot(ctx: Context, userText: string) {
  try {
    const currentProfile = getFullState().styleProfile;
    const corpusSamples = await getCorpusTopicSamples(16).catch(() => []);
    const turn = await runConversationalCoachTurn({
      styleProfile: currentProfile,
      userMessage: userText,
      corpusSamples,
    });

    const recorded = recordCoachExchange({
      userText,
      botText: turn.botMessage,
      scenarioContext: turn.scenarioContext,
      extractedInsight: turn.extractedInsight,
      extractedRule: turn.extractedRule,
      extractedCatchphrase: turn.extractedCatchphrase,
      extractedInterest: turn.extractedInterest,
      extractedEvasionExample: turn.extractedEvasionExample,
      pairToSave: turn.pairToSave,
      keepBotCoachingActive: true,
    });

    if (turn.pairToSave) {
      await insertCorpusPairsBatch([
        {
          chatId: 'coach-bot',
          chatTitle: 'Entrenamiento Conversacional (Bot)',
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

    let evolvedNotice = '';
    if (recorded.shouldAutoEvolve) {
      try {
        const evoSamples = await getCorpusTopicSamples(20).catch(() => []);
        const evo = await synthesizePersonalityBaseWithGemini({
          styleProfile: getFullState().styleProfile,
          corpusSamples: evoSamples,
        });
        updateStyleProfile({
          personalityBase: { ...evo.personalityBase, botCoachingActive: true },
          catchphrases: evo.cleanedCatchphrases,
          summaryTone: evo.refinedSummaryTone,
          writingTraits: evo.refinedWritingTraits,
        });
        evolvedNotice = '\n[Base de Personalidad auto-evolucionada con tus últimos turnos]';
      } catch {
        // ignore transient error
      }
    }

    await flushDatabaseSync().catch(() => {});
    const lines = [
      `Aprendido (${recorded.personalityBase.learnedTurnsCount ?? 0}): ${turn.extractedInsight}${evolvedNotice}`,
      '',
      turn.botMessage,
    ];
    await replySafe(ctx, lines.join('\n'), buildCoachKeyboard());
  } catch (err: unknown) {
    await replySafe(
      ctx,
      `Error procesando turno: ${err instanceof Error ? err.message : String(err)}`,
      buildCoachKeyboard()
    );
  }
}

async function handleCorrectionReplyFromBot(ctx: Context, betterReply: string) {
  const pBase = normalizePersonalityBase(getFullState().styleProfile.personalityBase);
  const pending = pBase.pendingBotCorrection;
  inputMode = 'idle';
  if (!pending) {
    await replySafe(ctx, 'No había ninguna respuesta pendiente de corregir.', buildMainKeyboard());
    return;
  }

  try {
    const currentProfile = getFullState().styleProfile;
    const learned = await learnFromSimulatorCorrection({
      styleProfile: currentProfile,
      incomingText: pending.incomingText,
      badReply: pending.badReply,
      betterReply,
      chatType: pending.chatType,
    });

    const recorded = recordCorrectionLearning({
      incomingText: pending.incomingText,
      betterReply,
      extractedRule: learned.extractedRule,
      extractedCatchphrase: learned.extractedCatchphrase,
      extractedEvasionExample: learned.extractedEvasionExample,
    });

    await insertCorpusPairsBatch([
      {
        chatId: 'bot-correction',
        chatTitle: 'Corrección desde Bot',
        chatType: pending.chatType === 'Grupo' ? 'Grupo' : 'PV',
        incomingText: pending.incomingText,
        yourReply: betterReply,
        source: 'correction',
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    ]).catch(() => 0);
    await refreshCorpusStatsCache().catch(() => {});
    void runEmbeddingIndexing();

    let evoMsg = '';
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
        evoMsg = '\n(Base de Personalidad auto-evolucionada automáticamente)';
      } catch {
        // ignore transient error
      }
    }

    await flushDatabaseSync().catch(() => {});
    await replySafe(
      ctx,
      [
        `Corrección guardada (${recorded.personalityBase.learnedTurnsCount ?? 0} aprendizajes).`,
        `Regla extraída: ${learned.extractedRule}${evoMsg}`,
        '',
        'Envíame otro mensaje para probar de nuevo el clon o usa /panel.',
      ].join('\n'),
      new InlineKeyboard()
        .text('Probar otro mensaje', 'start_test')
        .text('Panel Principal', 'refresh_panel')
    );
    inputMode = 'awaiting_test_prompt';
  } catch (err: unknown) {
    await replySafe(
      ctx,
      `Error guardando corrección: ${err instanceof Error ? err.message : String(err)}`,
      buildMainKeyboard()
    );
  }
}

async function runClonedTestReply(ctx: Context, prompt: string) {
  const start = Date.now();
  try {
    const { styleProfile, settings } = getFullState();
    const corpusMatches = await searchRelevantCorpusPairs({
      incomingText: prompt,
      chatType: 'Simulador',
      limit: 10,
    }).catch(() => []);

    const generated = await generateStyledReply({
      styleProfile,
      chatType: 'Simulador',
      chatTitle: 'Prueba en Bot de Control',
      senderName: 'Contacto',
      incomingText: prompt,
      recentContext: [],
      corpusMatches,
      enableSemanticMemory: settings.enableSemanticMemory,
      multiBubbleEnabled: settings.multiBubbleEnabled,
      maxBubblesPerReply: settings.maxBubblesPerReply,
    });

    updatePersonalityBase({
      pendingBotCorrection: {
        incomingText: prompt,
        badReply: generated.reply,
        chatType: 'Simulador',
        awaitingText: false,
      },
    });

    appendReplyLog({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      chatType: 'Simulador',
      chatId: 'bot-test',
      chatTitle: 'Prueba desde Telegram',
      senderName: 'Tú (Prueba)',
      incomingText: prompt,
      generatedReply: generated.reply,
      latencyMs: Date.now() - start,
      status: 'simulated',
      bubblesCount: generated.bubbles.length,
    });

    for (const bubble of generated.bubbles) {
      await ctx.reply(bubble);
    }
    const flags = [
      `${Date.now() - start} ms`,
      `${generated.bubbles.length} burbuja(s)`,
      `${generated.usedCorpusPairsCount} pares 57k`,
      `${generated.usedSemanticCount} semánticos`,
    ];
    if (generated.usedPersonalityBase) flags.push('Base ON');
    if (generated.antiLoopTriggered) flags.push('Anti-Bucle ON');

    await replySafe(
      ctx,
      `(Simulación · ${flags.join(' · ')} — envía otro mensaje, corrígeme abajo o /panel)`,
      new InlineKeyboard()
        .text('Corregir cómo debió responder', 'test_fix_last')
        .row()
        .text('Conversar para Entrenar', 'pers_coach_start')
        .text('Panel Principal', 'refresh_panel')
    );
  } catch (err: unknown) {
    await ctx.reply(`Error al generar prueba: ${err instanceof Error ? err.message : String(err)}`);
  }
}
