import { useEffect, useMemo, useState } from 'react';
import { Brain, Plus, RefreshCw, Search, Trash2, Users } from 'lucide-react';
import { authFetch } from '../lib/firebase';
import type { AppSnapshot, ContactMemoryEntry } from '../types';

interface RulesAndGroupViewProps {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export function RulesAndGroupView({ snapshot, onRefresh, onNotify }: RulesAndGroupViewProps) {
  const { settings, styleProfile, runtime, contactMemories, embeddingStats, corpusStats } =
    snapshot;

  const [replyInPrivate, setReplyInPrivate] = useState(settings.replyInPrivate);
  const [minDelayMs, setMinDelayMs] = useState(settings.minDelayMs);
  const [maxDelayMs, setMaxDelayMs] = useState(settings.maxDelayMs);
  const [cooldownSec, setCooldownSec] = useState(settings.cooldownSec);
  const [ownerTakeoverPauseSec, setOwnerTakeoverPauseSec] = useState(
    settings.ownerTakeoverPauseSec ?? 120
  );
  const [debounceMs, setDebounceMs] = useState(settings.debounceMs ?? 2400);
  const [scheduleEnabled, setScheduleEnabled] = useState(settings.activeSchedule?.enabled ?? false);
  const [startHour, setStartHour] = useState(settings.activeSchedule?.startHour || '08:00');
  const [endHour, setEndHour] = useState(settings.activeSchedule?.endHour || '23:30');
  const [timezone, setTimezone] = useState(
    settings.activeSchedule?.timezone || 'America/Havana'
  );
  const [enableSemanticMemory, setEnableSemanticMemory] = useState(
    settings.enableSemanticMemory ?? true
  );
  const [enableMultimodalMedia, setEnableMultimodalMedia] = useState(
    settings.enableMultimodalMedia ?? true
  );
  const [humanReadDelayEnabled, setHumanReadDelayEnabled] = useState(
    settings.humanReadDelayEnabled ?? true
  );
  const [multiBubbleEnabled, setMultiBubbleEnabled] = useState(
    settings.multiBubbleEnabled ?? true
  );
  const [maxBubblesPerReply, setMaxBubblesPerReply] = useState(
    settings.maxBubblesPerReply ?? 3
  );
  const [interBubbleDelayMs, setInterBubbleDelayMs] = useState(
    settings.interBubbleDelayMs ?? 950
  );
  const [savingSettings, setSavingSettings] = useState(false);

  useEffect(() => {
    setReplyInPrivate(settings.replyInPrivate);
    setOwnerTakeoverPauseSec(settings.ownerTakeoverPauseSec ?? 120);
  }, [settings.replyInPrivate, settings.ownerTakeoverPauseSec]);

  const [newRule, setNewRule] = useState('');
  const [newCatchphrase, setNewCatchphrase] = useState('');
  const [newExIncoming, setNewExIncoming] = useState('');
  const [newExReply, setNewExReply] = useState('');
  const [savingStyle, setSavingStyle] = useState(false);

