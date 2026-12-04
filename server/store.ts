import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { isSqlConfigured } from '../src/db/index.ts';
import {
  getCorpusStats,
  getRemoteStateUpdatedAt,
  loadPersistedStateFromDb,
  savePersistedStateToDb,
} from '../src/db/repository.ts';
import {
  blendExplicitStyleMetrics,
  collectExplicitUserReplies,
  createDefaultPersonalityBase,
  indexFewShotExampleEmbeddings,
  normalizePersonalityBase,
  sanitizeCatchphrases,
} from './styleEngine.ts';
import type {
  AppPersistedState,
  BotSettings,
  BrainBackupPayload,
  BusinessConnectionState,
  CoachMessage,
  ContactMemoryEntry,
  CorpusStats,
  CredentialsState,
  FewShotExample,
  PersonalityBase,
  PersonalityTestAnswer,
  ReplyLogEntry,
  RuntimeStatus,
  StyleProfile,
  TrainingJobRecord,
} from './types.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const BACKUP_FILE = path.join(DATA_DIR, 'state.backup.json');

function createDefaultState(): AppPersistedState {
  return {
    credentials: {
      botToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
      ownerTelegramId: process.env.TELEGRAM_OWNER_ID ?? '',
      businessConnection: {
        connectionId: null,
        businessUserId: null,
        userChatId: null,
        isEnabled: false,
        canReply: false,
        connectedAt: null,
        lastInteractionAt: null,
        businessUsername: null,
        businessName: null,
      },
    },
    settings: {
      userbotEnabled: false,
      replyInPrivate: true,
      minDelayMs: 1400,
      maxDelayMs: 3600,
      cooldownSec: 6,
      contextWindowMessages: 8,
      botMode: 'webhook',
      webhookBaseUrl: '',
      webhookSecret: crypto.randomBytes(16).toString('hex'),
      wakeSecret: crypto.randomBytes(16).toString('hex'),
      debounceMs: 2400,
      activeSchedule: {
        enabled: false,
        startHour: '08:00',
        endHour: '23:30',
        timezone: 'America/Havana',
      },
      enableSemanticMemory: true,
      enableMultimodalMedia: true,
      humanReadDelayEnabled: true,
      multiBubbleEnabled: true,
      maxBubblesPerReply: 3,
      interBubbleDelayMs: 950,
      ownerTakeoverPauseSec: 120,
    },
    styleProfile: {
      summaryTone: '',
      writingTraits: [],
      catchphrases: [],
      manualRules: [
        'Responde con naturalidad como en un chat real de Telegram, sin sonar a asistente virtual.',
        'Mantén las respuestas breves y directas salvo que el contexto requiera explicar algo.',
      ],
      metrics: {
        avgWordsPerMessage: 0,
        lowercaseRate: 0,
        trailingPunctuationRate: 0,
        questionMarkRate: 0,
        topEmojis: [],
        commonOpeners: [],
        analyzedMessageCount: 0,
      },
      fewShotExamples: [],
      personalityBase: createDefaultPersonalityBase(),
      lastTrainedAt: null,
      sampleCount: 0,
    },
    replyLogs: [],
    trainingHistory: [],
    contactMemories: [],
  };
}

export const storeEvents = new EventEmitter();

let state: AppPersistedState = loadInitialState();

let runtime: RuntimeStatus = {
  controlBotStatus: 'stopped',
  controlBotUsername: null,
  controlBotError: null,
  webhookActive: false,
  webhookUrl: null,
  sleepState: 'awake',
  lastActivityAt: new Date().toISOString(),
  embeddingIndexInProgress: false,
  activeTrainingJob: null,
  businessConnection: state.credentials.businessConnection || {
    connectionId: null,
    businessUserId: null,
    userChatId: null,
    isEnabled: false,
    canReply: false,
    connectedAt: null,
    lastInteractionAt: null,
    businessUsername: null,
    businessName: null,
  },
};

