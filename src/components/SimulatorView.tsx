import { useState } from 'react';
import { Bot, Check, PencilLine, RotateCcw, Send } from 'lucide-react';
import { authFetch } from '../lib/firebase';
import type { AppSnapshot } from '../types';

interface SimulatorViewProps {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

interface SimMessage {
  id: string;
  sender: string;
  text: string;
  isSelf: boolean;
  latencyMs?: number;
  meta?: string;
  replyToIncoming?: string;
  correctedRule?: string;
}

export function SimulatorView({ snapshot, onRefresh, onNotify }: SimulatorViewProps) {
  const { settings, styleProfile, contactMemories, corpusStats } = snapshot;

  const chatType = 'PV' as const;
  const [senderName, setSenderName] = useState('Carlos');
  const [selectedContactId, setSelectedContactId] = useState('');
  const [inputText, setInputText] = useState('');
  const [messages, setMessages] = useState<SimMessage[]>([]);
  const [generating, setGenerating] = useState(false);
  const [correctingMsgId, setCorrectingMsgId] = useState<string | null>(null);
  const [correctionDraft, setCorrectionDraft] = useState('');
  const [savingCorrection, setSavingCorrection] = useState(false);

  async function sendSimulatedMessage(rawText: string) {
    const clean = rawText.trim();
    if (!clean || generating) return;

    const incomingMsg: SimMessage = {
      id: crypto.randomUUID(),
      sender: senderName.trim() || 'Contacto',
      text: clean,
      isSelf: false,
    };

    const nextHistory = [...messages, incomingMsg];
    setMessages(nextHistory);
    setInputText('');
    setGenerating(true);

    try {
      const res = await authFetch('/api/test-reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatType,
          chatTitle: senderName.trim() || 'Contacto',
          senderName: senderName.trim() || 'Contacto',
          incomingText: clean,
          contactChatId: selectedContactId || undefined,
          recentContext: messages.slice(-8).map((m) => ({
            sender: m.sender,
            text: m.text,
            isSelf: m.isSelf,
          })),
        }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        reply?: string;
        bubbles?: string[];
        usedSemanticCount?: number;
        usedCorpusPairsCount?: number;
        antiLoopTriggered?: boolean;
        driftGuardTriggered?: boolean;
        usedPersonalityBase?: boolean;
        contactMemoryUsed?: boolean;
        latencyMs?: number;
        error?: string;
      };
      if (!data.ok || !data.reply) {
        throw new Error(data.error || 'No se pudo generar respuesta');
      }

      const bubbles = data.bubbles && data.bubbles.length > 0 ? data.bubbles : [data.reply];
      const metaParts = [
        `${data.latencyMs ?? 0} ms`,
        `${bubbles.length} burbuja${bubbles.length === 1 ? '' : 's'}`,
      ];
      if (data.usedPersonalityBase) {
        metaParts.push('Base Personalidad');
      }
      if (data.usedCorpusPairsCount) {
        metaParts.push(`${data.usedCorpusPairsCount} pares 57k`);
      }
      if (data.usedSemanticCount) {
        metaParts.push(`${data.usedSemanticCount} semánticos`);
      }
      if (data.antiLoopTriggered) {
        metaParts.push('Anti-Bucle activo');
      }
      if (data.driftGuardTriggered) {
        metaParts.push('Anti-Bot activo');
      }
      if (data.contactMemoryUsed) {
        metaParts.push('memoria contacto');
      }

      setMessages((prev) => [
        ...prev,
        ...bubbles.map((b, idx) => ({
          id: crypto.randomUUID(),
          sender: 'Tú (Clon IA)',
          text: b,
          isSelf: true,
          latencyMs: idx === bubbles.length - 1 ? data.latencyMs : undefined,
          meta: idx === bubbles.length - 1 ? metaParts.join(' · ') : undefined,
          replyToIncoming: clean,
        })),
      ]);
      await onRefresh();
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setGenerating(false);
    }
  }

