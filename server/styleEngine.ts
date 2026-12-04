import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import crypto from 'node:crypto';
import type {
  ActiveSchedule,
  CoachMessage,
  ContactMemoryEntry,
  CorpusPairEntry,
  FewShotExample,
  PendingBotCorrection,
  PersonalityBase,
  PersonalityFacets,
  PersonalityQuestionCategory,
  PersonalityTestAnswer,
  PersonalityTestQuestion,
  StyleMetrics,
  StyleProfile,
  TrainingSource,
} from './types.ts';

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY no está configurada en los secretos del entorno.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const modelCooldownUntil = new Map<string, number>();

export function getGeminiQuotaCooldownUntil(): number {
  const now = Date.now();
  const hUntil = modelCooldownUntil.get('gemini-4-hydrogen') ?? 0;
  const liteUntil = modelCooldownUntil.get('gemini-3.1-flash-lite') ?? 0;
  if (hUntil > now && liteUntil > now) {
    return Math.min(hUntil, liteUntil);
  }
  return 0;
}

function parseQuotaInfo(err: unknown): {
  isQuotaOrRate: boolean;
  isDailyExhausted: boolean;
  retryDelayMs: number;
  modelName?: string;
} {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  const isQuotaOrRate =
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('quota') ||
    lower.includes('rate limit');

  if (!isQuotaOrRate) {
    return { isQuotaOrRate: false, isDailyExhausted: false, retryDelayMs: 0 };
  }

  let retryDelayMs = 0;
  const retryMatch = msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i) || msg.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+)/i);
  if (retryMatch) {
    if (retryMatch.length === 2) {
      retryDelayMs = Number(retryMatch[1]) * 1000;
    } else {
      const h = Number(retryMatch[1] || 0);
      const m = Number(retryMatch[2] || 0);
      const s = Number(retryMatch[3] || 0);
      retryDelayMs = (h * 3600 + m * 60 + s) * 1000;
    }
  }

  const isDailyExhausted =
    lower.includes('perday') ||
    lower.includes('per day') ||
    lower.includes('freetier') ||
    lower.includes('free_tier') ||
    retryDelayMs > 120_000;

  const modelMatch = msg.match(/"model"\s*:\s*"([^"]+)"/i);
  return {
    isQuotaOrRate: true,
    isDailyExhausted,
    retryDelayMs,
    modelName: modelMatch?.[1],
  };
}

function isOverloadOrTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  return (
    msg.includes('503') ||
    msg.includes('502') ||
    msg.includes('504') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('DEADLINE_EXCEEDED') ||
    msg.includes('EMPTY_GEMINI_RESPONSE') ||
    msg.includes('GEMINI_TIMEOUT') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout')
  );
}

function formatReadableGeminiError(err: unknown, attemptedCount = 2): Error {
  const info = parseQuotaInfo(err);
  if (info.isQuotaOrRate) {
    const waitHours = info.retryDelayMs > 3600_000 ? ` (~${Math.ceil(info.retryDelayMs / 3600_000)}h)` : '';
    return new Error(
      `Cuota de Gemini API agotada (429 RESOURCE_EXHAUSTED${waitHours}). Cambia a una API key con facturación en Settings > Secrets o espera al reinicio de cuota.`
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('EMPTY_GEMINI_RESPONSE')) {
    return new Error('Gemini devolvió una respuesta vacía tras intentar el modelo de respaldo.');
  }
  if (msg.includes('GEMINI_TIMEOUT')) {
    return new Error(
      attemptedCount > 1
        ? 'Gemini tardó demasiado en responder (timeout) tras intentar primario y respaldo.'
        : 'Gemini tardó demasiado en responder (timeout).'
    );
  }
  if (msg.includes('503') || msg.includes('UNAVAILABLE') || msg.toLowerCase().includes('high demand')) {
    return new Error('Los modelos de Gemini están temporalmente saturados (503 UNAVAILABLE).');
  }
  return err instanceof Error ? err : new Error(msg);
}

async function withAttemptTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`GEMINI_TIMEOUT (${label} > ${Math.round(timeoutMs / 1000)}s)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withRetry<T>(
  fn: () => Promise<T>,
  retries = 1,
  baseDelayMs = 450
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastError = err;
      const quota = parseQuotaInfo(err);
      // Never sleep/retry on daily quota exhaustion or timeouts — fail fast so model fallback runs immediately
      const msg = err instanceof Error ? err.message : String(err);
      if (quota.isDailyExhausted || msg.includes('GEMINI_TIMEOUT') || msg.includes('EMPTY_GEMINI_RESPONSE')) {
        throw err;
      }
      const isTransient = isOverloadOrTransientError(err) || quota.isQuotaOrRate;
      if (!isTransient || attempt === retries) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 180);
      await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt) + jitter));
    }
  }
  throw lastError;
}

type TextModelId = 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite';

async function callSingleModelAttempt(
  ai: GoogleGenAI,
  params: {
    model: TextModelId;
    contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'];
    config?: Record<string, unknown>;
    timeoutMs: number;
    requireNonEmpty: boolean;
    retries: number;
    externalAbortSignal?: AbortSignal;
  }
) {
  const { model, contents, config, timeoutMs, requireNonEmpty, retries, externalAbortSignal } = params;
  const thinkingLevel =
    model === 'gemini-3.1-flash-lite' ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW;

  try {
    return await withRetry(
      async () => {
        if (externalAbortSignal?.aborted) {
          throw new Error('HEDGED_CANCELLED');
        }
        const res = await withAttemptTimeout(
          (timeoutSignal) => {
            const combined = externalAbortSignal
              ? AbortSignal.any([timeoutSignal, externalAbortSignal])
              : timeoutSignal;
            return ai.models.generateContent({
              model,
              contents,
              config: {
                ...(config ?? {}),
                abortSignal: combined,
                thinkingConfig: { thinkingLevel },
              },
            });
          },
          timeoutMs,
          model
        );
        if (requireNonEmpty && !(res.text ?? '').trim()) {
          const finishReason = res.candidates?.[0]?.finishReason;
          console.warn(
            `[Gemini] ${model} devolvió texto vacío (finishReason=${String(finishReason ?? 'unknown')}).`
          );
          throw new Error('EMPTY_GEMINI_RESPONSE');
        }
        return res;
      },
      retries,
      700
    );
  } catch (err: unknown) {
    if (externalAbortSignal?.aborted || (err instanceof Error && err.message === 'HEDGED_CANCELLED')) {
      throw new Error('HEDGED_CANCELLED');
    }
    const quota = parseQuotaInfo(err);
    if (quota.isQuotaOrRate) {
      const blockMs = quota.isDailyExhausted
        ? Math.min(Math.max(quota.retryDelayMs || 3600_000, 15 * 60_000), 12 * 3600_000)
        : 90_000;
      modelCooldownUntil.set(model, Date.now() + blockMs);
      console.warn(
        `[Gemini] Cuota alcanzada en ${model}; bloqueado ${Math.round(blockMs / 60_000)}m.`
      );
    } else if (isOverloadOrTransientError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('EMPTY_GEMINI_RESPONSE')) {
        modelCooldownUntil.set(model, Date.now() + 5 * 60_000);
      }
    }
    throw err;
  }
}

async function generateContentHedged(
  ai: GoogleGenAI,
  params: {
    contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'];
    config?: Record<string, unknown>;
    candidates: TextModelId[];
    timeoutMs: number;
    requireNonEmpty: boolean;
    hedgeDelayMs?: number;
  }
) {
  const { contents, config, candidates, timeoutMs, requireNonEmpty, hedgeDelayMs = 3_200 } = params;
  const primary = candidates[0];
  const backup = candidates[1];

  // Single candidate path (e.g. primary already in cooldown)
  if (!backup) {
    try {
      return await callSingleModelAttempt(ai, {
        model: primary,
        contents,
        config,
        timeoutMs,
        requireNonEmpty,
        retries: 2,
      });
    } catch (err) {
      throw formatReadableGeminiError(err, 1);
    }
  }

  return await new Promise<Awaited<ReturnType<GoogleGenAI['models']['generateContent']>>>((resolve, reject) => {
    const primaryAbort = new AbortController();
    const backupAbort = new AbortController();
    let settled = false;
    let backupStarted = false;
    let pendingCount = 1;
    let lastErr: unknown;
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (hedgeTimer) {
        clearTimeout(hedgeTimer);
        hedgeTimer = undefined;
      }
    };

    const launchBackup = (reason: string) => {
      if (settled || backupStarted) return;
      backupStarted = true;
      pendingCount += 1;
      console.warn(`[Gemini] Lanzando modelo paralelo ${backup} (${reason})...`);
      void callSingleModelAttempt(ai, {
        model: backup,
        contents,
        config,
        timeoutMs,
        requireNonEmpty,
        retries: 1,
        externalAbortSignal: backupAbort.signal,
      }).then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          primaryAbort.abort();
          resolve(res);
        },
        (err) => {
          pendingCount -= 1;
          if (settled) return;
          if (!(err instanceof Error && err.message === 'HEDGED_CANCELLED')) {
            lastErr = err;
          }
          if (pendingCount <= 0) {
            settled = true;
            cleanup();
            reject(formatReadableGeminiError(lastErr, 2));
          }
        }
      );
    };

    hedgeTimer = setTimeout(() => {
      launchBackup(`${primary} > ${hedgeDelayMs}ms`);
    }, hedgeDelayMs);

    void callSingleModelAttempt(ai, {
      model: primary,
      contents,
      config,
      timeoutMs,
      requireNonEmpty,
      retries: 0,
      externalAbortSignal: primaryAbort.signal,
    }).then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        backupAbort.abort();
        resolve(res);
      },
      (err) => {
        pendingCount -= 1;
        if (settled) return;
        if (!(err instanceof Error && err.message === 'HEDGED_CANCELLED')) {
          lastErr = err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (!backupStarted && (isOverloadOrTransientError(err) || parseQuotaInfo(err).isQuotaOrRate)) {
          cleanup();
          launchBackup(`${primary} falló: ${msg.slice(0, 80)}`);
          return;
        }
        if (pendingCount <= 0) {
          settled = true;
          cleanup();
          reject(formatReadableGeminiError(lastErr, backupStarted ? 2 : 1));
        }
      }
    );
  });
}

async function generateContentWithFallback(
  ai: GoogleGenAI,
  params: {
    contents: Parameters<GoogleGenAI['models']['generateContent']>[0]['contents'];
    config?: Record<string, unknown>;
    preferredModels?: TextModelId[];
    timeoutMs?: number;
    requireNonEmptyText?: boolean;
    fastFailover?: boolean;
  }
) {
  const models: TextModelId[] = params.preferredModels ?? [
    'gemini-4-hydrogen',
    'gemini-3.1-flash-lite',
  ];
  const now = Date.now();
  const activeModels = models.filter((m) => (modelCooldownUntil.get(m) ?? 0) <= now);
  // If all models are in cooldown, try the lightest/earliest-recovering model first
  const candidates =
    activeModels.length > 0
      ? activeModels
      : [...models].sort((a, b) => {
          const aExp = modelCooldownUntil.get(a) ?? 0;
          const bExp = modelCooldownUntil.get(b) ?? 0;
          if (Math.abs(aExp - bExp) > 15_000) return aExp - bExp;
          return a === 'gemini-3.1-flash-lite' ? -1 : b === 'gemini-3.1-flash-lite' ? 1 : 0;
        });

  const timeoutMs = params.timeoutMs ?? (params.fastFailover ? 10_500 : 22_000);
  const requireNonEmpty = params.requireNonEmptyText ?? true;

  if (params.fastFailover) {
    return await generateContentHedged(ai, {
      contents: params.contents,
      config: params.config,
      candidates,
      timeoutMs,
      requireNonEmpty,
      hedgeDelayMs: 1_100,
    });
  }

  let lastErr: unknown;
  let attemptsCount = 0;
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const hasFallbackNext = i < candidates.length - 1;
    attemptsCount += 1;
    try {
      return await callSingleModelAttempt(ai, {
        model,
        contents: params.contents,
        config: params.config,
        timeoutMs,
        requireNonEmpty,
        retries: hasFallbackNext ? 1 : 2,
      });
    } catch (err: unknown) {
      lastErr = err;
      const quota = parseQuotaInfo(err);
      if (hasFallbackNext && (quota.isQuotaOrRate || isOverloadOrTransientError(err))) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[Gemini] ${model} falló (${msg.slice(0, 120)}); cambiando a fallback ${candidates[i + 1]}...`
        );
        continue;
      }
      throw formatReadableGeminiError(err, attemptsCount);
    }
  }

  throw formatReadableGeminiError(lastErr, attemptsCount);
}

export function redactSensitiveInfo(text: string): { cleaned: string; redactedCount: number } {
  let cleaned = text;
  let redactedCount = 0;

  const patterns: Array<{ regex: RegExp; replacement: string }> = [
    // Telegram bot tokens or generic API keys
    { regex: /\b\d{8,12}:[A-Za-z0-9_-]{30,50}\b/g, replacement: '[TOKEN]' },
    { regex: /\b(?:sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b/g, replacement: '[API_KEY]' },
    // Emails
    { regex: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, replacement: '[EMAIL]' },
    // International phone numbers (e.g. +53..., +52..., +1...)
    { regex: /(?<!\w)\+\d[\d\s-]{7,16}\d(?!\w)/g, replacement: '[TEL]' },
    // Credit/debit card-like 13-19 digit groups
    { regex: /\b(?:\d[ -]*?){13,19}\b/g, replacement: '[CARD]' },
    // Verification / OTP codes when preceded by keyword
    {
      regex: /\b(c[oó]digo|code|otp|pin|clave|2fa|password|contrase[nñ]a)\s*[:\-]?\s*([A-Za-z0-9]{4,12})\b/gi,
      replacement: '$1: [OCULTO]',
    },
  ];

  for (const { regex, replacement } of patterns) {
    cleaned = cleaned.replace(regex, (...args) => {
      redactedCount += 1;
      if (replacement.includes('$1') && typeof args[1] === 'string') {
        return `${args[1]}: [OCULTO]`;
      }
      return replacement;
    });
  }

  return { cleaned: cleaned.trim(), redactedCount };
}

export interface RawTelegramMessage {
  id?: number;
  type?: string;
  date?: string;
  date_unixtime?: string;
  from?: string;
  from_id?: string;
  text?: string | Array<string | { type?: string; text?: string }>;
}

export interface SenderCandidate {
  fromId: string;
  name: string;
  count: number;
}

export interface ExtractedPair {
  incoming: string;
  yourReply: string;
}

export function normalizeTelegramText(
  text: string | Array<string | { type?: string; text?: string }> | undefined
): string {
  if (!text) return '';
  if (typeof text === 'string') return text.trim();
  if (Array.isArray(text)) {
    return text
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('')
      .trim();
  }
  return '';
}

function collectChatLists(jsonData: unknown): RawTelegramMessage[][] {
  if (!jsonData || typeof jsonData !== 'object') return [];
  const data = jsonData as Record<string, unknown>;

  if (Array.isArray(data.messages)) {
    return [data.messages as RawTelegramMessage[]];
  }

  if (
    data.chats &&
    typeof data.chats === 'object' &&
    Array.isArray((data.chats as Record<string, unknown>).list)
  ) {
    const list = (data.chats as { list: Array<{ messages?: RawTelegramMessage[] }> }).list;
    return list
      .filter((c) => Array.isArray(c.messages))
      .map((c) => c.messages as RawTelegramMessage[]);
  }

  return [];
}

export function inspectTelegramExportSenders(jsonData: unknown): SenderCandidate[] {
  const chats = collectChatLists(jsonData);
  const counts = new Map<string, SenderCandidate>();

  for (const messages of chats) {
    for (const msg of messages) {
      if (msg.type !== 'message') continue;
      const body = normalizeTelegramText(msg.text);
      if (!body) continue;
      const fromId = String(msg.from_id || msg.from || 'unknown');
      const name = String(msg.from || msg.from_id || 'Usuario');
      const existing = counts.get(fromId);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(fromId, { fromId, name, count: 1 });
      }
    }
  }

  return Array.from(counts.values())
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);
}

