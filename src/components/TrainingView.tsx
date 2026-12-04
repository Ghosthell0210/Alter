import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Database,
  Download,
  FileJson,
  History,
  Loader2,
  MessageCircle,
  MessageSquareText,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  UserCheck,
  Wand2,
} from 'lucide-react';
import { authFetch, getActiveIdToken } from '../lib/firebase';
import type {
  AppSnapshot,
  CorpusPairEntry,
  CorpusStats,
  SenderCandidate,
  TrainingJobRecord,
  TrainingSource,
} from '../types';

interface TrainingViewProps {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

interface UploadTracker {
  fileName: string;
  loadedBytes: number;
  totalBytes: number;
  pct: number;
  phaseLabel: string;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms: number): string {
  if (!ms || ms < 0) return '—';
  if (ms < 1000) return `${ms} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

function formatSourceLabel(source: TrainingSource): string {
  switch (source) {
    case 'json':
      return 'Archivo JSON';
    case 'mtproto':
      return 'Importado previo';
    case 'mtproto_all_groups':
      return 'Importado grupos (previo)';
    case 'manual':
      return 'Ejemplos manuales';
    case 'auto_hydrate':
      return 'Auto-hidratación';
    case 'backup_restore':
      return 'Respaldo restaurado';
    case 'personality_test':
      return 'Test de personalidad';
    case 'coach':
      return 'Entrenamiento conversacional';
    case 'correction':
      return 'Corrección en simulador';
    default:
      return source;
  }
}

const CATEGORY_LABELS: Record<string, string> = {
  identidad: 'Identidad',
  humor: 'Humor y vacile',
  evasion: 'Evasión (sin inventar)',
  limites: 'Límites / Rechazo',
  grupo_vs_pv: 'Grupo vs PV',
  cierre_tema: 'Cierre de tema / Anti-bucle',
  intereses: 'Intereses reales',
  animo: 'Ánimo y energía',
  opinion: 'Opinión y debate',
  cotidiano: 'Día a día / Espontáneo',
  adaptativo: 'Escenario real de tus chats',
};

async function postJsonWithProgress<T>(
  url: string,
  payload: unknown,
  onUploadProgress: (loaded: number, total: number, pct: number) => void
): Promise<T> {
  const token = await getActiveIdToken();
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
        onUploadProgress(ev.loaded, ev.total, pct);
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}') as T & { ok?: boolean; error?: string };
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed);
        } else {
          reject(new Error(parsed.error || `HTTP ${xhr.status}`));
        }
      } catch {
        reject(new Error(`Respuesta inválida del servidor (HTTP ${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error('Error de red al subir el archivo al servidor'));
    xhr.send(JSON.stringify(payload));
  });
}

