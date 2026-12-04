export type BotMode = 'polling' | 'webhook';
export type SleepState = 'awake' | 'sleeping' | 'outside_schedule';
export type TrainingSource =
  | 'json'
  | 'mtproto'
  | 'mtproto_all_groups'
  | 'manual'
  | 'auto_hydrate'
  | 'backup_restore'
  | 'personality_test'
  | 'coach'
  | 'correction';
export type TrainingStatus =
  | 'uploading'
  | 'parsing'
  | 'scanning'
  | 'extracting'
  | 'analyzing'
  | 'completed'
  | 'error';

export interface BusinessConnectionState {
  connectionId: string | null;
  businessUserId: string | null;
  userChatId: number | null;
  isEnabled: boolean;
  canReply: boolean;
  connectedAt: string | null;
  lastInteractionAt: string | null;
  businessUsername?: string | null;
  businessName?: string | null;
}

export interface CredentialsState {
  botToken: string;
  ownerTelegramId: string;
  businessConnection?: BusinessConnectionState;
}

export interface ActiveSchedule {
  enabled: boolean;
  startHour: string;
  endHour: string;
  timezone: string;
}

export interface BotSettings {
  userbotEnabled: boolean;
  replyInPrivate: boolean;
  minDelayMs: number;
  maxDelayMs: number;
  cooldownSec: number;
  contextWindowMessages: number;
  botMode: BotMode;
  webhookBaseUrl: string;
  webhookSecret: string;
  wakeSecret: string;
  debounceMs: number;
  activeSchedule: ActiveSchedule;
  enableSemanticMemory: boolean;
  enableMultimodalMedia: boolean;
  humanReadDelayEnabled: boolean;
  multiBubbleEnabled: boolean;
  maxBubblesPerReply: number;
  interBubbleDelayMs: number;
  ownerTakeoverPauseSec: number;
}

export interface StyleMetrics {
  avgWordsPerMessage: number;
  lowercaseRate: number;
  trailingPunctuationRate: number;
  questionMarkRate: number;
  topEmojis: string[];
  commonOpeners: string[];
  analyzedMessageCount: number;
}

export interface FewShotExample {
  id: string;
  incoming: string;
  yourReply: string;
  source: 'json' | 'mtproto' | 'manual' | 'coach' | 'correction' | 'test';
  createdAt: string;
  embedding?: number[];
  hasEmbedding?: boolean;
}

export type PersonalityQuestionCategory =
  | 'identidad'
  | 'humor'
  | 'evasion'
  | 'limites'
  | 'grupo_vs_pv'
  | 'cierre_tema'
  | 'intereses'
  | 'animo'
  | 'opinion'
  | 'cotidiano'
  | 'adaptativo';

export interface PersonalityTestQuestion {
  id: string;
  category: PersonalityQuestionCategory;
  context: string;
  incomingPrompt: string;
  hint?: string;
  origin: 'curated' | 'mtproto_adaptive';
}

export interface PersonalityTestAnswer {
  questionId: string;
  category: string;
  context: string;
  incomingPrompt: string;
  userAnswer: string;
  origin: 'curated' | 'mtproto_adaptive';
  answeredAt: string;
}

export interface CoachMessage {
  id: string;
  role: 'bot' | 'user';
  text: string;
  scenarioContext?: string;
  extractedInsight?: string;
  timestamp: string;
}

export interface PendingBotCorrection {
  incomingText: string;
  badReply: string;
  chatType: 'PV' | 'Grupo' | 'Simulador';
  awaitingText?: boolean;
}

export interface PersonalityFacets {
  humorAndBanter?: string;
  emotionalRange?: string;
  debateAndOpinions?: string;
  socialEnergyAndRhythm?: string;
  spontaneousHabits?: string;
}