export function extractFromTelegramExport(
  jsonData: unknown,
  ownerHint?: string
): {
  ownerMessages: string[];
  pairs: ExtractedPair[];
  detectedOwner: string;
  piiRedactedCount: number;
} {
  const chats = collectChatLists(jsonData);
  if (chats.length === 0) {
    throw new Error(
      'El archivo JSON no tiene la estructura de exportación de Telegram Desktop (faltan "messages" o "chats.list").'
    );
  }

  const senders = inspectTelegramExportSenders(jsonData);
  if (senders.length === 0) {
    throw new Error('No se encontraron mensajes de texto válidos en el historial.');
  }

  let targetFromId = senders[0].fromId;
  let targetName = senders[0].name;

  if (ownerHint && ownerHint.trim()) {
    const hint = ownerHint.trim().toLowerCase();
    const matched = senders.find(
      (s) =>
        s.fromId.toLowerCase() === hint ||
        s.name.toLowerCase().includes(hint) ||
        s.fromId.toLowerCase().includes(hint)
    );
    if (matched) {
      targetFromId = matched.fromId;
      targetName = matched.name;
    }
  }

  const ownerMessages: string[] = [];
  const pairs: ExtractedPair[] = [];
  let piiRedactedCount = 0;

  // Turn-merging inspired by Doppelganger: collapse consecutive short bubbles from same sender
  for (const messages of chats) {
    const turns: Array<{ isOwner: boolean; text: string }> = [];

    for (const msg of messages) {
      if (msg.type !== 'message') continue;
      const rawText = normalizeTelegramText(msg.text);
      if (!rawText || rawText.length > 500) continue;

      const { cleaned, redactedCount } = redactSensitiveInfo(rawText);
      piiRedactedCount += redactedCount;
      if (!cleaned) continue;

      const currId = String(msg.from_id || msg.from || '');
      const isOwner = currId === targetFromId || msg.from === targetName;

      const prevTurn = turns[turns.length - 1];
      if (prevTurn && prevTurn.isOwner === isOwner && prevTurn.text.length + cleaned.length < 420) {
        prevTurn.text = `${prevTurn.text}\n${cleaned}`;
      } else {
        turns.push({ isOwner, text: cleaned });
      }
    }

    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      if (!turn.isOwner) continue;
      ownerMessages.push(turn.text);
      if (i > 0 && !turns[i - 1].isOwner && turns[i - 1].text.length <= 400) {
        pairs.push({
          incoming: turns[i - 1].text,
          yourReply: turn.text,
        });
      }
    }
  }

  return {
    ownerMessages,
    pairs,
    detectedOwner: targetName,
    piiRedactedCount,
  };
}

const EMOJI_REGEX = /\p{Extended_Pictographic}/gu;

export function computeStyleMetrics(messages: string[]): StyleMetrics {
  const valid = messages.map((m) => m.trim()).filter((m) => m.length > 0);
  if (valid.length === 0) {
    return {
      avgWordsPerMessage: 0,
      lowercaseRate: 0,
      trailingPunctuationRate: 0,
      questionMarkRate: 0,
      topEmojis: [],
      commonOpeners: [],
      analyzedMessageCount: 0,
    };
  }

  let totalWords = 0;
  let lowercaseStartCount = 0;
  let trailingPunctCount = 0;
  let questionMarkCount = 0;
  const emojiCounts = new Map<string, number>();
  const openerCounts = new Map<string, number>();

  for (const msg of valid) {
    const words = msg.split(/\s+/).filter(Boolean);
    totalWords += words.length;

    const firstChar = msg[0];
    if (firstChar && firstChar === firstChar.toLowerCase() && firstChar !== firstChar.toUpperCase()) {
      lowercaseStartCount += 1;
    }

    if (/[.!]$/.test(msg)) {
      trailingPunctCount += 1;
    }

    if (msg.includes('?')) {
      questionMarkCount += 1;
    }

    const emojis = msg.match(EMOJI_REGEX);
    if (emojis) {
      for (const e of emojis) {
        emojiCounts.set(e, (emojiCounts.get(e) ?? 0) + 1);
      }
    }

    if (words.length >= 1) {
      const opener = words[0].toLowerCase().replace(/[^a-záéíóúñü0-9]/gi, '');
      if (opener.length >= 2 && opener.length <= 14) {
        openerCounts.set(opener, (openerCounts.get(opener) ?? 0) + 1);
      }
    }
  }

  const topEmojis = Array.from(emojiCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([emoji]) => emoji);

  const commonOpeners = Array.from(openerCounts.entries())
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([word]) => word);

  return {
    avgWordsPerMessage: Number((totalWords / valid.length).toFixed(1)),
    lowercaseRate: Number((lowercaseStartCount / valid.length).toFixed(2)),
    trailingPunctuationRate: Number((trailingPunctCount / valid.length).toFixed(2)),
    questionMarkRate: Number((questionMarkCount / valid.length).toFixed(2)),
    topEmojis,
    commonOpeners,
    analyzedMessageCount: valid.length,
  };
}

export function collectExplicitUserReplies(styleProfile: StyleProfile): string[] {
  const pBase = normalizePersonalityBase(styleProfile.personalityBase);
  const seen = new Set<string>();
  const collected: string[] = [];

  const pushUnique = (raw: string | undefined) => {
    const clean = (raw || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(clean);
  };

  for (const a of pBase.testAnswers) {
    pushUnique(a.userAnswer);
  }
  for (const m of pBase.coachConversation ?? []) {
    if (m.role === 'user') pushUnique(m.text);
  }
  for (const ex of styleProfile.fewShotExamples) {
    if (
      ex.source === 'correction' ||
      ex.source === 'test' ||
      ex.source === 'coach' ||
      ex.source === 'manual'
    ) {
      pushUnique(ex.yourReply);
    }
  }

  return collected;
}

export function blendExplicitStyleMetrics(
  historical: StyleMetrics,
  explicitReplies: string[]
): StyleMetrics {
  const exp = computeStyleMetrics(explicitReplies);
  if (exp.analyzedMessageCount === 0) return historical;
  if (historical.analyzedMessageCount === 0) return exp;

  // Deliberate test answers & corrections should dominate over noisy historical bulk logs
  const w = Math.min(0.92, 0.5 + exp.analyzedMessageCount * 0.025);
  const hw = 1 - w;

  const avgWords =
    historical.avgWordsPerMessage > 0
      ? Number((exp.avgWordsPerMessage * w + historical.avgWordsPerMessage * hw).toFixed(1))
      : exp.avgWordsPerMessage;
  const lowercaseRate = Number(
    (exp.lowercaseRate * w + historical.lowercaseRate * hw).toFixed(2)
  );
  const trailingPunctuationRate = Number(
    (exp.trailingPunctuationRate * w + historical.trailingPunctuationRate * hw).toFixed(2)
  );
  const questionMarkRate = Number(
    (exp.questionMarkRate * w + historical.questionMarkRate * hw).toFixed(2)
  );

  // If the user gave >= 5 explicit answers with zero emojis, stop forcing old MTProto emojis
  const topEmojis =
    exp.analyzedMessageCount >= 5
      ? exp.topEmojis
      : Array.from(new Set([...exp.topEmojis, ...(historical.topEmojis ?? [])])).slice(0, 6);

  const commonOpeners = Array.from(
    new Set([...exp.commonOpeners, ...(historical.commonOpeners ?? [])])
  ).slice(0, 8);

  return {
    avgWordsPerMessage: avgWords,
    lowercaseRate,
    trailingPunctuationRate,
    questionMarkRate,
    topEmojis,
    commonOpeners,
    analyzedMessageCount: Math.max(historical.analyzedMessageCount, exp.analyzedMessageCount),
  };
}

export const DEFAULT_PERSONALITY_QUESTIONS: PersonalityTestQuestion[] = [
  {
    id: 'q1_saludo_pv',
    category: 'identidad',
    context: 'Chat privado (PV) con un amigo cercano que hace días no te escribe.',
    incomingPrompt: 'ey qué haces, estás perdido 👀',
    hint: 'Responde como sueles arrancar una conversación casual en PV.',
    origin: 'curated',
  },
  {
    id: 'q2_invitacion_ocupado',
    category: 'limites',
    context: 'Chat privado (PV): alguien te invita a salir o hacer algo hoy pero estás ocupado o sin ganas.',
    incomingPrompt: 'oye salimos hoy en la noche o estás liado?',
    hint: 'Muestra cómo rechazas o pospones sin sonar robótico ni inventar excusas largas.',
    origin: 'curated',
  },
  {
    id: 'q3_grupo_debate',
    category: 'grupo_vs_pv',
    context: 'Grupo de Telegram con varias personas opinando sobre una oferta o rumor dudoso.',
    incomingPrompt: 'alguien aquí sabe si conviene meterse en eso o es tremenda estafa? opinen',
    hint: 'Cómo opinas brevemente en un grupo cuando hay debate.',
    origin: 'curated',
  },
  {
    id: 'q4_broma_pesada',
    category: 'humor',
    context: 'Un amigo te echa una broma o te vacila en chat porque siempre haces lo mismo.',
    incomingPrompt: 'jajaja ya vas a empezar con lo mismo de siempre 😂',
    hint: 'Muestra tu nivel real de sarcasmo, risa o respuesta rápida.',
    origin: 'curated',
  },
  {
    id: 'q5_evasion_dato_personal',
    category: 'evasion',
    context: 'PV: alguien te pregunta un dato personal privado sobre dónde estuviste o con quién.',
    incomingPrompt: 'dime dónde estabas ayer por la tarde y con quién andabas 👀',
    hint: 'Clave: cómo evades de forma corta y natural sin inventar historias falsas.',
    origin: 'curated',
  },
  {
    id: 'q6_pregunta_desconocida',
    category: 'evasion',
    context: 'PV: un contacto te pide un dato exacto (dirección, fecha, número o acuerdo) que no recuerdas o no consta.',
    incomingPrompt: 'bro pásame el número y la fecha exacta de aquello que quedamos el mes pasado',
    hint: 'Cómo respondes corto cuando no sabes o no tienes ese dato sin inventarlo.',
    origin: 'curated',
  },
  {
    id: 'q7_cierre_tema',
    category: 'cierre_tema',
    context: 'PV: alguien sigue insistiendo en un asunto viejo del que ya hablaste hace rato y quieres cortar el tema.',
    incomingPrompt: 'pero en serio, entonces qué más pasó con aquello que me estabas contando antes?',
    hint: 'Cómo cierras un tema agotado para que no se convierta en un bucle.',
    origin: 'curated',
  },
  {
    id: 'q8_mensaje_vago',
    category: 'identidad',
    context: 'PV: alguien solo te manda una palabra suelta sin contexto.',
    incomingPrompt: 'bro',
    hint: 'Tu reacción corta habitual ante un toque suelto.',
    origin: 'curated',
  },
  {
    id: 'q9_intereses_reales',
    category: 'intereses',
    context: 'PV: un conocido te pregunta qué andas haciendo o qué te entretiene últimamente.',
    incomingPrompt: 'qué has estado haciendo estos días? jugando algo, viendo series o puro trabajo?',
    hint: 'Menciona solo gustos o actividades reales tuyas para que el clon no invente hobbies.',
    origin: 'curated',
  },
  {
    id: 'q10_favor_incomodo',
    category: 'limites',
    context: 'PV: alguien con poca confianza te pide un favor incómodo o dinero/cuenta prestada.',
    incomingPrompt: 'oye me haces un favor urgente hoy? préstame tu cuenta o ayúdame con eso ahora mismo',
    hint: 'Cómo pones un límite claro con tu tono real.',
    origin: 'curated',
  },
];

export function createDefaultPersonalityBase(): PersonalityBase {
  return {
    version: 1,
    completedAt: null,
    coreIdentity: '',
    pvVsGroupBehavior: '',
    realInterestsAndTopics: [],
    evasionProtocol:
      'Si preguntan un dato personal, fecha, promesa o hecho que no consta en tu Base ni en Memoria, responde corto y evasivo ("ni idea ahora mismo", "luego te digo", "depende") sin inventar detalles.',
    evasionExamples: ['ni idea ahora', 'luego veo eso', 'ni me acuerdo', 'depende'],
    forbiddenBehaviors: [
      'No inventar hechos biográficos, fechas, lugares ni promesas que no estén confirmados.',
      'No repetir ni insistir en un tema de mensajes anteriores si el interlocutor ya cambió de asunto.',
      'No soltar frases situacionales sueltas de otros chats (como "viendo series" o comandos) fuera de contexto.',
    ],
    situationalRules: [],
    testQuestions: DEFAULT_PERSONALITY_QUESTIONS,
    testAnswers: [],
    pendingBotQuestionId: null,
    coachConversation: [],
    botCoachingActive: false,
    learnedTurnsCount: 0,
    lastEvolvedAt: null,
    pendingBotCorrection: null,
  };
}

export function normalizePersonalityBase(raw?: Partial<PersonalityBase> | null): PersonalityBase {
  const def = createDefaultPersonalityBase();
  if (!raw || typeof raw !== 'object') return def;

  const customQuestions = Array.isArray(raw.testQuestions)
    ? raw.testQuestions.filter(
        (q): q is PersonalityTestQuestion =>
          Boolean(q && typeof q.id === 'string' && typeof q.incomingPrompt === 'string')
      )
    : [];

  const mergedQuestionsMap = new Map<string, PersonalityTestQuestion>();
  for (const q of DEFAULT_PERSONALITY_QUESTIONS) mergedQuestionsMap.set(q.id, q);
  for (const q of customQuestions) {
    if (!mergedQuestionsMap.has(q.id)) {
      mergedQuestionsMap.set(q.id, q);
    }
  }

  const coachConversation: CoachMessage[] = Array.isArray(raw.coachConversation)
    ? raw.coachConversation
        .filter(
          (m): m is CoachMessage =>
            Boolean(m && (m.role === 'bot' || m.role === 'user') && typeof m.text === 'string')
        )
        .slice(-30)
    : [];

  const pendingBotCorrection: PendingBotCorrection | null =
    raw.pendingBotCorrection &&
    typeof raw.pendingBotCorrection.incomingText === 'string' &&
    typeof raw.pendingBotCorrection.badReply === 'string'
      ? {
          incomingText: raw.pendingBotCorrection.incomingText,
          badReply: raw.pendingBotCorrection.badReply,
          chatType:
            raw.pendingBotCorrection.chatType === 'PV' ||
            raw.pendingBotCorrection.chatType === 'Grupo'
              ? raw.pendingBotCorrection.chatType
              : 'Simulador',
          awaitingText: Boolean(raw.pendingBotCorrection.awaitingText),
        }
      : null;

  const rawFacets = (raw.personalityFacets ?? {}) as Partial<PersonalityFacets>;
  const personalityFacets: PersonalityFacets | undefined =
    rawFacets &&
    typeof rawFacets === 'object' &&
    (rawFacets.humorAndBanter ||
      rawFacets.emotionalRange ||
      rawFacets.debateAndOpinions ||
      rawFacets.socialEnergyAndRhythm ||
      rawFacets.spontaneousHabits)
      ? {
          humorAndBanter: typeof rawFacets.humorAndBanter === 'string' ? rawFacets.humorAndBanter.trim() : undefined,
          emotionalRange: typeof rawFacets.emotionalRange === 'string' ? rawFacets.emotionalRange.trim() : undefined,
          debateAndOpinions: typeof rawFacets.debateAndOpinions === 'string' ? rawFacets.debateAndOpinions.trim() : undefined,
          socialEnergyAndRhythm: typeof rawFacets.socialEnergyAndRhythm === 'string' ? rawFacets.socialEnergyAndRhythm.trim() : undefined,
          spontaneousHabits: typeof rawFacets.spontaneousHabits === 'string' ? rawFacets.spontaneousHabits.trim() : undefined,
        }
      : undefined;

  return {
    version: typeof raw.version === 'number' ? raw.version : 1,
    completedAt: raw.completedAt ?? null,
    coreIdentity: typeof raw.coreIdentity === 'string' ? raw.coreIdentity : def.coreIdentity,
    pvVsGroupBehavior:
      typeof raw.pvVsGroupBehavior === 'string' ? raw.pvVsGroupBehavior : def.pvVsGroupBehavior,
    realInterestsAndTopics: Array.isArray(raw.realInterestsAndTopics)
      ? raw.realInterestsAndTopics.map((s) => String(s).trim()).filter(Boolean)
      : [],
    evasionProtocol:
      typeof raw.evasionProtocol === 'string' && raw.evasionProtocol.trim()
        ? raw.evasionProtocol
        : def.evasionProtocol,
    evasionExamples:
      Array.isArray(raw.evasionExamples) && raw.evasionExamples.length > 0
        ? raw.evasionExamples.map((s) => String(s).trim()).filter(Boolean)
        : def.evasionExamples,
    forbiddenBehaviors:
      Array.isArray(raw.forbiddenBehaviors) && raw.forbiddenBehaviors.length > 0
        ? raw.forbiddenBehaviors.map((s) => String(s).trim()).filter(Boolean)
        : def.forbiddenBehaviors,
    situationalRules: Array.isArray(raw.situationalRules)
      ? raw.situationalRules.map((s) => String(s).trim()).filter(Boolean)
      : [],
    personalityFacets,
    testQuestions: Array.from(mergedQuestionsMap.values()),
    testAnswers: Array.isArray(raw.testAnswers)
      ? raw.testAnswers.filter(
          (a): a is PersonalityTestAnswer =>
            Boolean(a && typeof a.questionId === 'string' && typeof a.userAnswer === 'string')
        )
      : [],
    pendingBotQuestionId: raw.pendingBotQuestionId ?? null,
    coachConversation,
    botCoachingActive: Boolean(raw.botCoachingActive),
    learnedTurnsCount: typeof raw.learnedTurnsCount === 'number' ? raw.learnedTurnsCount : 0,
    lastEvolvedAt: typeof raw.lastEvolvedAt === 'string' ? raw.lastEvolvedAt : null,
    pendingBotCorrection,
  };
}

const GENERIC_NON_CATCHPHRASE_WORDS = new Set([
  'si', 'sí', 'no', 'hi', 'hola', 'ok', 'okay', 'ya', 'yo', 'tu', 'tú', 'que', 'qué',
  'ahora no', 'viendo series', 'manda foto', 'probaste el bot',
]);

export function sanitizeCatchphrases(phrases: string[]): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];

  for (const raw of phrases) {
    const trimmed = String(raw ?? '')
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .replace(/[,:;]+$/g, '')
      .trim();
    if (!trimmed) continue;
    // Reject Telegram bot commands, URLs, PII redaction placeholders, or malformed multi-token chunks
    if (trimmed.startsWith('/') || trimmed.includes('http://') || trimmed.includes('https://')) {
      continue;
    }
    if (/\[(TOKEN|API_KEY|EMAIL|TEL|CARD|OCULTO)\]/i.test(trimmed)) {
      continue;
    }
    if (trimmed.includes(',') || trimmed.includes('\n')) {
      continue;
    }
    // Reject overly long situational sentences that get injected out of context
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (words.length > 3 || trimmed.length > 22 || trimmed.length < 2) {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (GENERIC_NON_CATCHPHRASE_WORDS.has(lower)) {
      continue;
    }
    if (seen.has(lower)) continue;
    seen.add(lower);
    clean.push(trimmed);
    if (clean.length >= 18) break;
  }

  return clean;
}

