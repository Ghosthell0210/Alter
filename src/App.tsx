import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BrainCircuit,
  Link2,
  LogIn,
  LogOut,
  Menu,
  MessageSquareCode,
  Power,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { ConnectionView } from './components/ConnectionView';
import {
  auth,
  authFetch,
  getActiveIdToken,
  onAuthStateChanged,
  setMemoryIdToken,
  signInWithGoogle,
  signOutUser,
  type User,
} from './lib/firebase';
import type { AppSnapshot } from './types';

const TrainingView = lazy(() =>
  import('./components/TrainingView').then((m) => ({ default: m.TrainingView }))
);
const RulesAndGroupView = lazy(() =>
  import('./components/RulesAndGroupView').then((m) => ({ default: m.RulesAndGroupView }))
);
const SimulatorView = lazy(() =>
  import('./components/SimulatorView').then((m) => ({ default: m.SimulatorView }))
);
const LogsView = lazy(() =>
  import('./components/LogsView').then((m) => ({ default: m.LogsView }))
);

type TabKey = 'connection' | 'training' | 'rules' | 'simulator' | 'logs';

const NAV_ITEMS: Array<{ key: TabKey; label: string; icon: typeof Link2 }> = [
  { key: 'connection', label: 'Conexión y Webhook', icon: Link2 },
  { key: 'training', label: 'Entrenamiento', icon: BrainCircuit },
  { key: 'rules', label: 'Reglas y Alcance PV', icon: SlidersHorizontal },
  { key: 'simulator', label: 'Simulador', icon: MessageSquareCode },
  { key: 'logs', label: 'Registro', icon: Activity },
];

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<TabKey>('connection');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [togglingUserbot, setTogglingUserbot] = useState(false);
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);

  const notify = useCallback((msg: string, type: 'success' | 'error' = 'success') => {
    setToast({ msg, type });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      if (!user) {
        setMemoryIdToken(null);
        setAuthUser(null);
        setSnapshot(null);
        setLoadError(null);
        setAuthReady(true);
        return;
      }

      try {
        const token = await user.getIdToken();
        setMemoryIdToken(token);
        setAuthUser(user);
        setAuthError(null);
      } catch (err: unknown) {
        setAuthError(err instanceof Error ? err.message : 'Error validando sesión');
      } finally {
        setAuthReady(true);
      }
    });
    return () => unsub();
  }, []);

  const fetchSnapshot = useCallback(async () => {
    if (!auth.currentUser) return;
    try {
      const res = await authFetch('/api/state');
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const data = (await res.json()) as AppSnapshot;
      setSnapshot(data);
      setLoadError(null);
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : 'Error conectando con el servidor');
    }
  }, []);

  useEffect(() => {
    if (!authUser) return;

    let cancelled = false;
    let es: EventSource | null = null;

    void (async () => {
      await fetchSnapshot();
      const token = await getActiveIdToken();
      if (cancelled || !token) return;

      es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
      es.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as AppSnapshot;
          setSnapshot(data);
          setLoadError(null);
        } catch {
          // ignore malformed ping
        }
      };
    })();

    return () => {
      cancelled = true;
      es?.close();
    };
  }, [authUser, fetchSnapshot]);

  async function handleGoogleSignIn() {
    setAuthBusy(true);
    setAuthError(null);
    try {
      await signInWithGoogle();
    } catch (err: unknown) {
      setAuthError(
        err instanceof Error ? err.message : 'No se pudo iniciar sesión con Google.'
      );
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleSignOut() {
    setAuthBusy(true);
    try {
      await signOutUser();
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleToggleUserbot() {
    if (!snapshot) return;
    setTogglingUserbot(true);
    try {
      const next = !snapshot.settings.userbotEnabled;
      const res = await authFetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userbotEnabled: next }),
      });
      if (!res.ok) throw new Error('No se pudo cambiar el estado del asistente');
      await fetchSnapshot();
      notify(next ? 'Asistente PV encendido.' : 'Asistente PV pausado.', 'success');
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setTogglingUserbot(false);
    }
  }

  const activeNav = NAV_ITEMS.find((item) => item.key === activeTab)!;

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#0B111A] text-[#F3F4F6] flex items-center justify-center p-6">
        <div className="w-full max-w-sm rounded-xl bg-[#111827] border border-[#1F2937] p-6 space-y-3 text-center">
          <div className="font-display text-xl font-bold tracking-tight text-[#F3F4F6]">
            AlterEgo
          </div>
          <p className="text-xs text-[#9CA3AF]">Verificando sesión...</p>
        </div>
      </div>
    );
  }

  if (!authUser) {
    return (
      <div className="min-h-screen bg-[#0B111A] text-[#F3F4F6] flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl bg-[#111827] border border-[#1F2937] p-8 space-y-6">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 text-xs font-medium text-[#2AABEE]">
              <ShieldCheck className="w-4 h-4" />
              Acceso privado al panel
            </div>
            <h1 className="font-display text-2xl font-bold tracking-tight text-[#F3F4F6]">
              AlterEgo
            </h1>
            <p className="text-sm text-[#9CA3AF] leading-relaxed">
              Inicia sesión con tu cuenta de Google para gestionar el Bot de Telegram, Automatización de chats oficial (PV), entrenamiento de estilo y base en Cloud SQL.
            </p>
          </div>

          {authError && (
            <div className="p-3 rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/10 text-xs text-[#FCA5A5]">
              {authError}
            </div>
          )}

          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={authBusy}
            className="w-full inline-flex items-center justify-center gap-2.5 px-4 py-3 rounded-lg bg-[#2AABEE] hover:bg-[#229ED9] text-[#0B111A] font-semibold text-sm transition-colors disabled:opacity-50"
          >
            <LogIn className="w-4 h-4" />
            {authBusy ? 'Conectando...' : 'Continuar con Google'}
          </button>

          <p className="text-xs text-[#6B7280] leading-relaxed">
            Tu Bot de Control y la Automatización de chats en Telegram operan vía Webhook en Cloud Run aunque esta ventana permanezca cerrada.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#0B111A] text-[#F3F4F6] flex">
      {/* Mobile Sidebar Backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 bg-black/60 z-40 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar (256px) */}
      <aside
        className={`fixed lg:static inset-y-0 left-0 z-50 w-64 bg-[#0E1520] border-r border-[#1F2937] flex flex-col justify-between transition-transform duration-200 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div>
          <div className="h-16 px-6 flex items-center justify-between border-b border-[#1F2937]">
            <span className="font-display text-lg font-bold tracking-tight text-[#F3F4F6] whitespace-nowrap">
              AlterEgo
            </span>
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              className="lg:hidden text-[#9CA3AF] hover:text-[#F3F4F6]"
              aria-label="Cerrar menú"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <nav className="p-3 space-y-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => {
                    setActiveTab(item.key);
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                    isActive
                      ? 'bg-[#2AABEE]/15 text-[#2AABEE]'
                      : 'text-[#9CA3AF] hover:text-[#F3F4F6] hover:bg-[#1F2937]/50'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Clean Unboxed Status Footer */}
        <div className="p-5 border-t border-[#1F2937] space-y-2.5 text-xs">
          <div className="flex items-center justify-between text-[#9CA3AF]">
            <span>Bot de Control</span>
            <span
              className={
                snapshot?.runtime.controlBotStatus === 'running'
                  ? 'text-[#16A34A] font-medium'
                  : 'text-[#D97706] font-medium'
              }
            >
              {snapshot?.runtime.controlBotStatus === 'running'
                ? snapshot?.runtime.webhookActive
                  ? 'Webhook'
                  : 'Polling'
                : 'Detenido'}
            </span>
          </div>
          <div className="flex items-center justify-between text-[#9CA3AF]">
            <span>Automatización PV</span>
            <span
              className={
                snapshot?.runtime.businessConnection?.isEnabled
                  ? 'text-[#16A34A] font-medium'
                  : 'text-[#D97706] font-medium'
              }
            >
              {snapshot?.runtime.businessConnection?.isEnabled ? 'Vinculada' : 'En espera'}
            </span>
          </div>
          <div className="flex items-center justify-between text-[#9CA3AF]">
            <span>Ciclo / Sueño</span>
            <span
              className={
                snapshot?.runtime.sleepState === 'awake'
                  ? 'text-[#16A34A] font-medium'
                  : 'text-[#D97706] font-medium'
              }
            >
              {snapshot?.runtime.sleepState === 'awake'
                ? 'Despierto'
                : snapshot?.runtime.sleepState === 'outside_schedule'
                  ? 'Fuera de horario'
                  : 'Durmiendo'}
            </span>
          </div>
          <div className="flex items-center justify-between text-[#9CA3AF]">
            <span>Canal</span>
            <span className="font-mono text-[#E5E7EB]">PV Oficial (Bot API)</span>
          </div>

          <div className="pt-2.5 mt-2.5 border-t border-[#1F2937] flex items-center justify-between gap-2">
            <span className="text-[#9CA3AF] truncate" title={authUser.email || ''}>
              {authUser.email || 'Cuenta Google'}
            </span>
            <button
              type="button"
              onClick={handleSignOut}
              disabled={authBusy}
              className="inline-flex items-center gap-1 text-[#9CA3AF] hover:text-[#F3F4F6] shrink-0"
              title="Cerrar sesión"
            >
              <LogOut className="w-3.5 h-3.5" />
              Salir
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb left + 1 Primary Action right */}
        <header className="h-16 px-6 border-b border-[#1F2937] bg-[#0E1520]/80 flex items-center justify-between gap-8 sticky top-0 z-30 backdrop-blur-sm">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-1.5 rounded-lg border border-[#1F2937] text-[#9CA3AF] hover:text-[#F3F4F6]"
              aria-label="Abrir menú"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-sm text-[#9CA3AF] truncate">
              <span>AlterEgo</span>
              <span className="mx-2 text-[#4B5563]">/</span>
              <span className="text-[#F3F4F6] font-medium">{activeNav.label}</span>
            </div>
          </div>

          <div className="shrink-0">
            <button
              type="button"
              disabled={!snapshot || togglingUserbot}
              onClick={handleToggleUserbot}
              className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                snapshot?.settings.userbotEnabled
                  ? 'bg-[#16A34A]/20 text-[#4ADE80] border border-[#16A34A]/40 hover:bg-[#16A34A]/30'
                  : 'bg-[#2AABEE] text-[#0B111A] hover:bg-[#229ED9]'
              }`}
            >
              <Power className="w-3.5 h-3.5" />
              {snapshot?.settings.userbotEnabled ? 'Asistente Activo (Pausar)' : 'Encender Asistente'}
            </button>
          </div>
        </header>

        {/* Toast Notification */}
        {toast && (
          <div className="px-6 pt-4">
            <div
              role="status"
              className={`px-4 py-2.5 rounded-lg border text-sm flex items-center justify-between gap-4 ${
                toast.type === 'error'
                  ? 'bg-[#DC2626]/10 border-[#DC2626]/40 text-[#FCA5A5]'
                  : 'bg-[#16A34A]/10 border-[#16A34A]/40 text-[#86EFAC]'
              }`}
            >
              <span>{toast.msg}</span>
              <button
                type="button"
                onClick={() => setToast(null)}
                className="text-xs opacity-80 hover:opacity-100"
              >
                Cerrar
              </button>
            </div>
          </div>
        )}

        {/* Viewport */}
        <main className="flex-1 p-6 max-w-6xl w-full mx-auto">
          {loadError ? (
            <div className="p-6 rounded-xl bg-[#111827] border border-[#DC2626]/40 text-sm text-[#FCA5A5] space-y-3">
              <p>No se pudo cargar el panel: {loadError}</p>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void fetchSnapshot()}
                  className="px-3.5 py-2 rounded-lg bg-[#1F2937] text-[#F3F4F6] text-xs font-medium"
                >
                  Reintentar
                </button>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="px-3.5 py-2 rounded-lg border border-[#1F2937] text-[#9CA3AF] hover:text-[#F3F4F6] text-xs font-medium"
                >
                  Cambiar cuenta de Google
                </button>
              </div>
            </div>
          ) : !snapshot ? (
            <div className="space-y-4">
              <div className="h-44 rounded-xl bg-[#111827] border border-[#1F2937] animate-pulse" />
              <div className="h-64 rounded-xl bg-[#111827] border border-[#1F2937] animate-pulse" />
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="space-y-4">
                  <div className="h-44 rounded-xl bg-[#111827] border border-[#1F2937] animate-pulse" />
                  <div className="h-64 rounded-xl bg-[#111827] border border-[#1F2937] animate-pulse" />
                </div>
              }
            >
              {activeTab === 'connection' ? (
                <ConnectionView
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onNotify={notify}
                />
              ) : activeTab === 'training' ? (
                <TrainingView
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onNotify={notify}
                />
              ) : activeTab === 'rules' ? (
                <RulesAndGroupView
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onNotify={notify}
                />
              ) : activeTab === 'simulator' ? (
                <SimulatorView
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onNotify={notify}
                />
              ) : (
                <LogsView
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onNotify={notify}
                />
              )}
            </Suspense>
          )}
        </main>
      </div>
    </div>
  );
}