export function TrainingView({ snapshot, onRefresh, onNotify }: TrainingViewProps) {
  const {
    styleProfile,
    runtime,
    trainingHistory,
    embeddingStats,
    contactMemories,
    corpusStats,
  } = snapshot;

  const personalityBase = styleProfile.personalityBase;
  const testQuestions = personalityBase?.testQuestions ?? [];
  const testAnswers = personalityBase?.testAnswers ?? [];
  const answeredMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of testAnswers) {
      map.set(a.questionId, a.userAnswer);
    }
    return map;
  }, [testAnswers]);

  const coachConversation = personalityBase?.coachConversation ?? [];
  const learnedTurnsCount = personalityBase?.learnedTurnsCount ?? 0;

  const [persTab, setPersTab] = useState<'coach' | 'test' | 'base'>(
    personalityBase?.completedAt && personalityBase?.coreIdentity ? 'base' : 'coach'
  );
  const [coachInput, setCoachInput] = useState('');
  const [coachBusy, setCoachBusy] = useState(false);
  const [questionIdx, setQuestionIdx] = useState(0);
  const [answerDraft, setAnswerDraft] = useState('');
  const [persBusy, setPersBusy] = useState(false);

  // Editable PersonalityBase fields
  const [coreIdentityDraft, setCoreIdentityDraft] = useState(personalityBase?.coreIdentity ?? '');
  const [pvVsGroupDraft, setPvVsGroupDraft] = useState(
    personalityBase?.pvVsGroupBehavior ?? ''
  );
  const [evasionProtocolDraft, setEvasionProtocolDraft] = useState(
    personalityBase?.evasionProtocol ?? ''
  );
  const [evasionExamplesDraft, setEvasionExamplesDraft] = useState(
    (personalityBase?.evasionExamples ?? []).join('\n')
  );
  const [interestsDraft, setInterestsDraft] = useState(
    (personalityBase?.realInterestsAndTopics ?? []).join(', ')
  );
  const [situationalRulesDraft, setSituationalRulesDraft] = useState(
    (personalityBase?.situationalRules ?? []).join('\n')
  );
  const [humorFacetDraft, setHumorFacetDraft] = useState(
    personalityBase?.personalityFacets?.humorAndBanter ?? ''
  );
  const [emotionalFacetDraft, setEmotionalFacetDraft] = useState(
    personalityBase?.personalityFacets?.emotionalRange ?? ''
  );
  const [debateFacetDraft, setDebateFacetDraft] = useState(
    personalityBase?.personalityFacets?.debateAndOpinions ?? ''
  );
  const [socialFacetDraft, setSocialFacetDraft] = useState(
    personalityBase?.personalityFacets?.socialEnergyAndRhythm ?? ''
  );
  const [spontaneousFacetDraft, setSpontaneousFacetDraft] = useState(
    personalityBase?.personalityFacets?.spontaneousHabits ?? ''
  );

  useEffect(() => {
    setCoreIdentityDraft(personalityBase?.coreIdentity ?? '');
    setPvVsGroupDraft(personalityBase?.pvVsGroupBehavior ?? '');
    setEvasionProtocolDraft(personalityBase?.evasionProtocol ?? '');
    setEvasionExamplesDraft((personalityBase?.evasionExamples ?? []).join('\n'));
    setInterestsDraft((personalityBase?.realInterestsAndTopics ?? []).join(', '));
    setSituationalRulesDraft((personalityBase?.situationalRules ?? []).join('\n'));
    setHumorFacetDraft(personalityBase?.personalityFacets?.humorAndBanter ?? '');
    setEmotionalFacetDraft(personalityBase?.personalityFacets?.emotionalRange ?? '');
    setDebateFacetDraft(personalityBase?.personalityFacets?.debateAndOpinions ?? '');
    setSocialFacetDraft(personalityBase?.personalityFacets?.socialEnergyAndRhythm ?? '');
    setSpontaneousFacetDraft(personalityBase?.personalityFacets?.spontaneousHabits ?? '');
  }, [
    personalityBase?.completedAt,
    personalityBase?.coreIdentity,
    personalityBase?.pvVsGroupBehavior,
    personalityBase?.evasionProtocol,
    personalityBase?.evasionExamples,
    personalityBase?.realInterestsAndTopics,
    personalityBase?.situationalRules,
    personalityBase?.personalityFacets,
  ]);

  const safeQuestionIdx =
    testQuestions.length > 0 ? Math.min(questionIdx, testQuestions.length - 1) : 0;
  const activeQuestion = testQuestions[safeQuestionIdx];

  useEffect(() => {
    if (!activeQuestion) {
      setAnswerDraft('');
      return;
    }
    setAnswerDraft(answeredMap.get(activeQuestion.id) ?? '');
  }, [activeQuestion, answeredMap]);

  // Cloud SQL 57k Corpus Explorer state
  const [corpusQuery, setCorpusQuery] = useState('');
  const [corpusChatType, setCorpusChatType] = useState<'all' | 'PV' | 'Grupo'>('all');
  const [corpusPage, setCorpusPage] = useState(0);
  const [corpusItems, setCorpusItems] = useState<CorpusPairEntry[]>([]);
  const [corpusTotal, setCorpusTotal] = useState(0);
  const [corpusLoading, setCorpusLoading] = useState(false);
  const [liveCorpusStats, setLiveCorpusStats] = useState<CorpusStats>(corpusStats);

  useEffect(() => {
    setLiveCorpusStats(corpusStats);
  }, [corpusStats]);

  const fetchCorpus = useCallback(
    async (qVal: string, typeVal: 'all' | 'PV' | 'Grupo', pageVal: number) => {
      setCorpusLoading(true);
      try {
        const params = new URLSearchParams({
          q: qVal,
          chatType: typeVal,
          limit: '15',
          offset: String(pageVal * 15),
        });
        const res = await authFetch(`/api/corpus?${params.toString()}`);
        const data = (await res.json()) as {
          ok: boolean;
          items?: CorpusPairEntry[];
          total?: number;
          stats?: CorpusStats;
          error?: string;
        };
        if (!data.ok) throw new Error(data.error || 'Error cargando corpus');
        setCorpusItems(data.items ?? []);
        setCorpusTotal(data.total ?? 0);
        if (data.stats) setLiveCorpusStats(data.stats);
      } catch (err: unknown) {
        onNotify(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setCorpusLoading(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    void fetchCorpus(corpusQuery, corpusChatType, corpusPage);
  }, [fetchCorpus, corpusChatType, corpusPage]);

  const [parsedJson, setParsedJson] = useState<unknown | null>(null);
  const [fileName, setFileName] = useState('');
  const [fileSizeBytes, setFileSizeBytes] = useState<number>(0);
  const [senders, setSenders] = useState<SenderCandidate[]>([]);
  const [selectedSender, setSelectedSender] = useState('');
  const [trainingBusy, setTrainingBusy] = useState(false);
  const [uploadTracker, setUploadTracker] = useState<UploadTracker | null>(null);

  const [manualSamplesText, setManualSamplesText] = useState('');
  const [restoringBackup, setRestoringBackup] = useState(false);
  const [exportingBackup, setExportingBackup] = useState(false);

  const [sourceFilter, setSourceFilter] = useState<
    'all' | 'json' | 'legacy' | 'manual' | 'system'
  >('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'completed' | 'error'>('all');

  const activeJob = runtime.activeTrainingJob;

  async function handleSavePersonalityAnswer(advanceAfter: boolean) {
    if (!activeQuestion) return;
    const clean = answerDraft.trim();
    if (!clean) {
      onNotify('Escribe cómo responderías tú en este escenario antes de guardar.', 'error');
      return;
    }
    setPersBusy(true);
    try {
      const res = await authFetch('/api/personality/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ questionId: activeQuestion.id, userAnswer: clean }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        autoSynthesized?: boolean;
        error?: string;
      };
      if (!data.ok) throw new Error(data.error || 'No se pudo guardar respuesta');
      await onRefresh();
      if (advanceAfter && safeQuestionIdx < testQuestions.length - 1) {
        setQuestionIdx(safeQuestionIdx + 1);
      }
      onNotify(
        data.autoSynthesized
          ? 'Respuesta guardada y Base de Personalidad actualizada automáticamente.'
          : 'Respuesta del escenario guardada y aplicada al estilo.',
        'success'
      );
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPersBusy(false);
    }
  }

  async function handleGenerateAdaptiveQuestions(rotateUnanswered = false) {
    setPersBusy(true);
    try {
      const res = await authFetch('/api/personality/generate-adaptive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rotateUnanswered }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        addedCount?: number;
        rotated?: boolean;
        error?: string;
      };
      if (!data.ok) throw new Error(data.error || 'No se pudieron generar escenarios');
      await onRefresh();
      setPersTab('test');
      onNotify(
        data.rotated
          ? `Se rotaron los escenarios pendientes con ${data.addedCount ?? 0} situaciones variadas.`
          : `Se agregaron ${data.addedCount ?? 0} escenarios variados de tus chats y facetas.`,
        'success'
      );
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPersBusy(false);
    }
  }

  async function handleSynthesizePersonality() {
    setPersBusy(true);
    try {
      const res = await authFetch('/api/personality/synthesize', { method: 'POST' });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error || 'Error sintetizando Base de Personalidad');
      await onRefresh();
      setPersTab('base');
      onNotify('Base de Personalidad compilada y activa.', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPersBusy(false);
    }
  }

  async function handleResetPersonalityTest() {
    setPersBusy(true);
    try {
      const res = await authFetch('/api/personality/reset-test', { method: 'POST' });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error || 'No se pudo reiniciar el test');
      setQuestionIdx(0);
      await onRefresh();
      setPersTab('test');
      onNotify('Test de personalidad reiniciado.', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPersBusy(false);
    }
  }

  async function handleCoachMessage(startNew = false) {
    if (coachBusy) return;
    const textToSend = startNew ? '' : coachInput.trim();
    if (!startNew && !textToSend) return;

    setCoachBusy(true);
    try {
      const res = await authFetch('/api/personality/coach/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(startNew ? { startNew: true } : { message: textToSend }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        insight?: string;
        evolved?: boolean;
        error?: string;
      };
      if (!data.ok) throw new Error(data.error || 'Error conversando con el entrenador');
      if (!startNew) setCoachInput('');
      await onRefresh();
      if (data.evolved) {
        onNotify('Base de Personalidad auto-evolucionada con tus últimos mensajes.', 'success');
      }
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setCoachBusy(false);
    }
  }

  async function handleResetCoach() {
    setCoachBusy(true);
    try {
      const res = await authFetch('/api/personality/coach/reset', { method: 'POST' });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error || 'No se pudo limpiar la charla');
      await onRefresh();
      onNotify('Historial de charla reiniciado (tu Base ya aprendida se mantiene).', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setCoachBusy(false);
    }
  }

  async function handleSavePersonalityBase(e: React.FormEvent) {
    e.preventDefault();
    setPersBusy(true);
    try {
      const res = await authFetch('/api/personality/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          coreIdentity: coreIdentityDraft,
          pvVsGroupBehavior: pvVsGroupDraft,
          evasionProtocol: evasionProtocolDraft,
          evasionExamples: evasionExamplesDraft
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
          realInterestsAndTopics: interestsDraft
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          situationalRules: situationalRulesDraft
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
          personalityFacets: {
            humorAndBanter: humorFacetDraft.trim(),
            emotionalRange: emotionalFacetDraft.trim(),
            debateAndOpinions: debateFacetDraft.trim(),
            socialEnergyAndRhythm: socialFacetDraft.trim(),
            spontaneousHabits: spontaneousFacetDraft.trim(),
          },
        }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error || 'Error guardando Base de Personalidad');
      await onRefresh();
      onNotify('Base de Personalidad actualizada.', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setPersBusy(false);
    }
  }

  async function handleDeleteCorpusPair(id: string) {
    try {
      const res = await authFetch(`/api/corpus/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error('No se pudo eliminar el par del corpus');
      await Promise.all([
        fetchCorpus(corpusQuery, corpusChatType, corpusPage),
        onRefresh(),
      ]);
      onNotify('Par eliminado del corpus histórico.', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    setFileSizeBytes(file.size);
    setTrainingBusy(true);
    setUploadTracker({
      fileName: file.name,
      loadedBytes: 0,
      totalBytes: file.size,
      pct: 5,
      phaseLabel: 'Leyendo archivo local...',
    });

    try {
      const raw = await file.text();
      const json = JSON.parse(raw) as unknown;

      // Support directly restoring an EchoMe Brain Backup if chosen here
      if (json && typeof json === 'object' && 'styleProfile' in (json as Record<string, unknown>)) {
        setUploadTracker({
          fileName: file.name,
          loadedBytes: file.size,
          totalBytes: file.size,
          pct: 60,
          phaseLabel: 'Restaurando respaldo de estilo EchoMe...',
        });
        const res = await postJsonWithProgress<{
          ok: boolean;
          restoredSamples?: number;
          restoredExamples?: number;
          error?: string;
        }>(
          '/api/backup/import',
          { backupData: json, fileName: file.name },
          (loaded, total, pct) =>
            setUploadTracker({
              fileName: file.name,
              loadedBytes: loaded,
              totalBytes: total,
              pct,
              phaseLabel: 'Subiendo respaldo...',
            })
        );
        if (!res.ok) throw new Error(res.error || 'No se pudo restaurar el respaldo');
        await onRefresh();
        onNotify(
          `Respaldo restaurado: ${res.restoredSamples ?? 0} muestras y ${res.restoredExamples ?? 0} pares.`,
          'success'
        );
        setParsedJson(null);
        setSenders([]);
        return;
      }

      const data = await postJsonWithProgress<{
        ok: boolean;
        senders?: SenderCandidate[];
        error?: string;
      }>(
        '/api/train/inspect-json',
        { jsonData: json },
        (loaded, total, pct) =>
          setUploadTracker({
            fileName: file.name,
            loadedBytes: loaded,
            totalBytes: total,
            pct,
            phaseLabel: 'Subiendo JSON para detectar participantes...',
          })
      );

      if (!data.ok) throw new Error(data.error || 'No se pudo inspeccionar el JSON');
      setParsedJson(json);
      setSenders(data.senders || []);
      if (data.senders && data.senders.length > 0) {
        setSelectedSender(data.senders[0].fromId);
      }
      onNotify(`Archivo ${file.name} cargado. Selecciona cuál eres tú y analiza.`, 'success');
    } catch (err: unknown) {
      setParsedJson(null);
      setSenders([]);
      onNotify(err instanceof Error ? err.message : 'Archivo JSON inválido', 'error');
    } finally {
      setUploadTracker(null);
      setTrainingBusy(false);
    }
  }

  async function handleTrainFromJson() {
    if (!parsedJson) return;
    setTrainingBusy(true);
    setUploadTracker({
      fileName: fileName || 'result.json',
      loadedBytes: 0,
      totalBytes: fileSizeBytes,
      pct: 2,
      phaseLabel: 'Subiendo historial JSON al servidor...',
    });

    try {
      const data = await postJsonWithProgress<{
        ok: boolean;
        detectedOwner?: string;
        analyzedCount?: number;
        pairsCount?: number;
        piiRedactedCount?: number;
        error?: string;
      }>(
        '/api/train/json',
        {
          jsonData: parsedJson,
          ownerHint: selectedSender,
          fileName: fileName || 'result.json',
          fileSizeBytes,
        },
        (loaded, total, pct) =>
          setUploadTracker({
            fileName: fileName || 'result.json',
            loadedBytes: loaded,
            totalBytes: total,
            pct,
            phaseLabel:
              pct >= 98
                ? 'Procesando en servidor y analizando estilo con Gemini...'
                : 'Subiendo archivo JSON...',
          })
      );
      if (!data.ok) throw new Error(data.error || 'Error entrenando desde JSON');
      await onRefresh();
      onNotify(
        `Estilo actualizado desde ${data.detectedOwner}: ${data.analyzedCount} mensajes, ${data.pairsCount} pares (${data.piiRedactedCount ?? 0} datos sensibles protegidos).`,
        'success'
      );
    } catch (err: unknown) {
      await onRefresh();
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setUploadTracker(null);
      setTrainingBusy(false);
    }
  }

  async function handleTrainManualSamples(e: React.FormEvent) {
    e.preventDefault();
    const lines = manualSamplesText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 3) {
      onNotify('Escribe al menos 3 mensajes tuyos (uno por línea).', 'error');
      return;
    }
    setTrainingBusy(true);
    try {
      const res = await authFetch('/api/train/manual', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sampleMessages: lines }),
      });
      const data = (await res.json()) as { ok: boolean; analyzedCount?: number; error?: string };
      if (!data.ok) throw new Error(data.error || 'Error analizando ejemplos');
      setManualSamplesText('');
      await onRefresh();
      onNotify(`Se analizaron ${data.analyzedCount} mensajes de ejemplo.`, 'success');
    } catch (err: unknown) {
      await onRefresh();
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setTrainingBusy(false);
    }
  }

  async function handleImportBackup(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setRestoringBackup(true);
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as unknown;
      const res = await authFetch('/api/backup/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupData: parsed, fileName: file.name }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        restoredSamples?: number;
        restoredExamples?: number;
        error?: string;
      };
      if (!data.ok) throw new Error(data.error || 'Archivo de respaldo inválido');
      await onRefresh();
      onNotify(
        `Memoria restaurada (${data.restoredSamples ?? 0} muestras, ${data.restoredExamples ?? 0} pares).`,
        'success'
      );
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setRestoringBackup(false);
      e.target.value = '';
    }
  }

  async function handleExportBackup() {
    setExportingBackup(true);
    try {
      const res = await authFetch('/api/backup/export');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `echome-brain-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : 'No se pudo exportar el respaldo', 'error');
    } finally {
      setExportingBackup(false);
    }
  }

  const filteredHistory = useMemo(() => {
    return trainingHistory.filter((job) => {
      if (sourceFilter !== 'all') {
        if (sourceFilter === 'system') {
          if (job.source !== 'auto_hydrate' && job.source !== 'backup_restore') return false;
        } else if (sourceFilter === 'legacy') {
          if (job.source !== 'mtproto' && job.source !== 'mtproto_all_groups') return false;
        } else if (job.source !== sourceFilter) {
          return false;
        }
      }
      if (statusFilter === 'completed' && job.status !== 'completed') return false;
      if (statusFilter === 'error' && job.status !== 'error') return false;
      return true;
    });
  }, [trainingHistory, sourceFilter, statusFilter]);

  const historyTotals = useMemo(() => {
    let completedCount = 0;
    let totalPii = 0;
    for (const j of trainingHistory) {
      if (j.status === 'completed') completedCount += 1;
      totalPii += j.piiRedactedCount || 0;
    }
    return { total: trainingHistory.length, completedCount, totalPii };
  }, [trainingHistory]);

  const m = styleProfile.metrics;
  const isBusyOrScanning = trainingBusy || Boolean(activeJob);

  return (
    <div className="space-y-8">
      {/* Live Upload & Training Progress Monitor */}
      {(uploadTracker || activeJob) && (
        <section
          aria-live="polite"
          className="bg-[#111827] border border-[#2AABEE]/50 rounded-xl p-6 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2.5 min-w-0">
              <Loader2 className="w-5 h-5 text-[#2AABEE] animate-spin shrink-0" />
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-[#F3F4F6] truncate">
                  {activeJob
                    ? `${formatSourceLabel(activeJob.source)} — ${activeJob.stageLabel}`
                    : uploadTracker?.phaseLabel}
                </h2>
                <div className="text-xs text-[#9CA3AF] font-mono tabular-nums mt-0.5 truncate">
                  {activeJob ? (
                    <>
                      {activeJob.currentGroupTitle
                        ? `Grupo actual: ${activeJob.currentGroupTitle} · `
                        : ''}
                      {activeJob.totalGroups
                        ? `${activeJob.groupsScanned ?? 0}/${activeJob.totalGroups} chats · `
                        : ''}
                      {activeJob.messagesAnalyzed} mensajes · {activeJob.pairsExtracted} pares ·{' '}
                      {activeJob.piiRedactedCount} PII ocultados
                    </>
                  ) : uploadTracker ? (
                    <>
                      {uploadTracker.fileName} · {formatBytes(uploadTracker.loadedBytes)} /{' '}
                      {formatBytes(uploadTracker.totalBytes)}
                    </>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="text-lg font-semibold font-mono tabular-nums text-[#2AABEE] shrink-0">
              {activeJob ? activeJob.progressPct : uploadTracker?.pct ?? 0}%
            </div>
          </div>

          <div className="w-full h-2 rounded-full bg-[#0B111A] overflow-hidden border border-[#1F2937]">
            <div
              className="h-full bg-[#2AABEE] transition-all duration-300"
              style={{
                width: `${Math.max(4, activeJob ? activeJob.progressPct : uploadTracker?.pct ?? 0)}%`,
              }}
            />
          </div>
        </section>
      )}

      {/* Personality Base & Interactive Contextual Test */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2937] pb-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <UserCheck className="w-5 h-5 text-[#2AABEE]" />
              <h2 className="text-lg font-semibold text-[#F3F4F6]">
                Base de Personalidad y Test Contextual
              </h2>
              <span
                className={`text-xs font-mono px-2 py-0.5 rounded border ${
                  personalityBase?.completedAt && personalityBase?.coreIdentity
                    ? 'border-[#16A34A]/40 bg-[#16A34A]/15 text-[#4ADE80]'
                    : 'border-[#D97706]/40 bg-[#D97706]/15 text-[#FBBF24]'
                }`}
              >
                {personalityBase?.completedAt && personalityBase?.coreIdentity
                  ? 'Base Activa'
                  : 'Test Pendiente'}
              </span>
            </div>
            <p className="text-sm text-[#9CA3AF]">
              Entre más converses con el entrenador (aquí o en Telegram con <span className="font-mono text-[#F3F4F6]">/entrenar_chat</span>) y respondas escenarios reales, más fiel se vuelve tu clon sin inventar datos.{' '}
              <span className="font-mono tabular-nums text-[#F3F4F6]">
                {learnedTurnsCount}
              </span>{' '}
              turnos aprendidos ·{' '}
              <span className="font-mono tabular-nums text-[#F3F4F6]">
                {liveCorpusStats.totalPairs.toLocaleString('es-ES')}
              </span>{' '}
              pares en Cloud SQL.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-[#0B111A] border border-[#1F2937]">
            <button
              type="button"
              onClick={() => setPersTab('coach')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                persTab === 'coach'
                  ? 'bg-[#1F2937] text-[#F3F4F6]'
                  : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
              }`}
            >
              <MessageCircle className="w-3.5 h-3.5 text-[#2AABEE]" />
              Entrenar Conversando ({learnedTurnsCount})
            </button>
            <button
              type="button"
              onClick={() => setPersTab('test')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                persTab === 'test'
                  ? 'bg-[#1F2937] text-[#F3F4F6]'
                  : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
              }`}
            >
              Test Variado ({testAnswers.length}/{testQuestions.length})
            </button>
            <button
              type="button"
              onClick={() => setPersTab('base')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                persTab === 'base'
                  ? 'bg-[#1F2937] text-[#F3F4F6]'
                  : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
              }`}
            >
              Ver y Editar Base
            </button>
          </div>
        </div>

        {persTab === 'coach' ? (
          <div className="space-y-4">
            <div className="rounded-xl bg-[#0B111A] border border-[#1F2937] overflow-hidden flex flex-col">
              <div className="px-4 py-3 border-b border-[#1F2937] flex flex-wrap items-center justify-between gap-2 bg-[#0E1520]">
                <div className="text-xs text-[#9CA3AF]">
                  Charla continua de personalidad · sincronizada 1:1 con tu Bot de Telegram (<span className="font-mono text-[#E5E7EB]">/entrenar_chat</span>)
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={coachBusy}
                    onClick={() => void handleCoachMessage(true)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[#1F2937] hover:border-[#2AABEE] text-xs text-[#D1D5DB] transition-colors disabled:opacity-50 whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3 h-3 ${coachBusy ? 'animate-spin' : ''}`} />
                    Otro tema / reto
                  </button>
                  {coachConversation.length > 0 && (
                    <button
                      type="button"
                      disabled={coachBusy}
                      onClick={() => void handleResetCoach()}
                      className="px-2.5 py-1 rounded-md border border-[#1F2937] hover:border-[#DC2626]/60 text-xs text-[#9CA3AF] hover:text-[#FCA5A5] transition-colors disabled:opacity-50 whitespace-nowrap"
                    >
                      Limpiar charla
                    </button>
                  )}
                </div>
              </div>

              <div className="p-4 space-y-3 max-h-[380px] min-h-[240px] overflow-y-auto">
                {coachConversation.length === 0 ? (
                  <div className="h-52 flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-3">
                    <p className="text-sm font-medium text-[#F3F4F6]">
                      Entrena tu clon simplemente conversando
                    </p>
                    <p className="text-xs text-[#9CA3AF] leading-relaxed">
                      El entrenador te planteará situaciones cotidianas reales de tus chats, bromas o preguntas incómodas. Cada respuesta guarda pares de estilo, reglas e intereses reales y evoluciona tu Base cada 5 turnos.
                    </p>
                    <button
                      type="button"
                      disabled={coachBusy}
                      onClick={() => void handleCoachMessage(true)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] text-xs font-semibold transition-colors disabled:opacity-50"
                    >
                      {coachBusy ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      Iniciar conversación con mi entrenador
                    </button>
                  </div>
                ) : (
                  coachConversation.map((msg) => (
                    <div
                      key={msg.id}
                      className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                    >
                      <div
                        className={`max-w-[82%] rounded-xl px-3.5 py-2.5 text-sm space-y-1 ${
                          msg.role === 'user'
                            ? 'bg-[#2AABEE]/18 border border-[#2AABEE]/35 text-[#F3F4F6]'
                            : 'bg-[#111827] border border-[#1F2937] text-[#E5E7EB]'
                        }`}
                      >
                        <div className="text-[11px] font-medium text-[#9CA3AF]">
                          {msg.role === 'user' ? 'Tú (real)' : 'Entrenador AlterEgo'}
                        </div>
                        <div className="whitespace-pre-wrap leading-relaxed">{msg.text}</div>
                        {msg.extractedInsight && (
                          <div className="text-[11px] font-mono text-[#4ADE80] pt-0.5">
                            Aprendido: {msg.extractedInsight}
                          </div>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleCoachMessage(false);
                }}
                className="p-3 border-t border-[#1F2937] bg-[#0E1520] flex items-center gap-2.5"
              >
                <input
                  type="text"
                  value={coachInput}
                  onChange={(e) => setCoachInput(e.target.value)}
                  disabled={coachBusy}
                  placeholder="Responde con tus propias palabras tal como hablarías en Telegram..."
                  className="flex-1 px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                />
                <button
                  type="submit"
                  disabled={coachBusy || !coachInput.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] text-xs font-semibold transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {coachBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  Enviar
                </button>
              </form>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[#9CA3AF]">
              <span className="font-mono tabular-nums">
                {learnedTurnsCount} aprendizaje(s) continuo(s) · auto-evolución cada 5 turnos
              </span>
              <button
                type="button"
                disabled={persBusy || testAnswers.length + coachConversation.filter((m) => m.role === 'user').length < 3}
                onClick={() => void handleSynthesizePersonality()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-[#F3F4F6] text-xs font-semibold transition-colors disabled:opacity-40 whitespace-nowrap"
              >
                <Wand2 className="w-3.5 h-3.5" />
                {persBusy ? 'Sintetizando...' : 'Sintetizar Base ahora'}
              </button>
            </div>
          </div>
        ) : persTab === 'test' ? (
          <div className="space-y-4">
            {/* Progress & Question Index Bar */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9CA3AF] font-mono tabular-nums">
                <span>
                  Escenario {testQuestions.length ? safeQuestionIdx + 1 : 0} de{' '}
                  {testQuestions.length}
                </span>
                <span>
                  {testAnswers.length} respondidos ·{' '}
                  {testQuestions.length
                    ? Math.round((testAnswers.length / testQuestions.length) * 100)
                    : 0}
                  %
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-[#0B111A] overflow-hidden border border-[#1F2937]">
                <div
                  className="h-full bg-[#2AABEE] transition-all duration-300"
                  style={{
                    width: `${
                      testQuestions.length
                        ? Math.max(3, Math.round((testAnswers.length / testQuestions.length) * 100))
                        : 0
                    }%`,
                  }}
                />
              </div>

              <div className="flex flex-wrap gap-1.5 pt-1">
                {testQuestions.map((q, idx) => {
                  const isAnswered = answeredMap.has(q.id);
                  const isCurrent = idx === safeQuestionIdx;
                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => setQuestionIdx(idx)}
                      title={`${idx + 1}. ${CATEGORY_LABELS[q.category] || q.category}`}
                      className={`px-2 py-1 rounded text-xs font-mono tabular-nums border transition-colors ${
                        isCurrent
                          ? 'border-[#2AABEE] bg-[#2AABEE]/20 text-[#2AABEE]'
                          : isAnswered
                            ? 'border-[#16A34A]/40 bg-[#16A34A]/10 text-[#4ADE80]'
                            : 'border-[#1F2937] bg-[#0B111A] text-[#9CA3AF] hover:text-[#F3F4F6]'
                      }`}
                    >
                      {idx + 1}
                    </button>
                  );
                })}
              </div>
            </div>

            {activeQuestion && (
              <div className="rounded-xl bg-[#0B111A] border border-[#1F2937] p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[#2AABEE]">
                    {CATEGORY_LABELS[activeQuestion.category] || activeQuestion.category}
                  </span>
                  <span className="text-[11px] font-mono text-[#6B7280]">
                    {activeQuestion.origin === 'mtproto_adaptive'
                      ? 'Extraído de tu historial real'
                      : 'Escenario base'}
                  </span>
                </div>

                <p className="text-sm text-[#D1D5DB]">{activeQuestion.context}</p>

                <div className="rounded-lg bg-[#111827] border border-[#1F2937] px-4 py-3">
                  <div className="text-[11px] text-[#6B7280] mb-1">Te escriben en Telegram:</div>
                  <div className="text-sm text-[#F3F4F6] font-medium">
                    "{activeQuestion.incomingPrompt}"
                  </div>
                </div>

                {activeQuestion.hint && (
                  <p className="text-xs text-[#9CA3AF]">Pista: {activeQuestion.hint}</p>
                )}

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-[#9CA3AF]">
                    ¿Cómo responderías tú exactamente?
                  </label>
                  <textarea
                    rows={3}
                    value={answerDraft}
                    onChange={(e) => setAnswerDraft(e.target.value)}
                    placeholder="Escribe exactamente con tus palabras, tono, minúsculas o evasión..."
                    className="w-full px-3.5 py-2.5 rounded-lg bg-[#111827] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={safeQuestionIdx === 0 || persBusy}
                      onClick={() => setQuestionIdx((i) => Math.max(0, i - 1))}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-[#1F2937] text-xs font-medium text-[#D1D5DB] hover:border-[#2AABEE] disabled:opacity-40"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      Anterior
                    </button>
                    <button
                      type="button"
                      disabled={safeQuestionIdx >= testQuestions.length - 1 || persBusy}
                      onClick={() =>
                        setQuestionIdx((i) => Math.min(testQuestions.length - 1, i + 1))
                      }
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-[#1F2937] text-xs font-medium text-[#D1D5DB] hover:border-[#2AABEE] disabled:opacity-40"
                    >
                      Saltar
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={persBusy || !answerDraft.trim()}
                    onClick={() => void handleSavePersonalityAnswer(true)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] text-xs font-semibold transition-colors disabled:opacity-50"
                  >
                    {persBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                    {safeQuestionIdx < testQuestions.length - 1
                      ? 'Guardar y siguiente'
                      : 'Guardar respuesta'}
                  </button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#1F2937]">
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={persBusy}
                  onClick={() => void handleGenerateAdaptiveQuestions(false)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-xs font-medium text-[#F3F4F6] transition-colors disabled:opacity-50"
                >
                  <Sparkles className="w-3.5 h-3.5 text-[#2AABEE]" />
                  Generar escenarios variados
                </button>
                <button
                  type="button"
                  disabled={persBusy}
                  onClick={() => void handleGenerateAdaptiveQuestions(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-xs text-[#D1D5DB] transition-colors disabled:opacity-50"
                >
                  <RefreshCw className="w-3.5 h-3.5 text-[#2AABEE]" />
                  Rotar pendientes
                </button>
                <button
                  type="button"
                  disabled={persBusy}
                  onClick={() => void handleResetPersonalityTest()}
                  className="px-3 py-2 rounded-lg border border-[#1F2937] hover:border-[#DC2626]/60 text-xs text-[#9CA3AF] hover:text-[#FCA5A5] transition-colors disabled:opacity-50"
                >
                  Reiniciar Test
                </button>
              </div>

              <button
                type="button"
                disabled={persBusy || testAnswers.length === 0}
                onClick={() => void handleSynthesizePersonality()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-[#F3F4F6] text-xs font-semibold transition-colors disabled:opacity-40"
              >
                <Wand2 className="w-3.5 h-3.5" />
                {persBusy ? 'Sintetizando...' : 'Sintetizar Base de Personalidad'}
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSavePersonalityBase} className="space-y-4">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#9CA3AF]">
                  Identidad y carácter base
                </label>
                <textarea
                  rows={3}
                  value={coreIdentityDraft}
                  onChange={(e) => setCoreIdentityDraft(e.target.value)}
                  placeholder="Aún sin sintetizar. Completa el test o redacta aquí cómo eres."
                  className="w-full px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#9CA3AF]">
                  Comportamiento PV vs Grupo
                </label>
                <textarea
                  rows={3}
                  value={pvVsGroupDraft}
                  onChange={(e) => setPvVsGroupDraft(e.target.value)}
                  placeholder="Cómo cambia tu trato entre un privado 1-a-1 y un grupo."
                  className="w-full px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#9CA3AF]">
                  Protocolo de evasión corta (datos personales o desconocidos)
                </label>
                <textarea
                  rows={2}
                  value={evasionProtocolDraft}
                  onChange={(e) => setEvasionProtocolDraft(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#9CA3AF]">
                  Ejemplos válidos de evasión (uno por línea)
                </label>
                <textarea
                  rows={2}
                  value={evasionExamplesDraft}
                  onChange={(e) => setEvasionExamplesDraft(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#9CA3AF]">
                  Intereses y temas reales (separados por coma)
                </label>
                <input
                  type="text"
                  value={interestsDraft}
                  onChange={(e) => setInterestsDraft(e.target.value)}
                  placeholder="programación, música, etc."
                  className="w-full px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-[#9CA3AF]">
                  Reglas situacionales del test (una por línea)
                </label>
                <textarea
                  rows={2}
                  value={situationalRulesDraft}
                  onChange={(e) => setSituationalRulesDraft(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
            </div>

            {/* Multidimensional Personality Facets */}
            <div className="pt-2 border-t border-[#1F2937] space-y-3">
              <div className="text-xs font-medium text-[#9CA3AF]">
                Facetas multidimensionales (humor, ánimo, opiniones y ritmo real)
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="block text-[11px] text-[#9CA3AF]">Humor y vacile</label>
                  <input
                    type="text"
                    value={humorFacetDraft}
                    onChange={(e) => setHumorFacetDraft(e.target.value)}
                    placeholder="Ej. sarcasmo seco, se ríe corto con 'jaja'..."
                    className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] text-[#9CA3AF]">Rango emocional y ánimo</label>
                  <input
                    type="text"
                    value={emotionalFacetDraft}
                    onChange={(e) => setEmotionalFacetDraft(e.target.value)}
                    placeholder="Ej. relajado si todo bien, seco si está cansado..."
                    className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] text-[#9CA3AF]">Opiniones y desacuerdo</label>
                  <input
                    type="text"
                    value={debateFacetDraft}
                    onChange={(e) => setDebateFacetDraft(e.target.value)}
                    placeholder="Ej. dice lo que piensa sin rodeos ni quedar bien..."
                    className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] text-[#9CA3AF]">Energía social y ritmo</label>
                  <input
                    type="text"
                    value={socialFacetDraft}
                    onChange={(e) => setSocialFacetDraft(e.target.value)}
                    placeholder="Ej. frases cortas, corta temas quemados rápido..."
                    className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                  />
                </div>
                <div className="lg:col-span-2 space-y-1">
                  <label className="block text-[11px] text-[#9CA3AF]">Costumbres espontáneas al chatear</label>
                  <input
                    type="text"
                    value={spontaneousFacetDraft}
                    onChange={(e) => setSpontaneousFacetDraft(e.target.value)}
                    placeholder="Ej. cambia de tema de golpe, manda 2 mensajes cortos en vez de un bloque..."
                    className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                  />
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#1F2937]">
              <button
                type="button"
                disabled={persBusy}
                onClick={() => void handleSynthesizePersonality()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-xs font-medium text-[#F3F4F6] transition-colors disabled:opacity-50"
              >
                <Wand2 className="w-3.5 h-3.5 text-[#2AABEE]" />
                Re-sintetizar Base con Gemini
              </button>
              <button
                type="submit"
                disabled={persBusy}
                className="px-4 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] text-xs font-semibold transition-colors disabled:opacity-50"
              >
                {persBusy ? 'Guardando...' : 'Guardar cambios de Base'}
              </button>
            </div>
          </form>
        )}
      </section>

      {/* Metrics & Style Summary Strip + Portable Brain Backup */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1F2937] pb-4">
          <div>
            <h2 className="text-lg font-semibold text-[#F3F4F6]">Perfil Lingüístico Aprendido</h2>
            <p className="text-sm text-[#9CA3AF] font-mono tabular-nums">
              {liveCorpusStats.totalPairs.toLocaleString('es-ES')} pares históricos 57k ·{' '}
              {styleProfile.fewShotExamples.length} pares rápidos ({embeddingStats.indexedCount}/
              {embeddingStats.totalCount} vectorizados
              {runtime.embeddingIndexInProgress ? ', indexando...' : ''}) ·{' '}
              {contactMemories.length} contactos en memoria
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs text-[#9CA3AF] font-mono tabular-nums">
              {styleProfile.lastTrainedAt
                ? `Actualizado: ${new Date(styleProfile.lastTrainedAt).toLocaleString('es-ES')}`
                : 'Sin entrenamiento previo'}
            </span>
            <button
              type="button"
              onClick={handleExportBackup}
              disabled={exportingBackup}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-xs font-medium text-[#F3F4F6] transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5 text-[#2AABEE]" />
              {exportingBackup ? 'Exportando...' : 'Exportar memoria'}
            </button>
            <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-xs font-medium text-[#F3F4F6] transition-colors cursor-pointer whitespace-nowrap shrink-0">
              <Upload className="w-3.5 h-3.5 text-[#2AABEE]" />
              {restoringBackup ? 'Restaurando...' : 'Restaurar respaldo'}
              <input
                type="file"
                accept=".json,application/json"
                onChange={handleImportBackup}
                disabled={restoringBackup}
                className="hidden"
              />
            </label>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[#1F2937]">
          <div className="py-2 sm:pr-4">
            <div className="text-xs text-[#9CA3AF]">Muestras totales</div>
            <div className="text-2xl font-semibold font-mono tabular-nums text-[#F3F4F6] mt-1">
              {styleProfile.sampleCount}
            </div>
          </div>
          <div className="py-2 sm:px-4">
            <div className="text-xs text-[#9CA3AF]">Palabras por mensaje</div>
            <div className="text-2xl font-semibold font-mono tabular-nums text-[#F3F4F6] mt-1">
              {m.avgWordsPerMessage || '—'}
            </div>
          </div>
          <div className="py-2 sm:px-4">
            <div className="text-xs text-[#9CA3AF]">Inicio en minúsculas</div>
            <div className="text-2xl font-semibold font-mono tabular-nums text-[#F3F4F6] mt-1">
              {m.analyzedMessageCount ? `${Math.round(m.lowercaseRate * 100)}%` : '—'}
            </div>
          </div>
          <div className="py-2 sm:pl-4">
            <div className="text-xs text-[#9CA3AF]">Uso de punto final</div>
            <div className="text-2xl font-semibold font-mono tabular-nums text-[#F3F4F6] mt-1">
              {m.analyzedMessageCount ? `${Math.round(m.trailingPunctuationRate * 100)}%` : '—'}
            </div>
          </div>
        </div>

        {styleProfile.summaryTone ? (
          <div className="pt-4 border-t border-[#1F2937] grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="space-y-2">
              <div className="text-xs font-medium text-[#9CA3AF]">Descripción del tono</div>
              <p className="text-sm text-[#F3F4F6] leading-relaxed">{styleProfile.summaryTone}</p>
              {m.topEmojis.length > 0 && (
                <p className="text-xs text-[#9CA3AF]">
                  Emojis habituales: <span className="text-base ml-1">{m.topEmojis.join(' ')}</span>
                </p>
              )}
            </div>
            <div className="space-y-2">
              <div className="text-xs font-medium text-[#9CA3AF]">Rasgos detectados</div>
              <ul className="space-y-1.5 text-sm text-[#D1D5DB]">
                {styleProfile.writingTraits.map((trait, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="text-[#2AABEE] mt-0.5">·</span>
                    <span>{trait}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ) : (
          <div className="pt-4 border-t border-[#1F2937] text-sm text-[#9CA3AF]">
            Todavía no hay un perfil sintetizado. Sube un{' '}
            <span className="font-mono text-[#F3F4F6]">result.json</span>, envía un archivo al Bot de Control o conversa en tus chats PV para que el sistema aprenda en tiempo real.
          </div>
        )}
      </section>

      {/* Real-time Cloud SQL learning callout */}
      <div className="rounded-xl bg-[#0E1520] border border-[#1F2937] px-5 py-3.5 text-xs text-[#9CA3AF] flex flex-wrap items-center justify-between gap-2">
        <span>
          <strong className="text-[#F3F4F6]">Aprendizaje continuo por Webhook activo:</strong>{' '}
          Cada mensaje privado que recibes y cada respuesta que envías tú manualmente en Telegram se guardan automáticamente en Cloud SQL (<span className="font-mono text-[#D1D5DB]">corpus_pairs</span> y <span className="font-mono text-[#D1D5DB]">reply_logs</span>) mediante la API oficial.
        </span>
      </div>

      {/* Two Training Sources */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        {/* Source 1: Telegram Desktop JSON */}
        <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-4">
          <div className="flex items-center gap-2">
            <FileJson className="w-5 h-5 text-[#2AABEE]" />
            <h3 className="text-base font-semibold text-[#F3F4F6]">Historial Exportado (JSON)</h3>
          </div>
          <p className="text-sm text-[#9CA3AF]">
            Sube tu <span className="font-mono text-[#D1D5DB]">result.json</span> (hasta 75 MB). Verás el porcentaje de subida, turnos fusionados y datos sensibles filtrados.
          </p>

          <label className="flex flex-col items-center justify-center gap-2 p-5 rounded-lg border border-dashed border-[#374151] hover:border-[#2AABEE] bg-[#0B111A] cursor-pointer transition-colors">
            <Upload className="w-5 h-5 text-[#2AABEE]" />
            <span className="text-sm text-[#F3F4F6] font-medium text-center break-all">
              {fileName || 'Seleccionar archivo result.json'}
            </span>
            <span className="text-xs text-[#6B7280] font-mono tabular-nums">
              {fileSizeBytes > 0 ? formatBytes(fileSizeBytes) : 'Formato Telegram Desktop JSON'}
            </span>
            <input
              type="file"
              accept=".json,application/json"
              onChange={handleFileSelect}
              disabled={isBusyOrScanning}
              className="hidden"
            />
          </label>

          {senders.length > 0 && (
            <div className="space-y-3 pt-2">
              <label className="block text-xs font-medium text-[#9CA3AF]">
                ¿Cuál de estos remitentes eres tú?
              </label>
              <select
                value={selectedSender}
                onChange={(e) => setSelectedSender(e.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
              >
                {senders.map((s) => (
                  <option key={s.fromId} value={s.fromId}>
                    {s.name} ({s.count} mensajes)
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={handleTrainFromJson}
                disabled={isBusyOrScanning}
                className="w-full px-4 py-2.5 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] font-semibold text-sm transition-colors disabled:opacity-50"
              >
                {isBusyOrScanning ? 'Procesando...' : 'Entrenar con este historial'}
              </button>
            </div>
          )}
        </section>

        {/* Source 2: Quick Manual Examples */}
        <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-4">
          <div className="flex items-center gap-2">
            <MessageSquareText className="w-5 h-5 text-[#2AABEE]" />
            <h3 className="text-base font-semibold text-[#F3F4F6]">Mensajes Reales Rápidos</h3>
          </div>
          <p className="text-sm text-[#9CA3AF]">
            Pega frases reales tuyas (una por línea) para reforzar tu vocabulario al instante.
          </p>

          <form onSubmit={handleTrainManualSamples} className="space-y-3">
            <textarea
              rows={5}
              value={manualSamplesText}
              onChange={(e) => setManualSamplesText(e.target.value)}
              placeholder={'q onda wey todo bien?\nya voy saliendo aguanta 5 min\njajajaja no mames neta?\nahorita checo eso bro'}
              className="w-full px-3.5 py-2.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
            />
            <button
              type="submit"
              disabled={isBusyOrScanning}
              className="w-full px-4 py-2.5 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] hover:bg-[#1F2937]/60 text-sm font-semibold text-[#F3F4F6] transition-colors disabled:opacity-50"
            >
              {isBusyOrScanning ? 'Analizando...' : 'Analizar Ejemplos'}
            </button>
          </form>
        </section>
      </div>

      {/* Dedicated Detailed Training & Upload History Section */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2937] pb-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <History className="w-5 h-5 text-[#2AABEE]" />
              <h3 className="text-lg font-semibold text-[#F3F4F6]">
                Historial Detallado de Entrenamientos y Subidas JSON
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[#9CA3AF] font-mono tabular-nums">
              <span>{historyTotals.total} ejecuciones</span>
              <span aria-hidden="true">·</span>
              <span>{historyTotals.completedCount} completadas</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-[#D1D5DB]">
                <ShieldCheck className="w-3.5 h-3.5 text-[#16A34A]" />
                {historyTotals.totalPii} datos sensibles ocultados (PII)
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Source Filter Segmented Buttons */}
            <div className="flex flex-wrap items-center gap-1 p-1 bg-[#0B111A] border border-[#1F2937] rounded-lg">
              {(
                [
                  { id: 'all', label: 'Todos' },
                  { id: 'json', label: 'JSON' },
                  { id: 'legacy', label: 'Importado previo' },
                  { id: 'manual', label: 'Manual' },
                  { id: 'system', label: 'Auto/Respaldo' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSourceFilter(tab.id)}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    sourceFilter === tab.id
                      ? 'bg-[#1F2937] text-[#F3F4F6]'
                      : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Status Filter Segmented Buttons */}
            <div className="flex items-center gap-1 p-1 bg-[#0B111A] border border-[#1F2937] rounded-lg">
              {(
                [
                  { id: 'all', label: 'Estado: Todos' },
                  { id: 'completed', label: 'Completados' },
                  { id: 'error', label: 'Errores' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    statusFilter === tab.id
                      ? 'bg-[#1F2937] text-[#F3F4F6]'
                      : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {filteredHistory.length === 0 ? (
          <div className="py-10 text-center space-y-2">
            <p className="text-sm text-[#9CA3AF]">
              {trainingHistory.length === 0
                ? 'Aún no hay entrenamientos registrados en el historial.'
                : 'No hay entrenamientos que coincidan con el filtro seleccionado.'}
            </p>
            <p className="text-xs text-[#6B7280]">
              Sube un <span className="font-mono text-[#9CA3AF]">result.json</span> o analiza ejemplos manuales para registrar aquí cada progreso.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-[#1F2937] text-xs font-medium text-[#9CA3AF]">
                  <th className="py-2.5 pr-4 whitespace-nowrap">Fecha / Hora</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Fuente</th>
                  <th className="py-2.5 px-3">Origen / Alcance</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Mensajes</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Pares</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">PII</th>
                  <th className="py-2.5 px-3 text-right whitespace-nowrap">Duración</th>
                  <th className="py-2.5 pl-3 text-right whitespace-nowrap">Estado</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2937]/80">
                {filteredHistory.map((job: TrainingJobRecord) => {
                  const isRunning = job.status !== 'completed' && job.status !== 'error';
                  return (
                    <tr key={job.id} className="hover:bg-[#1F2937]/30 transition-colors align-top">
                      <td className="py-3 pr-4 font-mono tabular-nums text-xs text-[#9CA3AF] whitespace-nowrap">
                        {new Date(job.startedAt).toLocaleString('es-ES')}
                      </td>
                      <td className="py-3 px-3 text-xs font-medium text-[#F3F4F6] whitespace-nowrap">
                        {formatSourceLabel(job.source)}
                      </td>
                      <td className="py-3 px-3 text-xs text-[#D1D5DB] min-w-[200px]">
                        <div className="font-medium text-[#F3F4F6] truncate max-w-[280px]">
                          {job.fileName
                            ? `${job.fileName}${job.fileSizeBytes ? ` (${formatBytes(job.fileSizeBytes)})` : ''}`
                            : job.totalGroups
                              ? `${job.groupsScanned ?? 0}/${job.totalGroups} chats · ${job.detectedOwner || 'Histórico'}`
                              : job.detectedOwner || job.stageLabel}
                        </div>
                        {job.detectedOwner && job.fileName && (
                          <div className="text-[#9CA3AF] mt-0.5">
                            Remitente: {job.detectedOwner}
                          </div>
                        )}
                        {job.errorMessage && (
                          <div className="text-[#FCA5A5] mt-1">{job.errorMessage}</div>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-[#F3F4F6] whitespace-nowrap">
                        {job.messagesAnalyzed}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-[#2AABEE] whitespace-nowrap">
                        {job.pairsExtracted}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-[#9CA3AF] whitespace-nowrap">
                        {job.piiRedactedCount}
                      </td>
                      <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-[#9CA3AF] whitespace-nowrap">
                        {formatDuration(job.durationMs)}
                      </td>
                      <td className="py-3 pl-3 text-right whitespace-nowrap">
                        {job.status === 'completed' ? (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-[#16A34A]">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Completado
                          </span>
                        ) : job.status === 'error' ? (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-[#DC2626]">
                            <AlertCircle className="w-3.5 h-3.5" />
                            Error
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-[#2AABEE] font-mono tabular-nums">
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            {job.progressPct}%
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Cloud SQL 57k Historical Corpus Explorer */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2937] pb-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Database className="w-5 h-5 text-[#2AABEE]" />
              <h3 className="text-lg font-semibold text-[#F3F4F6]">
                Corpus Conversacional Histórico (Cloud SQL)
              </h3>
            </div>
            <p className="text-xs text-[#9CA3AF] font-mono tabular-nums">
              {liveCorpusStats.totalPairs.toLocaleString('es-ES')} pares indexados (
              {liveCorpusStats.pvPairs.toLocaleString('es-ES')} PV /{' '}
              {liveCorpusStats.groupPairs.toLocaleString('es-ES')} Grupo) · Mostrando{' '}
              {corpusTotal.toLocaleString('es-ES')} coincidencias
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setCorpusPage(0);
                void fetchCorpus(corpusQuery, corpusChatType, 0);
              }}
              className="relative"
            >
              <Search className="w-3.5 h-3.5 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={corpusQuery}
                onChange={(e) => setCorpusQuery(e.target.value)}
                placeholder="Buscar tema o frase... (Enter)"
                className="pl-8 pr-3 py-1.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE] w-56"
              />
            </form>

            <div className="flex items-center gap-1 p-1 bg-[#0B111A] border border-[#1F2937] rounded-lg">
              {(['all', 'PV', 'Grupo'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => {
                    setCorpusChatType(tab);
                    setCorpusPage(0);
                  }}
                  className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                    corpusChatType === tab
                      ? 'bg-[#1F2937] text-[#F3F4F6]'
                      : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
                  }`}
                >
                  {tab === 'all' ? 'Todos' : tab}
                </button>
              ))}
            </div>

            <button
              type="button"
              disabled={corpusLoading}
              onClick={() => void fetchCorpus(corpusQuery, corpusChatType, corpusPage)}
              className="p-1.5 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-[#9CA3AF] hover:text-[#F3F4F6] disabled:opacity-40"
              title="Actualizar corpus"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${corpusLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {corpusLoading && corpusItems.length === 0 ? (
          <div className="space-y-2">
            {[0, 1, 2, 3].map((k) => (
              <div
                key={k}
                className="h-11 rounded-lg bg-[#0B111A] border border-[#1F2937] animate-pulse"
              />
            ))}
          </div>
        ) : corpusItems.length === 0 ? (
          <div className="py-8 text-center space-y-1.5">
            <p className="text-sm text-[#9CA3AF]">
              {liveCorpusStats.totalPairs === 0
                ? 'El corpus histórico aún está vacío.'
                : 'No hay pares que coincidan con esa búsqueda.'}
            </p>
            <p className="text-xs text-[#6B7280]">
              Sube un archivo <span className="font-mono text-[#D1D5DB]">result.json</span> o chatea en PV con Automatización oficial para ir alimentando el corpus en Cloud SQL.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="divide-y divide-[#1F2937] border border-[#1F2937] rounded-lg bg-[#0B111A]">
              {corpusItems.map((pair) => (
                <div
                  key={pair.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-2.5 text-xs hover:bg-[#111827]/70 transition-colors"
                >
                  <div className="min-w-0 space-y-0.5 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-[#6B7280]">
                      <span className="text-[#2AABEE]">{pair.chatType}</span>
                      <span className="truncate max-w-[200px] text-[#9CA3AF]">
                        {pair.chatTitle}
                      </span>
                      <span>· {pair.source}</span>
                    </div>
                    <div className="text-[#9CA3AF] truncate">
                      Otro: <span className="text-[#D1D5DB]">"{pair.incomingText}"</span>
                    </div>
                    <div className="text-[#2AABEE] truncate">
                      Tú: <span className="text-[#F3F4F6] font-medium">"{pair.yourReply}"</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteCorpusPair(pair.id)}
                    aria-label="Eliminar par del corpus"
                    className="text-[#6B7280] hover:text-[#DC2626] transition-colors shrink-0 self-end sm:self-center"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>

            {corpusTotal > 15 && (
              <div className="flex items-center justify-between text-xs text-[#9CA3AF] font-mono tabular-nums">
                <span>
                  Mostrando {corpusPage * 15 + 1}–{Math.min((corpusPage + 1) * 15, corpusTotal)} de{' '}
                  {corpusTotal.toLocaleString('es-ES')}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={corpusPage === 0 || corpusLoading}
                    onClick={() => setCorpusPage((p) => Math.max(0, p - 1))}
                    className="px-3 py-1.5 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-[#F3F4F6] disabled:opacity-40"
                  >
                    Anterior
                  </button>
                  <button
                    type="button"
                    disabled={(corpusPage + 1) * 15 >= corpusTotal || corpusLoading}
                    onClick={() => setCorpusPage((p) => p + 1)}
                    className="px-3 py-1.5 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-[#F3F4F6] disabled:opacity-40"
                  >
                    Siguiente
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