  async function handleSaveCorrection(msg: SimMessage) {
    const betterReply = correctionDraft.trim();
    if (!betterReply || !msg.replyToIncoming || savingCorrection) return;
    setSavingCorrection(true);
    try {
      const res = await authFetch('/api/personality/correction', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          incomingText: msg.replyToIncoming,
          badReply: msg.text,
          betterReply,
          chatType,
        }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        extractedRule?: string;
        evolved?: boolean;
        error?: string;
      };
      if (!data.ok) throw new Error(data.error || 'No se pudo guardar la corrección');

      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? {
                ...m,
                correctedRule: data.extractedRule || 'Guardado como par prioritario',
              }
            : m
        )
      );
      setCorrectingMsgId(null);
      setCorrectionDraft('');
      await onRefresh();
      onNotify(
        data.evolved
          ? 'Corrección aprendida y Base de Personalidad auto-evolucionada.'
          : 'Corrección aprendida: tu clon evitará ese fallo en adelante.',
        'success'
      );
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSavingCorrection(false);
    }
  }

  async function handleSendTest(e: React.FormEvent) {
    e.preventDefault();
    await sendSimulatedMessage(inputText);
  }

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
      {/* Left: Interactive Telegram Chat Sandbox */}
      <section className="xl:col-span-7 bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden flex flex-col h-[620px]">
        {/* Chat header */}
        <div className="px-5 py-3.5 border-b border-[#1F2937] flex flex-wrap items-center justify-between gap-3 bg-[#0E1520]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-full bg-[#2AABEE]/20 border border-[#2AABEE]/40 flex items-center justify-center text-sm font-semibold text-[#2AABEE]">
              {(senderName || 'C')[0].toUpperCase()}
            </div>
            <div>
              <div className="text-sm font-semibold text-[#F3F4F6]">
                {senderName || 'Contacto'}
              </div>
              <div className="text-xs text-[#9CA3AF]">
                {generating ? 'escribiendo...' : 'PV oficial · Simulador de estilo'}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {contactMemories.length > 0 && (
              <select
                value={selectedContactId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedContactId(id);
                  const found = contactMemories.find((m) => m.chatId === id);
                  if (found) {
                    setSenderName(found.contactName);
                  }
                }}
                className="px-2.5 py-1 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE] max-w-[160px]"
                aria-label="Memoria de contacto"
              >
                <option value="">Sin memoria previa</option>
                {contactMemories.map((m) => (
                  <option key={m.chatId} value={m.chatId}>
                    Memoria: {m.contactName}
                  </option>
                ))}
              </select>
            )}

            <input
              type="text"
              value={senderName}
              onChange={(e) => setSenderName(e.target.value)}
              placeholder="Remitente"
              className="w-28 px-2.5 py-1 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] focus:outline-none focus:border-[#2AABEE]"
            />

            <button
              type="button"
              onClick={() => setMessages([])}
              title="Reiniciar conversación"
              className="p-1.5 rounded-lg border border-[#1F2937] text-[#9CA3AF] hover:text-[#F3F4F6]"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Message stream */}
        <div className="flex-1 overflow-y-auto p-5 space-y-3 bg-[#0B111A]">
          {messages.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-4">
              <div className="space-y-1.5">
                <p className="text-sm font-medium text-[#F3F4F6]">
                  Prueba cómo responde tu clon antes de encenderlo
                </p>
                <p className="text-xs text-[#9CA3AF]">
                  Usa tu Base de Personalidad, reglas y {corpusStats.totalPairs.toLocaleString('es-ES')} pares históricos en Cloud SQL ({styleProfile.sampleCount} muestras).
                </p>
              </div>
              <div className="flex flex-col gap-2 w-full">
                {[
                  {
                    label: 'Probar evasión (dato personal)',
                    text: 'dónde estuviste ayer por la tarde y con quién andabas?',
                  },
                  {
                    label: 'Probar dato desconocido',
                    text: 'bro pásame la fecha exacta y el número de aquello que quedamos',
                  },
                  {
                    label: 'Probar respuesta corta',
                    text: 'ey bro qué haces',
                  },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => void sendSimulatedMessage(preset.text)}
                    className="px-3 py-2 rounded-lg bg-[#111827] border border-[#1F2937] hover:border-[#2AABEE] text-left transition-colors"
                  >
                    <div className="text-[11px] font-medium text-[#2AABEE]">{preset.label}</div>
                    <div className="text-xs text-[#D1D5DB] truncate">"{preset.text}"</div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${msg.isSelf ? 'items-end' : 'items-start'} gap-1.5`}
              >
                <div
                  className={`max-w-[78%] rounded-xl px-3.5 py-2.5 text-sm space-y-1.5 ${
                    msg.isSelf
                      ? 'bg-[#2AABEE]/18 border border-[#2AABEE]/35 text-[#F3F4F6]'
                      : 'bg-[#111827] border border-[#1F2937] text-[#E5E7EB]'
                  }`}
                >
                  <div className="whitespace-pre-wrap leading-relaxed">{msg.text}</div>
                  {(msg.meta || msg.latencyMs !== undefined || (msg.isSelf && msg.replyToIncoming)) && (
                    <div className="flex flex-wrap items-center justify-end gap-3 text-[10px] font-mono tabular-nums text-[#9CA3AF]">
                      {(msg.meta || msg.latencyMs !== undefined) && (
                        <span>{msg.meta || `${msg.latencyMs} ms`}</span>
                      )}
                      {msg.isSelf && msg.replyToIncoming && !msg.correctedRule && (
                        <button
                          type="button"
                          onClick={() => {
                            setCorrectingMsgId(msg.id);
                            setCorrectionDraft('');
                          }}
                          className="inline-flex items-center gap-1 text-[#2AABEE] hover:text-[#7DD3FC] font-sans font-medium"
                        >
                          <PencilLine className="w-3 h-3" />
                          No diría eso (Corregir)
                        </button>
                      )}
                    </div>
                  )}
                  {msg.correctedRule && (
                    <div className="text-[11px] font-mono text-[#4ADE80] border-t border-[#1F2937] pt-1.5">
                      <span className="inline-flex items-center gap-1">
                        <Check className="w-3 h-3" />
                        Corregido · {msg.correctedRule}
                      </span>
                    </div>
                  )}
                </div>

                {msg.isSelf && correctingMsgId === msg.id && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleSaveCorrection(msg);
                    }}
                    className="w-full max-w-[78%] rounded-xl bg-[#111827] border border-[#2AABEE]/50 p-3 space-y-2"
                  >
                    <label className="block text-[11px] font-medium text-[#9CA3AF]">
                      ¿Cómo habrías respondido tú exactamente?
                    </label>
                    <input
                      type="text"
                      value={correctionDraft}
                      onChange={(e) => setCorrectionDraft(e.target.value)}
                      placeholder="Escribe tu respuesta real para enseñarle al clon..."
                      className="w-full px-3 py-1.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
                    />
                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setCorrectingMsgId(null)}
                        className="px-2.5 py-1 rounded-md border border-[#1F2937] text-xs text-[#9CA3AF] hover:text-[#F3F4F6]"
                      >
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        disabled={savingCorrection || !correctionDraft.trim()}
                        className="px-3 py-1 rounded-md bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] text-xs font-semibold disabled:opacity-50"
                      >
                        {savingCorrection ? 'Aprendiendo...' : 'Guardar corrección'}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            ))
          )}
        </div>

        {/* Input bar */}
        <form
          onSubmit={handleSendTest}
          className="p-3.5 border-t border-[#1F2937] bg-[#0E1520] flex items-center gap-2.5"
        >
          <input
            type="text"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            placeholder={`Escribe un mensaje como ${senderName || 'Contacto'}...`}
            className="flex-1 px-3.5 py-2.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
          />
          <button
            type="submit"
            disabled={generating || !inputText.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] font-semibold text-sm transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Send className="w-4 h-4" />
            Simular
          </button>
        </form>
      </section>

      {/* Right: Mirror Preview of the Telegram Control Bot */}
      <section className="xl:col-span-5 bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-2 border-b border-[#1F2937] pb-4">
          <Bot className="w-5 h-5 text-[#2AABEE]" />
          <div>
            <h3 className="text-base font-semibold text-[#F3F4F6]">
              Espejo del Bot de Control (/panel)
            </h3>
            <p className="text-xs text-[#9CA3AF]">
              Así se ve el menú interactivo real dentro de tu chat privado con el bot en Telegram.
            </p>
          </div>
        </div>

        <div className="bg-[#0B111A] border border-[#1F2937] rounded-xl p-4 space-y-3">
          <div className="text-xs font-mono text-[#E5E7EB] whitespace-pre-wrap leading-relaxed">
            {[
              'AlterEgo — Panel Principal (Espejo de la Web)',
              '',
              `Asistente PV: ${settings.userbotEnabled ? 'ACTIVO' : 'PAUSADO'}`,
              `Alcance: Solo PV oficial ${settings.replyInPrivate ? 'ON' : 'OFF'} (Grupos: OFF)`,
              `Base Personalidad: ${
                styleProfile.personalityBase?.completedAt &&
                styleProfile.personalityBase?.coreIdentity
                  ? 'ACTIVA'
                  : 'PENDIENTE'
              } (${styleProfile.personalityBase?.testAnswers.length ?? 0}/${styleProfile.personalityBase?.testQuestions.length ?? 10})`,
              `Aprendizaje continuo: ${styleProfile.personalityBase?.learnedTurnsCount ?? 0} turnos`,
              `Corpus Cloud SQL: ${corpusStats.totalPairs.toLocaleString('es-ES')} pares`,
              `Muestras aprendidas: ${styleProfile.sampleCount} mensajes`,
            ].join('\n')}
          </div>

          <div className="grid grid-cols-2 gap-1.5 pt-2 text-xs text-center text-[#E5E7EB]">
            <div className="py-2 px-2 rounded bg-[#1F2937]/80">
              {settings.userbotEnabled ? 'Pausar Asistente' : 'Encender Asistente'}
            </div>
            <div className="py-2 px-2 rounded bg-[#1F2937]/80">Dormir / Despertar</div>
            <div className="py-2 px-2 rounded bg-[#1F2937]/80">Conexión y Webhook</div>
            <div className="py-2 px-2 rounded bg-[#1F2937]/80">Entrenamiento</div>
            <div className="py-2 px-2 rounded bg-[#1F2937]/80">Personalidad (Test)</div>
            <div className="py-2 px-2 rounded bg-[#1F2937]/80">Alcance PV y Ritmo</div>
            <div className="py-2 px-2 rounded bg-[#1F2937]/80">Reglas y Pares</div>
            <div className="py-2 px-2 rounded bg-[#1F2937]/80">Probar Clon</div>
          </div>
        </div>
      </section>
    </div>
  );
}