function normalizeLoadedState(parsed: Partial<AppPersistedState>): AppPersistedState {
  const def = createDefaultState();
  const parsedSettings = (parsed.settings ?? {}) as Partial<BotSettings> & Record<string, unknown>;
  const rawHistory = Array.isArray(parsed.trainingHistory) ? parsed.trainingHistory : [];

  // Mark any stale running training jobs from an interrupted process as error
  const normalizedHistory: TrainingJobRecord[] = rawHistory.map((job) => {
    if (job.status !== 'completed' && job.status !== 'error') {
      return {
        ...job,
        status: 'error',
        stageLabel: 'Interrumpido por reinicio',
        finishedAt: job.finishedAt || new Date().toISOString(),
        errorMessage: job.errorMessage || 'El servidor se reinició antes de completar este trabajo.',
      };
    }
    return job;
  });

  const cleanSettings: BotSettings = {
    userbotEnabled:
      typeof parsedSettings.userbotEnabled === 'boolean'
        ? parsedSettings.userbotEnabled
        : def.settings.userbotEnabled,
    replyInPrivate:
      typeof parsedSettings.replyInPrivate === 'boolean'
        ? parsedSettings.replyInPrivate
        : def.settings.replyInPrivate,
    minDelayMs:
      typeof parsedSettings.minDelayMs === 'number'
        ? parsedSettings.minDelayMs
        : def.settings.minDelayMs,
    maxDelayMs:
      typeof parsedSettings.maxDelayMs === 'number'
        ? parsedSettings.maxDelayMs
        : def.settings.maxDelayMs,
    cooldownSec:
      typeof parsedSettings.cooldownSec === 'number'
        ? parsedSettings.cooldownSec
        : def.settings.cooldownSec,
    contextWindowMessages:
      typeof parsedSettings.contextWindowMessages === 'number'
        ? parsedSettings.contextWindowMessages
        : def.settings.contextWindowMessages,
    botMode:
      parsedSettings.botMode === 'polling' || parsedSettings.botMode === 'webhook'
        ? parsedSettings.botMode
        : def.settings.botMode,
    webhookBaseUrl:
      typeof parsedSettings.webhookBaseUrl === 'string'
        ? parsedSettings.webhookBaseUrl
        : def.settings.webhookBaseUrl,
    webhookSecret:
      typeof parsedSettings.webhookSecret === 'string' && parsedSettings.webhookSecret.trim()
        ? parsedSettings.webhookSecret.trim()
        : def.settings.webhookSecret,
    wakeSecret:
      typeof parsedSettings.wakeSecret === 'string' && parsedSettings.wakeSecret.trim()
        ? parsedSettings.wakeSecret.trim()
        : def.settings.wakeSecret,
    debounceMs:
      typeof parsedSettings.debounceMs === 'number'
        ? parsedSettings.debounceMs
        : def.settings.debounceMs,
    activeSchedule: {
      ...def.settings.activeSchedule,
      ...(parsedSettings.activeSchedule ?? {}),
    },
    enableSemanticMemory:
      typeof parsedSettings.enableSemanticMemory === 'boolean'
        ? parsedSettings.enableSemanticMemory
        : def.settings.enableSemanticMemory,
    enableMultimodalMedia:
      typeof parsedSettings.enableMultimodalMedia === 'boolean'
        ? parsedSettings.enableMultimodalMedia
        : def.settings.enableMultimodalMedia,
    humanReadDelayEnabled:
      typeof parsedSettings.humanReadDelayEnabled === 'boolean'
        ? parsedSettings.humanReadDelayEnabled
        : def.settings.humanReadDelayEnabled,
    multiBubbleEnabled:
      typeof parsedSettings.multiBubbleEnabled === 'boolean'
        ? parsedSettings.multiBubbleEnabled
        : def.settings.multiBubbleEnabled,
    maxBubblesPerReply:
      typeof parsedSettings.maxBubblesPerReply === 'number'
        ? parsedSettings.maxBubblesPerReply
        : def.settings.maxBubblesPerReply,
    interBubbleDelayMs:
      typeof parsedSettings.interBubbleDelayMs === 'number'
        ? parsedSettings.interBubbleDelayMs
        : def.settings.interBubbleDelayMs,
    ownerTakeoverPauseSec:
      typeof parsedSettings.ownerTakeoverPauseSec === 'number' &&
      Number.isFinite(parsedSettings.ownerTakeoverPauseSec)
        ? Math.min(3600, Math.max(0, Math.round(parsedSettings.ownerTakeoverPauseSec)))
        : def.settings.ownerTakeoverPauseSec,
  };

  return {
    credentials: {
      botToken: parsed.credentials?.botToken?.trim() || def.credentials.botToken,
      ownerTelegramId:
        parsed.credentials?.ownerTelegramId?.trim() || def.credentials.ownerTelegramId,
      businessConnection:
        parsed.credentials?.businessConnection || def.credentials.businessConnection,
    },
    settings: cleanSettings,
    styleProfile: backfillExplicitProfileState({
      ...def.styleProfile,
      ...(parsed.styleProfile ?? {}),
      metrics: {
        ...def.styleProfile.metrics,
        ...(parsed.styleProfile?.metrics ?? {}),
      },
      manualRules: parsed.styleProfile?.manualRules ?? def.styleProfile.manualRules,
      catchphrases: sanitizeCatchphrases(parsed.styleProfile?.catchphrases ?? []),
      writingTraits: parsed.styleProfile?.writingTraits ?? [],
      fewShotExamples: parsed.styleProfile?.fewShotExamples ?? [],
      personalityBase: normalizePersonalityBase(parsed.styleProfile?.personalityBase),
    }),
    replyLogs: Array.isArray(parsed.replyLogs) ? parsed.replyLogs : [],
    trainingHistory: normalizedHistory.slice(0, 100),
    contactMemories: Array.isArray(parsed.contactMemories)
      ? parsed.contactMemories.slice(0, 120)
      : [],
  };
}

function mergePinningExplicitExamples(
  explicitToUpsert: FewShotExample[],
  existingExamples: FewShotExample[],
  maxTotal = 240
): FewShotExample[] {
  const seenPrompts = new Set<string>();
  const explicitList: FewShotExample[] = [];
  const passiveList: FewShotExample[] = [];

  const isExplicitSource = (src: FewShotExample['source']) =>
    src === 'correction' || src === 'test' || src === 'coach' || src === 'manual';

  for (const ex of explicitToUpsert) {
    const key = ex.incoming.trim().toLowerCase().slice(0, 80);
    if (!key || seenPrompts.has(key)) continue;
    seenPrompts.add(key);
    explicitList.push(ex);
  }

  for (const ex of existingExamples) {
    const key = ex.incoming.trim().toLowerCase().slice(0, 80);
    if (!key) continue;
    if (isExplicitSource(ex.source)) {
      if (seenPrompts.has(key)) continue;
      seenPrompts.add(key);
      explicitList.push(ex);
    } else {
      passiveList.push(ex);
    }
  }

  const combined = [...explicitList];
  const pairSeen = new Set(
    explicitList.map(
      (e) => `${e.incoming.trim().toLowerCase().slice(0, 45)}::${e.yourReply.trim().toLowerCase().slice(0, 45)}`
    )
  );
  for (const ex of passiveList) {
    const pairKey = `${ex.incoming.trim().toLowerCase().slice(0, 45)}::${ex.yourReply.trim().toLowerCase().slice(0, 45)}`;
    if (pairSeen.has(pairKey)) continue;
    pairSeen.add(pairKey);
    combined.push(ex);
    if (combined.length >= maxTotal) break;
  }
  return combined.slice(0, maxTotal);
}