  const [reindexingEmbeddings, setReindexingEmbeddings] = useState(false);
  const [memorySearch, setMemorySearch] = useState('');
  const [newFactByChat, setNewFactByChat] = useState<Record<string, string>>({});
  const [savingMemoryChat, setSavingMemoryChat] = useState<string | null>(null);

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const res = await authFetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          replyInPrivate,
          minDelayMs: Number(minDelayMs),
          maxDelayMs: Number(maxDelayMs),
          cooldownSec: Number(cooldownSec),
          ownerTakeoverPauseSec: Number(ownerTakeoverPauseSec),
          debounceMs: Number(debounceMs),
          enableSemanticMemory,
          enableMultimodalMedia,
          humanReadDelayEnabled,
          multiBubbleEnabled,
          maxBubblesPerReply: Number(maxBubblesPerReply),
          interBubbleDelayMs: Number(interBubbleDelayMs),
          activeSchedule: {
            enabled: scheduleEnabled,
            startHour,
            endHour,
            timezone: timezone.trim() || 'America/Havana',
          },
        }),
      });
      if (!res.ok) throw new Error('Error guardando configuración');
      await onRefresh();
      onNotify('Alcance PV, humanización, multimodal y memoria guardados.', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleAddRule(e: React.FormEvent) {
    e.preventDefault();
    if (!newRule.trim()) return;
    setSavingStyle(true);
    try {
      const next = [...styleProfile.manualRules, newRule.trim()];
      await authFetch('/api/style/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manualRules: next }),
      });
      setNewRule('');
      await onRefresh();
      onNotify('Regla manual añadida.', 'success');
    } finally {
      setSavingStyle(false);
    }
  }

  async function handleRemoveRule(idx: number) {
    setSavingStyle(true);
    try {
      const next = styleProfile.manualRules.filter((_, i) => i !== idx);
      await authFetch('/api/style/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manualRules: next }),
      });
      await onRefresh();
    } finally {
      setSavingStyle(false);
    }
  }

  async function handleAddCatchphrase(e: React.FormEvent) {
    e.preventDefault();
    if (!newCatchphrase.trim()) return;
    setSavingStyle(true);
    try {
      const next = Array.from(new Set([...styleProfile.catchphrases, newCatchphrase.trim()]));
      await authFetch('/api/style/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ catchphrases: next }),
      });
      setNewCatchphrase('');
      await onRefresh();
      onNotify('Muletilla añadida.', 'success');
    } finally {
      setSavingStyle(false);
    }
  }

  async function handleRemoveCatchphrase(phrase: string) {
    setSavingStyle(true);
    try {
      const next = styleProfile.catchphrases.filter((c) => c !== phrase);
      await authFetch('/api/style/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ catchphrases: next }),
      });
      await onRefresh();
    } finally {
      setSavingStyle(false);
    }
  }

  async function handleCleanCatchphrases() {
    setSavingStyle(true);
    try {
      const before = styleProfile.catchphrases.length;
      const res = await authFetch('/api/style/clean-catchphrases', { method: 'POST' });
      const data = (await res.json()) as {
        ok: boolean;
        catchphrases?: string[];
        error?: string;
      };
      if (!data.ok) throw new Error(data.error || 'No se pudieron limpiar las muletillas');
      await onRefresh();
      const removed = Math.max(0, before - (data.catchphrases?.length ?? before));
      onNotify(
        removed > 0
          ? `Se limpiaron ${removed} frases largas o comandos basura.`
          : 'Tus muletillas ya están limpias.',
        'success'
      );
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSavingStyle(false);
    }
  }

  async function handleAddExample(e: React.FormEvent) {
    e.preventDefault();
    if (!newExIncoming.trim() || !newExReply.trim()) return;
    setSavingStyle(true);
    try {
      await authFetch('/api/style/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          addExample: {
            incoming: newExIncoming.trim(),
            yourReply: newExReply.trim(),
          },
        }),
      });
      setNewExIncoming('');
      setNewExReply('');
      await onRefresh();
      onNotify('Ejemplo de conversación guardado.', 'success');
    } finally {
      setSavingStyle(false);
    }
  }

  async function handleRemoveExample(id: string) {
    setSavingStyle(true);
    try {
      await authFetch('/api/style/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ removeExampleId: id }),
      });
      await onRefresh();
    } finally {
      setSavingStyle(false);
    }
  }

  async function handleReindexEmbeddings() {
    setReindexingEmbeddings(true);
    try {
      const res = await authFetch('/api/embeddings/reindex', { method: 'POST' });
      const data = (await res.json()) as {
        ok: boolean;
        indexed?: number;
        total?: number;
        error?: string;
      };
      if (!data.ok) throw new Error(data.error || 'Error indexando embeddings');
      await onRefresh();
      onNotify(
        `Embeddings listos: ${data.indexed ?? 0} de ${data.total ?? 0} pares indexados.`,
        'success'
      );
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setReindexingEmbeddings(false);
    }
  }

  async function handleAddMemoryFact(mem: ContactMemoryEntry) {
    const draft = (newFactByChat[mem.chatId] || '').trim();
    if (!draft) return;
    setSavingMemoryChat(mem.chatId);
    try {
      const nextFacts = [draft, ...mem.facts];
      const res = await authFetch(`/api/memories/${encodeURIComponent(mem.chatId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ facts: nextFacts }),
      });
      if (!res.ok) throw new Error('No se pudo guardar el hecho');
      setNewFactByChat((prev) => ({ ...prev, [mem.chatId]: '' }));
      await onRefresh();
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSavingMemoryChat(null);
    }
  }

  async function handleRemoveMemoryFact(mem: ContactMemoryEntry, factIdx: number) {
    setSavingMemoryChat(mem.chatId);
    try {
      const nextFacts = mem.facts.filter((_, i) => i !== factIdx);
      await authFetch(`/api/memories/${encodeURIComponent(mem.chatId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ facts: nextFacts }),
      });
      await onRefresh();
    } finally {
      setSavingMemoryChat(null);
    }
  }

  async function handleDeleteContactMemory(chatId: string) {
    setSavingMemoryChat(chatId);
    try {
      await authFetch(`/api/memories/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
      await onRefresh();
      onNotify('Memoria del contacto eliminada.', 'success');
    } finally {
      setSavingMemoryChat(null);
    }
  }

  const filteredMemories = useMemo(() => {
    const q = memorySearch.trim().toLowerCase();
    if (!q) return contactMemories;
    return contactMemories.filter(
      (m) =>
        m.contactName.toLowerCase().includes(q) ||
        m.relationshipHint.toLowerCase().includes(q) ||
        m.facts.some((f) => f.toLowerCase().includes(q))
    );
  }, [contactMemories, memorySearch]);

  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
        {/* Scope: Official PV Automation Only */}
        <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-6">
          <div className="border-b border-[#1F2937] pb-4 space-y-1">
            <div className="flex items-center gap-2">
              <Users className="w-5 h-5 text-[#2AABEE]" />
              <h2 className="text-lg font-semibold text-[#F3F4F6]">
                Alcance: Chats Privados Oficiales (PV)
              </h2>
            </div>
            <p className="text-sm text-[#9CA3AF]">
              Operando 100% por la API oficial de Automatización de chats (Bot API 10.0). Todos los mensajes privados se registran en Cloud SQL; aunque pauses las respuestas, el asistente seguirá aprendiendo de tus mensajes manuales.
            </p>
          </div>

          <form onSubmit={handleSaveSettings} className="space-y-5">
            <div className="flex items-center justify-between py-2 border-b border-[#1F2937]">
              <div>
                <div className="text-sm font-medium text-[#F3F4F6]">
                  Responder automáticamente en Privados (PV)
                </div>
                <div className="text-xs text-[#9CA3AF]">
                  Chats individuales 1-a-1 mediante Webhook oficial de Automatización de chats
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReplyInPrivate(!replyInPrivate)}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                  replyInPrivate
                    ? 'bg-[#16A34A]/20 text-[#4ADE80] border border-[#16A34A]/40'
                    : 'bg-[#0B111A] text-[#9CA3AF] border border-[#1F2937]'
                }`}
              >
                {replyInPrivate ? 'Activado' : 'Desactivado'}
              </button>
            </div>

            <div className="p-3.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#9CA3AF] leading-relaxed">
              <strong className="text-[#F3F4F6]">Grupos desactivados:</strong> La Automatización oficial de Telegram solo opera en chats privados 1-a-1 (<span className="font-mono text-[#D1D5DB]">business_message</span>), operando de forma 100% oficial y sin riesgo de baneo.
            </div>

            <div className="grid grid-cols-3 gap-3 pt-2 border-t border-[#1F2937]">
              <div>
                <label className="block text-xs text-[#9CA3AF] mb-1">Espera mín (ms)</label>
                <input
                  type="number"
                  min={300}
                  step={100}
                  value={minDelayMs}
                  onChange={(e) => setMinDelayMs(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#9CA3AF] mb-1">Espera máx (ms)</label>
                <input
                  type="number"
                  min={500}
                  step={100}
                  value={maxDelayMs}
                  onChange={(e) => setMaxDelayMs(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
              <div>
                <label className="block text-xs text-[#9CA3AF] mb-1">Cooldown (seg)</label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  value={cooldownSec}
                  onChange={(e) => setCooldownSec(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                />
              </div>
            </div>

            {/* Owner Silence & Debounce */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-[#1F2937]">
              <div>
                <label className="block text-xs text-[#9CA3AF] mb-1">
                  Silencio si hablas tú (seg)
                </label>
                <input
                  type="number"
                  min={0}
                  max={3600}
                  step={30}
                  value={ownerTakeoverPauseSec}
                  onChange={(e) => setOwnerTakeoverPauseSec(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                />
                <p className="mt-1 text-[11px] text-[#6B7280]">
                  Si respondes tú en un PV, cancela envíos en curso, guarda tu mensaje y calla este tiempo (0 = off).
                </p>
              </div>
              <div>
                <label className="block text-xs text-[#9CA3AF] mb-1">
                  Agrupar mensajes (Debounce ms)
                </label>
                <input
                  type="number"
                  min={0}
                  max={10000}
                  step={200}
                  value={debounceMs}
                  onChange={(e) => setDebounceMs(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                />
                <p className="mt-1 text-[11px] text-[#6B7280]">
                  Espera por ráfagas de varios mensajes seguidos antes de responder una vez.
                </p>
              </div>
            </div>

            {/* Active Schedule & Auto-Sleep */}
            <div className="space-y-3 pt-3 border-t border-[#1F2937]">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-[#F3F4F6]">Horario Activo</div>
                  <div className="text-xs text-[#9CA3AF]">
                    Duerme fuera de esta franja horaria y despierta al iniciar el horario
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setScheduleEnabled(!scheduleEnabled)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    scheduleEnabled
                      ? 'bg-[#16A34A]/20 text-[#4ADE80] border border-[#16A34A]/40'
                      : 'bg-[#0B111A] text-[#9CA3AF] border border-[#1F2937]'
                  }`}
                >
                  {scheduleEnabled ? 'Activo' : 'Siempre 24h'}
                </button>
              </div>

              {scheduleEnabled && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs text-[#9CA3AF] mb-1">Inicio</label>
                    <input
                      type="time"
                      value={startHour}
                      onChange={(e) => setStartHour(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#9CA3AF] mb-1">Fin</label>
                    <input
                      type="time"
                      value={endHour}
                      onChange={(e) => setEndHour(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[#9CA3AF] mb-1">Zona horaria</label>
                    <input
                      type="text"
                      value={timezone}
                      onChange={(e) => setTimezone(e.target.value)}
                      placeholder="America/Havana"
                      className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Multimodal, Human Cadence & Semantic Memory */}
            <div className="space-y-3 pt-3 border-t border-[#1F2937]">
              <div>
                <div className="text-sm font-medium text-[#F3F4F6]">
                  Multimodal, Lectura Humana y Ráfagas Multi-Burbuja
                </div>
                <div className="text-xs text-[#9CA3AF]">
                  Procesa audios y fotos en RAM, evita visto instantáneo 0ms y responde en varios mensajes cortos seguidos.
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                <label className="flex items-center justify-between gap-2 text-[#D1D5DB] cursor-pointer">
                  <span>Entender notas de voz y fotos</span>
                  <input
                    type="checkbox"
                    checked={enableMultimodalMedia}
                    onChange={(e) => setEnableMultimodalMedia(e.target.checked)}
                    className="accent-[#2AABEE] w-4 h-4 shrink-0"
                  />
                </label>
                <label className="flex items-center justify-between gap-2 text-[#D1D5DB] cursor-pointer">
                  <span>Pausa humana antes de marcar visto</span>
                  <input
                    type="checkbox"
                    checked={humanReadDelayEnabled}
                    onChange={(e) => setHumanReadDelayEnabled(e.target.checked)}
                    className="accent-[#2AABEE] w-4 h-4 shrink-0"
                  />
                </label>
                <label className="flex items-center justify-between gap-2 text-[#D1D5DB] cursor-pointer">
                  <span>Dividir en varios mensajes cortos</span>
                  <input
                    type="checkbox"
                    checked={multiBubbleEnabled}
                    onChange={(e) => setMultiBubbleEnabled(e.target.checked)}
                    className="accent-[#2AABEE] w-4 h-4 shrink-0"
                  />
                </label>
                <label className="flex items-center justify-between gap-2 text-[#D1D5DB] cursor-pointer">
                  <span>Memoria semántica por contacto</span>
                  <input
                    type="checkbox"
                    checked={enableSemanticMemory}
                    onChange={(e) => setEnableSemanticMemory(e.target.checked)}
                    className="accent-[#2AABEE] w-4 h-4 shrink-0"
                  />
                </label>
              </div>

              {multiBubbleEnabled && (
                <div className="grid grid-cols-2 gap-3 pt-1 text-xs">
                  <div>
                    <label className="block text-[#9CA3AF] mb-1">Máx burbujas por turno (1–4)</label>
                    <input
                      type="number"
                      min={1}
                      max={4}
                      value={maxBubblesPerReply}
                      onChange={(e) => setMaxBubblesPerReply(Number(e.target.value))}
                      className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                    />
                  </div>
                  <div>
                    <label className="block text-[#9CA3AF] mb-1">Pausa entre burbujas (ms)</label>
                    <input
                      type="number"
                      min={300}
                      max={3000}
                      step={50}
                      value={interBubbleDelayMs}
                      onChange={(e) => setInterBubbleDelayMs(Number(e.target.value))}
                      className="w-full px-3 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
                    />
                  </div>
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={savingSettings}
              className="px-4 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] font-semibold text-sm transition-colors disabled:opacity-50"
            >
              {savingSettings ? 'Guardando...' : 'Guardar Alcance y Ritmo'}
            </button>
          </form>
        </section>

        {/* Manual Rules + Catchphrases */}
        <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-6">
          <div className="border-b border-[#1F2937] pb-4 space-y-1">
            <h2 className="text-lg font-semibold text-[#F3F4F6]">
              Reglas Manuales de Tono y Muletillas
            </h2>
            <p className="text-sm text-[#9CA3AF]">
              Estas instrucciones mandan por encima de cualquier promedio estadístico. También puedes editarlas con <span className="font-mono text-[#F3F4F6]">/regla</span> y <span className="font-mono text-[#F3F4F6]">/muletilla</span> en Telegram.
            </p>
          </div>

          <div className="space-y-3">
            <div className="text-xs font-medium text-[#9CA3AF]">Reglas obligatorias</div>
            <form onSubmit={handleAddRule} className="flex gap-2">
              <input
                type="text"
                value={newRule}
                onChange={(e) => setNewRule(e.target.value)}
                placeholder="Ej. nunca pongas punto final ni escribas 'hola, cómo estás'"
                className="flex-1 px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
              />
              <button
                type="submit"
                disabled={savingStyle}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] text-sm font-semibold whitespace-nowrap shrink-0"
              >
                <Plus className="w-4 h-4" />
                Añadir
              </button>
            </form>

            <div className="divide-y divide-[#1F2937] border border-[#1F2937] rounded-lg bg-[#0B111A]">
              {styleProfile.manualRules.length === 0 ? (
                <div className="p-3 text-xs text-[#6B7280]">Sin reglas manuales agregadas.</div>
              ) : (
                styleProfile.manualRules.map((rule, idx) => (
                  <div key={idx} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm">
                    <span className="text-[#E5E7EB]">
                      <span className="font-mono text-xs text-[#6B7280] mr-2 tabular-nums">
                        {idx + 1}.
                      </span>
                      {rule}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemoveRule(idx)}
                      aria-label="Eliminar regla"
                      className="text-[#6B7280] hover:text-[#DC2626] transition-colors shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="space-y-3 pt-2 border-t border-[#1F2937]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-medium text-[#9CA3AF]">Muletillas y expresiones</div>
              {styleProfile.catchphrases.length > 0 && (
                <button
                  type="button"
                  disabled={savingStyle}
                  onClick={() => void handleCleanCatchphrases()}
                  className="text-xs font-medium text-[#2AABEE] hover:underline disabled:opacity-40"
                >
                  Limpiar frases basura o comandos
                </button>
              )}
            </div>
            <form onSubmit={handleAddCatchphrase} className="flex gap-2">
              <input
                type="text"
                value={newCatchphrase}
                onChange={(e) => setNewCatchphrase(e.target.value)}
                placeholder="Ej. bro, wey, neta, al chile, jaja"
                className="flex-1 px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
              />
              <button
                type="submit"
                disabled={savingStyle}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-sm text-[#F3F4F6] whitespace-nowrap shrink-0"
              >
                <Plus className="w-4 h-4" />
                Agregar
              </button>
            </form>

            {styleProfile.catchphrases.length === 0 ? (
              <p className="text-xs text-[#6B7280]">Sin muletillas aún.</p>
            ) : (
              <div className="flex flex-wrap gap-x-4 gap-y-2 text-sm text-[#D1D5DB]">
                {styleProfile.catchphrases.map((phrase) => (
                  <span key={phrase} className="inline-flex items-center gap-1.5">
                    <span className="font-mono text-[#2AABEE]">"{phrase}"</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveCatchphrase(phrase)}
                      className="text-xs text-[#6B7280] hover:text-[#DC2626]"
                      aria-label={`Quitar ${phrase}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Few-Shot Examples */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-5">
        <div className="border-b border-[#1F2937] pb-4 space-y-1">
          <h3 className="text-base font-semibold text-[#F3F4F6]">
            Pares de Ejemplo (Cómo respondes a mensajes concretos)
          </h3>
          <p className="text-sm text-[#9CA3AF]">
            Estos {styleProfile.fewShotExamples.length} pares rápidos complementan los{' '}
            <span className="font-mono tabular-nums text-[#F3F4F6]">
              {corpusStats.totalPairs.toLocaleString('es-ES')}
            </span>{' '}
            pares reales indexados en Cloud SQL para elegir contexto sin disparates.
          </p>
        </div>

        <form onSubmit={handleAddExample} className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <input
            type="text"
            value={newExIncoming}
            onChange={(e) => setNewExIncoming(e.target.value)}
            placeholder="Si te escriben: ej. 'oye estás libre hoy?'"
            className="md:col-span-5 px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
          />
          <input
            type="text"
            value={newExReply}
            onChange={(e) => setNewExReply(e.target.value)}
            placeholder="Tú respondes: ej. 'depende la hora bro, dime q plan'"
            className="md:col-span-5 px-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
          />
          <button
            type="submit"
            disabled={savingStyle}
            className="md:col-span-2 px-4 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] font-semibold text-sm whitespace-nowrap"
          >
            Añadir Par
          </button>
        </form>

        <div className="divide-y divide-[#1F2937] border border-[#1F2937] rounded-lg bg-[#0B111A]">
          {styleProfile.fewShotExamples.length === 0 ? (
            <div className="p-4 text-sm text-[#6B7280]">
              Aún no hay pares guardados. Sube un result.json o agrega un par arriba.
            </div>
          ) : (
            styleProfile.fewShotExamples.slice(0, 12).map((ex) => (
              <div
                key={ex.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 text-sm"
              >
                <div className="space-y-0.5">
                  <div className="text-xs text-[#9CA3AF]">
                    Entrada: <span className="text-[#D1D5DB]">"{ex.incoming}"</span>
                  </div>
                  <div className="text-xs text-[#2AABEE]">
                    Tu respuesta: <span className="text-[#F3F4F6] font-medium">"{ex.yourReply}"</span>
                  </div>
                </div>
                <div className="flex items-center gap-4 shrink-0">
                  <span className="text-xs text-[#6B7280] font-mono">{ex.source}</span>
                  <button
                    type="button"
                    onClick={() => handleRemoveExample(ex.id)}
                    aria-label="Eliminar ejemplo"
                    className="text-[#6B7280] hover:text-[#DC2626]"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {/* Semantic Vector Index + Per-Contact Memory Explorer */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2937] pb-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Brain className="w-5 h-5 text-[#2AABEE]" />
              <h3 className="text-base font-semibold text-[#F3F4F6]">
                Memoria Semántica por Contacto e Índice Vectorial
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-[#9CA3AF] font-mono tabular-nums">
              <span>
                {embeddingStats.indexedCount}/{embeddingStats.totalCount} pares vectorizados
              </span>
              <span aria-hidden="true">·</span>
              <span>{contactMemories.length} contactos recordados</span>
              <span aria-hidden="true">·</span>
              <span>Almacenamiento local JSON</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={memorySearch}
                onChange={(e) => setMemorySearch(e.target.value)}
                placeholder="Buscar contacto o hecho..."
                className="pl-8 pr-3 py-1.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
              />
            </div>

            <button
              type="button"
              onClick={handleReindexEmbeddings}
              disabled={reindexingEmbeddings || runtime.embeddingIndexInProgress || embeddingStats.totalCount === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-xs font-medium text-[#F3F4F6] transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 text-[#2AABEE] ${
                  reindexingEmbeddings || runtime.embeddingIndexInProgress ? 'animate-spin' : ''
                }`}
              />
              {reindexingEmbeddings || runtime.embeddingIndexInProgress
                ? 'Indexando...'
                : 'Re-indexar Embeddings'}
            </button>
          </div>
        </div>

        {filteredMemories.length === 0 ? (
          <div className="py-8 text-center space-y-1.5">
            <p className="text-sm text-[#9CA3AF]">
              {contactMemories.length === 0
                ? 'Aún no hay contactos guardados en la memoria semántica.'
                : 'Ningún contacto coincide con tu búsqueda.'}
            </p>
            <p className="text-xs text-[#6B7280]">
              Cada vez que el asistente responda en PV, extraerá hechos duraderos y el tono específico de esa persona automáticamente en Cloud SQL.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#1F2937] border border-[#1F2937] rounded-lg bg-[#0B111A]">
            {filteredMemories.map((mem) => (
              <div key={mem.chatId} className="p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-[#F3F4F6]">
                        {mem.contactName}
                      </span>
                      <span className="text-xs text-[#9CA3AF] font-mono tabular-nums">
                        {mem.chatType} · {mem.interactionCount} interacciones ·{' '}
                        {new Date(mem.lastInteractionAt).toLocaleDateString('es-ES')}
                      </span>
                    </div>
                    {(mem.relationshipHint || mem.toneOverride) && (
                      <div className="text-xs text-[#2AABEE]">
                        {[mem.relationshipHint, mem.toneOverride].filter(Boolean).join(' · ')}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleDeleteContactMemory(mem.chatId)}
                    disabled={savingMemoryChat === mem.chatId}
                    className="inline-flex items-center gap-1 text-xs text-[#9CA3AF] hover:text-[#DC2626] transition-colors shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Olvidar
                  </button>
                </div>

                {mem.facts.length > 0 && (
                  <ul className="space-y-1 text-xs text-[#D1D5DB]">
                    {mem.facts.map((fact, fIdx) => (
                      <li key={fIdx} className="flex items-center justify-between gap-3">
                        <span>· {fact}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveMemoryFact(mem, fIdx)}
                          disabled={savingMemoryChat === mem.chatId}
                          className="text-[#6B7280] hover:text-[#DC2626] shrink-0"
                          aria-label="Eliminar hecho"
                        >
                          ×
                        </button>
                      </li>
                    ))}
                  </ul>
                )}

                <div className="flex gap-2 pt-1">
                  <input
                    type="text"
                    value={newFactByChat[mem.chatId] || ''}
                    onChange={(e) =>
                      setNewFactByChat((prev) => ({ ...prev, [mem.chatId]: e.target.value }))
                    }
                    placeholder="Añadir hecho manual para recordar (ej. 'es mi primo, háblale de tú')..."
                    className="flex-1 px-3 py-1.5 rounded-lg bg-[#111827] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                  />
                  <button
                    type="button"
                    onClick={() => handleAddMemoryFact(mem)}
                    disabled={savingMemoryChat === mem.chatId || !(newFactByChat[mem.chatId] || '').trim()}
                    className="px-3 py-1.5 rounded-lg border border-[#1F2937] hover:border-[#2AABEE] text-xs font-medium text-[#F3F4F6] disabled:opacity-40 whitespace-nowrap shrink-0"
                  >
                    Añadir hecho
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
