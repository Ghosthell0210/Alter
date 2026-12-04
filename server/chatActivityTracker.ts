export interface ChatTurnRecord {
  sender: string;
  text: string;
  isSelf: boolean;
  ts: number;
  isManualOwner?: boolean;
  msgId?: number;
}

interface PendingBotText {
  normalizedText: string;
  expiresAt: number;
}

interface ChatActivityEntry {
  lastOwnerActivityAt: number;
  abortEpoch: number;
  history: ChatTurnRecord[];
  pendingBotTexts: PendingBotText[];
}

const MAX_HISTORY_PER_CHAT = 18;
const BOT_SENT_ID_TTL_MS = 10 * 60_000;
const PENDING_TEXT_TTL_MS = 20_000;

const chatStates = new Map<string, ChatActivityEntry>();
const botSentMsgIds = new Map<string, number>();
const interruptHandlers = new Set<(chatKey: string) => void>();

export function normalizeChatKey(rawChatId: string | number): string {
  return String(rawChatId ?? '').trim();
}

function getOrCreateEntry(chatKey: string): ChatActivityEntry {
  let entry = chatStates.get(chatKey);
  if (!entry) {
    entry = {
      lastOwnerActivityAt: 0,
      abortEpoch: 0,
      history: [],
      pendingBotTexts: [],
    };
    chatStates.set(chatKey, entry);
  }
  return entry;
}

function normalizeMsgText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').slice(0, 240);
}

function pruneExpiredIds(now: number) {
  if (botSentMsgIds.size <= 400) return;
  for (const [key, exp] of botSentMsgIds.entries()) {
    if (exp <= now) botSentMsgIds.delete(key);
  }
}

export function registerOwnerInterruptHandler(handler: (chatKey: string) => void): () => void {
  interruptHandlers.add(handler);
  return () => {
    interruptHandlers.delete(handler);
  };
}

/**
 * Call immediately BEFORE awaiting sendMessage so concurrent NewMessage(out=true)
 * events from GramJS are recognized as the bot's own outgoing bubble, not manual owner speech.
 */
export function markBotWillSend(rawChatId: string | number, text: string): void {
  const key = normalizeChatKey(rawChatId);
  if (!key) return;
  const clean = normalizeMsgText(text);
  if (!clean) return;
  const now = Date.now();
  const entry = getOrCreateEntry(key);
  entry.pendingBotTexts = entry.pendingBotTexts.filter((item) => item.expiresAt > now);
  entry.pendingBotTexts.push({
    normalizedText: clean,
    expiresAt: now + PENDING_TEXT_TTL_MS,
  });
}

/**
 * Record the confirmed Telegram message ID sent by the bot so MTProto/Business
 * echoes or history scans distinguish bot turns from manual human turns.
 */
export function recordBotSentMessage(
  rawChatId: string | number,
  msgId?: number | null,
  text?: string
): void {
  const key = normalizeChatKey(rawChatId);
  if (!key) return;
  const now = Date.now();
  if (typeof msgId === 'number' && Number.isFinite(msgId) && msgId > 0) {
    botSentMsgIds.set(`${key}::${msgId}`, now + BOT_SENT_ID_TTL_MS);
    pruneExpiredIds(now);
  }
  if (text) {
    markBotWillSend(key, text);
  }
}

/**
 * Returns true if an outgoing message matches a message ID or recently queued text
 * sent by the bot itself (consuming the match so subsequent identical human text is not ignored).
 */
export function consumeBotEchoIfMatching(
  rawChatId: string | number,
  msgId?: number | null,
  text?: string
): boolean {
  const key = normalizeChatKey(rawChatId);
  if (!key) return false;
  const now = Date.now();

  if (typeof msgId === 'number' && Number.isFinite(msgId) && msgId > 0) {
    const idKey = `${key}::${msgId}`;
    const exp = botSentMsgIds.get(idKey);
    if (exp && exp > now) {
      return true;
    }
  }

  const clean = normalizeMsgText(text || '');
  if (!clean) return false;

  const entry = chatStates.get(key);
  if (!entry) return false;
  entry.pendingBotTexts = entry.pendingBotTexts.filter((item) => item.expiresAt > now);
  const idx = entry.pendingBotTexts.findIndex((item) => item.normalizedText === clean);
  if (idx !== -1) {
    entry.pendingBotTexts.splice(idx, 1);
    if (typeof msgId === 'number' && Number.isFinite(msgId) && msgId > 0) {
      botSentMsgIds.set(`${key}::${msgId}`, now + BOT_SENT_ID_TTL_MS);
    }
    return true;
  }

  return false;
}

export function isBotSentMessageId(rawChatId: string | number, msgId?: number | null): boolean {
  if (typeof msgId !== 'number' || !Number.isFinite(msgId) || msgId <= 0) return false;
  const key = normalizeChatKey(rawChatId);
  const exp = botSentMsgIds.get(`${key}::${msgId}`);
  return Boolean(exp && exp > Date.now());
}

/**
 * Record a manual message written by the real human owner.
 * Immediately bumps abortEpoch and triggers registered debounce cancellation listeners.
 */