function backfillExplicitProfileState(profile: StyleProfile): StyleProfile {
  const pBase = normalizePersonalityBase(profile.personalityBase);
  const existingExplicitCount = collectExplicitUserReplies(profile).length;
  if (pBase.testAnswers.length === 0 && existingExplicitCount < 3) {
    return profile;
  }

  const existingIncomingSet = new Set(
    profile.fewShotExamples
      .filter((e) => e.source === 'test' || e.source === 'correction' || e.source === 'coach')
      .map((e) => `${e.incoming.trim().toLowerCase().slice(0, 80)}::${e.yourReply.trim().toLowerCase().slice(0, 80)}`)
  );

  const missingTestExamples: FewShotExample[] = [];
  for (const ans of pBase.testAnswers) {
    const pairKey = `${ans.incomingPrompt.trim().toLowerCase().slice(0, 80)}::${ans.userAnswer.trim().toLowerCase().slice(0, 80)}`;
    if (!existingIncomingSet.has(pairKey)) {
      missingTestExamples.push({
        id: crypto.randomUUID(),
        incoming: ans.incomingPrompt.trim(),
        yourReply: ans.userAnswer.trim(),
        source: 'test',
        createdAt: ans.answeredAt || new Date().toISOString(),
      });
    }
  }

  const nextExamples = mergePinningExplicitExamples(missingTestExamples, profile.fewShotExamples);
  const nextProfile: StyleProfile = {
    ...profile,
    fewShotExamples: nextExamples,
    sampleCount: Math.max(profile.sampleCount, pBase.testAnswers.length),
  };
  const explicitReplies = collectExplicitUserReplies(nextProfile);
  return {
    ...nextProfile,
    metrics:
      explicitReplies.length >= 3
        ? blendExplicitStyleMetrics(nextProfile.metrics, explicitReplies)
        : nextProfile.metrics,
  };
}

function tryReadStateFile(filePath: string): AppPersistedState | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf-8');
  if (!raw.trim()) return null;
  const parsed = JSON.parse(raw) as Partial<AppPersistedState>;
  return normalizeLoadedState(parsed);
}

function loadInitialState(): AppPersistedState {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const primary = tryReadStateFile(STATE_FILE);
    if (primary) {
      return primary;
    }
    const backup = tryReadStateFile(BACKUP_FILE);
    if (backup) {
      console.warn('[Store] state.json no encontrado o vacío; recuperado desde state.backup.json.');
      fs.writeFileSync(STATE_FILE, JSON.stringify(backup), 'utf-8');
      return backup;
    }
    const fresh = createDefaultState();
    fs.writeFileSync(STATE_FILE, JSON.stringify(fresh), 'utf-8');
    return fresh;
  } catch (error) {
    console.error('[Store] Error leyendo state.json, intentando respaldo:', error);
    try {
      const backup = tryReadStateFile(BACKUP_FILE);
      if (backup) return backup;
    } catch {
      // ignore backup read failure
    }
    return createDefaultState();
  }
}

let sqlSyncQueue: Promise<void> = Promise.resolve();
let sqlHydrated = false;
let lastKnownDbUpdatedAtMs = 0;
let pendingLocalSqlWrites = 0;
let lastFreshCheckAtMs = 0;
let corpusStatsCache: CorpusStats = {
  totalPairs: 0,
  pvPairs: 0,
  groupPairs: 0,
  lastIndexedAt: null,
};

export async function refreshCorpusStatsCache(): Promise<CorpusStats> {
  if (!isSqlConfigured()) return corpusStatsCache;
  corpusStatsCache = await getCorpusStats();
  storeEvents.emit('change', getPublicSnapshot());
  return corpusStatsCache;
}

export function getCorpusStatsSnapshot(): CorpusStats {
  return corpusStatsCache;
}

function queueDatabaseSync() {
  if (!isSqlConfigured() || !sqlHydrated) return;
  const snapshotToSave = state;
  pendingLocalSqlWrites += 1;
  sqlSyncQueue = sqlSyncQueue
    .then(async () => {
      const savedMs = await savePersistedStateToDb(snapshotToSave);
      if (savedMs > lastKnownDbUpdatedAtMs) {
        lastKnownDbUpdatedAtMs = savedMs;
      }
    })
    .catch((err) => {
      console.error(
        '[Store] Error sincronizando estado en base de datos:',
        err instanceof Error ? err.message : String(err)
      );
    })
    .finally(() => {
      pendingLocalSqlWrites = Math.max(0, pendingLocalSqlWrites - 1);
    });
}

export async function flushDatabaseSync(): Promise<void> {
  await sqlSyncQueue;
}

export async function syncFromDatabaseIfNewer(force = false): Promise<boolean> {
  if (!isSqlConfigured() || !sqlHydrated) return false;
  if (pendingLocalSqlWrites > 0 || runtime.activeTrainingJob !== null) return false;

  const now = Date.now();
  if (!force && now - lastFreshCheckAtMs < 2000) return false;
  lastFreshCheckAtMs = now;

  try {
    const remoteMs = await getRemoteStateUpdatedAt();
    if (remoteMs && remoteMs > lastKnownDbUpdatedAtMs) {
      await hydrateStoreFromDatabase(true);
      return true;
    }
  } catch {
    // ignore transient freshness check error
  }
  return false;
}

