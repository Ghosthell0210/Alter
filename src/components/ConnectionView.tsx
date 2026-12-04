import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Briefcase,
  CheckCircle2,
  Moon,
  Power,
  RefreshCw,
  Sun,
  Webhook,
} from 'lucide-react';
import { authFetch } from '../lib/firebase';
import type { AppSnapshot, BotMode } from '../types';

interface ConnectionViewProps {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export function ConnectionView({ snapshot, onRefresh, onNotify }: ConnectionViewProps) {
  const { credentialsStatus, runtime, settings } = snapshot;

  const [botToken, setBotToken] = useState('');
  const [ownerId, setOwnerId] = useState(credentialsStatus.ownerTelegramId);
  const [savingCreds, setSavingCreds] = useState(false);

  const [botMode, setBotMode] = useState<BotMode>(settings.botMode);
  const [webhookBaseUrl, setWebhookBaseUrl] = useState(settings.webhookBaseUrl || '');
  const [savingWebhook, setSavingWebhook] = useState(false);

  useEffect(() => {
    setOwnerId(credentialsStatus.ownerTelegramId || '');
  }, [credentialsStatus.ownerTelegramId]);

  useEffect(() => {
    setBotMode(settings.botMode);
    setWebhookBaseUrl(settings.webhookBaseUrl || '');
  }, [settings.botMode, settings.webhookBaseUrl]);

  async function handleSaveCredentials(e: React.FormEvent) {
    e.preventDefault();
    setSavingCreds(true);
    try {
      const res = await authFetch('/api/credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botToken: botToken.trim() || undefined,
          ownerTelegramId: ownerId.trim(),
        }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error || 'No se pudieron guardar las credenciales');
      setBotToken('');
      await onRefresh();
      onNotify('Credenciales guardadas y Bot de Control actualizado.', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSavingCreds(false);
    }
  }

  async function handleRestartBot() {
    setSavingCreds(true);
    try {
      const res = await authFetch('/api/bot/restart', { method: 'POST' });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error || 'Error al iniciar el bot');
      await onRefresh();
      onNotify('Bot de Control iniciado en Telegram.', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSavingCreds(false);
    }
  }

  async function handleStopBot() {
    setSavingCreds(true);
    try {
      await authFetch('/api/bot/stop', { method: 'POST' });
      await onRefresh();
      onNotify('Bot de Control detenido.', 'success');
    } finally {
      setSavingCreds(false);
    }
  }