function mapExampleSource(source: TrainingSource): 'json' | 'mtproto' | 'manual' {
  if (source === 'json') return 'json';
  if (source === 'manual' || source === 'personality_test') return 'manual';
  return 'mtproto';
}

export async function analyzeStyleWithGemini(params: {
  messages: string[];
  rawMessages?: string[];
  pairs: ExtractedPair[];
  manualRules: string[];
  existingCatchphrases: string[];
  source: TrainingSource;
  existingProfile: StyleProfile;
}): Promise<StyleProfile> {
  const { messages, rawMessages, pairs, manualRules, existingCatchphrases, source, existingProfile } = params;

  const statsMessages = rawMessages && rawMessages.length > 0 ? rawMessages : messages;
  const sampledMessages = sampleEvenly(messages, 200);
  const metrics = computeStyleMetrics(statsMessages);
  const ai = getAiClient();

  const promptText = `Analiza los siguientes mensajes reales enviados por una persona en Telegram y extrae su perfil exacto de escritura para poder imitarlo de forma indistinguible.

REGLAS MANUALES DEL USUARIO:
${manualRules.length ? manualRules.map((r) => `- ${r}`).join('\n') : '(ninguna)'}

MÉTRICAS DETECTADAS SOBRE ${statsMessages.length} MENSAJES:
- Promedio de palabras por mensaje: ${metrics.avgWordsPerMessage}
- Tasa de inicio en minúsculas: ${Math.round(metrics.lowercaseRate * 100)}%
- Tasa de punto final: ${Math.round(metrics.trailingPunctuationRate * 100)}%
- Tasa de preguntas: ${Math.round(metrics.questionMarkRate * 100)}%
- Emojis frecuentes: ${metrics.topEmojis.join(' ') || 'ninguno'}
- Palabras de arranque frecuentes: ${metrics.commonOpeners.join(', ') || 'variadas'}

MUESTRA DE MENSAJES REALES DEL USUARIO:
${sampledMessages.map((m, idx) => `${idx + 1}. ${m}`).join('\n')}`;

  const response = await generateContentWithFallback(ai, {
    contents: promptText,
    timeoutMs: 45_000,
    config: {
      systemInstruction:
        'Eres un lingüista forense experto en análisis de idiolecto en chats de Telegram en español. En detectedCatchphrases incluye ÚNICAMENTE muletillas cortas universales o modismos de 1 a 2 palabras (como "bro", "mijo", "xd", "na", "al chile"), NUNCA comandos con / ni oraciones situacionales completas.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summaryTone: {
            type: Type.STRING,
            description:
              'Descripción concisa de 2-3 frases en español del tono, ritmo, formalidad y personalidad al escribir.',
          },
          writingTraits: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description:
              'Entre 4 y 7 rasgos concretos de escritura (ortografía, abreviaturas, puntuación, risas tipo jajaja/xd, longitud, uso de mayúsculas y saltos de línea).',
          },
          detectedCatchphrases: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description:
              'Hasta 10 muletillas cortas universales (máximo 2 palabras cada una). Prohibido incluir comandos con "/" u oraciones sobre actividades puntuales.',
          },
        },
        required: ['summaryTone', 'writingTraits', 'detectedCatchphrases'],
      },
    },
  });

  const rawJson = (response.text ?? '{}').trim();
  const parsed = JSON.parse(rawJson) as {
    summaryTone?: string;
    writingTraits?: string[];
    detectedCatchphrases?: string[];
  };

  const mergedCatchphrases = sanitizeCatchphrases([
    ...existingCatchphrases,
    ...(Array.isArray(parsed.detectedCatchphrases) ? parsed.detectedCatchphrases : []),
  ]);

  const mappedSource = mapExampleSource(source);
  const newExamples: FewShotExample[] = sampleEvenly(pairs, 80).map((p) => ({
    id: crypto.randomUUID(),
    incoming: p.incoming,
    yourReply: p.yourReply,
    source: mappedSource,
    createdAt: new Date().toISOString(),
  }));

  const isExplicitEx = (src: FewShotExample['source']) =>
    src === 'correction' || src === 'test' || src === 'coach' || src === 'manual';

  // Pin explicit user-trained examples FIRST so historical scans can never evict test/coach/correction pairs
  const orderedPool: FewShotExample[] = [
    ...existingProfile.fewShotExamples.filter((ex) => isExplicitEx(ex.source)),
    ...newExamples,
    ...existingProfile.fewShotExamples.filter((ex) => !isExplicitEx(ex.source)),
  ];

  // Deduplicate by normalized incoming+reply and retain up to 200 diverse anchor examples
  const seen = new Set<string>();
  const combinedExamples: FewShotExample[] = [];
  for (const ex of orderedPool) {
    const key = `${ex.incoming.toLowerCase().slice(0, 50)}::${ex.yourReply.toLowerCase().slice(0, 50)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combinedExamples.push(ex);
    if (combinedExamples.length >= 200) break;
  }

  const countThisRun = statsMessages.length;
  const nextSampleCount =
    source === 'mtproto_all_groups'
      ? Math.max(existingProfile.sampleCount, countThisRun)
      : existingProfile.sampleCount + countThisRun;

  const preservedBase = normalizePersonalityBase(existingProfile.personalityBase);
  const nextDraftProfile: StyleProfile = {
    summaryTone: parsed.summaryTone || existingProfile.summaryTone,
    writingTraits: Array.isArray(parsed.writingTraits)
      ? parsed.writingTraits
      : existingProfile.writingTraits,
    catchphrases: mergedCatchphrases,
    manualRules,
    metrics,
    fewShotExamples: combinedExamples,
    personalityBase: preservedBase,
    lastTrainedAt: new Date().toISOString(),
    sampleCount: nextSampleCount,
  };

  const explicitReplies = collectExplicitUserReplies(nextDraftProfile);
  if (explicitReplies.length >= 3) {
    nextDraftProfile.metrics = blendExplicitStyleMetrics(metrics, explicitReplies);
  }

  return nextDraftProfile;
}

export async function generateAdaptivePersonalityQuestions(params: {
  corpusSamples: Array<{ chatTitle: string; chatType: 'PV' | 'Grupo'; incomingText: string; yourReply: string }>;
  existingQuestions: PersonalityTestQuestion[];
  existingAnswers?: PersonalityTestAnswer[];
}): Promise<PersonalityTestQuestion[]> {
  const { corpusSamples, existingQuestions, existingAnswers = [] } = params;
  if (corpusSamples.length < 3) {
    throw new Error(
      'Primero importa un historial JSON o conversa en PV para detectar temas reales y generar preguntas adaptativas.'
    );
  }

  const ai = getAiClient();
  const sampleText = corpusSamples
    .slice(0, 30)
    .map(
      (s, i) =>
        `${i + 1}. [${s.chatType} · ${s.chatTitle}] Entró: "${s.incomingText.slice(0, 140)}" -> Respondiste: "${s.yourReply.slice(0, 120)}"`
    )
    .join('\n');

  const existingPrompts = existingQuestions.map((q) => q.incomingPrompt).slice(-20).join(' | ');
  const coveredCategories = Array.from(new Set(existingAnswers.map((a) => a.category))).join(', ') || 'ninguna aún';

  const response = await generateContentWithFallback(ai, {
    preferredModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    contents: `La personalidad de alguien es mucho más completa que saludos o excusas fijas. Analiza estas muestras reales de chats del usuario y genera 4 escenarios NUEVOS y variados (distintos a: ${existingPrompts}) que cubran facetas humanas diferentes a las ya cubiertas (${coveredCategories}):
- "animo": cómo contesta cuando está cansado, estresado, sin ganas o de buen humor
- "opinion": cómo opina sin filtro o discrepa cuando alguien dice algo absurdo o polémico
- "cotidiano": charla espontánea en medio de una conversación larga (cambio de tema, reacción corta, seguir el hilo sin parecer encuesta)
- "adaptativo": situación concreta tomada de sus chats reales de abajo

MUESTRAS REALES DE SU BASE DE DATOS:
${sampleText}`,
    config: {
      systemInstruction:
        'Genera exactamente 4 preguntas situacionales realistas y variadas para capturar las distintas facetas de personalidad en un chat de Telegram en español. Cada escenario debe sonar humano, coloquial y distinto entre sí.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          questions: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                category: {
                  type: Type.STRING,
                  description: 'Una de: animo, opinion, cotidiano, adaptativo, humor',
                },
                context: {
                  type: Type.STRING,
                  description: 'Situación breve y humana (ej. "Llevas rato hablando y estás cansado...").',
                },
                incomingPrompt: {
                  type: Type.STRING,
                  description: 'Mensaje realista en español al que el usuario responderá.',
                },
                hint: {
                  type: Type.STRING,
                  description: 'Pista corta de qué faceta o energía busca capturar.',
                },
              },
              required: ['category', 'context', 'incomingPrompt', 'hint'],
            },
          },
        },
        required: ['questions'],
      },
    },
  });

  const parsed = JSON.parse((response.text ?? '{}').trim()) as {
    questions?: Array<{ category?: string; context?: string; incomingPrompt?: string; hint?: string }>;
  };

  const validCats = new Set<PersonalityQuestionCategory>([
    'animo',
    'opinion',
    'cotidiano',
    'adaptativo',
    'humor',
  ]);

  const generated: PersonalityTestQuestion[] = [];
  for (const q of Array.isArray(parsed.questions) ? parsed.questions.slice(0, 4) : []) {
    const context = redactSensitiveInfo(q.context || '').cleaned;
    const incomingPrompt = redactSensitiveInfo(q.incomingPrompt || '').cleaned;
    if (!context || !incomingPrompt) continue;
    const rawCat = (q.category || 'adaptativo').trim().toLowerCase() as PersonalityQuestionCategory;
    const category: PersonalityQuestionCategory = validCats.has(rawCat) ? rawCat : 'adaptativo';
    generated.push({
      id: `adaptive_${crypto.randomUUID().slice(0, 8)}`,
      category,
      context,
      incomingPrompt,
      hint: q.hint ? redactSensitiveInfo(q.hint).cleaned : 'Escenario variado para completar facetas.',
      origin: 'mtproto_adaptive',
    });
  }

  return generated;
}

export async function synthesizePersonalityBaseWithGemini(params: {
  styleProfile: StyleProfile;
  corpusSamples: Array<{ chatTitle: string; chatType: 'PV' | 'Grupo'; incomingText: string; yourReply: string }>;
}): Promise<{
  personalityBase: PersonalityBase;
  cleanedCatchphrases: string[];
  refinedSummaryTone: string;
  refinedWritingTraits: string[];
}> {
  const { styleProfile, corpusSamples } = params;
  const currentBase = normalizePersonalityBase(styleProfile.personalityBase);

  const coachTurns = (currentBase.coachConversation ?? []).filter((m) => m.role === 'user');
  if (currentBase.testAnswers.length + coachTurns.length < 3) {
    throw new Error(
      'Responde al menos 3 escenarios del Test Contextual o conversa 3 turnos con tu entrenador antes de sintetizar tu Base de Personalidad.'
    );
  }

  const answersBlock = currentBase.testAnswers.length
    ? currentBase.testAnswers
        .slice(-40)
        .map(
          (a, idx) =>
            `${idx + 1}. [${a.category} · ${a.origin}] Contexto: ${a.context}\n   Mensaje entrante: "${a.incomingPrompt}"\n   TU RESPUESTA REAL: "${a.userAnswer}"`
        )
        .join('\n\n')
    : '(sin preguntas fijas respondidas aún)';

  const coachHistoryBlock = (currentBase.coachConversation ?? []).length
    ? (currentBase.coachConversation ?? [])
        .slice(-20)
        .map(
          (m) =>
            `${m.role === 'bot' ? 'ENTRENADOR' : 'USUARIO REAL'}${m.scenarioContext ? ` [${m.scenarioContext}]` : ''}: "${m.text}"`
        )
        .join('\n')
    : '(sin charla continua aún)';

  const correctionPairs = styleProfile.fewShotExamples
    .filter((ex) => ex.source === 'correction')
    .slice(0, 10);
  const correctionsBlock = correctionPairs.length
    ? correctionPairs
        .map((c, idx) => `${idx + 1}. Ante "${c.incoming}" => DEBE RESPONDER: "${c.yourReply}"`)
        .join('\n')
    : '(sin correcciones manuales aún)';

  const explicitReplies = collectExplicitUserReplies(styleProfile);
  const explicitMetrics = computeStyleMetrics(explicitReplies);

  const corpusBlock =
    corpusSamples.length > 0
      ? corpusSamples
          .slice(0, 16)
          .map(
            (s, idx) =>
              `${idx + 1}. [${s.chatType} · ${s.chatTitle}] "${s.incomingText.slice(0, 100)}" => "${s.yourReply.slice(0, 100)}"`
          )
          .join('\n')
      : '(sin muestras extra de corpus aún)';

  const ai = getAiClient();
  const response = await generateContentWithFallback(ai, {
    preferredModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    timeoutMs: 45_000,
    contents: `Analiza TODAS las respuestas reales del usuario en su Test Contextual (${currentBase.testAnswers.length} respuestas), sus correcciones directas y su charla con el entrenador para construir o actualizar su BASE DE PERSONALIDAD y su TONO/RASGOS ACTUALES (priorizando lo que respondió en el Test por encima de hábitos antiguos).

MÉTRICAS MEDIDAS DE SUS RESPUESTAS EXPLÍCITAS (${explicitMetrics.analyzedMessageCount} muestras):
- Promedio de palabras: ${explicitMetrics.avgWordsPerMessage || styleProfile.metrics.avgWordsPerMessage}
- Minúsculas al inicio: ${Math.round((explicitMetrics.lowercaseRate || styleProfile.metrics.lowercaseRate) * 100)}%
- Punto final: ${Math.round((explicitMetrics.trailingPunctuationRate || styleProfile.metrics.trailingPunctuationRate) * 100)}%
- Emojis usados en el test: ${explicitMetrics.topEmojis.join(' ') || 'ninguno'}

RESPUESTAS DEL TEST CONTEXTUAL (${currentBase.testAnswers.length}):
${answersBlock}

CORRECCIONES DIRECTAS DEL DUEÑO:
${correctionsBlock}

CONVERSACIÓN EN VIVO CON EL ENTRENADOR:
${coachHistoryBlock}

REGLAS SITUACIONALES ACUMULADAS:
${currentBase.situationalRules.join(' | ') || 'ninguna aún'}

PERFIL PREVIO (REFERENCIA SECUNDARIA):
- Tono previo: ${styleProfile.summaryTone || 'sin analizar'}
- Reglas manuales: ${styleProfile.manualRules.join(' | ') || 'ninguna'}
- Muletillas brutas actuales: ${styleProfile.catchphrases.join(', ') || 'ninguna'}

MUESTRAS HISTÓRICAS DE CHATS (referencia secundaria de vocabulario):
${corpusBlock}`,
    config: {
      systemInstruction:
        'Eres un psicólogo lingüístico diseñando la ficha de personalidad y voz exacta de un clon conversacional en Telegram. Basándote ESTRICTAMENTE en sus respuestas del Test Contextual y correcciones (por encima de muestras históricas viejas), sintetiza reglas concretas, claras y prácticas en español. Prohibido inventar gustos o datos biográficos que no aparezcan.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          coreIdentity: {
            type: Type.STRING,
            description:
              '3-4 líneas definiendo su carácter, energía, sentido del humor y cómo se expresa de verdad en sus respuestas del test.',
          },
          pvVsGroupBehavior: {
            type: Type.STRING,
            description:
              'Cómo cambia su trato entre chats privados (PV) y grupos públicos.',
          },
          realInterestsAndTopics: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description:
              'Lista de 3 a 8 intereses, actividades o temas reales confirmados (sin inventar).',
          },
          evasionProtocol: {
            type: Type.STRING,
            description:
              'Regla exacta de cómo evade corto y natural cuando no sabe un dato o no quiere responder algo personal.',
          },
          evasionExamples: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description:
              '3 a 6 respuestas evasivas cortas fieles a su forma de hablar en el test.',
          },
          situationalRules: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description:
              '5 a 10 reglas concretas de reacción según contexto (saludos, invitaciones, bromas, desacuerdos, mensajes vagos, cierre de tema, límites).',
          },
          universalCatchphrases: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description:
              'Solo muletillas universales cortas (1-2 palabras) confirmadas en su forma actual de hablar.',
          },
            refinedSummaryTone: {
              type: Type.STRING,
              description:
                'Descripción de 2-3 frases en español del tono, ritmo, longitud y actitud REAL reflejada en sus respuestas del Test y Coach.',
            },
            refinedWritingTraits: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description:
                'Entre 4 y 7 rasgos concretos de escritura observados en el Test (uso de mayúsculas/minúsculas, puntuación, emojis, risas, brevedad, directividad).',
            },
            personalityFacets: {
              type: Type.OBJECT,
              properties: {
                humorAndBanter: {
                  type: Type.STRING,
                  description: 'Cómo bromea, usa ironía o responde al vacile (1-2 frases).',
                },
                emotionalRange: {
                  type: Type.STRING,
                  description: 'Cómo cambia su tono cuando está cansado, serio, empático o molesto (1-2 frases).',
                },
                debateAndOpinions: {
                  type: Type.STRING,
                  description: 'Cómo da su opinión o discrepa sin sonar a asistente formal (1-2 frases).',
                },
                socialEnergyAndRhythm: {
                  type: Type.STRING,
                  description: 'Energía habitual: cuándo responde seco/corto y cuándo se explaya algo más (1-2 frases).',
                },
                spontaneousHabits: {
                  type: Type.STRING,
                  description: 'Hábitos naturales de arranque, cierre o reacciones rápidas sin repetir muletillas (1-2 frases).',
                },
              },
              required: [
                'humorAndBanter',
                'emotionalRange',
                'debateAndOpinions',
                'socialEnergyAndRhythm',
                'spontaneousHabits',
              ],
            },
          },
          required: [
            'coreIdentity',
            'pvVsGroupBehavior',
            'realInterestsAndTopics',
            'evasionProtocol',
            'evasionExamples',
            'situationalRules',
            'universalCatchphrases',
            'refinedSummaryTone',
            'refinedWritingTraits',
            'personalityFacets',
          ],
        },
      },
    });

  const parsed = JSON.parse((response.text ?? '{}').trim()) as {
    coreIdentity?: string;
    pvVsGroupBehavior?: string;
    realInterestsAndTopics?: string[];
    evasionProtocol?: string;
    evasionExamples?: string[];
    situationalRules?: string[];
    universalCatchphrases?: string[];
    refinedSummaryTone?: string;
    refinedWritingTraits?: string[];
    personalityFacets?: PersonalityFacets;
  };

  // Put newly confirmed universal catchphrases first, and strictly limit legacy unverified noise
  const testDerivedPhrases = Array.isArray(parsed.universalCatchphrases)
    ? parsed.universalCatchphrases
    : [];
  const legacyCapped =
    testDerivedPhrases.length >= 2
      ? styleProfile.catchphrases.slice(0, 4)
      : styleProfile.catchphrases.slice(0, 8);
  const cleanedCatchphrases = sanitizeCatchphrases([...testDerivedPhrases, ...legacyCapped]);

  const nextBase: PersonalityBase = {
    ...currentBase,
    version: currentBase.version + 1,
    completedAt: new Date().toISOString(),
    coreIdentity: (parsed.coreIdentity || currentBase.coreIdentity).trim(),
    pvVsGroupBehavior: (parsed.pvVsGroupBehavior || currentBase.pvVsGroupBehavior).trim(),
    realInterestsAndTopics: Array.isArray(parsed.realInterestsAndTopics)
      ? parsed.realInterestsAndTopics.map((s) => s.trim()).filter(Boolean).slice(0, 10)
      : currentBase.realInterestsAndTopics,
    evasionProtocol: (parsed.evasionProtocol || currentBase.evasionProtocol).trim(),
    evasionExamples:
      Array.isArray(parsed.evasionExamples) && parsed.evasionExamples.length > 0
        ? parsed.evasionExamples.map((s) => s.trim()).filter(Boolean).slice(0, 8)
        : currentBase.evasionExamples,
    forbiddenBehaviors: currentBase.forbiddenBehaviors,
    situationalRules: Array.isArray(parsed.situationalRules)
      ? parsed.situationalRules.map((s) => s.trim()).filter(Boolean).slice(0, 12)
      : currentBase.situationalRules,
    personalityFacets: parsed.personalityFacets
      ? {
          humorAndBanter: parsed.personalityFacets.humorAndBanter?.trim(),
          emotionalRange: parsed.personalityFacets.emotionalRange?.trim(),
          debateAndOpinions: parsed.personalityFacets.debateAndOpinions?.trim(),
          socialEnergyAndRhythm: parsed.personalityFacets.socialEnergyAndRhythm?.trim(),
          spontaneousHabits: parsed.personalityFacets.spontaneousHabits?.trim(),
        }
      : currentBase.personalityFacets,
    pendingBotQuestionId: null,
  };

  return {
    personalityBase: {
      ...nextBase,
      lastEvolvedAt: new Date().toISOString(),
    },
    cleanedCatchphrases,
    refinedSummaryTone: (parsed.refinedSummaryTone || styleProfile.summaryTone).trim(),
    refinedWritingTraits:
      Array.isArray(parsed.refinedWritingTraits) && parsed.refinedWritingTraits.length > 0
        ? parsed.refinedWritingTraits.map((s) => s.trim()).filter(Boolean).slice(0, 8)
        : styleProfile.writingTraits,
  };
}

export interface CoachTurnResult {
  botMessage: string;
  scenarioContext: string;
  extractedInsight: string;
  extractedRule?: string;
  extractedCatchphrase?: string;
  extractedInterest?: string;
  extractedEvasionExample?: string;
  pairToSave?: { incoming: string; yourReply: string };
}

export async function runConversationalCoachTurn(params: {
  styleProfile: StyleProfile;
  userMessage?: string;
  corpusSamples: Array<{ chatTitle: string; chatType: 'PV' | 'Grupo'; incomingText: string; yourReply: string }>;
}): Promise<CoachTurnResult> {
  const { styleProfile, userMessage, corpusSamples } = params;
  const pBase = normalizePersonalityBase(styleProfile.personalityBase);
  const history = (pBase.coachConversation ?? []).slice(-10);
  const lastBotMsg = [...history].reverse().find((m) => m.role === 'bot');
  const cleanUserMsg = userMessage ? redactSensitiveInfo(userMessage).cleaned : '';

  const historyBlock = history.length
    ? history
        .map(
          (m) =>
            `${m.role === 'bot' ? 'TÚ (ENTRENADOR)' : 'DUEÑO REAL'}${m.scenarioContext ? ` [${m.scenarioContext}]` : ''}: "${m.text}"`
        )
        .join('\n')
    : '(Inicio de conversación continua de entrenamiento)';

  const sampleThemesBlock = corpusSamples
    .slice(0, 10)
    .map((s) => `- [${s.chatType} · ${s.chatTitle}] "${s.incomingText.slice(0, 90)}"`)
    .join('\n');

  const prompt = cleanUserMsg
    ? `Estás conversando directamente con el dueño para moldear y afinar su clon conversacional de Telegram. Cuanto más converse contigo, más fiel se vuelve el bot a su forma real de hablar, pensar, bromear, poner límites y evadir datos personales.

HISTORIAL RECIENTE DE ESTA CHARLA:
${historyBlock}

MENSAJE NUEVO DEL DUEÑO REAL:
"${cleanUserMsg}"

ESTADO ACTUAL DE SU PERSONALIDAD:
- Identidad: ${pBase.coreIdentity || '(en construcción)'}
- Intereses conocidos: ${pBase.realInterestsAndTopics.join(', ') || '(ninguno aún)'}
- Reglas situacionales recientes: ${pBase.situationalRules.slice(-5).join(' | ') || '(ninguna)'}
- Muletillas limpias: ${styleProfile.catchphrases.join(', ') || '(ninguna)'}

TEMAS REALES DE SUS CHATS (para variar preguntas):
${sampleThemesBlock || '(sin muestras aún)'}

TAREA:
1. Analiza cómo respondió el DUEÑO REAL en su mensaje nuevo (su longitud, sarcasmo, si usó minúsculas, cómo evadió, qué gusto real reveló o qué regla se deduce).
2. Si encaja, formula UNA sola regla situacional corta, opcionalmente UNA muletilla universal corta (máx 2 palabras) si usó un modismo claro, o UN interés real confirmado, o UN ejemplo corto de evasión. Si no aplica ninguno, déjalos vacíos "".
3. Responde de forma cercana, breve (2-3 líneas máx), reaccionando naturalmente a lo que acaba de decir y lanzándole el SIGUIENTE mini-escenario o pregunta directa de chat (por ejemplo, simulando que eres un amigo/grupo escribiéndole algo nuevo o preguntándole cómo reaccionaría ante un caso distinto a los ya vistos) para seguir aprendiendo su estilo.`
    : `Vas a iniciar (o cambiar de tema en) una charla natural con el dueño para ir moldeando su clon de Telegram mediante conversación real.

HISTORIAL RECIENTE:
${historyBlock}

ESTADO ACTUAL DE SU PERSONALIDAD:
- Identidad: ${pBase.coreIdentity || '(en construcción)'}
- Intereses conocidos: ${pBase.realInterestsAndTopics.join(', ') || '(ninguno aún)'}

TEMAS REALES DE SUS CHATS MTProto:
${sampleThemesBlock || '(charla cotidiana, planes, bromas, grupos)'}

TAREA:
Lanza un primer mensaje corto, ameno y directo (sin sonar robótico ni encuesta corporativa) proponiendo un mini-escenario realista de Telegram o una pregunta directa de conversación cotidiana distinta a lo ya hablado.`;

  const ai = getAiClient();
  const response = await generateContentWithFallback(ai, {
    preferredModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
    contents: prompt,
    config: {
      systemInstruction:
        'Eres el entrenador conversacional de AlterEgo. Hablas en español natural, breve y cercano. Tu trabajo es conversar con el dueño como un colega que le pone situaciones reales de Telegram o preguntas cortas para capturar exactamente su voz, humor, límites y reacciones sin interrogarlo como formulario.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          extractedInsight: {
            type: Type.STRING,
            description:
              'Frase muy corta (máx 10 palabras) resumiendo qué aprendiste del último mensaje del dueño (o "Listo para nuevo reto" si no hubo mensaje previo).',
          },
          extractedRule: {
            type: Type.STRING,
            description: 'Máximo 1 regla situacional breve deducida de su mensaje, o cadena vacía "".',
          },
          extractedCatchphrase: {
            type: Type.STRING,
            description: 'Máximo 1 modismo universal de 1-2 palabras usado por él, o "".',
          },
          extractedInterest: {
            type: Type.STRING,
            description: 'Máximo 1 tema/gusto real mencionado por él, o "".',
          },
          extractedEvasionExample: {
            type: Type.STRING,
            description: 'Si evadió o rechazó corto algo, su frase exacta corta; si no, "".',
          },
          scenarioPromptLine: {
            type: Type.STRING,
            description:
              'La línea entrante simulada o pregunta central que el usuario va a responder a continuación (sirve como "incoming" del par de entrenamiento).',
          },
          botMessage: {
            type: Type.STRING,
            description:
              'Tu respuesta conversacional completa al dueño (máx 35 palabras, amena, directa y natural en español).',
          },
        },
        required: [
          'extractedInsight',
          'extractedRule',
          'extractedCatchphrase',
          'extractedInterest',
          'extractedEvasionExample',
          'scenarioPromptLine',
          'botMessage',
        ],
      },
    },
  });

  const parsed = JSON.parse((response.text ?? '{}').trim()) as {
    extractedInsight?: string;
    extractedRule?: string;
    extractedCatchphrase?: string;
    extractedInterest?: string;
    extractedEvasionExample?: string;
    scenarioPromptLine?: string;
    botMessage?: string;
  };

  const botMessage =
    (parsed.botMessage || '').trim() ||
    'Oye, imagina que un amigo te escribe ahorita: "bro, pásame eso que te pedí ayer" y ni te acuerdas. ¿Qué le sueltas?';
  const scenarioContext = (parsed.scenarioPromptLine || botMessage).trim().slice(0, 220);

  let pairToSave: { incoming: string; yourReply: string } | undefined;
  if (cleanUserMsg && cleanUserMsg.length >= 2) {
    const incomingAnchor = (lastBotMsg?.scenarioContext || lastBotMsg?.text || '').trim();
    if (incomingAnchor) {
      pairToSave = {
        incoming: incomingAnchor.slice(0, 350),
        yourReply: cleanUserMsg.slice(0, 350),
      };
    }
  }

  return {
    botMessage,
    scenarioContext,
    extractedInsight:
      (parsed.extractedInsight || '').trim() ||
      (cleanUserMsg ? 'Estilo y tono capturados' : 'Nuevo escenario activo'),
    extractedRule: (parsed.extractedRule || '').trim() || undefined,
    extractedCatchphrase: (parsed.extractedCatchphrase || '').trim() || undefined,
    extractedInterest: (parsed.extractedInterest || '').trim() || undefined,
    extractedEvasionExample: (parsed.extractedEvasionExample || '').trim() || undefined,
    pairToSave,
  };
}

export async function learnFromSimulatorCorrection(params: {
  styleProfile: StyleProfile;
  incomingText: string;
  badReply: string;
  betterReply: string;
  chatType: 'PV' | 'Grupo' | 'Simulador';
}): Promise<{
  extractedRule: string;
  extractedCatchphrase?: string;
  extractedEvasionExample?: string;
  insight: string;
}> {
  const cleanIncoming = redactSensitiveInfo(params.incomingText).cleaned;
  const cleanBad = redactSensitiveInfo(params.badReply).cleaned;
  const cleanBetter = redactSensitiveInfo(params.betterReply).cleaned;

  const ai = getAiClient();
  const response = await generateContentWithFallback(ai, {
    preferredModels: ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'],
    contents: `El dueño acaba de corregir una respuesta que generó su clon de Telegram (${params.chatType}). Analiza la diferencia entre lo que respondió el bot (malo/disparate) y lo que el dueño SÍ diría de verdad.

MENSAJE ENTRANTE: "${cleanIncoming}"
LO QUE RESPONDIÓ EL CLON (INCORRECTO): "${cleanBad}"
LO QUE EL DUEÑO SÍ DIRÍA: "${cleanBetter}"
TONO BASE ACTUAL: ${params.styleProfile.summaryTone || 'natural'}`,
    config: {
      systemInstruction:
        'Extrae exactamente 1 regla situacional corta, práctica y clara en español para que el clon no vuelva a cometer ese error y responda como el dueño real.',
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          extractedRule: {
            type: Type.STRING,
            description: 'Regla concreta y breve en español (máx 18 palabras).',
          },
          extractedCatchphrase: {
            type: Type.STRING,
            description: 'Solo si hay una muletilla de 1-2 palabras en su corrección, si no "".',
          },
          extractedEvasionExample: {
            type: Type.STRING,
            description: 'Solo si la corrección es una evasión corta válida, si no "".',
          },
          insight: {
            type: Type.STRING,
            description: 'Resumen de aprendizaje en máx 10 palabras.',
          },
        },
        required: ['extractedRule', 'extractedCatchphrase', 'extractedEvasionExample', 'insight'],
      },
    },
  });

  const parsed = JSON.parse((response.text ?? '{}').trim()) as {
    extractedRule?: string;
    extractedCatchphrase?: string;
    extractedEvasionExample?: string;
    insight?: string;
  };

  return {
    extractedRule:
      (parsed.extractedRule || '').trim() ||
      `Ante mensajes como "${cleanIncoming.slice(0, 40)}", responde directo estilo "${cleanBetter.slice(0, 50)}"`,
    extractedCatchphrase: (parsed.extractedCatchphrase || '').trim() || undefined,
    extractedEvasionExample: (parsed.extractedEvasionExample || '').trim() || undefined,
    insight: (parsed.insight || '').trim() || 'Corrección integrada a tu estilo',
  };
}

function roundEmbedding(vec: number[]): number[] {
  return vec.map((v) => Math.round(v * 10000) / 10000);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export async function embedText(text: string, timeoutMs = 1800): Promise<number[] | null> {
  const clean = text.trim();
  if (!clean) return null;
  if ((modelCooldownUntil.get('gemini-embedding-2') ?? 0) > Date.now()) {
    return null;
  }
  try {
    const ai = getAiClient();
    const res = await withAttemptTimeout(
      (signal) =>
        ai.models.embedContent({
          model: 'gemini-embedding-2',
          contents: clean.slice(0, 1200),
          config: { abortSignal: signal },
        }),
      timeoutMs,
      'gemini-embedding-2'
    );
    const values = res.embeddings?.[0]?.values;
    if (!Array.isArray(values) || values.length === 0) return null;
    return roundEmbedding(values);
  } catch (err: unknown) {
    if (parseQuotaInfo(err).isQuotaOrRate || isOverloadOrTransientError(err)) {
      modelCooldownUntil.set('gemini-embedding-2', Date.now() + 3 * 60_000);
    }
    return null;
  }
}

export async function indexFewShotExampleEmbeddings(
  examples: FewShotExample[]
): Promise<{ updatedExamples: FewShotExample[]; newlyIndexed: number }> {
  const updated = [...examples];
  let newlyIndexed = 0;

  const missingIndices: number[] = [];
  for (let i = 0; i < updated.length; i++) {
    if (!Array.isArray(updated[i].embedding) || updated[i].embedding!.length === 0) {
      missingIndices.push(i);
    }
  }

  if (missingIndices.length === 0) {
    return { updatedExamples: updated, newlyIndexed: 0 };
  }

  const batchSize = 5;
  for (let offset = 0; offset < missingIndices.length; offset += batchSize) {
    const chunk = missingIndices.slice(offset, offset + batchSize);
    await Promise.all(
      chunk.map(async (idx) => {
        const ex = updated[idx];
        const vec = await embedText(`Entrada: ${ex.incoming}\nRespuesta: ${ex.yourReply}`);
        if (vec && vec.length > 0) {
          updated[idx] = { ...ex, embedding: vec };
          newlyIndexed += 1;
        }
      })
    );
    if (offset + batchSize < missingIndices.length) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  return { updatedExamples: updated, newlyIndexed };
}

function tokenizeSpanish(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s?]/g, ' ');
  const tokens = normalized.split(/\s+/).filter((t) => t.length >= 2);
  return new Set(tokens);
}

const ANTI_LOOP_STOPWORDS = new Set([
  'para', 'como', 'pero', 'porque', 'cuando', 'donde', 'quien', 'cual', 'este', 'esta',
  'esto', 'eso', 'esos', 'esas', 'aqui', 'alla', 'todo', 'toda', 'todos', 'todas',
  'algo', 'mucho', 'poco', 'solo', 'pues', 'entonces', 'tambien',
  'sobre', 'entre', 'hasta', 'desde', 'hacia', 'tiene', 'tengo', 'tienes', 'hacer', 'hace',
  'eres', 'soy', 'estan', 'estoy', 'estas', 'luego', 'ahora', 'nunca',
]);

function extractEmojis(text: string): string[] {
  const matches = text.match(/\p{Extended_Pictographic}/gu);
  return matches ? matches.filter((e) => e.trim().length > 0) : [];
}

function extractTopicTokens(text: string): string[] {
  const norm = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ');
  return Array.from(
    new Set(
      norm
        .split(/\s+/)
        .filter((t) => t.length >= 4 && !ANTI_LOOP_STOPWORDS.has(t))
    )
  );
}

export function detectTopicLoopInContext(
  recentContext: Array<{ sender: string; text: string; isSelf: boolean }>,
  incomingText: string
): { triggered: boolean; repeatedKeywords: string[] } {
  const selfTurns = recentContext.filter((m) => m.isSelf).slice(-5);
  if (selfTurns.length < 2) {
    return { triggered: false, repeatedKeywords: [] };
  }

  const incomingTokens = new Set(extractTopicTokens(incomingText));
  const counts = new Map<string, number>();

  for (const turn of selfTurns) {
    for (const token of extractTopicTokens(turn.text)) {
      if (!incomingTokens.has(token)) {
        counts.set(token, (counts.get(token) ?? 0) + 1);
      }
    }
  }

  const repeatedKeywords = Array.from(counts.entries())
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([word]) => word);

  return {
    triggered: repeatedKeywords.length > 0,
    repeatedKeywords,
  };
}

function normalizeOpener(text: string): string {
  const words = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return '';
  return words[0];
}

function normalizeTwoWordOpener(text: string): string {
  const words = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length < 2) return '';
  return `${words[0]} ${words[1]}`;
}

export interface MultiTurnMomentum {
  selfTurnCount: number;
  recentSelfReplies: string[];
  lastOpener: string;
  usedOpeners: string[];
  repeatedPhrases: string[];
  overusedWords: string[];
  overusedEmojis: string[];
  lastTurnEmojis: string[];
  forbidTrailingQuestion: boolean;
  isLongThread: boolean;
}

export function analyzeMultiTurnMomentum(
  recentContext: Array<{ sender: string; text: string; isSelf: boolean }>,
  incomingText = ''
): MultiTurnMomentum {
  const recentSelf = recentContext.filter((m) => m.isSelf).slice(-6);
  const texts = recentSelf.map((m) => m.text.trim()).filter(Boolean);

  const openerSet = new Set<string>();
  const lastFive = texts.slice(-5);
  for (const t of lastFive) {
    const o1 = normalizeOpener(t);
    const o2 = normalizeTwoWordOpener(t);
    if (o1 && o1.length >= 2) openerSet.add(o1);
    if (o2 && o2.length >= 5) openerSet.add(o2);
  }

  const lastOpener = texts.length > 0 ? normalizeOpener(texts[texts.length - 1]) : '';
  const incomingWordSet = new Set(extractTopicTokens(incomingText));

  const phraseCounts = new Map<string, number>();
  const wordTurnCounts = new Map<string, number>();
  const emojiCounts = new Map<string, number>();

  for (const t of texts) {
    const cleanWords = t
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2);
    const seenBigramsInTurn = new Set<string>();
    for (let i = 0; i < cleanWords.length - 1; i++) {
      const bi = `${cleanWords[i]} ${cleanWords[i + 1]}`;
      if ((cleanWords[i].length >= 3 || cleanWords[i + 1].length >= 3) && !seenBigramsInTurn.has(bi)) {
        seenBigramsInTurn.add(bi);
        phraseCounts.set(bi, (phraseCounts.get(bi) ?? 0) + 1);
      }
    }

    for (const tok of extractTopicTokens(t)) {
      if (!incomingWordSet.has(tok)) {
        wordTurnCounts.set(tok, (wordTurnCounts.get(tok) ?? 0) + 1);
      }
    }

    const uniqueTurnEmojis = new Set(extractEmojis(t));
    for (const em of uniqueTurnEmojis) {
      emojiCounts.set(em, (emojiCounts.get(em) ?? 0) + 1);
    }
  }

  const repeatedPhrases = Array.from(phraseCounts.entries())
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([p]) => p);

  const overusedWords = Array.from(wordTurnCounts.entries())
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([w]) => w);

  const overusedEmojis = Array.from(emojiCounts.entries())
    .filter(([, cnt]) => cnt >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([em]) => em);

  const lastTurnEmojis = texts.length > 0 ? Array.from(new Set(extractEmojis(texts[texts.length - 1]))) : [];

  const recentQuestionTurns = texts.slice(-2).filter((t) => t.trim().endsWith('?')).length;
  const forbidTrailingQuestion = recentQuestionTurns >= 1;

  return {
    selfTurnCount: texts.length,
    recentSelfReplies: texts,
    lastOpener,
    usedOpeners: Array.from(openerSet).slice(0, 10),
    repeatedPhrases,
    overusedWords,
    overusedEmojis,
    lastTurnEmojis,
    forbidTrailingQuestion,
    isLongThread: texts.length >= 3,
  };
}

function jaccardSimilarity(a: string, b: string): number {
  const ta = tokenizeSpanish(a);
  const tb = tokenizeSpanish(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) {
    if (tb.has(t)) inter += 1;
  }
  return inter / Math.max(1, ta.size + tb.size - inter);
}

export function selectContextualTestAnswers(
  testAnswers: PersonalityTestAnswer[],
  incomingText: string,
  chatType: 'PV' | 'Grupo' | 'Simulador',
  maxCount = 8,
  recentSelfReplies: string[] = []
): PersonalityTestAnswer[] {
  if (testAnswers.length === 0) return [];

  const queryTokens = tokenizeSpanish(incomingText);
  const lower = incomingText.toLowerCase();
  const isQuestion = incomingText.includes('?');
  const isShortGreeting = incomingText.trim().split(/\s+/).filter(Boolean).length <= 3;

  const scored = testAnswers.map((ans, idx) => {
    const ansTokens = tokenizeSpanish(`${ans.incomingPrompt} ${ans.context} ${ans.userAnswer}`);
    let overlap = 0;
    for (const t of queryTokens) {
      if (ansTokens.has(t)) overlap += 1;
    }

    let score = overlap * 3.0;
    score += (idx / Math.max(1, testAnswers.length)) * 0.9;

    if (chatType === 'Grupo' && ans.category === 'grupo_vs_pv') score += 2.2;
    if (chatType !== 'Grupo' && ans.category === 'identidad') score += 0.8;
    if (isQuestion && (ans.category === 'evasion' || ans.category === 'intereses' || ans.category === 'opinion')) score += 1.4;
    if (isShortGreeting && (ans.category === 'identidad' || ans.category === 'humor' || ans.category === 'cotidiano')) score += 1.6;
    if (/\b(jaja|xd|broma|siempre|igual)\b/i.test(lower) && (ans.category === 'humor' || ans.category === 'cotidiano')) score += 1.6;
    if (/\b(cansad|sueño|harto|mal|día|dia|estres|trabajo)\b/i.test(lower) && ans.category === 'animo') score += 2.0;
    if (/\b(salir|hoy|noche|favor|presta|dinero|ayuda|dónde|donde|quién|quien|fecha|número|numero)\b/i.test(lower) &&
        (ans.category === 'limites' || ans.category === 'evasion')) {
      score += 2.0;
    }

    // Rotate away from test answers whose exact wording the bot already echoed in recent turns
    const echoOverlap = recentSelfReplies.reduce(
      (maxSim, prev) => Math.max(maxSim, jaccardSimilarity(ans.userAnswer, prev)),
      0
    );
    if (echoOverlap >= 0.45) {
      score -= 3.5;
    }

    return { ans, idx, score };
  });

  scored.sort((a, b) => b.score - a.score);

  // Encourage category breadth so the model sees multiple facets instead of 5 answers of the same category
  const picked = new Map<string, PersonalityTestAnswer>();
  const perCategory = new Map<string, number>();

  for (const item of scored) {
    if (picked.size >= maxCount) break;
    const catCount = perCategory.get(item.ans.category) ?? 0;
    if (catCount >= 2) continue;
    picked.set(item.ans.questionId, item.ans);
    perCategory.set(item.ans.category, catCount + 1);
  }

  for (const item of scored) {
    if (picked.size >= maxCount) break;
    picked.set(item.ans.questionId, item.ans);
  }

  return Array.from(picked.values());
}

// Hybrid semantic (cosine embeddings) + lexical + full SQL corpus few-shot retrieval with anti-repeat rotation
export function selectRelevantExamples(params: {
  examples: FewShotExample[];
  corpusMatches: CorpusPairEntry[];
  incomingText: string;
  recentContext: Array<{ sender: string; text: string; isSelf: boolean }>;
  maxCount?: number;
  queryEmbedding?: number[] | null;
}): {
  selected: Array<{ incoming: string; yourReply: string; fromCorpus: boolean; isExplicit: boolean }>;
  semanticMatchesUsed: number;
  corpusPairsUsed: number;
} {
  const {
    examples,
    corpusMatches,
    incomingText,
    recentContext,
    maxCount = 9,
    queryEmbedding,
  } = params;

  const isVeryShortIncoming = incomingText.trim().split(/\s+/).filter(Boolean).length <= 3;
  const recentSelfReplies = recentContext.filter((c) => c.isSelf).slice(-6).map((c) => c.text);
  const momentum = analyzeMultiTurnMomentum(recentContext, incomingText);
  const usedOpenerSet = new Set(momentum.usedOpeners);
  const overusedEmojiSet = new Set(momentum.overusedEmojis);

  const sourceWeight = (src: FewShotExample['source']): number => {
    if (src === 'correction') return 2.4;
    if (src === 'test') return 1.9;
    if (src === 'coach') return 1.8;
    if (src === 'manual') return 1.4;
    return 0.2;
  };

  const orderedExamples = [...examples].sort(
    (a, b) => sourceWeight(b.source) - sourceWeight(a.source)
  );

  const seenKey = new Set<string>();
  const candidates: Array<{
    incoming: string;
    yourReply: string;
    fromCorpus: boolean;
    isExplicit: boolean;
    embedding?: number[];
    sourceRankBoost: number;
  }> = [];

  for (const ex of orderedExamples) {
    const key = `${ex.incoming.toLowerCase().slice(0, 45)}::${ex.yourReply.toLowerCase().slice(0, 45)}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    candidates.push({
      incoming: ex.incoming,
      yourReply: ex.yourReply,
      fromCorpus: false,
      isExplicit: ex.source === 'correction' || ex.source === 'test' || ex.source === 'coach' || ex.source === 'manual',
      embedding: ex.embedding,
      sourceRankBoost: sourceWeight(ex.source),
    });
  }

  for (let i = 0; i < corpusMatches.length; i++) {
    const c = corpusMatches[i];
    const key = `${c.incomingText.toLowerCase().slice(0, 45)}::${c.yourReply.toLowerCase().slice(0, 45)}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    const explicitCorpus =
      c.source === 'correction' || c.source === 'test' || c.source === 'coach' || c.source === 'manual';
    candidates.push({
      incoming: c.incomingText,
      yourReply: c.yourReply,
      fromCorpus: !explicitCorpus,
      isExplicit: explicitCorpus,
      sourceRankBoost:
        c.source === 'correction'
          ? 2.3
          : c.source === 'test'
            ? 1.9
            : c.source === 'coach'
              ? 1.8
              : c.source === 'manual'
                ? 1.3
                : Math.max(0.55, 1.25 - i * 0.06),
    });
  }

  if (candidates.length === 0) {
    return { selected: [], semanticMatchesUsed: 0, corpusPairsUsed: 0 };
  }

  const queryText = isVeryShortIncoming
    ? incomingText
    : [incomingText, ...recentContext.slice(-1).map((c) => c.text)].join(' ');
  const queryTokens = tokenizeSpanish(queryText);
  const isQuestion = incomingText.includes('?');
  let semanticMatchesUsed = 0;

  const scored = candidates.map((cand, idx) => {
    const exTokens = tokenizeSpanish(`${cand.incoming} ${cand.yourReply}`);
    let overlap = 0;
    for (const t of queryTokens) {
      if (exTokens.has(t)) overlap += 1;
    }
    const unionSize = Math.max(1, queryTokens.size + exTokens.size - overlap);
    const lexicalScore = (overlap / unionSize) * 8;

    let semanticScore = 0;
    if (
      queryEmbedding &&
      queryEmbedding.length > 0 &&
      Array.isArray(cand.embedding) &&
      cand.embedding.length === queryEmbedding.length
    ) {
      semanticScore = Math.max(0, cosineSimilarity(queryEmbedding, cand.embedding)) * 12;
    }

    const appliedBoost =
      overlap > 0 || semanticScore > 0.35 || cand.fromCorpus
        ? cand.sourceRankBoost
        : cand.isExplicit
          ? cand.sourceRankBoost * 0.65
          : 0;

    let score = semanticScore + lexicalScore + appliedBoost;
    if (isQuestion && cand.incoming.includes('?')) score += 0.5;

    if (isVeryShortIncoming && cand.yourReply.split(/\s+/).length > 9 && overlap === 0) {
      score -= 3;
    }

    // Anti-repeat rotation: deprioritize examples already echoed recently in this thread
    const maxSim = recentSelfReplies.reduce(
      (mx, prev) => Math.max(mx, jaccardSimilarity(cand.yourReply, prev)),
      0
    );
    if (maxSim >= 0.40) {
      score -= 5.0;
    }
    const candOpener = normalizeOpener(cand.yourReply);
    if (candOpener && usedOpenerSet.has(candOpener)) {
      score -= 2.5;
    }
    if (extractEmojis(cand.yourReply).some((em) => overusedEmojiSet.has(em))) {
      score -= 2.5;
    }

    return { cand, idx, score, overlap, hasSemantic: semanticScore > 0.3 };
  });

  scored.sort((a, b) => b.score - a.score);

  // Balanced slot allocation: up to 4 explicit test/correction anchors + up to 5 real Cloud SQL DB pairs
  const pickedIndices = new Set<number>();
  const pickedItems: typeof scored = [];

  let explicitPicked = 0;
  for (const item of scored) {
    if (explicitPicked >= 4 || pickedItems.length >= maxCount) break;
    if (!item.cand.isExplicit || item.score <= 0) continue;
    pickedIndices.add(item.idx);
    pickedItems.push(item);
    explicitPicked += 1;
  }

  let corpusPicked = 0;
  for (const item of scored) {
    if (corpusPicked >= 5 || pickedItems.length >= maxCount) break;
    if (pickedIndices.has(item.idx) || !item.cand.fromCorpus) continue;
    if (item.score <= 0) continue;
    pickedIndices.add(item.idx);
    pickedItems.push(item);
    corpusPicked += 1;
  }

  for (const item of scored) {
    if (pickedItems.length >= maxCount) break;
    if (pickedIndices.has(item.idx)) continue;
    if (item.overlap > 0 || item.hasSemantic || item.cand.fromCorpus || item.score >= 1.1) {
      pickedIndices.add(item.idx);
      pickedItems.push(item);
    }
  }

  const relevant = pickedItems.slice(0, maxCount);

  const selected = relevant.map((s) => {
    if (s.hasSemantic) semanticMatchesUsed += 1;
    return {
      incoming: s.cand.incoming,
      yourReply: s.cand.yourReply,
      fromCorpus: s.cand.fromCorpus,
      isExplicit: s.cand.isExplicit,
    };
  });

  const corpusPairsUsed = selected.filter((s) => s.fromCorpus).length;
  return { selected, semanticMatchesUsed, corpusPairsUsed };
}

export interface IncomingMediaAttachment {
  buffer: Buffer;
  mimeType: string;
  kind: 'voice' | 'photo';
}

export interface GeneratedStyledReply {
  reply: string;
  bubbles: string[];
  usedSemanticCount: number;
  usedCorpusPairsCount: number;
  antiLoopTriggered: boolean;
  driftGuardTriggered?: boolean;
  usedPersonalityBase: boolean;
}

function splitIntoHumanBubbles(rawText: string, multiBubbleEnabled: boolean, maxBubbles: number): string[] {
  const cleaned = rawText
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .trim();
  if (!cleaned) return [];

  const limit = Math.min(4, Math.max(1, maxBubbles));
  if (!multiBubbleEnabled || limit <= 1) {
    return [cleaned.replace(/\s*\|\|\|\s*/g, ' ').trim()];
  }

  let parts = cleaned
    .split(/\s*\|\|\|\s*/)
    .map((p) => p.replace(/^["'“”]+|["'“”]+$/g, '').trim())
    .filter(Boolean);

  if (parts.length === 1 && cleaned.includes('\n\n')) {
    const paraParts = cleaned
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (paraParts.length >= 2 && paraParts.length <= limit) {
      parts = paraParts;
    }
  }

  if (parts.length > limit) {
    const head = parts.slice(0, limit - 1);
    const tail = parts.slice(limit - 1).join(' ');
    parts = [...head, tail];
  }

  return parts.length > 0 ? parts : [cleaned];
}

const BOTISM_REGEX =
  /\b(entiendo perfectamente|comprendo perfectamente|por supuesto|con mucho gusto|qué interesante|que interesante|suena genial|excelente pregunta|sin duda alguna|en ese caso|la verdad es que|espero que te|estoy aquí para|estoy aqui para|si necesitas algo|cuéntame más|cuentame mas|te agradezco mucho|un placer ayudar|vaya,?\s+no\s+sab[ií]a|no\s+sab[ií]a\s+eso|menudo\s+l[ií]o|vaya\s+tela|qu[eé]\s+faena|vaya\s+palo|ostras|qu[eé]\s+pasada|se\s+trata\s+de\s+un|se\s+utiliza\s+para|es\s+un\s+(?:tipo|compuesto|gas|fen[oó]meno)\s+que)\b/i;

export function detectBotDriftAndRepetition(params: {
  draft: string;
  incomingText: string;
  momentum: MultiTurnMomentum;
  loopKeywords: string[];
  targetAvgWords: number;
  topEmojis?: string[];
}): { flagged: boolean; reasons: string[] } {
  const { draft, incomingText, momentum, loopKeywords, targetAvgWords, topEmojis = [] } = params;
  const flat = draft.replace(/\s*\|\|\|\s*/g, ' ').trim();
  const words = flat.split(/\s+/).filter(Boolean);
  const reasons: string[] = [];

  if (BOTISM_REGEX.test(flat)) {
    reasons.push('suena a bot, noticiero o dialecto español ajeno ("vaya", "menudo lío", "entiendo", "se utiliza para", etc.)');
  }

  if (/\*\*|^\s*[-•]\s+/m.test(draft) || /^\s*\d+\.\s+/m.test(draft)) {
    reasons.push('usa formato Markdown o lista de IA');
  }

  const draftOpener = normalizeOpener(flat);
  const draftTwoOpener = normalizeTwoWordOpener(flat);
  if (
    words.length > 1 &&
    ((draftOpener && momentum.usedOpeners.includes(draftOpener)) ||
      (draftTwoOpener && momentum.usedOpeners.includes(draftTwoOpener)))
  ) {
    reasons.push(`vuelve a arrancar con "${draftOpener}" igual que en turnos recientes`);
  }

  const normFlat = flat
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const normIncoming = incomingText
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  for (const phrase of momentum.repeatedPhrases) {
    if (normFlat.includes(phrase) && !normIncoming.includes(phrase)) {
      reasons.push(`repite la muletilla/frase ya quemada "${phrase}"`);
      break;
    }
  }

  const incomingTokenSet = new Set(extractTopicTokens(incomingText));
  const draftTopicTokens = extractTopicTokens(flat);
  const echoedOverusedWords = momentum.overusedWords.filter(
    (w) => !incomingTokenSet.has(w) && draftTopicTokens.includes(w)
  );
  if (echoedOverusedWords.length >= 2) {
    reasons.push(`repite vocabulario quemado del hilo (${echoedOverusedWords.join(', ')})`);
  }

  const draftEmojis = Array.from(new Set(extractEmojis(flat)));
  if (draftEmojis.length > 0) {
    const repeatedEmoji = draftEmojis.filter((em) => momentum.overusedEmojis.includes(em));
    const backToBackForeignEmoji = draftEmojis.filter(
      (em) =>
        momentum.lastTurnEmojis.includes(em) &&
        topEmojis.length > 0 &&
        !topEmojis.includes(em)
    );
    const badEmojis = Array.from(new Set([...repeatedEmoji, ...backToBackForeignEmoji]));
    if (badEmojis.length > 0) {
      reasons.push(`repite el emoji ${badEmojis.join(' ')} como tic mecánico`);
    }
  }

  const maxSimPrev = momentum.recentSelfReplies.reduce(
    (mx, prev) => Math.max(mx, jaccardSimilarity(flat, prev)),
    0
  );
  if ((words.length >= 3 && maxSimPrev >= 0.48) || maxSimPrev >= 0.62) {
    reasons.push('repite demasiado las mismas palabras o estructura de un turno reciente');
  }

  if (loopKeywords.length > 0) {
    const flatTokens = new Set(draftTopicTokens);
    const echoedLoop = loopKeywords.filter((k) => flatTokens.has(k) && !incomingTokenSet.has(k));
    if (echoedLoop.length > 0) {
      reasons.push(`vuelve a insistir en tema/palabra repetida (${echoedLoop.join(', ')})`);
    }
  }

  if (targetAvgWords > 0 && targetAvgWords <= 10 && incomingText.length <= 180) {
    const hardWordCap = Math.max(15, Math.round(targetAvgWords * 2.2));
    if (words.length > hardWordCap) {
      reasons.push(`se alargó demasiado (${words.length} palabras vs promedio real de ~${targetAvgWords})`);
    }
  }

  if (momentum.forbidTrailingQuestion && flat.endsWith('?') && words.length >= 4) {
    reasons.push('termina con otra pregunta (?) consecutiva como interrogatorio de bot');
  }

  return { flagged: reasons.length > 0, reasons };
}

function sanitizeRecentContextByTime(
  recentContext: Array<{ sender: string; text: string; isSelf: boolean; ts?: number }>
): Array<{ sender: string; text: string; isSelf: boolean; ts?: number }> {
  if (recentContext.length === 0) return [];
  const now = Date.now();
  // Drop turns older than 3 hours so stale past topics never bleed into new chats
  const fresh = recentContext.filter((c) => !c.ts || now - c.ts <= 3 * 3600_000);
  // Drop trailing unanswered contact messages older than 3 minutes (e.g., failed/timed-out earlier turn)
  // so a brand-new message never gets merged with an unrelated stale unanswered message
  const cleaned = [...fresh];
  while (cleaned.length > 0) {
    const tail = cleaned[cleaned.length - 1];
    if (!tail.isSelf && tail.ts && now - tail.ts > 3 * 60_000) {
      cleaned.pop();
    } else {
      break;
    }
  }
  return cleaned;
}

function buildMultiTurnContents(params: {
  recentContext: Array<{ sender: string; text: string; isSelf: boolean; ts?: number }>;
  chatType: 'PV' | 'Grupo' | 'Simulador';
  chatTitle: string;
  senderName: string;
  incomingText: string;
  media?: IncomingMediaAttachment;
}):
  | string
  | { parts: Array<{ inlineData?: { mimeType: string; data: string }; text?: string }> }
  | Array<{ role: 'user' | 'model'; parts: Array<{ inlineData?: { mimeType: string; data: string }; text?: string }> }> {
  const { recentContext, chatType, chatTitle, senderName, incomingText, media } = params;

  if (recentContext.length === 0 && !media) {
    return `[${chatType} · ${chatTitle}] ${senderName}: ${incomingText}`;
  }

  if (recentContext.length === 0 && media) {
    return {
      parts: [
        { inlineData: { mimeType: media.mimeType, data: media.buffer.toString('base64') } },
        { text: `[${chatType} · ${chatTitle}] ${senderName}: ${incomingText}` },
      ],
    };
  }

  const turns: Array<{ role: 'user' | 'model'; text: string; ts?: number }> = [];
  for (const item of recentContext.slice(-10)) {
    const role: 'user' | 'model' = item.isSelf ? 'model' : 'user';
    const lineText = item.isSelf
      ? item.text.trim()
      : chatType === 'Grupo'
        ? `${item.sender}: ${item.text.trim()}`
        : item.text.trim();
    if (!lineText) continue;

    const prev = turns[turns.length - 1];
    if (prev && prev.role === role) {
      prev.text = `${prev.text}\n${lineText}`;
      if (item.ts) prev.ts = item.ts;
    } else {
      turns.push({ role, text: lineText, ts: item.ts });
    }
  }

  // Gemini Content[] must begin with a user turn
  if (turns.length > 0 && turns[0].role === 'model') {
    turns.unshift({
      role: 'user',
      text: `[${chatType} · ${chatTitle}] ${senderName}: (conversación en curso)`,
    });
  }

  const formattedIncoming =
    chatType === 'Grupo'
      ? `[${chatType} · ${chatTitle}] ${senderName}: ${incomingText}`
      : incomingText;

  const contents: Array<{
    role: 'user' | 'model';
    parts: Array<{ inlineData?: { mimeType: string; data: string }; text?: string }>;
  }> = turns.map((t) => ({
    role: t.role,
    parts: [{ text: t.text }],
  }));

  const lastMeta = turns[turns.length - 1];
  const lastTurn = contents[contents.length - 1];
  const incomingParts: Array<{ inlineData?: { mimeType: string; data: string }; text?: string }> = media
    ? [
        { inlineData: { mimeType: media.mimeType, data: media.buffer.toString('base64') } },
        { text: formattedIncoming },
      ]
    : [{ text: formattedIncoming }];

  if (lastTurn && lastTurn.role === 'user' && !media) {
    const gapFromLastMs = lastMeta?.ts ? Date.now() - lastMeta.ts : 0;
    if (gapFromLastMs > 180_000) {
      contents.push({ role: 'model', parts: [{ text: '(tema previo cerrado)' }] });
      contents.push({ role: 'user', parts: incomingParts });
    } else {
      lastTurn.parts.push({ text: `\n${formattedIncoming}` });
    }
  } else if (lastTurn && lastTurn.role === 'user' && media) {
    contents.push({ role: 'model', parts: [{ text: 'ok' }] });
    contents.push({ role: 'user', parts: incomingParts });
  } else {
    contents.push({ role: 'user', parts: incomingParts });
  }

  return contents;
}

export async function generateStyledReply(params: {
  styleProfile: StyleProfile;
  chatType: 'PV' | 'Grupo' | 'Simulador';
  chatTitle: string;
  senderName: string;
  incomingText: string;
  recentContext: Array<{ sender: string; text: string; isSelf: boolean; ts?: number }>;
  contactMemory?: ContactMemoryEntry;
  corpusMatches?: CorpusPairEntry[];
  media?: IncomingMediaAttachment;
  enableSemanticMemory?: boolean;
  multiBubbleEnabled?: boolean;
  maxBubblesPerReply?: number;
}): Promise<GeneratedStyledReply> {
  const {
    styleProfile,
    chatType,
    chatTitle,
    senderName,
    incomingText,
    recentContext: rawRecentContext,
    contactMemory,
    corpusMatches = [],
    media,
    enableSemanticMemory = true,
    multiBubbleEnabled = true,
    maxBubblesPerReply = 3,
  } = params;
  const ai = getAiClient();
  const recentContext = sanitizeRecentContextByTime(rawRecentContext);

  const { summaryTone, writingTraits, manualRules, metrics, fewShotExamples } = styleProfile;
  const cleanCatchphrases = sanitizeCatchphrases(styleProfile.catchphrases);
  const pBase = normalizePersonalityBase(styleProfile.personalityBase);
  const hasCompiledPersonality = Boolean(pBase.completedAt && pBase.coreIdentity);
  const coachUserTurns = (pBase.coachConversation ?? []).filter((m) => m.role === 'user');
  const hasLivePersonality = Boolean(
    hasCompiledPersonality ||
      pBase.testAnswers.length > 0 ||
      coachUserTurns.length > 0 ||
      pBase.situationalRules.length > 0 ||
      fewShotExamples.some(
        (ex) => ex.source === 'correction' || ex.source === 'test' || ex.source === 'coach'
      )
  );

  const explicitReplies = collectExplicitUserReplies(styleProfile);
  const effectiveMetrics =
    explicitReplies.length >= 3 ? blendExplicitStyleMetrics(metrics, explicitReplies) : metrics;

  const targetWords = effectiveMetrics.avgWordsPerMessage > 0
    ? Math.max(2, Math.min(14, Math.round(effectiveMetrics.avgWordsPerMessage)))
    : 8;

  const formattingInstructions: string[] = [];
  if (effectiveMetrics.analyzedMessageCount > 0) {
    if (effectiveMetrics.lowercaseRate >= 0.55) {
      formattingInstructions.push(
        `Empieza casi siempre en minúsculas (${Math.round(effectiveMetrics.lowercaseRate * 100)}% habitual).`
      );
    } else if (effectiveMetrics.lowercaseRate <= 0.25 && explicitReplies.length >= 5) {
      formattingInstructions.push('Usa mayúscula inicial normal al arrancar.');
    }
    if (effectiveMetrics.trailingPunctuationRate <= 0.25) {
      formattingInstructions.push('Sin punto final al cerrar mensajes.');
    }
    formattingInstructions.push(
      targetWords <= 5
        ? `Muy breve (~${targetWords} palabras por burbuja, cero párrafos).`
        : `Extensión natural de chat (~${targetWords} palabras por burbuja, directo al grano).`
    );
    if (effectiveMetrics.topEmojis.length > 0) {
      formattingInstructions.push(`Emojis solo ocasionales si pegan: ${effectiveMetrics.topEmojis.join(' ')}.`);
    } else {
      formattingInstructions.push('Casi cero emojis salvo que el momento lo pida.');
    }
  }

  const momentum = analyzeMultiTurnMomentum(recentContext, incomingText);
  const loopInfo = detectTopicLoopInContext(recentContext, incomingText);

  const hasAnyEmbeddings = fewShotExamples.some(
    (ex) => Array.isArray(ex.embedding) && ex.embedding.length > 0
  );
  let queryEmbedding: number[] | null = null;
  if (enableSemanticMemory && hasAnyEmbeddings && incomingText.trim().length >= 12) {
    const queryForEmbed = [incomingText, ...recentContext.slice(-1).map((c) => c.text)].join(' ');
    queryEmbedding = await embedText(queryForEmbed, 1200);
  }

  const {
    selected: selectedExamples,
    semanticMatchesUsed,
    corpusPairsUsed,
  } = selectRelevantExamples({
    examples: fewShotExamples,
    corpusMatches,
    incomingText,
    recentContext,
    maxCount: 9,
    queryEmbedding,
  });

  const examplesBlock =
    selectedExamples.length > 0
      ? selectedExamples
          .map(
            (ex) =>
              `${ex.fromCorpus ? '[TU CHAT REAL BD] ' : ex.isExplicit ? '[TU VOZ CONFIRMADA] ' : ''}Otro: "${ex.incoming}" -> Tú: "${ex.yourReply}"`
          )
          .join('\n')
      : '(Sin pares directos; apóyate en tu carácter y estilo real sin inventar datos).';

  const memoryLines: string[] = [];
  if (enableSemanticMemory && contactMemory) {
    if (contactMemory.relationshipHint) {
      memoryLines.push(`Relación con ${senderName}: ${contactMemory.relationshipHint}`);
    }
    if (contactMemory.toneOverride) {
      memoryLines.push(`Tono con este contacto: ${contactMemory.toneOverride}`);
    }
    if (contactMemory.facts.length > 0) {
      memoryLines.push(`Hechos confirmados:\n${contactMemory.facts.slice(0, 6).map((f) => `- ${f}`).join('\n')}`);
    }
  }

  // Filter out catchphrases already used in the last 3 bot turns so it never sounds like a broken record
  const recentSelfBlob = momentum.recentSelfReplies.slice(-3).join(' ').toLowerCase();
  const hasUnsynthesizedTest = pBase.testAnswers.length >= 3 && !pBase.completedAt;
  const recentExplicitBlob = explicitReplies.join(' ').toLowerCase();
  const baseCatchphrases = hasUnsynthesizedTest
    ? cleanCatchphrases.filter((c) => recentExplicitBlob.includes(c.toLowerCase()))
    : cleanCatchphrases;
  const rotatedCatchphrases = baseCatchphrases
    .filter((c) => !recentSelfBlob.includes(c.toLowerCase()))
    .slice(0, 8);

  const contextualAnswers = selectContextualTestAnswers(
    pBase.testAnswers,
    incomingText,
    chatType,
    7,
    momentum.recentSelfReplies
  );

  const effectiveTraits = writingTraits.filter((trait) => {
    const low = trait.toLowerCase();
    if (
      explicitReplies.length >= 3 &&
      effectiveMetrics.topEmojis.length === 0 &&
      /\b(emoji|emoticon|carita)\b/i.test(low) &&
      !/\b(sin emoji|no usa emoji|evita emoji|pocos emoji|cero emoji)\b/i.test(low)
    ) {
      return false;
    }
    if (
      explicitReplies.length >= 3 &&
      effectiveMetrics.trailingPunctuationRate <= 0.15 &&
      /\b(punto final|puntuaci[oó]n estricta|puntos al final)\b/i.test(low) &&
      !/\b(sin punto|no pone punto|omite punto)\b/i.test(low)
    ) {
      return false;
    }
    return true;
  });

  const facetLines: string[] = [];
  if (pBase.personalityFacets) {
    const f = pBase.personalityFacets;
    if (f.humorAndBanter) facetLines.push(`- Humor/vacile: ${f.humorAndBanter}`);
    if (f.emotionalRange) facetLines.push(`- Energía/ánimo: ${f.emotionalRange}`);
    if (f.debateAndOpinions) facetLines.push(`- Opinión/desacuerdo: ${f.debateAndOpinions}`);
    if (f.socialEnergyAndRhythm) facetLines.push(`- Ritmo social: ${f.socialEnergyAndRhythm}`);
    if (f.spontaneousHabits) facetLines.push(`- Espontaneidad: ${f.spontaneousHabits}`);
  }

  const personalityLines: string[] = [];
  if (hasCompiledPersonality) {
    personalityLines.push(`- Carácter: ${pBase.coreIdentity}`);
    personalityLines.push(
      `- Trato (${chatType === 'Grupo' ? 'Grupo' : 'PV'}): ${pBase.pvVsGroupBehavior || 'natural y directo'}`
    );
    if (facetLines.length > 0) {
      personalityLines.push(...facetLines);
    }
    if (pBase.realInterestsAndTopics.length > 0) {
      personalityLines.push(`- Intereses reales: ${pBase.realInterestsAndTopics.join(', ')}`);
    }
  } else if (hasLivePersonality) {
    personalityLines.push(
      `- Imita la cadencia, energía y vocabulario directo de tus respuestas reales abajo.`
    );
  }
  if (pBase.situationalRules.length > 0) {
    personalityLines.push(
      `- Reglas aprendidas: ${pBase.situationalRules.slice(-6).join(' | ')}`
    );
  }
  if (contextualAnswers.length > 0) {
    personalityLines.push(
      `Referencias vivas de cómo reaccionas tú:\n${contextualAnswers
        .map((a) => `  * Ante "${a.incomingPrompt}" => "${a.userAnswer}"`)
        .join('\n')}`
    );
  }

  const antiDriftLines: string[] = [];
  if (momentum.selfTurnCount >= 2) {
    antiDriftLines.push(
      `CONVERSACIÓN EN MARCHA (turno #${momentum.selfTurnCount + 1}): Responde específicamente al mensaje NUEVO del contacto. PROHIBIDO reciclar excusas genéricas o sonar como bot ("entiendo perfectamente", "por supuesto", "qué interesante", "la verdad es que").`
    );
  }
  if (momentum.usedOpeners.length > 0) {
    antiDriftLines.push(
      `NO empieces tu mensaje igual que tus turnos recientes (PROHIBIDO arrancar con: ${momentum.usedOpeners.map((o) => `"${o}"`).join(', ')}). Varía el arranque.`
    );
  }
  if (momentum.repeatedPhrases.length > 0) {
    antiDriftLines.push(
      `PROHIBIDO repetir frases ya quemadas en este hilo: ${momentum.repeatedPhrases.map((p) => `"${p}"`).join(', ')}.`
    );
  }
  if (momentum.overusedWords.length > 0) {
    antiDriftLines.push(
      `Evita volver a usar estas palabras repetidas si el contacto no las trajo ahora: ${momentum.overusedWords.join(', ')}.`
    );
  }
  if (momentum.overusedEmojis.length > 0 || momentum.lastTurnEmojis.length > 0) {
    const blockedEmojis = Array.from(new Set([...momentum.overusedEmojis, ...momentum.lastTurnEmojis]));
    antiDriftLines.push(
      `PROHIBIDO repetir los mismos emojis recientes (${blockedEmojis.join(' ')}). Si no hace falta emoji, NO pongas ninguno.`
    );
  }
  if (momentum.forbidTrailingQuestion) {
    antiDriftLines.push(
      'Ya hiciste una pregunta en el turno reciente: reacciona o comenta SIN terminar con otra pregunta (?).'
    );
  }
  if (loopInfo.triggered) {
    antiDriftLines.push(
      `PROHIBIDO volver a mencionar temas o tics ya repetidos: [${loopInfo.repeatedKeywords.join(', ')}].`
    );
  }

  const multiBubbleRule = multiBubbleEnabled
    ? `Si queda más natural en 2–${Math.min(4, Math.max(2, maxBubblesPerReply))} mensajes cortos seguidos, sepáralos con |||. Si basta 1 mensaje corto, no uses |||.`
    : 'Envía 1 solo mensaje sin |||.';

  const mediaRule = media
    ? media.kind === 'voice'
      ? 'Nota de voz adjunta: responde natural a lo que dice sin mencionar "en tu audio dices...".'
      : 'Foto adjunta: reacciona natural sin describirla como IA.'
    : '';

  const systemInstruction = `Eres la persona real dueña de esta cuenta de Telegram escribiendo directamente en chat. Nunca reveles ser bot o IA, ni uses listas o tono de asistente/noticiero.

IDENTIDAD Y PERSONALIDAD MULTIDIMENSIONAL (PRIORIDAD MÁXIMA):
${personalityLines.join('\n') || '- Responde directo, coherente con el hilo y como persona real.'}

LÍMITES, DIALECTO Y EVASIÓN (CRÍTICO):
- ${pBase.evasionProtocol} (Ejemplos: ${pBase.evasionExamples.slice(0, 4).map((e) => `"${e}"`).join(', ')})
- Nunca inventes hechos, fechas, lugares ni promesas que no consten.
- Respeta ESTRICTAMENTE tu dialecto, jerga y ortografía reales (ej. si hablas cubano/casual, PROHIBIDO usar frases de España/bot como "vaya, no sabía eso", "menudo lío", "vale", "ostras", "qué faena", ni definiciones largas tipo Wikipedia).
- Si el contacto reenvía una noticia, parte oficial o texto largo: NO lo resumas ni comentes como locutor; reacciona corto y natural en tu propia jerga a ese mensaje puntual.
- Responde EXCLUSIVAMENTE al último mensaje entrante; nunca arrastres temas viejos sin relación.

ESTILO DE ESCRITURA:
${summaryTone ? `- Tono: ${summaryTone}` : ''}
${effectiveTraits.slice(0, 5).map((t) => `- ${t}`).join('\n')}
${formattingInstructions.map((f) => `- ${f}`).join('\n')}
${manualRules.length ? manualRules.map((r) => `- Regla: ${r}`).join('\n') : ''}
${rotatedCatchphrases.length ? `- Modismos frescos disponibles (úsalos solo si salen solos, nunca forzados): ${rotatedCatchphrases.join(', ')}` : ''}

CONTROL ANTI-BOT Y ANTI-DISCO RAYADO:
${antiDriftLines.length ? antiDriftLines.map((l) => `- ${l}`).join('\n') : '- Céntrate en el mensaje nuevo sin repetir ideas anteriores.'}

${memoryLines.length ? `MEMORIA DEL CONTACTO:\n${memoryLines.join('\n')}\n` : ''}
EJEMPLOS REALES DE TU BASE DE DATOS Y TEST (varía el fraseo, no los copies robóticamente):
${examplesBlock}

${multiBubbleRule}
${mediaRule}

Responde ÚNICAMENTE con el texto exacto para enviar en Telegram (sin comillas ni "Tú:").`;

  const contents = buildMultiTurnContents({
    recentContext,
    chatType,
    chatTitle,
    senderName,
    incomingText,
    media,
  });

  const replyGenStart = Date.now();
  const response = await generateContentWithFallback(ai, {
    contents,
    fastFailover: true,
    timeoutMs: 10_500,
    config: {
      systemInstruction,
    },
  });

  let rawReply = (response.text ?? '').trim();
  if (!rawReply) {
    throw new Error('Gemini devolvió una respuesta vacía.');
  }

  let driftGuardTriggered = false;
  const driftCheck = detectBotDriftAndRepetition({
    draft: rawReply,
    incomingText,
    momentum,
    loopKeywords: loopInfo.repeatedKeywords,
    targetAvgWords: targetWords,
    topEmojis: effectiveMetrics.topEmojis,
  });

  if (driftCheck.flagged && Date.now() - replyGenStart < 4_800) {
    driftGuardTriggered = true;
    try {
      const lastFewCtx = recentContext
        .slice(-5)
        .map((m) => `${m.isSelf ? 'Tú' : m.sender}: ${m.text}`)
        .join('\n');
      const blockedEmojis = Array.from(new Set([...momentum.overusedEmojis, ...momentum.lastTurnEmojis]));
      const repairPrompt = `Tu borrador anterior sonó repetitivo, largo o robótico/ajeno porque: ${driftCheck.reasons.join('; ')}.

ÚLTIMOS MENSAJES DEL CHAT:
${lastFewCtx || '(inicio)'}
${senderName}: ${incomingText}

BORRADOR A DESCARTAR:
"${rawReply}"

REESCRÍBELO completamente distinto como la persona real reaccionando SOLO al último mensaje:
- Máximo ~${Math.max(4, targetWords + 3)} palabras por burbuja, directo y espontáneo, cero tono de IA/Wikipedia/noticiero.
- Respeta tu dialecto real (${summaryTone ? summaryTone.slice(0, 120) : 'casual directo'}); cero frases tipo "vaya, no sabía eso", "menudo lío".
- ${effectiveMetrics.lowercaseRate >= 0.5 ? 'Empieza en minúsculas' : 'Capitalización normal'}, ${effectiveMetrics.trailingPunctuationRate <= 0.25 ? 'sin punto final' : 'puntuación natural'}.
- ${momentum.usedOpeners.length ? `PROHIBIDO empezar con: ${momentum.usedOpeners.join(', ')}.` : 'Usa un arranque distinto.'}
- ${momentum.repeatedPhrases.length ? `PROHIBIDO repetir frases como: ${momentum.repeatedPhrases.join(', ')}.` : 'No recicles frases previas.'}
- ${blockedEmojis.length ? `NO uses estos emojis repetidos: ${blockedEmojis.join(' ')} (mejor sin emoji).` : 'Sin muletillas forzadas.'}
- ${momentum.forbidTrailingQuestion ? 'NO termines con pregunta (?).' : 'Responde directo al punto.'}
Devuelve SOLO el mensaje nuevo para Telegram.`;

      const repaired = await generateContentWithFallback(ai, {
        preferredModels: ['gemini-3.1-flash-lite'],
        fastFailover: true,
        timeoutMs: 4_500,
        contents: repairPrompt,
        config: {
          systemInstruction: `Imitas exactamente la voz humana real de Telegram sin sonar a bot ni a dialecto ajeno: ${pBase.coreIdentity || summaryTone || 'directo, casual, breve, cero robótico'}.`,
        },
      });
      const candidate = (repaired.text ?? '').trim();
      if (candidate && candidate.length >= 1) {
        rawReply = candidate;
      }
    } catch {
      // Keep original draft and apply final emoji sanitizer below if needed
    }
  }

  // Last-mile guard: strip repeated/overused emojis if the model still echoed one
  if (momentum.overusedEmojis.length > 0) {
    let cleanedEmojiReply = rawReply;
    for (const em of momentum.overusedEmojis) {
      cleanedEmojiReply = cleanedEmojiReply.split(em).join('');
    }
    cleanedEmojiReply = cleanedEmojiReply.replace(/\s{2,}/g, ' ').replace(/\s+([,!.?])/g, '$1').trim();
    if (cleanedEmojiReply.length >= 2) {
      rawReply = cleanedEmojiReply;
    }
  }

  const bubbles = splitIntoHumanBubbles(rawReply, multiBubbleEnabled, maxBubblesPerReply);
  return {
    reply: bubbles.join('\n'),
    bubbles,
    usedSemanticCount: semanticMatchesUsed,
    usedCorpusPairsCount: corpusPairsUsed,
    antiLoopTriggered: loopInfo.triggered,
    driftGuardTriggered,
    usedPersonalityBase: hasLivePersonality,
  };
}