export async function hydrateStoreFromDatabase(forceDbAuthoritative = false): Promise<void> {
  if (!isSqlConfigured()) {
    sqlHydrated = true;
    return;
  }

  try {
    const [dbState, latestCorpusStats] = await Promise.all([
      loadPersistedStateFromDb(),
      getCorpusStats(),
    ]);
    corpusStatsCache = latestCorpusStats;
    if (dbState && dbState.credentials) {
      const normalizedDb = normalizeLoadedState(dbState);
      lastKnownDbUpdatedAtMs = dbState.updatedAt ? dbState.updatedAt.getTime() : Date.now();

      if (forceDbAuthoritative) {
        const nextBusinessConn =
          normalizedDb.credentials.businessConnection?.connectionId
            ? normalizedDb.credentials.businessConnection
            : state.credentials.businessConnection || normalizedDb.credentials.businessConnection;
        state = {
          ...normalizedDb,
          credentials: {
            botToken: normalizedDb.credentials.botToken || state.credentials.botToken,
            ownerTelegramId:
              normalizedDb.credentials.ownerTelegramId || state.credentials.ownerTelegramId,
            businessConnection: nextBusinessConn,
          },
        };
        if (nextBusinessConn) {
          runtime = { ...runtime, businessConnection: nextBusinessConn };
        }
        sqlHydrated = true;
        persistLocalFilesOnly();
        storeEvents.emit('change', getPublicSnapshot());
        return;
      }

      // Merge any env/local values if DB row had empty fields (e.g., partial initial seed)
      const hasMoreLocalSamples =
        state.styleProfile.sampleCount > normalizedDb.styleProfile.sampleCount;
      const mergedBusinessConn =
        normalizedDb.credentials.businessConnection?.connectionId
          ? normalizedDb.credentials.businessConnection
          : state.credentials.businessConnection || normalizedDb.credentials.businessConnection;
      const merged: AppPersistedState = {
        ...normalizedDb,
        credentials: {
          botToken: normalizedDb.credentials.botToken || state.credentials.botToken,
          ownerTelegramId:
            normalizedDb.credentials.ownerTelegramId || state.credentials.ownerTelegramId,
          businessConnection: mergedBusinessConn,
        },
        styleProfile: hasMoreLocalSamples ? state.styleProfile : normalizedDb.styleProfile,
        contactMemories:
          normalizedDb.contactMemories.length >= state.contactMemories.length
            ? normalizedDb.contactMemories
            : state.contactMemories,
        replyLogs:
          normalizedDb.replyLogs.length >= state.replyLogs.length
            ? normalizedDb.replyLogs
            : state.replyLogs,
        trainingHistory:
          normalizedDb.trainingHistory.length >= state.trainingHistory.length
            ? normalizedDb.trainingHistory
            : state.trainingHistory,
      };
      state = merged;
      if (mergedBusinessConn) {
        runtime = { ...runtime, businessConnection: mergedBusinessConn };
      }
      sqlHydrated = true;
      persistLocalFilesOnly();
      if (hasMoreLocalSamples) {
        queueDatabaseSync();
      }
      storeEvents.emit('change', getPublicSnapshot());
      return;
    }

    // First run with empty DB: seed existing local state so nothing is lost
    sqlHydrated = true;
    lastKnownDbUpdatedAtMs = await savePersistedStateToDb(state);
  } catch (err) {
    sqlHydrated = true;
    console.error(
      '[Store] Error hidratando estado desde base de datos:',
      err instanceof Error ? err.message : String(err)
    );
  }
}

function persistLocalFilesOnly() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const payload = JSON.stringify(state);
    const tmpFile = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, payload, 'utf-8');
    fs.renameSync(tmpFile, STATE_FILE);

    const backupTmp = `${BACKUP_FILE}.tmp`;
    fs.writeFileSync(backupTmp, payload, 'utf-8');
    fs.renameSync(backupTmp, BACKUP_FILE);
  } catch (error) {
    console.error('[Store] Error persisting state:', error);
  }
}

function persistState() {
  persistLocalFilesOnly();
  queueDatabaseSync();
  storeEvents.emit('change', getPublicSnapshot());
}

export function getFullState(): AppPersistedState {
  return state;
}

export function getRuntimeStatus(): RuntimeStatus {
  return runtime;
}

export function updateRuntimeStatus(patch: Partial<RuntimeStatus>) {
  runtime = { ...runtime, ...patch };
  storeEvents.emit('change', getPublicSnapshot());
}

export function updateBusinessConnection(patch: Partial<BusinessConnectionState>) {
  const current = state.credentials.businessConnection || {
    connectionId: null,
    businessUserId: null,
    userChatId: null,
    isEnabled: false,
    canReply: false,
    connectedAt: null,
    lastInteractionAt: null,
    businessUsername: null,
    businessName: null,
  };
  const next: BusinessConnectionState = { ...current, ...patch };
  state = {
    ...state,
    credentials: {
      ...state.credentials,
      businessConnection: next,
    },
  };
  runtime = {
    ...runtime,
    businessConnection: next,
  };
  persistState();
}