export function recordOwnerManualActivity(
  rawChatId: string | number,
  text?: string,
  activityTimestampMs = Date.now()
): void {
  const key = normalizeChatKey(rawChatId);
  if (!key) return;
  const entry = getOrCreateEntry(key);
  if (activityTimestampMs > entry.lastOwnerActivityAt) {
    entry.lastOwnerActivityAt = activityTimestampMs;
  }
  entry.abortEpoch += 1;

  const cleanText = (text || '').trim();
  if (cleanText) {
    const last = entry.history[entry.history.length - 1];
    if (
      !last ||
      !last.isSelf ||
      last.text !== cleanText ||
      activityTimestampMs - last.ts > 2000
    ) {
      entry.history.push({
        sender: 'Tú',
        text: cleanText,
        isSelf: true,
        ts: activityTimestampMs,
        isManualOwner: true,
      });
      if (entry.history.length > MAX_HISTORY_PER_CHAT) {
        entry.history.splice(0, entry.history.length - MAX_HISTORY_PER_CHAT);
      }
    }
  }

  for (const handler of interruptHandlers) {
    try {
      handler(key);
    } catch {
      // ignore listener errors
    }
  }
}

export function isOwnerActivelyParticipating(
  rawChatId: string | number,
  pauseSec: number
): boolean {
  if (!pauseSec || pauseSec <= 0) return false;
  const key = normalizeChatKey(rawChatId);
  const entry = chatStates.get(key);
  if (!entry || entry.lastOwnerActivityAt <= 0) return false;
  return Date.now() - entry.lastOwnerActivityAt < pauseSec * 1000;
}

export function getOwnerPauseRemainingSec(
  rawChatId: string | number,
  pauseSec: number
): number {
  if (!pauseSec || pauseSec <= 0) return 0;
  const key = normalizeChatKey(rawChatId);
  const entry = chatStates.get(key);
  if (!entry || entry.lastOwnerActivityAt <= 0) return 0;
  const remainingMs = entry.lastOwnerActivityAt + pauseSec * 1000 - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

export function getChatAbortEpoch(rawChatId: string | number): number {
  const key = normalizeChatKey(rawChatId);
  return chatStates.get(key)?.abortEpoch ?? 0;
}

export function recordChatHistoryTurn(
  rawChatId: string | number,
  turn: {
    sender: string;
    text: string;
    isSelf: boolean;
    isManualOwner?: boolean;
    msgId?: number;
    ts?: number;
  }
): void {
  const key = normalizeChatKey(rawChatId);
  const cleanText = (turn.text || '').trim();
  if (!key || !cleanText) return;
  const entry = getOrCreateEntry(key);
  const now = turn.ts ?? Date.now();

  const last = entry.history[entry.history.length - 1];
  if (
    last &&
    last.isSelf === turn.isSelf &&
    last.text === cleanText &&
    (turn.msgId ? last.msgId === turn.msgId : now - last.ts < 4000)
  ) {
    return;
  }

  entry.history.push({
    sender: turn.sender || (turn.isSelf ? 'Tú' : 'Contacto'),
    text: cleanText,
    isSelf: turn.isSelf,
    ts: now,
    isManualOwner: turn.isManualOwner,
    msgId: turn.msgId,
  });

  if (entry.history.length > MAX_HISTORY_PER_CHAT) {
    entry.history.splice(0, entry.history.length - MAX_HISTORY_PER_CHAT);
  }
}

export function hydrateChatHistoryIfEmpty(
  rawChatId: string | number,
  turns: ChatTurnRecord[]
): void {
  const key = normalizeChatKey(rawChatId);
  if (!key || turns.length === 0) return;
  const entry = getOrCreateEntry(key);
  if (entry.history.length > 0) return;

  entry.history = turns
    .filter((t) => t.text && t.text.trim())
    .slice(-MAX_HISTORY_PER_CHAT);
}

export function updateChatHistoryTurnByMsgId(
  rawChatId: string | number,
  msgId: number,
  newText: string
): boolean {
  const key = normalizeChatKey(rawChatId);
  const clean = newText.trim();
  if (!key || !msgId || !clean) return false;
  const entry = chatStates.get(key);
  if (!entry) return false;

  const target = entry.history.find((h) => h.msgId === msgId);
  if (!target) return false;
  target.text = clean;
  return true;
}

export function removeChatHistoryTurnByMsgIds(
  rawChatId: string | number,
  msgIds: number[]
): void {
  const key = normalizeChatKey(rawChatId);
  if (!key || msgIds.length === 0) return;
  const entry = chatStates.get(key);
  if (!entry) return;
  const idSet = new Set(msgIds);
  entry.history = entry.history.filter((h) => !h.msgId || !idSet.has(h.msgId));
}

export function getLastContactIncomingText(rawChatId: string | number): string | null {
  const key = normalizeChatKey(rawChatId);
  if (!key) return null;
  const entry = chatStates.get(key);
  if (!entry) return null;
  for (let i = entry.history.length - 1; i >= 0; i--) {
    const turn = entry.history[i];
    if (!turn.isSelf && turn.text.trim()) {
      return turn.text.trim();
    }
  }
  return null;
}

export function getRollingChatHistory(
  rawChatId: string | number,
  limit = 10
): Array<{ sender: string; text: string; isSelf: boolean; ts: number }> {
  const key = normalizeChatKey(rawChatId);
  const entry = chatStates.get(key);
  if (!entry || entry.history.length === 0) return [];
  const safeLimit = Math.max(1, Math.min(20, limit));
  return entry.history.slice(-safeLimit).map((h) => ({
    sender: h.sender,
    text: h.text,
    isSelf: h.isSelf,
    ts: h.ts,
  }));
}
