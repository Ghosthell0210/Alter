import crypto from 'node:crypto';
import { and, desc, eq, ilike, notInArray, or, sql } from 'drizzle-orm';
import type {
  AppPersistedState,
  ContactMemoryEntry,
  CorpusPairEntry,
  CorpusStats,
  ReplyLogEntry,
  TrainingJobRecord,
} from '../../server/types.ts';
import { db, isSqlConfigured } from './index.ts';
import {
  contactMemories,
  corpusPairs,
  echomeState,
  replyLogs,
  trainingHistory,
} from './schema.ts';

const PRIMARY_OWNER_KEY = 'primary';

export async function loadPersistedStateFromDb(): Promise<
  (Partial<AppPersistedState> & { updatedAt?: Date }) | null
> {
  if (!isSqlConfigured()) return null;

  try {
    const [coreRows, memoryRows, logRows, historyRows] = await Promise.all([
      db.select().from(echomeState).where(eq(echomeState.ownerKey, PRIMARY_OWNER_KEY)).limit(1),
      db.select().from(contactMemories).orderBy(desc(contactMemories.lastInteractionAt)).limit(120),
      db.select().from(replyLogs).orderBy(desc(replyLogs.timestamp)).limit(200),
      db.select().from(trainingHistory).orderBy(desc(trainingHistory.startedAt)).limit(100),
    ]);

    const core = coreRows[0];
    if (!core) {
      return null;
    }

    const mappedMemories: ContactMemoryEntry[] = memoryRows.map((m) => ({
      chatId: m.chatId,
      contactName: m.contactName,
      chatType: m.chatType === 'Grupo' ? 'Grupo' : 'PV',
      relationshipHint: m.relationshipHint,
      toneOverride: m.toneOverride,
      facts: Array.isArray(m.factsJson) ? m.factsJson : [],
      interactionCount: m.interactionCount,
      lastInteractionAt: m.lastInteractionAt,
    }));

    const mappedLogs: ReplyLogEntry[] = logRows.map((l) => ({
      id: l.id,
      timestamp: l.timestamp,
      chatType:
        l.chatType === 'PV' || l.chatType === 'Grupo' ? l.chatType : 'Simulador',
      chatId: l.chatId,
      chatTitle: l.chatTitle,
      senderName: l.senderName,
      incomingText: l.incomingText,
      generatedReply: l.generatedReply,
      latencyMs: l.latencyMs,
      status: l.status === 'error' || l.status === 'simulated' ? l.status : 'sent',
      errorMessage: l.errorMessage ?? undefined,
      mediaKind: l.mediaKind === 'voice' || l.mediaKind === 'photo' ? l.mediaKind : undefined,
      bubblesCount: l.bubblesCount ?? undefined,
    }));

    const mappedHistory: TrainingJobRecord[] = historyRows.map((h) => ({
      id: h.id,
      startedAt: h.startedAt,
      finishedAt: h.finishedAt ?? null,
      source: h.source as TrainingJobRecord['source'],
      status: h.status as TrainingJobRecord['status'],
      stageLabel: h.stageLabel,
      progressPct: h.progressPct,
      fileName: h.fileName ?? undefined,
      fileSizeBytes: h.fileSizeBytes ?? undefined,
      detectedOwner: h.detectedOwner ?? undefined,
      groupsScanned: h.groupsScanned ?? undefined,
      totalGroups: h.totalGroups ?? undefined,
      currentGroupTitle: h.currentGroupTitle ?? undefined,
      messagesAnalyzed: h.messagesAnalyzed,
      pairsExtracted: h.pairsExtracted,
      piiRedactedCount: h.piiRedactedCount,
      durationMs: h.durationMs,
      errorMessage: h.errorMessage ?? undefined,
    }));

    return {
      credentials: core.credentialsJson,
      settings: core.settingsJson,
      styleProfile: core.styleProfileJson,
      contactMemories: mappedMemories,
      replyLogs: mappedLogs,
      trainingHistory: mappedHistory,
      updatedAt: core.updatedAt,
    };
  } catch (error) {
    console.error('Database load failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function getRemoteStateUpdatedAt(): Promise<number | null> {
  if (!isSqlConfigured()) return null;
  try {
    const rows = await db
      .select({ updatedAt: echomeState.updatedAt })
      .from(echomeState)
      .where(eq(echomeState.ownerKey, PRIMARY_OWNER_KEY))
      .limit(1);
    return rows[0]?.updatedAt ? rows[0].updatedAt.getTime() : null;
  } catch {
    return null;
  }
}

export async function savePersistedStateToDb(
  nextState: AppPersistedState,
  userId?: number
): Promise<number> {
  if (!isSqlConfigured()) return Date.now();

  const savedAt = new Date();
  try {
    await db
      .insert(echomeState)
      .values({
        ownerKey: PRIMARY_OWNER_KEY,
        userId: userId ?? null,
        credentialsJson: nextState.credentials,
        settingsJson: nextState.settings,
        styleProfileJson: nextState.styleProfile,
        updatedAt: savedAt,
      })
      .onConflictDoUpdate({
        target: echomeState.ownerKey,
        set: {
          ...(userId !== undefined ? { userId } : {}),
          credentialsJson: nextState.credentials,
          settingsJson: nextState.settings,
          styleProfileJson: nextState.styleProfile,
          updatedAt: savedAt,
        },
      });

    // Batch sync contact memories (dedup by chatId)
    const memMap = new Map<string, (typeof nextState.contactMemories)[number]>();
    for (const m of nextState.contactMemories.slice(0, 120)) {
      if (m.chatId && !memMap.has(m.chatId)) memMap.set(m.chatId, m);
    }
    const memories = Array.from(memMap.values());
    const memIds = memories.map((m) => m.chatId);
    if (memIds.length === 0) {
      await db.delete(contactMemories);
    } else {
      await db.delete(contactMemories).where(notInArray(contactMemories.chatId, memIds));
      await db
        .insert(contactMemories)
        .values(
          memories.map((m) => ({
            chatId: m.chatId,
            contactName: m.contactName,
            chatType: m.chatType,
            relationshipHint: m.relationshipHint || '',
            toneOverride: m.toneOverride || '',
            factsJson: m.facts,
            interactionCount: m.interactionCount,
            lastInteractionAt: m.lastInteractionAt,
          }))
        )
        .onConflictDoUpdate({
          target: contactMemories.chatId,
          set: {
            contactName: sql`excluded.contact_name`,
            chatType: sql`excluded.chat_type`,
            relationshipHint: sql`excluded.relationship_hint`,
            toneOverride: sql`excluded.tone_override`,
            factsJson: sql`excluded.facts_json`,
            interactionCount: sql`excluded.interaction_count`,
            lastInteractionAt: sql`excluded.last_interaction_at`,
          },
        });
    }

    // Batch sync reply logs (latest 200, dedup by id)
    const logMap = new Map<string, (typeof nextState.replyLogs)[number]>();
    for (const l of nextState.replyLogs.slice(0, 200)) {
      if (l.id && !logMap.has(l.id)) logMap.set(l.id, l);
    }
    const logs = Array.from(logMap.values());
    const logIds = logs.map((l) => l.id);
    if (logIds.length === 0) {
      await db.delete(replyLogs);
    } else {
      await db.delete(replyLogs).where(notInArray(replyLogs.id, logIds));
      await db
        .insert(replyLogs)
        .values(
          logs.map((l) => ({
            id: l.id,
            timestamp: l.timestamp,
            chatType: l.chatType,
            chatId: l.chatId,
            chatTitle: l.chatTitle,
            senderName: l.senderName,
            incomingText: l.incomingText,
            generatedReply: l.generatedReply,
            latencyMs: l.latencyMs,
            status: l.status,
            errorMessage: l.errorMessage ?? null,
            mediaKind: l.mediaKind ?? null,
            bubblesCount: l.bubblesCount ?? null,
          }))
        )
        .onConflictDoUpdate({
          target: replyLogs.id,
          set: {
            timestamp: sql`excluded.timestamp`,
            senderName: sql`excluded.sender_name`,
            incomingText: sql`excluded.incoming_text`,
            status: sql`excluded.status`,
            generatedReply: sql`excluded.generated_reply`,
            latencyMs: sql`excluded.latency_ms`,
            bubblesCount: sql`excluded.bubbles_count`,
            errorMessage: sql`excluded.error_message`,
          },
        });
    }

    // Batch sync training history (latest 100, dedup by id)
    const histMap = new Map<string, (typeof nextState.trainingHistory)[number]>();
    for (const h of nextState.trainingHistory.slice(0, 100)) {
      if (h.id && !histMap.has(h.id)) histMap.set(h.id, h);
    }
    const history = Array.from(histMap.values());
    if (history.length > 0) {
      await db
        .insert(trainingHistory)
        .values(
          history.map((h) => ({
            id: h.id,
            startedAt: h.startedAt,
            finishedAt: h.finishedAt,
            source: h.source,
            status: h.status,
            stageLabel: h.stageLabel,
            progressPct: h.progressPct,
            fileName: h.fileName ?? null,
            fileSizeBytes: h.fileSizeBytes ?? null,
            detectedOwner: h.detectedOwner ?? null,
            groupsScanned: h.groupsScanned ?? null,
            totalGroups: h.totalGroups ?? null,
            currentGroupTitle: h.currentGroupTitle ?? null,
            messagesAnalyzed: h.messagesAnalyzed,
            pairsExtracted: h.pairsExtracted,
            piiRedactedCount: h.piiRedactedCount,
            durationMs: h.durationMs,
            errorMessage: h.errorMessage ?? null,
          }))
        )
        .onConflictDoUpdate({
          target: trainingHistory.id,
          set: {
            finishedAt: sql`excluded.finished_at`,
            status: sql`excluded.status`,
            stageLabel: sql`excluded.stage_label`,
            progressPct: sql`excluded.progress_pct`,
            detectedOwner: sql`excluded.detected_owner`,
            groupsScanned: sql`excluded.groups_scanned`,
            totalGroups: sql`excluded.total_groups`,
            currentGroupTitle: sql`excluded.current_group_title`,
            messagesAnalyzed: sql`excluded.messages_analyzed`,
            pairsExtracted: sql`excluded.pairs_extracted`,
            piiRedactedCount: sql`excluded.pii_redacted_count`,
            durationMs: sql`excluded.duration_ms`,
            errorMessage: sql`excluded.error_message`,
          },
        });
    }
    return savedAt.getTime();
  } catch (error) {
    console.error('Database save failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export async function claimOrVerifyPrimaryOwner(userId: number): Promise<boolean> {
  if (!isSqlConfigured()) return true;
  try {
    const rows = await db
      .select({ userId: echomeState.userId })
      .from(echomeState)
      .where(eq(echomeState.ownerKey, PRIMARY_OWNER_KEY))
      .limit(1);

    const existingOwnerId = rows[0]?.userId;
    if (existingOwnerId === null || existingOwnerId === undefined) {
      await db
        .update(echomeState)
        .set({ userId, updatedAt: new Date() })
        .where(eq(echomeState.ownerKey, PRIMARY_OWNER_KEY));
      return true;
    }

    return existingOwnerId === userId;
  } catch (error) {
    console.error('Database owner check failed:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
}

export interface NewCorpusPairInput {
  chatId: string;
  chatTitle: string;
  chatType: 'PV' | 'Grupo';
  incomingText: string;
  yourReply: string;
  source: 'mtproto' | 'json' | 'manual' | 'coach' | 'correction' | 'test';
  messageTimestamp?: number;
}

const SPANISH_STOPWORDS_CORPUS = new Set([
  'para', 'como', 'pero', 'porque', 'cuando', 'donde', 'quien', 'cual', 'este', 'esta',
  'esto', 'eso', 'esos', 'esas', 'aqui', 'alla', 'todo', 'toda', 'todos', 'todas',
  'algo', 'nada', 'mucho', 'poco', 'bien', 'malo', 'solo', 'pues', 'entonces', 'tambien',
  'sobre', 'entre', 'hasta', 'desde', 'hacia', 'tiene', 'tengo', 'tienes', 'hacer', 'hace',
  'eres', 'soy', 'esta', 'estan', 'estoy', 'estas', 'bueno', 'dale', 'jaja', 'jajaja',
  'hola', 'buenas', 'bro', 'wey', 'mijo', 'tipo', 'cosas', 'cosa',
]);

function extractCorpusKeywords(incoming: string, yourReply: string, chatTitle: string): string {
  const combined = `${chatTitle} ${incoming} ${yourReply}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ');
  const tokens = Array.from(
    new Set(
      combined
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !SPANISH_STOPWORDS_CORPUS.has(t))
    )
  ).slice(0, 24);
  return tokens.join(' ');
}

function makeCorpusPairId(chatId: string, incoming: string, yourReply: string): string {
  const normIn = incoming.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 220);
  const normOut = yourReply.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 220);
  return crypto
    .createHash('sha256')
    .update(`${PRIMARY_OWNER_KEY}|${chatId}|${normIn}|${normOut}`)
    .digest('hex')
    .slice(0, 32);
}

export async function insertCorpusPairsBatch(items: NewCorpusPairInput[]): Promise<number> {
  if (!isSqlConfigured() || items.length === 0) return 0;

  const dedup = new Map<string, typeof corpusPairs.$inferInsert>();
  for (const item of items) {
    const incoming = item.incomingText.trim().slice(0, 1200);
    const reply = item.yourReply.trim().slice(0, 1200);
    if (!incoming || !reply) continue;
    if (incoming.startsWith('/') || reply.startsWith('/')) continue;

    const chatId = item.chatId || 'unknown';
    const chatTitle = (item.chatTitle || 'Chat').slice(0, 140);
    const id = makeCorpusPairId(chatId, incoming, reply);
    if (!dedup.has(id)) {
      dedup.set(id, {
        id,
        ownerKey: PRIMARY_OWNER_KEY,
        chatId,
        chatTitle,
        chatType: item.chatType === 'Grupo' ? 'Grupo' : 'PV',
        incomingText: incoming,
        yourReply: reply,
        source: item.source,
        messageTimestamp: Math.max(0, Math.round(item.messageTimestamp || 0)),
        keywordsText: extractCorpusKeywords(incoming, reply, chatTitle),
      });
    }
  }

  const rows = Array.from(dedup.values());
  if (rows.length === 0) return 0;

  let attempted = 0;
  const chunkSize = 400;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    await db.insert(corpusPairs).values(chunk).onConflictDoNothing();
    attempted += chunk.length;
  }
  return attempted;
}

export async function getCorpusStats(): Promise<CorpusStats> {
  if (!isSqlConfigured()) {
    return { totalPairs: 0, pvPairs: 0, groupPairs: 0, lastIndexedAt: null };
  }
  try {
    const res = await db
      .select({
        total: sql<number>`count(*)::int`,
        pv: sql<number>`count(*) filter (where ${corpusPairs.chatType} = 'PV')::int`,
        grupo: sql<number>`count(*) filter (where ${corpusPairs.chatType} = 'Grupo')::int`,
        lastCreated: sql<string | null>`max(${corpusPairs.createdAt})::text`,
      })
      .from(corpusPairs)
      .where(eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY));

    const row = res[0];
    return {
      totalPairs: Number(row?.total || 0),
      pvPairs: Number(row?.pv || 0),
      groupPairs: Number(row?.grupo || 0),
      lastIndexedAt: row?.lastCreated ? new Date(row.lastCreated).toISOString() : null,
    };
  } catch {
    return { totalPairs: 0, pvPairs: 0, groupPairs: 0, lastIndexedAt: null };
  }
}

export async function queryCorpusPairs(options: {
  query?: string;
  chatType?: 'PV' | 'Grupo' | 'all';
  limit?: number;
  offset?: number;
}): Promise<{ items: CorpusPairEntry[]; total: number }> {
  if (!isSqlConfigured()) return { items: [], total: 0 };

  const limit = Math.min(100, Math.max(1, options.limit ?? 30));
  const offset = Math.max(0, options.offset ?? 0);
  const q = (options.query || '').trim();

  const conditions = [eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY)];
  if (options.chatType === 'PV' || options.chatType === 'Grupo') {
    conditions.push(eq(corpusPairs.chatType, options.chatType));
  }
  if (q) {
    const likePattern = `%${q}%`;
    const textMatch = or(
      ilike(corpusPairs.incomingText, likePattern),
      ilike(corpusPairs.yourReply, likePattern),
      ilike(corpusPairs.chatTitle, likePattern)
    );
    if (textMatch) conditions.push(textMatch);
  }

  const whereClause = and(...conditions);

  const [rows, countRows] = await Promise.all([
    db
      .select()
      .from(corpusPairs)
      .where(whereClause)
      .orderBy(desc(corpusPairs.messageTimestamp), desc(corpusPairs.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(corpusPairs)
      .where(whereClause),
  ]);

  return {
    items: rows.map((r) => ({
      id: r.id,
      chatId: r.chatId,
      chatTitle: r.chatTitle,
      chatType: r.chatType === 'Grupo' ? 'Grupo' : 'PV',
      incomingText: r.incomingText,
      yourReply: r.yourReply,
      source: (['json', 'manual', 'coach', 'correction', 'test'].includes(r.source)
        ? r.source
        : 'mtproto') as 'mtproto' | 'json' | 'manual' | 'coach' | 'correction' | 'test',
      messageTimestamp: r.messageTimestamp,
      keywordsText: r.keywordsText,
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    })),
    total: Number(countRows[0]?.total || 0),
  };
}

export async function deleteCorpusPairById(id: string): Promise<void> {
  if (!isSqlConfigured() || !id) return;
  await db
    .delete(corpusPairs)
    .where(and(eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY), eq(corpusPairs.id, id)));
}

function normalizeForExclude(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isReplyExcluded(replyText: string, excludedNorms: string[]): boolean {
  if (excludedNorms.length === 0) return false;
  const norm = normalizeForExclude(replyText);
  if (!norm) return false;
  for (const ex of excludedNorms) {
    if (!ex) continue;
    if (norm === ex) return true;
    if (norm.length >= 10 && ex.length >= 10 && (norm.includes(ex) || ex.includes(norm))) {
      return true;
    }
    const rWords = new Set(norm.split(' ').filter((w) => w.length >= 3));
    const eWords = new Set(ex.split(' ').filter((w) => w.length >= 3));
    if (rWords.size >= 2 && eWords.size >= 2) {
      let overlap = 0;
      for (const w of rWords) {
        if (eWords.has(w)) overlap += 1;
      }
      if (overlap / Math.min(rWords.size, eWords.size) >= 0.75) {
        return true;
      }
    }
  }
  return false;
}

function mapCorpusRow(r: {
  id: string;
  chatId: string;
  chatTitle: string;
  chatType: string;
  incomingText: string;
  yourReply: string;
  source: string;
  messageTimestamp: number;
  keywordsText: string;
  createdAt: Date | string;
}): CorpusPairEntry {
  return {
    id: r.id,
    chatId: r.chatId,
    chatTitle: r.chatTitle,
    chatType: r.chatType === 'Grupo' ? 'Grupo' : 'PV',
    incomingText: r.incomingText,
    yourReply: r.yourReply,
    source: (['json', 'manual', 'coach', 'correction', 'test'].includes(r.source)
      ? r.source
      : 'mtproto') as 'mtproto' | 'json' | 'manual' | 'coach' | 'correction' | 'test',
    messageTimestamp: r.messageTimestamp,
    keywordsText: r.keywordsText,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
  };
}

type StylePoolItem = CorpusPairEntry;
const STYLE_POOL_TTL_MS = 5 * 60_000;
let cachedStylePool: StylePoolItem[] = [];
let cachedStylePoolAt = 0;
let stylePoolRefreshPromise: Promise<StylePoolItem[]> | null = null;

async function withDbTimeout<T>(promise: Promise<T>, timeoutMs = 1400): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getCachedStylePool(): Promise<StylePoolItem[]> {
  if (!isSqlConfigured()) return [];
  const now = Date.now();
  if (cachedStylePool.length > 0 && now - cachedStylePoolAt < STYLE_POOL_TTL_MS) {
    return cachedStylePool;
  }
  if (stylePoolRefreshPromise) {
    return stylePoolRefreshPromise;
  }
  stylePoolRefreshPromise = (async () => {
    try {
      const [pvShortRows, pvRichRows, anyRows] = await Promise.all([
        db
          .select({
            id: corpusPairs.id,
            chatId: corpusPairs.chatId,
            chatTitle: corpusPairs.chatTitle,
            chatType: corpusPairs.chatType,
            incomingText: corpusPairs.incomingText,
            yourReply: corpusPairs.yourReply,
            source: corpusPairs.source,
            messageTimestamp: corpusPairs.messageTimestamp,
            keywordsText: corpusPairs.keywordsText,
            createdAt: corpusPairs.createdAt,
          })
          .from(corpusPairs)
          .where(
            and(
              eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY),
              eq(corpusPairs.chatType, 'PV'),
              sql`length(${corpusPairs.incomingText}) BETWEEN 2 AND 65 AND length(${corpusPairs.yourReply}) BETWEEN 2 AND 110 AND left(${corpusPairs.yourReply}, 1) <> '/'`
            )
          )
          .orderBy(desc(corpusPairs.messageTimestamp))
          .limit(90),
        db
          .select({
            id: corpusPairs.id,
            chatId: corpusPairs.chatId,
            chatTitle: corpusPairs.chatTitle,
            chatType: corpusPairs.chatType,
            incomingText: corpusPairs.incomingText,
            yourReply: corpusPairs.yourReply,
            source: corpusPairs.source,
            messageTimestamp: corpusPairs.messageTimestamp,
            keywordsText: corpusPairs.keywordsText,
            createdAt: corpusPairs.createdAt,
          })
          .from(corpusPairs)
          .where(
            and(
              eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY),
              eq(corpusPairs.chatType, 'PV'),
              sql`length(${corpusPairs.incomingText}) BETWEEN 15 AND 220 AND length(${corpusPairs.yourReply}) BETWEEN 4 AND 160 AND left(${corpusPairs.yourReply}, 1) <> '/'`
            )
          )
          .limit(90),
        db
          .select({
            id: corpusPairs.id,
            chatId: corpusPairs.chatId,
            chatTitle: corpusPairs.chatTitle,
            chatType: corpusPairs.chatType,
            incomingText: corpusPairs.incomingText,
            yourReply: corpusPairs.yourReply,
            source: corpusPairs.source,
            messageTimestamp: corpusPairs.messageTimestamp,
            keywordsText: corpusPairs.keywordsText,
            createdAt: corpusPairs.createdAt,
          })
          .from(corpusPairs)
          .where(
            and(
              eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY),
              sql`length(${corpusPairs.incomingText}) BETWEEN 2 AND 180 AND length(${corpusPairs.yourReply}) BETWEEN 2 AND 140 AND left(${corpusPairs.yourReply}, 1) <> '/'`
            )
          )
          .limit(90),
      ]);

      const merged: StylePoolItem[] = [];
      const seen = new Set<string>();
      for (const r of [...pvShortRows, ...pvRichRows, ...anyRows]) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        merged.push(mapCorpusRow(r));
      }
      if (merged.length > 0) {
        cachedStylePool = merged;
        cachedStylePoolAt = Date.now();
      }
      return cachedStylePool;
    } catch {
      return cachedStylePool;
    } finally {
      stylePoolRefreshPromise = null;
    }
  })();
  return stylePoolRefreshPromise;
}

export async function searchRelevantCorpusPairs(params: {
  incomingText: string;
  recentContextText?: string;
  chatType: 'PV' | 'Grupo' | 'Simulador';
  limit?: number;
  excludeReplies?: string[];
}): Promise<CorpusPairEntry[]> {
  if (!isSqlConfigured()) return [];

  const cleanIncoming = params.incomingText.trim();
  const isShortIncoming = cleanIncoming.length <= 40;
  const isQuestionIncoming = cleanIncoming.includes('?');
  const combined = `${cleanIncoming} ${params.recentContextText || ''}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ');

  const tokens = Array.from(
    new Set(
      combined
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !SPANISH_STOPWORDS_CORPUS.has(t))
    )
  ).slice(0, 8);

  const limit = Math.min(20, Math.max(2, params.limit ?? 10));
  const preferredChatType = params.chatType === 'Grupo' ? 'Grupo' : 'PV';
  const excludedNorms = (params.excludeReplies ?? []).map(normalizeForExclude).filter(Boolean);

  const collected: CorpusPairEntry[] = [];
  const seenIds = new Set<string>();
  const perChatCount = new Map<string, number>();

  const pushIfDiverse = (entry: CorpusPairEntry, maxPerChat = 2) => {
    if (seenIds.has(entry.id)) return;
    if (isReplyExcluded(entry.yourReply, excludedNorms)) return;
    const cCount = perChatCount.get(entry.chatId) ?? 0;
    if (cCount >= maxPerChat) return;
    seenIds.add(entry.id);
    perChatCount.set(entry.chatId, cCount + 1);
    collected.push(entry);
  };

  try {
    if (tokens.length > 0) {
      const orTsQuery = tokens.map((t) => `${t}:*`).join(' | ');
      const ftsRows = await withDbTimeout(
        db
          .select({
            id: corpusPairs.id,
            chatId: corpusPairs.chatId,
            chatTitle: corpusPairs.chatTitle,
            chatType: corpusPairs.chatType,
            incomingText: corpusPairs.incomingText,
            yourReply: corpusPairs.yourReply,
            source: corpusPairs.source,
            messageTimestamp: corpusPairs.messageTimestamp,
            keywordsText: corpusPairs.keywordsText,
            createdAt: corpusPairs.createdAt,
            rank: sql<number>`ts_rank(to_tsvector('spanish', coalesce(${corpusPairs.incomingText}, '') || ' ' || coalesce(${corpusPairs.keywordsText}, '')), to_tsquery('spanish', ${orTsQuery})) + (case when ${corpusPairs.chatType} = ${preferredChatType} then 0.15 else 0 end) + (case when ${corpusPairs.source} in ('correction', 'test', 'coach') then 0.55 when ${corpusPairs.source} = 'manual' then 0.25 else 0 end)`,
          })
          .from(corpusPairs)
          .where(
            and(
              eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY),
              sql`to_tsvector('spanish', coalesce(${corpusPairs.incomingText}, '') || ' ' || coalesce(${corpusPairs.keywordsText}, '')) @@ to_tsquery('spanish', ${orTsQuery})`
            )
          )
          .orderBy(sql`rank DESC`, desc(corpusPairs.messageTimestamp))
          .limit(limit * 2),
        1400
      );

      for (const r of ftsRows ?? []) {
        if (collected.length >= limit) break;
        pushIfDiverse(mapCorpusRow(r), 2);
      }
    }

    // Fast in-memory stylistic backfill (avoids slow ORDER BY random() full-table scans on 57k+ rows)
    if (collected.length < limit) {
      const pool = await withDbTimeout(getCachedStylePool(), 900);
      if (pool && pool.length > 0) {
        const candidates = pool.filter((item) => {
          const inLen = item.incomingText.length;
          const outLen = item.yourReply.length;
          if (isShortIncoming) {
            return inLen >= 2 && inLen <= 65 && outLen >= 2 && outLen <= 110;
          }
          return inLen >= 10 && inLen <= 220 && outLen >= 3 && outLen <= 160;
        });

        const preferred = (candidates.length >= 6 ? candidates : pool)
          .map((item) => ({
            item,
            score:
              (item.chatType === preferredChatType ? 2 : 0) +
              (isQuestionIncoming && item.incomingText.includes('?') ? 1.5 : 0) +
              Math.random(),
          }))
          .sort((a, b) => b.score - a.score);

        for (const { item } of preferred) {
          if (collected.length >= limit) break;
          pushIfDiverse(item, 1);
        }
      }
    }

    return collected.slice(0, limit);
  } catch {
    return collected;
  }
}

export async function getCorpusTopicSamples(limit = 36): Promise<
  Array<{ chatTitle: string; chatType: 'PV' | 'Grupo'; incomingText: string; yourReply: string }>
> {
  if (!isSqlConfigured()) return [];
  try {
    const third = Math.max(4, Math.ceil(limit / 3));
    const [shortRows, questionRows, richRows] = await Promise.all([
      db
        .select({
          chatTitle: corpusPairs.chatTitle,
          chatType: corpusPairs.chatType,
          incomingText: corpusPairs.incomingText,
          yourReply: corpusPairs.yourReply,
        })
        .from(corpusPairs)
        .where(
          and(
            eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY),
            sql`length(${corpusPairs.incomingText}) >= 4 AND length(${corpusPairs.yourReply}) BETWEEN 2 AND 32`
          )
        )
        .orderBy(sql`random()`)
        .limit(third),
      db
        .select({
          chatTitle: corpusPairs.chatTitle,
          chatType: corpusPairs.chatType,
          incomingText: corpusPairs.incomingText,
          yourReply: corpusPairs.yourReply,
        })
        .from(corpusPairs)
        .where(
          and(
            eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY),
            sql`${corpusPairs.incomingText} LIKE '%?%' AND length(${corpusPairs.yourReply}) BETWEEN 3 AND 130`
          )
        )
        .orderBy(sql`random()`)
        .limit(third),
      db
        .select({
          chatTitle: corpusPairs.chatTitle,
          chatType: corpusPairs.chatType,
          incomingText: corpusPairs.incomingText,
          yourReply: corpusPairs.yourReply,
        })
        .from(corpusPairs)
        .where(
          and(
            eq(corpusPairs.ownerKey, PRIMARY_OWNER_KEY),
            sql`length(${corpusPairs.incomingText}) >= 18 AND length(${corpusPairs.yourReply}) >= 18`
          )
        )
        .orderBy(sql`random()`)
        .limit(third),
    ]);

    const seen = new Set<string>();
    const combined: Array<{
      chatTitle: string;
      chatType: 'PV' | 'Grupo';
      incomingText: string;
      yourReply: string;
    }> = [];

    for (const r of [...shortRows, ...questionRows, ...richRows]) {
      const k = `${r.incomingText.slice(0, 60)}::${r.yourReply.slice(0, 60)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      combined.push({
        chatTitle: r.chatTitle,
        chatType: r.chatType === 'Grupo' ? 'Grupo' : 'PV',
        incomingText: r.incomingText,
        yourReply: r.yourReply,
      });
      if (combined.length >= limit) break;
    }

    return combined;
  } catch {
    return [];
  }
}

function parseLogMsgId(logId: string): number | undefined {
  const parts = logId.split(':');
  if (parts.length < 3) return undefined;
  const parsed = Number(parts[parts.length - 1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export async function getRecentChatTurnsFromDb(
  chatId: string,
  limit = 16
): Promise<
  Array<{
    sender: string;
    text: string;
    isSelf: boolean;
    ts: number;
    msgId?: number;
    isManualOwner?: boolean;
  }>
> {
  if (!isSqlConfigured() || !chatId) return [];
  try {
    const rows = await db
      .select()
      .from(replyLogs)
      .where(and(eq(replyLogs.chatId, chatId), eq(replyLogs.status, 'sent')))
      .orderBy(desc(replyLogs.timestamp))
      .limit(Math.max(4, Math.min(20, limit)));

    const chronological = [...rows].reverse();
    const turns: Array<{
      sender: string;
      text: string;
      isSelf: boolean;
      ts: number;
      msgId?: number;
      isManualOwner?: boolean;
    }> = [];

    for (const row of chronological) {
      const baseTs = new Date(row.timestamp).getTime() || Date.now();
      const msgId = parseLogMsgId(row.id);
      const isManual = row.id.startsWith('manual:') || row.senderName === 'Tú (Manual)';

      if (isManual) {
        if (row.generatedReply?.trim()) {
          turns.push({
            sender: 'Tú',
            text: row.generatedReply.trim(),
            isSelf: true,
            ts: baseTs,
            msgId,
            isManualOwner: true,
          });
        }
        continue;
      }

      const incomingClean = (row.incomingText || '').trim();
      if (incomingClean && incomingClean !== '(Conversación previa)') {
        turns.push({
          sender: row.senderName || row.chatTitle || 'Contacto',
          text: incomingClean,
          isSelf: false,
          ts: baseTs,
          msgId,
        });
      }

      const replyClean = (row.generatedReply || '').trim();
      if (replyClean) {
        turns.push({
          sender: 'Tú',
          text: replyClean,
          isSelf: true,
          ts: baseTs + 1,
          isManualOwner: false,
        });
      }
    }

    return turns.slice(-limit);
  } catch {
    return [];
  }
}

export async function getLatestIncomingForChatFromDb(chatId: string): Promise<string | null> {
  if (!isSqlConfigured() || !chatId) return null;
  try {
    const rows = await db
      .select({
        id: replyLogs.id,
        incomingText: replyLogs.incomingText,
      })
      .from(replyLogs)
      .where(eq(replyLogs.chatId, chatId))
      .orderBy(desc(replyLogs.timestamp))
      .limit(6);

    for (const row of rows) {
      if (row.id.startsWith('manual:')) continue;
      const clean = (row.incomingText || '').trim();
      if (clean && clean !== '(Conversación previa)') {
        return clean;
      }
    }
    return null;
  } catch {
    return null;
  }
}