export function updateCredentials(patch: Partial<CredentialsState>) {
  state = {
    ...state,
    credentials: {
      ...state.credentials,
      ...patch,
      businessConnection:
        patch.businessConnection !== undefined
          ? patch.businessConnection
          : state.credentials.businessConnection,
    },
  };
  if (state.credentials.businessConnection) {
    runtime = {
      ...runtime,
      businessConnection: state.credentials.businessConnection,
    };
  }
  persistState();
}

export function updateSettings(patch: Partial<BotSettings>) {
  state = {
    ...state,
    settings: {
      ...state.settings,
      ...patch,
      activeSchedule: patch.activeSchedule
        ? { ...state.settings.activeSchedule, ...patch.activeSchedule }
        : state.settings.activeSchedule,
    },
  };
  persistState();
}

export function updateStyleProfile(patch: Partial<StyleProfile>) {
  state = {
    ...state,
    styleProfile: {
      ...state.styleProfile,
      ...patch,
      catchphrases:
        patch.catchphrases !== undefined
          ? sanitizeCatchphrases(patch.catchphrases)
          : state.styleProfile.catchphrases,
      personalityBase:
        patch.personalityBase !== undefined
          ? normalizePersonalityBase(patch.personalityBase)
          : normalizePersonalityBase(state.styleProfile.personalityBase),
    },
  };
  persistState();
}

export function updatePersonalityBase(patch: Partial<PersonalityBase>): PersonalityBase {
  const current = normalizePersonalityBase(state.styleProfile.personalityBase);
  const next = normalizePersonalityBase({
    ...current,
    ...patch,
  });
  updateStyleProfile({ personalityBase: next });
  return next;
}

export function savePersonalityTestAnswer(input: {
  questionId: string;
  userAnswer: string;
}): {
  personalityBase: PersonalityBase;
  savedPair: { incoming: string; yourReply: string; chatType: 'PV' | 'Grupo' };
  shouldAutoSynthesize: boolean;
} {
  const currentProfile = state.styleProfile;
  const current = normalizePersonalityBase(currentProfile.personalityBase);
  const question = current.testQuestions.find((q) => q.id === input.questionId);
  if (!question) {
    throw new Error('Escenario del test no encontrado.');
  }
  const cleanAnswer = input.userAnswer.trim();
  if (!cleanAnswer) {
    throw new Error('Escribe tu respuesta antes de continuar.');
  }

  const now = new Date().toISOString();
  const wasAlreadyAnswered = current.testAnswers.some((a) => a.questionId === question.id);
  const entry: PersonalityTestAnswer = {
    questionId: question.id,
    category: question.category,
    context: question.context,
    incomingPrompt: question.incomingPrompt,
    userAnswer: cleanAnswer,
    origin: question.origin,
    answeredAt: now,
  };

  const remaining = current.testAnswers.filter((a) => a.questionId !== question.id);
  const nextAnswers = [...remaining, entry];

  const newExample: FewShotExample = {
    id: crypto.randomUUID(),
    incoming: question.incomingPrompt.trim(),
    yourReply: cleanAnswer,
    source: 'test',
    createdAt: now,
  };

  const nextExamples = mergePinningExplicitExamples([newExample], currentProfile.fewShotExamples);
  const nextBase = normalizePersonalityBase({
    ...current,
    testAnswers: nextAnswers,
  });

  const draftProfile: StyleProfile = {
    ...currentProfile,
    personalityBase: nextBase,
    fewShotExamples: nextExamples,
    sampleCount: currentProfile.sampleCount + (wasAlreadyAnswered ? 0 : 1),
    lastTrainedAt: now,
  };

  const explicitReplies = collectExplicitUserReplies(draftProfile);
  const nextMetrics =
    explicitReplies.length >= 3
      ? blendExplicitStyleMetrics(currentProfile.metrics, explicitReplies)
      : currentProfile.metrics;

  updateStyleProfile({
    personalityBase: nextBase,
    fewShotExamples: nextExamples,
    metrics: nextMetrics,
    sampleCount: draftProfile.sampleCount,
    lastTrainedAt: now,
  });

  const shouldAutoSynthesize =
    (!current.completedAt && nextAnswers.length >= 3) ||
    (nextAnswers.length >= 3 &&
      (nextAnswers.length % 4 === 0 || nextAnswers.length >= current.testQuestions.length));

  return {
    personalityBase: nextBase,
    savedPair: {
      incoming: question.incomingPrompt.trim(),
      yourReply: cleanAnswer,
      chatType: question.category === 'grupo_vs_pv' ? 'Grupo' : 'PV',
    },
    shouldAutoSynthesize,
  };
}

function appendUniqueString(list: string[], value: string | undefined, max: number): string[] {
  const clean = (value || '').trim();
  if (!clean) return list;
  const lower = clean.toLowerCase();
  if (list.some((item) => item.trim().toLowerCase() === lower)) {
    return list;
  }
  return [...list, clean].slice(-max);
}