export interface PersonalityBase {
  version: number;
  completedAt: string | null;
  coreIdentity: string;
  pvVsGroupBehavior: string;
  realInterestsAndTopics: string[];
  evasionProtocol: string;
  evasionExamples: string[];
  forbiddenBehaviors: string[];
  situationalRules: string[];
  personalityFacets?: PersonalityFacets;
  testQuestions: PersonalityTestQuestion[];
  testAnswers: PersonalityTestAnswer[];
  pendingBotQuestionId?: string | null;
  coachConversation?: CoachMessage[];
  botCoachingActive?: boolean;
  learnedTurnsCount?: number;
  lastEvolvedAt?: string | null;
  pendingBotCorrection?: PendingBotCorrection | null;
}

export interface CorpusStats {
  totalPairs: number;
  pvPairs: number;
  groupPairs: number;
  lastIndexedAt: string | null;
}

export interface CorpusPairEntry {
  id: string;
  chatId: string;
  chatTitle: string;
  chatType: 'PV' | 'Grupo';
  incomingText: string;
  yourReply: string;
  source: 'mtproto' | 'json' | 'manual' | 'coach' | 'correction' | 'test';
  messageTimestamp: number;
  keywordsText: string;
  createdAt: string;
}

export interface ContactMemoryEntry {
  chatId: string;
  contactName: string;
  chatType: 'PV' | 'Grupo';
  relationshipHint: string;
  toneOverride: string;
  facts: string[];
  interactionCount: number;
  lastInteractionAt: string;
}

export interface StyleProfile {
  summaryTone: string;
  writingTraits: string[];
  catchphrases: string[];
  manualRules: string[];
  metrics: StyleMetrics;
  fewShotExamples: FewShotExample[];
  personalityBase?: PersonalityBase;
  lastTrainedAt: string | null;
  sampleCount: number;
}

export interface ReplyLogEntry {
  id: string;
  timestamp: string;
  chatType: 'PV' | 'Grupo' | 'Simulador';
  chatId: string;
  chatTitle: string;
  senderName: string;
  incomingText: string;
  generatedReply: string;
  latencyMs: number;
  status: 'sent' | 'simulated' | 'error';
  errorMessage?: string;
  mediaKind?: 'voice' | 'photo';
  bubblesCount?: number;
}

export interface TrainingJobRecord {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  source: TrainingSource;
  status: TrainingStatus;
  stageLabel: string;
  progressPct: number;
  fileName?: string;
  fileSizeBytes?: number;
  detectedOwner?: string;
  groupsScanned?: number;
  totalGroups?: number;
  currentGroupTitle?: string;
  messagesAnalyzed: number;
  pairsExtracted: number;
  piiRedactedCount: number;
  durationMs: number;
  errorMessage?: string;
}

export type ControlBotStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface RuntimeStatus {
  controlBotStatus: ControlBotStatus;
  controlBotUsername: string | null;
  controlBotError: string | null;
  webhookActive: boolean;
  webhookUrl: string | null;
  sleepState: SleepState;
  lastActivityAt: string | null;
  embeddingIndexInProgress: boolean;
  activeTrainingJob: TrainingJobRecord | null;
  businessConnection: BusinessConnectionState;
}

export interface AppPersistedState {
  credentials: CredentialsState;
  settings: BotSettings;
  styleProfile: StyleProfile;
  replyLogs: ReplyLogEntry[];
  trainingHistory: TrainingJobRecord[];
  contactMemories: ContactMemoryEntry[];
}

export interface BrainBackupPayload {
  version: number;
  exportedAt: string;
  styleProfile: StyleProfile;
  trainingHistory: TrainingJobRecord[];
  contactMemories?: ContactMemoryEntry[];
  safeSettings: Partial<
    Pick<
      BotSettings,
      | 'replyInPrivate'
      | 'minDelayMs'
      | 'maxDelayMs'
      | 'cooldownSec'
      | 'contextWindowMessages'
      | 'debounceMs'
      | 'activeSchedule'
      | 'enableSemanticMemory'
      | 'enableMultimodalMedia'
      | 'humanReadDelayEnabled'
      | 'multiBubbleEnabled'
      | 'maxBubblesPerReply'
      | 'interBubbleDelayMs'
      | 'ownerTakeoverPauseSec'
    >
  >;
}