  async function handleSaveWebhookSettings(e: React.FormEvent) {
    e.preventDefault();
    setSavingWebhook(true);
    try {
      const res = await authFetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botMode,
          webhookBaseUrl: webhookBaseUrl.trim(),
        }),
      });
      const data = (await res.json()) as {
        ok: boolean;
        error?: string;
        snapshot?: AppSnapshot;
      };
      if (!data.ok) throw new Error(data.error || 'No se pudo aplicar el modo Webhook');
      await onRefresh();
      if (botMode === 'webhook' && !data.snapshot?.runtime.webhookActive) {
        onNotify(
          data.snapshot?.runtime.controlBotError ||
            'Modo Webhook guardado (sin Polling). Publica y abre tu URL HTTPS pública para activar el registro en Telegram.',
          'success'
        );
      } else {
        onNotify(
          botMode === 'webhook'
            ? 'Configuración Webhook HTTPS verificada y activa.'
            : 'Modo Polling activado manualmente.',
          'success'
        );
      }
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSavingWebhook(false);
    }
  }

  async function handleWakeNow() {
    setSavingWebhook(true);
    try {
      const res = await authFetch('/api/webhook/wake', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromUi: true }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string };
      if (!data.ok) throw new Error(data.error || 'No se pudo despertar');
      await onRefresh();
      onNotify('Asistente despierto y operativo.', 'success');
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSavingWebhook(false);
    }
  }

  async function handleSleepNow() {
    setSavingWebhook(true);
    try {
      await authFetch('/api/webhook/sleep', { method: 'POST' });
      await onRefresh();
      onNotify('Asistente puesto en modo reposo.', 'success');
    } finally {
      setSavingWebhook(false);
    }
  }

  return (
    <div className="space-y-8">
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
        {/* Left: Control Bot */}
        <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-6">
          <div className="flex items-start justify-between gap-4 border-b border-[#1F2937] pb-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Bot className="w-5 h-5 text-[#2AABEE]" />
                <h2 className="text-lg font-semibold text-[#F3F4F6]">
                  1. Bot de Control en Telegram
                </h2>
              </div>
              <p className="text-sm text-[#9CA3AF]">
                Bot oficial creado en @BotFather. Desde aquí controlas encendido, personalidad, entrenamiento y respuestas automáticas sin abrir la web.
              </p>
            </div>
            <div className="text-right shrink-0">
              {runtime.controlBotStatus === 'running' ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#16A34A]">
                  <CheckCircle2 className="w-4 h-4" />
                  En línea {runtime.controlBotUsername ? `@${runtime.controlBotUsername}` : ''}
                </span>
              ) : runtime.controlBotStatus === 'error' ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#DC2626]">
                  <AlertCircle className="w-4 h-4" />
                  Error
                </span>
              ) : (
                <span className="text-xs font-medium text-[#D97706]">Detenido</span>
              )}
            </div>
          </div>

          {runtime.controlBotError && (
            <div className="p-3 rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/10 text-xs text-[#FCA5A5]">
              {runtime.controlBotError}
            </div>
          )}

          <form onSubmit={handleSaveCredentials} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#9CA3AF] mb-1.5">
                Token del Bot (@BotFather)
              </label>
              <input
                type="password"
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                placeholder={
                  credentialsStatus.hasBotToken
                    ? `Guardado (${credentialsStatus.botTokenMasked}) — escribe para cambiar`
                    : '123456789:ABCdefGHIjklMNO...'
                }
                className="w-full px-3.5 py-2.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#9CA3AF] mb-1.5">
                Tu ID Numérico de Telegram (Dueño único)
              </label>
              <input
                type="text"
                value={ownerId}
                onChange={(e) => setOwnerId(e.target.value)}
                placeholder="Ej. 1048291032 (o déjalo vacío y envía /reclamar al bot)"
                className="w-full px-3.5 py-2.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono tabular-nums text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
              />
              <p className="mt-1.5 text-xs text-[#6B7280]">
                Solo este ID podrá abrir /panel y se usará para detectar cuando respondes tú manualmente en un PV y guardar tu estilo sin bucles. Si está vacío, envía /reclamar al bot.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-2">
              <button
                type="submit"
                disabled={savingCreds}
                className="px-4 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] font-semibold text-sm transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                {savingCreds ? 'Guardando...' : 'Guardar y Conectar Bot'}
              </button>

              {credentialsStatus.hasBotToken && (
                <>
                  <button
                    type="button"
                    onClick={handleRestartBot}
                    disabled={savingCreds}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#1F2937] hover:bg-[#1F2937]/60 text-sm text-[#F3F4F6] transition-colors whitespace-nowrap shrink-0"
                  >
                    <RefreshCw className="w-4 h-4" />
                    Reiniciar Bot
                  </button>
                  {runtime.controlBotStatus === 'running' && (
                    <button
                      type="button"
                      onClick={handleStopBot}
                      disabled={savingCreds}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#1F2937] hover:border-[#DC2626]/50 text-sm text-[#FCA5A5] transition-colors whitespace-nowrap shrink-0"
                    >
                      <Power className="w-4 h-4" />
                      Detener
                    </button>
                  )}
                </>
              )}
            </div>
          </form>
        </section>

        {/* Right: Official Telegram Chat Automation (PV) */}
        <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-6">
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2937] pb-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Briefcase className="w-5 h-5 text-[#2AABEE]" />
                <h2 className="text-lg font-semibold text-[#F3F4F6]">
                  2. Automatización de chats (Oficial PV)
                </h2>
              </div>
              <p className="text-sm text-[#9CA3AF]">
                Conecta tu cuenta personal usando la función oficial <strong className="text-[#F3F4F6]">Automatización de chats</strong> (Bot API 10.0, sin riesgo de baneo ni Premium). Cada mensaje PV tuyo y de tus contactos se guarda en Cloud SQL en tiempo real.
              </p>
            </div>
            <div className="text-right shrink-0">
              {runtime.businessConnection?.isEnabled ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#16A34A]">
                  <CheckCircle2 className="w-4 h-4" />
                  Vinculada
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#D97706]">
                  <AlertCircle className="w-4 h-4" />
                  En espera de vinculación
                </span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-[#0B111A] border border-[#1F2937] space-y-1">
              <div className="text-xs font-medium text-[#9CA3AF]">Estado de Conexión</div>
              <div className="text-sm font-semibold text-[#F3F4F6]">
                {runtime.businessConnection?.isEnabled
                  ? `Activa (${runtime.businessConnection.businessName || 'Tu cuenta'})`
                  : 'No conectada aún'}
              </div>
              <div className="text-xs font-mono text-[#6B7280] truncate">
                ID: {runtime.businessConnection?.connectionId || 'Ninguna'}
              </div>
            </div>

            <div className="p-4 rounded-xl bg-[#0B111A] border border-[#1F2937] space-y-1">
              <div className="text-xs font-medium text-[#9CA3AF]">Permiso para responder</div>
              <div className="text-sm font-semibold">
                {runtime.businessConnection?.canReply ? (
                  <span className="text-[#4ADE80]">Concedido (can_reply)</span>
                ) : (
                  <span className="text-[#F87171]">Sin permiso (actívalo en Telegram)</span>
                )}
              </div>
              <div className="text-xs text-[#6B7280]">
                {runtime.businessConnection?.userChatId
                  ? `Owner ID: ${runtime.businessConnection.userChatId}`
                  : 'Llega automático vía business_connection'}
              </div>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[#0B111A] border border-[#1F2937] space-y-1.5 text-xs">
            <div className="font-semibold text-[#F3F4F6]">
              Aprendizaje continuo activo y cero bucles
            </div>
            <p className="text-[#9CA3AF] leading-relaxed">
              Cada <span className="font-mono text-[#D1D5DB]">business_message</span> entrante se guarda al instante en Cloud SQL. Si tú respondes manualmente en un PV, tu mensaje se registra en tu estilo, detiene cualquier respuesta automática en curso y silencia al bot el tiempo configurado.
            </p>
          </div>
        </section>
      </div>

      {/* 3-Step Official Setup Guide */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
            Guía rápida de activación (sin Telegram Premium)
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div className="p-3.5 rounded-lg bg-[#0B111A] border border-[#1F2937] space-y-2">
              <div className="flex items-center gap-2 font-semibold text-[#F3F4F6]">
                <span className="w-5 h-5 rounded-full bg-[#2AABEE]/20 text-[#2AABEE] flex items-center justify-center text-xs">1</span>
                Habilitar en @BotFather
              </div>
              <p className="text-[#9CA3AF] leading-relaxed">
                Abre <span className="text-[#2AABEE]">@BotFather</span> en Telegram, envía <span className="font-mono text-[#F3F4F6]">/setbusinessmode</span>, elige tu bot ({runtime.controlBotUsername ? `@${runtime.controlBotUsername}` : 'tu bot'}) y pulsa <strong className="text-[#F3F4F6]">"Turn Business Mode ON"</strong>.
              </p>
            </div>

            <div className="p-3.5 rounded-lg bg-[#0B111A] border border-[#1F2937] space-y-2">
              <div className="flex items-center gap-2 font-semibold text-[#F3F4F6]">
                <span className="w-5 h-5 rounded-full bg-[#2AABEE]/20 text-[#2AABEE] flex items-center justify-center text-xs">2</span>
                Vincular en tu Telegram
              </div>
              <p className="text-[#9CA3AF] leading-relaxed">
                En tu app de Telegram ve a <strong className="text-[#F3F4F6]">Ajustes &gt; Cuenta &gt; Automatización de chats</strong> (o <span className="text-[#D1D5DB]">Telegram Business &gt; Chatbots</span> si tienes Business). No requiere Premium.
              </p>
            </div>

            <div className="p-3.5 rounded-lg bg-[#0B111A] border border-[#1F2937] space-y-2">
              <div className="flex items-center gap-2 font-semibold text-[#F3F4F6]">
                <span className="w-5 h-5 rounded-full bg-[#2AABEE]/20 text-[#2AABEE] flex items-center justify-center text-xs">3</span>
                Añadir bot y guardar Webhook
              </div>
              <p className="text-[#9CA3AF] leading-relaxed">
                Añade <span className="font-mono text-[#2AABEE]">@{runtime.controlBotUsername || 'tu_bot'}</span>, activa el permiso para responder mensajes y guarda abajo la URL pública <span className="font-mono text-[#D1D5DB]">ais-pre-...run.app</span> en Webhook HTTPS.
              </p>
            </div>
          </div>
      </section>

      {/* Webhook & Sleep/Wake Mode */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#1F2937] pb-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Webhook className="w-5 h-5 text-[#2AABEE]" />
              <h3 className="text-lg font-semibold text-[#F3F4F6]">
                3. Webhook Serverless (Cloud Run 512 MiB) y Dormir / Despertar
              </h3>
            </div>
            <p className="text-sm text-[#9CA3AF]">
              Usa Webhook HTTPS en Cloud Run para recibir eventos <span className="font-mono text-[#D1D5DB]">business_connection</span>, <span className="font-mono text-[#D1D5DB]">business_message</span> y <span className="font-mono text-[#D1D5DB]">edited_business_message</span> con consumo mínimo de RAM en reposo.
            </p>
          </div>
          <div className="flex items-center gap-3 text-xs font-medium shrink-0">
            <span className={runtime.webhookActive ? 'text-[#16A34A]' : 'text-[#D97706]'}>
              Bot: {runtime.webhookActive ? 'Webhook activo' : settings.botMode === 'webhook' ? 'Webhook (en espera)' : 'Polling'}
            </span>
            <span className="text-[#4B5563]">·</span>
            <span
              className={
                runtime.sleepState === 'awake' ? 'text-[#16A34A]' : 'text-[#D97706]'
              }
            >
              {runtime.sleepState === 'awake'
                ? 'Despierto'
                : runtime.sleepState === 'outside_schedule'
                  ? 'Fuera de horario'
                  : 'Durmiendo'}
            </span>
          </div>
        </div>

        <form onSubmit={handleSaveWebhookSettings} className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="space-y-4">
            <div className="space-y-2">
              <label className="block text-xs font-medium text-[#9CA3AF]">
                Modo de recepción del Bot de Control
              </label>
              <div className="grid grid-cols-2 gap-2 p-1 rounded-lg bg-[#0B111A] border border-[#1F2937]">
                <button
                  type="button"
                  onClick={() => setBotMode('webhook')}
                  className={`px-3 py-2 rounded-md text-xs font-medium transition-colors ${
                    botMode === 'webhook'
                      ? 'bg-[#1F2937] text-[#F3F4F6]'
                      : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
                  }`}
                >
                  Webhook HTTPS (Cloud Run)
                </button>
                <button
                  type="button"
                  onClick={() => setBotMode('polling')}
                  className={`px-3 py-2 rounded-md text-xs font-medium transition-colors ${
                    botMode === 'polling'
                      ? 'bg-[#1F2937] text-[#F3F4F6]'
                      : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
                  }`}
                >
                  Polling (Solo servidor 24/7)
                </button>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-medium text-[#9CA3AF]">
                  URL Pública HTTPS del servidor
                </label>
                <button
                  type="button"
                  onClick={() =>
                    setWebhookBaseUrl(
                      window.location.origin.replace('https://ais-dev-', 'https://ais-pre-')
                    )
                  }
                  className="text-xs text-[#2AABEE] hover:underline"
                >
                  Usar URL pública (.run.app)
                </button>
              </div>
              <input
                type="url"
                value={webhookBaseUrl}
                onChange={(e) => setWebhookBaseUrl(e.target.value)}
                placeholder="https://ais-pre-...run.app"
                className="w-full px-3.5 py-2.5 rounded-lg bg-[#0B111A] border border-[#1F2937] text-sm font-mono text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
              />
              <p className="mt-1.5 text-xs text-[#6B7280]">
                El modo Webhook permanece fijo (nunca cambia solo a Polling). En Cloud Run usa la URL pública <span className="font-mono">ais-pre-...run.app</span> tras publicar.
              </p>
            </div>

            <button
              type="submit"
              disabled={savingWebhook}
              className="px-4 py-2 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] font-semibold text-sm transition-colors disabled:opacity-50"
            >
              {savingWebhook ? 'Aplicando...' : 'Guardar Modo Webhook'}
            </button>
          </div>

          <div className="space-y-4 lg:border-l lg:border-[#1F2937] lg:pl-6">
            <div className="space-y-2 text-xs">
              <div className="font-medium text-[#9CA3AF]">Endpoints activos</div>
              <div className="space-y-2 font-mono text-[#D1D5DB]">
                <div className="p-2.5 rounded-lg bg-[#0B111A] border border-[#1F2937] break-all">
                  <span className="text-[#6B7280]">Telegram Bot: </span>
                  {(webhookBaseUrl || window.location.origin).replace(/\/+$/, '')}/api/telegram/webhook
                </div>
                <div className="p-2.5 rounded-lg bg-[#0B111A] border border-[#1F2937] break-all">
                  <span className="text-[#6B7280]">Wake HTTP POST: </span>
                  {(webhookBaseUrl || window.location.origin).replace(/\/+$/, '')}/api/webhook/wake?secret={settings.wakeSecret}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={handleWakeNow}
                disabled={savingWebhook}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#16A34A]/40 bg-[#16A34A]/15 text-xs font-semibold text-[#86EFAC] hover:bg-[#16A34A]/25 transition-colors whitespace-nowrap"
              >
                <Sun className="w-4 h-4" />
                Despertar ahora
              </button>
              <button
                type="button"
                onClick={handleSleepNow}
                disabled={savingWebhook}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#1F2937] hover:border-[#D97706]/50 text-xs font-semibold text-[#D1D5DB] transition-colors whitespace-nowrap"
              >
                <Moon className="w-4 h-4 text-[#D97706]" />
                Dormir ahora
              </button>
            </div>
          </div>
        </form>
      </section>

      {/* Command Cheat Sheet for Telegram */}
      <section className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-4">
        <div className="space-y-1">
          <h3 className="text-base font-semibold text-[#F3F4F6]">
            Comandos disponibles directamente dentro de tu Bot de Telegram
          </h3>
          <p className="text-sm text-[#9CA3AF]">
            Una vez conectado el bot y vinculada la Automatización de chats, no necesitas mantener esta ventana abierta para operar tu clon PV.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-x-8 gap-y-3 pt-2 border-t border-[#1F2937] text-sm">
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/panel · /estado</span>
            <span className="text-[#9CA3AF] text-right">Panel y estado de sueño</span>
          </div>
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/conexion</span>
            <span className="text-[#9CA3AF] text-right">Webhook y Automatización PV</span>
          </div>
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/on · /off</span>
            <span className="text-[#9CA3AF] text-right">Enciende o pausa respuestas IA</span>
          </div>
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/despertar · /dormir</span>
            <span className="text-[#9CA3AF] text-right">Control manual de hibernación</span>
          </div>
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/personalidad · /entrenar_chat</span>
            <span className="text-[#9CA3AF] text-right">Test y entrenador conversacional</span>
          </div>
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/silencio &lt;seg&gt;</span>
            <span className="text-[#9CA3AF] text-right">Pausa si tú respondes manual</span>
          </div>
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/backup</span>
            <span className="text-[#9CA3AF] text-right">Descarga respaldo portable .json</span>
          </div>
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/regla · /muletilla</span>
            <span className="text-[#9CA3AF] text-right">Añade reglas y expresiones</span>
          </div>
          <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-[#1F2937]/60">
            <span className="font-mono text-[#2AABEE]">/probar &lt;texto&gt;</span>
            <span className="text-[#9CA3AF] text-right">Simula respuesta en tu estilo</span>
          </div>
        </div>
      </section>
    </div>
  );
}