export function recordCoachExchange(input: {
  userText?: string;
  botText: string;
  scenarioContext?: string;
  extractedInsight?: string;
  extractedRule?: string;
  extractedCatchphrase?: string;
  extractedInterest?: string;
  extractedEvasionExample?: string;
  pairToSave?: { incoming: string; yourReply: string };
  keepBotCoachingActive?: boolean;
}): { personalityBase: PersonalityBase; shouldAutoEvolve: boolean; savedPair: boolean } {
  const currentProfile = state.styleProfile;
  const currentBase = normalizePersonalityBase(currentProfile.personalityBase);
  const now = new Date().toISOString();
  const nextHistory: CoachMessage[] = [...(currentBase.coachConversation ?? [])];

  let learnedIncrement = 0;
  if (input.userText && input.userText.trim()) {
    nextHistory.push({
      id: crypto.randomUUID(),
      role: 'user',
      text: input.userText.trim(),
      extractedInsight: input.extractedInsight?.trim() || undefined,
      timestamp: now,
    });
    learnedIncrement = 1;
  }

  nextHistory.push({
    id: crypto.randomUUID(),
    role: 'bot',
    text: input.botText.trim(),
    scenarioContext: input.scenarioContext?.trim() || undefined,
    timestamp: now,
  });

  const nextLearnedCount = (currentBase.learnedTurnsCount ?? 0) + learnedIncrement;
  const shouldAutoEvolve =
    learnedIncrement > 0 &&
    nextLearnedCount >= 3 &&
    nextLearnedCount % 5 === 0;

  let nextExamples: FewShotExample[] = currentProfile.fewShotExamples;
  let savedPair = false;
  if (input.pairToSave?.incoming && input.pairToSave?.yourReply) {
    nextExamples = mergePinningExplicitExamples(
      [
        {
          id: crypto.randomUUID(),
          incoming: input.pairToSave.incoming.trim(),
          yourReply: input.pairToSave.yourReply.trim(),
          source: 'coach' as const,
          createdAt: now,
        },
      ],
      currentProfile.fewShotExamples
    );
    savedPair = true;
  }

  const nextCatchphrases = input.extractedCatchphrase
    ? sanitizeCatchphrases([input.extractedCatchphrase, ...currentProfile.catchphrases])
    : currentProfile.catchphrases;

  const nextBase = normalizePersonalityBase({
    ...currentBase,
    coachConversation: nextHistory.slice(-30),
    learnedTurnsCount: nextLearnedCount,
    situationalRules: appendUniqueString(currentBase.situationalRules, input.extractedRule, 20),
    realInterestsAndTopics: appendUniqueString(
      currentBase.realInterestsAndTopics,
      input.extractedInterest,
      14
    ),
    evasionExamples: appendUniqueString(
      currentBase.evasionExamples,
      input.extractedEvasionExample,
      10
    ),
    ...(input.keepBotCoachingActive !== undefined
      ? { botCoachingActive: input.keepBotCoachingActive }
      : {}),
  });

  const draftProfile: StyleProfile = {
    ...currentProfile,
    personalityBase: nextBase,
    fewShotExamples: nextExamples,
    catchphrases: nextCatchphrases,
  };
  const explicitReplies = collectExplicitUserReplies(draftProfile);
  const nextMetrics =
    explicitReplies.length >= 3
      ? blendExplicitStyleMetrics(currentProfile.metrics, explicitReplies)
      : currentProfile.metrics;

  updateStyleProfile({
    personalityBase: nextBase,
    fewShotExamples: nextExamples,
    catchphrases: nextCatchphrases,
    metrics: nextMetrics,
    sampleCount: currentProfile.sampleCount + learnedIncrement,
    lastTrainedAt: learnedIncrement > 0 ? now : currentProfile.lastTrainedAt,
  });

  return { personalityBase: nextBase, shouldAutoEvolve, savedPair };
}

export function resetCoachConversation(): PersonalityBase {
  return updatePersonalityBase({
    coachConversation: [],
    botCoachingActive: false,
  });
}

export function recordCorrectionLearning(input: {
  incomingText: string;
  betterReply: string;
  extractedRule: string;
  extractedCatchphrase?: string;
  extractedEvasionExample?: string;
}): { personalityBase: PersonalityBase; shouldAutoEvolve: boolean } {
  const currentProfile = state.styleProfile;
  const currentBase = normalizePersonalityBase(currentProfile.personalityBase);
  const now = new Date().toISOString();

  const nextLearnedCount = (currentBase.learnedTurnsCount ?? 0) + 1;
  const shouldAutoEvolve = nextLearnedCount >= 3 && nextLearnedCount % 5 === 0;

  const nextExamples: FewShotExample[] = mergePinningExplicitExamples(
    [
      {
        id: crypto.randomUUID(),
        incoming: input.incomingText.trim(),
        yourReply: input.betterReply.trim(),
        source: 'correction' as const,
        createdAt: now,
      },
    ],
    currentProfile.fewShotExamples
  );

  const nextCatchphrases = input.extractedCatchphrase
    ? sanitizeCatchphrases([input.extractedCatchphrase, ...currentProfile.catchphrases])
    : currentProfile.catchphrases;

  const nextBase = normalizePersonalityBase({
    ...currentBase,
    learnedTurnsCount: nextLearnedCount,
    pendingBotCorrection: null,
    situationalRules: appendUniqueString(currentBase.situationalRules, input.extractedRule, 20),
    evasionExamples: appendUniqueString(
      currentBase.evasionExamples,
      input.extractedEvasionExample,
      10
    ),
  });

  const draftProfile: StyleProfile = {
    ...currentProfile,
    personalityBase: nextBase,
    fewShotExamples: nextExamples,
    catchphrases: nextCatchphrases,
  };
  const explicitReplies = collectExplicitUserReplies(draftProfile);
  const nextMetrics =
    explicitReplies.length >= 3
      ? blendExplicitStyleMetrics(currentProfile.metrics, explicitReplies)
      : currentProfile.metrics;

  updateStyleProfile({
    personalityBase: nextBase,
    fewShotExamples: nextExamples,
    catchphrases: nextCatchphrases,
    metrics: nextMetrics,
    sampleCount: currentProfile.sampleCount + 1,
    lastTrainedAt: now,
  });

  return { personalityBase: nextBase, shouldAutoEvolve };
}