export async function extractContactMemoryFromTurn(params: {
  senderName: string;
  chatType: 'PV' | 'Grupo';
  incomingText: string;
  replyText: string;
  existingMemory?: ContactMemoryEntry;
}): Promise<{
  relationshipHint?: string;
  toneOverride?: string;
  newFacts: string[];
}> {
  const { senderName, chatType, incomingText, replyText, existingMemory } = params;
  if (incomingText.length < 28) {
    return { newFacts: [] };
  }
  if ((modelCooldownUntil.get('gemini-3.1-flash-lite') ?? 0) > Date.now()) {
    return { newFacts: [] };
  }

  try {
    const ai = getAiClient();
    const existingBlock = existingMemory
      ? `Memoria actual: relación="${existingMemory.relationshipHint}", tono="${existingMemory.toneOverride}", hechos=${JSON.stringify(existingMemory.facts.slice(0, 8))}`
      : 'Sin memoria previa.';

    // Only extract durable facts stated by the contact — NEVER record transient jokes/claims from bot's own reply
    const prompt = `Analiza lo que dijo "${senderName}" en Telegram (${chatType}) y extrae ÚNICAMENTE hechos duraderos reales sobre ese contacto (su trabajo, gustos, relación contigo o planes concretos que él/ella mencionó). PROHIBIDO guardar ocurrencias, bromas o afirmaciones generadas en tu respuesta. Ignora saludos o charla trivial.

${existingBlock}

${senderName} dijo: "${incomingText.slice(0, 500)}"
Contexto de tono (NO extraer hechos de aquí): "${replyText.slice(0, 200)}"`;

    const response = await generateContentWithFallback(ai, {
      preferredModels: ['gemini-3.1-flash-lite'],
      contents: prompt,
      config: {
        systemInstruction:
          'Extrae memoria factual breve en español solo sobre datos reales que el contacto afirmó. Nunca guardes bromas ni datos sensibles.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            relationshipHint: {
              type: Type.STRING,
              description: 'Ej. "amigo cercano", "compañero de trabajo", "cliente", o vacío si no se deduce.',
            },
            toneOverride: {
              type: Type.STRING,
              description: 'Ej. "muy informal y con bromas", "cordial y directo", o vacío.',
            },
            newFacts: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: 'Hasta 2 hechos concretos afirmados por el contacto (vacío si no hay hechos duraderos).',
            },
          },
          required: ['relationshipHint', 'toneOverride', 'newFacts'],
        },
      },
    });

    const parsed = JSON.parse((response.text ?? '{}').trim()) as {
      relationshipHint?: string;
      toneOverride?: string;
      newFacts?: string[];
    };

    const sanitizedFacts: string[] = [];
    for (const f of Array.isArray(parsed.newFacts) ? parsed.newFacts : []) {
      const clean = redactSensitiveInfo(String(f)).cleaned;
      if (clean && clean.length >= 6 && clean.length <= 140) {
        sanitizedFacts.push(clean);
      }
    }

    return {
      relationshipHint: parsed.relationshipHint
        ? redactSensitiveInfo(parsed.relationshipHint).cleaned.slice(0, 80)
        : undefined,
      toneOverride: parsed.toneOverride
        ? redactSensitiveInfo(parsed.toneOverride).cleaned.slice(0, 80)
        : undefined,
      newFacts: sanitizedFacts.slice(0, 2),
    };
  } catch {
    return { newFacts: [] };
  }
}

export function isWithinActiveSchedule(schedule: ActiveSchedule): boolean {
  if (!schedule.enabled) return true;
  let hhmm = '12:00';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: schedule.timezone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const h = parts.find((p) => p.type === 'hour')?.value ?? '12';
    const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
    hhmm = `${h === '24' ? '00' : h}:${m}`;
  } catch {
    const now = new Date();
    hhmm = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
  }

  const start = schedule.startHour || '08:00';
  const end = schedule.endHour || '23:30';
  if (start <= end) {
    return hhmm >= start && hhmm <= end;
  }
  return hhmm >= start || hhmm <= end;
}

function sampleEvenly<T>(items: T[], maxCount: number): T[] {
  if (items.length <= maxCount) return items;
  const step = items.length / maxCount;
  const result: T[] = [];
  for (let i = 0; i < maxCount; i++) {
    result.push(items[Math.floor(i * step)]);
  }
  return result;
}