export function appendReplyLog(entry: ReplyLogEntry) {
  state = {
    ...state,
    replyLogs: [entry, ...state.replyLogs.filter((l) => l.id !== entry.id)].slice(0, 200),
  };
  persistState();
}

export function upsertReplyLog(entry: ReplyLogEntry) {
  appendReplyLog(entry);
}

export function patchReplyLog(id: string, patch: Partial<ReplyLogEntry>): boolean {
  const idx = state.replyLogs.findIndex((l) => l.id === id);
  if (idx === -1) return false;
  const updated = { ...state.replyLogs[idx], ...patch };
  state = {
    ...state,
    replyLogs: state.replyLogs.map((l) => (l.id === id ? updated : l)),
  };
  persistState();
  return true;
}

export function clearReplyLogs() {
  state = {
    ...state,
    replyLogs: [],
  };
  persistState();
}

let embeddingIndexRunning = false;

export async function runEmbeddingIndexing(): Promise<{ indexed: number; total: number }> {
  const current = state.styleProfile;
  if (embeddingIndexRunning) {
    const ready = current.fewShotExamples.filter((e) => e.embedding?.length).length;
    return { indexed: ready, total: current.fewShotExamples.length };
  }

  embeddingIndexRunning = true;
  updateRuntimeStatus({ embeddingIndexInProgress: true });
  try {
    const { updatedExamples, newlyIndexed } = await indexFewShotExampleEmbeddings(
      state.styleProfile.fewShotExamples
    );
    if (newlyIndexed > 0) {
      updateStyleProfile({ fewShotExamples: updatedExamples });
    }
    const ready = updatedExamples.filter((e) => e.embedding?.length).length;
    return { indexed: ready, total: updatedExamples.length };
  } finally {
    embeddingIndexRunning = false;
    updateRuntimeStatus({ embeddingIndexInProgress: false });
  }
}

export function startTrainingJob(
  initial: Omit<TrainingJobRecord, 'id' | 'startedAt' | 'finishedAt' | 'durationMs'>
): TrainingJobRecord {
  const job: TrainingJobRecord = {
    ...initial,
    id: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: 0,
  };
  runtime = {
    ...runtime,
    activeTrainingJob: job,
  };
  state = {
    ...state,
    trainingHistory: [job, ...state.trainingHistory].slice(0, 100),
  };
  persistState();
  return job;
}

export function updateTrainingJob(jobId: string, patch: Partial<TrainingJobRecord>) {
  const existing = state.trainingHistory.find((j) => j.id === jobId) ?? runtime.activeTrainingJob;
  if (!existing) return;

  const updated: TrainingJobRecord = {
    ...existing,
    ...patch,
    durationMs: Date.now() - new Date(existing.startedAt).getTime(),
  };

  const isTerminal = updated.status === 'completed' || updated.status === 'error';
  if (isTerminal && !updated.finishedAt) {
    updated.finishedAt = new Date().toISOString();
  }

  runtime = {
    ...runtime,
    activeTrainingJob: isTerminal ? null : updated,
  };

  const existsInHistory = state.trainingHistory.some((j) => j.id === jobId);
  state = {
    ...state,
    trainingHistory: existsInHistory
      ? state.trainingHistory.map((j) => (j.id === jobId ? updated : j))
      : [updated, ...state.trainingHistory].slice(0, 100),
  };

  // Persist immediately on terminal states or important stage changes; emit SSE always
  if (isTerminal || patch.status !== undefined) {
    persistState();
  } else {
    storeEvents.emit('change', getPublicSnapshot());
  }
}

export function getContactMemory(chatId: string): ContactMemoryEntry | undefined {
  return state.contactMemories.find((c) => c.chatId === chatId);
}

export function upsertContactMemory(params: {
  chatId: string;
  contactName: string;
  chatType: 'PV' | 'Grupo';
  relationshipHint?: string;
  toneOverride?: string;
  newFacts?: string[];
  incrementInteraction?: boolean;
}): ContactMemoryEntry {
  const existing = state.contactMemories.find((c) => c.chatId === params.chatId);
  const incomingFacts = (params.newFacts || []).map((f) => f.trim()).filter(Boolean);

  // Merge deduplicated facts (case-insensitive), keeping most recent up to 15
  const seen = new Set<string>();
  const mergedFacts: string[] = [];
  for (const f of [...incomingFacts, ...(existing?.facts ?? [])]) {
    const key = f.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    mergedFacts.push(f);
    if (mergedFacts.length >= 15) break;
  }

  const nextEntry: ContactMemoryEntry = {
    chatId: params.chatId,
    contactName: params.contactName.trim() || existing?.contactName || 'Contacto',
    chatType: params.chatType,
    relationshipHint:
      params.relationshipHint?.trim() || existing?.relationshipHint || '',
    toneOverride: params.toneOverride?.trim() || existing?.toneOverride || '',
    facts: mergedFacts,
    interactionCount:
      (existing?.interactionCount ?? 0) + (params.incrementInteraction === false ? 0 : 1),
    lastInteractionAt: new Date().toISOString(),
  };

  const remaining = state.contactMemories.filter((c) => c.chatId !== params.chatId);
  state = {
    ...state,
    contactMemories: [nextEntry, ...remaining].slice(0, 120),
  };
  persistState();
  return nextEntry;
}

export function updateContactMemoryFacts(
  chatId: string,
  patch: { relationshipHint?: string; toneOverride?: string; facts?: string[] }
): ContactMemoryEntry | null {
  const existing = state.contactMemories.find((c) => c.chatId === chatId);
  if (!existing) return null;

  const updated: ContactMemoryEntry = {
    ...existing,
    relationshipHint:
      patch.relationshipHint !== undefined
        ? patch.relationshipHint.trim()
        : existing.relationshipHint,
    toneOverride:
      patch.toneOverride !== undefined ? patch.toneOverride.trim() : existing.toneOverride,
    facts: Array.isArray(patch.facts)
      ? patch.facts.map((f) => f.trim()).filter(Boolean).slice(0, 15)
      : existing.facts,
  };

  state = {
    ...state,
    contactMemories: state.contactMemories.map((c) => (c.chatId === chatId ? updated : c)),
  };
  persistState();
  return updated;
}

export function deleteContactMemory(chatId: string) {
  state = {
    ...state,
    contactMemories: state.contactMemories.filter((c) => c.chatId !== chatId),
  };
  persistState();
}

export function exportBrainBackup(): BrainBackupPayload {
  const s = state.settings;
  return {
    version: 4,
    exportedAt: new Date().toISOString(),
    styleProfile: state.styleProfile,
    trainingHistory: state.trainingHistory,
    contactMemories: state.contactMemories,
    safeSettings: {
      replyInPrivate: s.replyInPrivate,
      minDelayMs: s.minDelayMs,
      maxDelayMs: s.maxDelayMs,
      cooldownSec: s.cooldownSec,
      contextWindowMessages: s.contextWindowMessages,
      debounceMs: s.debounceMs,
      activeSchedule: s.activeSchedule,
      enableSemanticMemory: s.enableSemanticMemory,
      enableMultimodalMedia: s.enableMultimodalMedia,
      humanReadDelayEnabled: s.humanReadDelayEnabled,
      multiBubbleEnabled: s.multiBubbleEnabled,
      maxBubblesPerReply: s.maxBubblesPerReply,
      interBubbleDelayMs: s.interBubbleDelayMs,
      ownerTakeoverPauseSec: s.ownerTakeoverPauseSec,
    },
  };
}

export function importBrainBackup(payload: unknown): {
  restoredSamples: number;
  restoredExamples: number;
} {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Archivo de respaldo inválido.');
  }
  const obj = payload as Partial<BrainBackupPayload>;
  if (!obj.styleProfile || typeof obj.styleProfile !== 'object') {
    throw new Error('El respaldo no contiene un objeto styleProfile válido.');
  }

  const def = createDefaultState();
  const nextProfile: StyleProfile = {
    ...def.styleProfile,
    ...obj.styleProfile,
    metrics: {
      ...def.styleProfile.metrics,
      ...(obj.styleProfile.metrics ?? {}),
    },
    manualRules: Array.isArray(obj.styleProfile.manualRules)
      ? obj.styleProfile.manualRules
      : state.styleProfile.manualRules,
    catchphrases: Array.isArray(obj.styleProfile.catchphrases)
      ? obj.styleProfile.catchphrases
      : [],
    writingTraits: Array.isArray(obj.styleProfile.writingTraits)
      ? obj.styleProfile.writingTraits
      : [],
    fewShotExamples: Array.isArray(obj.styleProfile.fewShotExamples)
      ? obj.styleProfile.fewShotExamples.slice(0, 120)
      : [],
  };

  state = {
    ...state,
    styleProfile: nextProfile,
    settings: obj.safeSettings
      ? {
          ...state.settings,
          ...obj.safeSettings,
          activeSchedule: obj.safeSettings.activeSchedule
            ? { ...state.settings.activeSchedule, ...obj.safeSettings.activeSchedule }
            : state.settings.activeSchedule,
        }
      : state.settings,
    trainingHistory: Array.isArray(obj.trainingHistory)
      ? [...obj.trainingHistory, ...state.trainingHistory].slice(0, 100)
      : state.trainingHistory,
    contactMemories: Array.isArray(obj.contactMemories)
      ? obj.contactMemories.slice(0, 120)
      : state.contactMemories,
  };
  persistState();

  return {
    restoredSamples: nextProfile.sampleCount,
    restoredExamples: nextProfile.fewShotExamples.length,
  };
}

function maskSecret(val: string): string {
  if (!val) return '';
  if (val.length <= 8) return '••••••••';
  return `${val.slice(0, 4)}••••${val.slice(-4)}`;
}

export function getPublicSnapshot() {
  const examples = state.styleProfile.fewShotExamples;
  const indexedCount = examples.filter(
    (ex) => Array.isArray(ex.embedding) && ex.embedding.length > 0
  ).length;

  // Strip heavy embedding float arrays from SSE/REST public snapshot
  const lightweightExamples = examples.map(({ embedding, ...rest }) => ({
    ...rest,
    hasEmbedding: Array.isArray(embedding) && embedding.length > 0,
  }));

  return {
    credentialsStatus: {
      hasBotToken: Boolean(state.credentials.botToken),
      botTokenMasked: maskSecret(state.credentials.botToken),
      ownerTelegramId: state.credentials.ownerTelegramId,
      businessConnection: state.credentials.businessConnection || runtime.businessConnection,
    },
    settings: state.settings,
    styleProfile: {
      ...state.styleProfile,
      fewShotExamples: lightweightExamples,
    },
    replyLogs: state.replyLogs,
    trainingHistory: state.trainingHistory,
    contactMemories: state.contactMemories,
    embeddingStats: {
      indexedCount,
      totalCount: examples.length,
    },
    corpusStats: corpusStatsCache,
    runtime,
  };
}
