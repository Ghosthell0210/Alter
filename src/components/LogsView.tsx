import { useMemo, useState } from 'react';
import { Search, Trash2 } from 'lucide-react';
import { authFetch } from '../lib/firebase';
import type { AppSnapshot } from '../types';
import { ActivityChart } from './ActivityChart';

interface LogsViewProps {
  snapshot: AppSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export function LogsView({ snapshot, onRefresh, onNotify }: LogsViewProps) {
  const [filter, setFilter] = useState<'ALL' | 'PV' | 'Grupo' | 'Simulador'>('ALL');
  const [query, setQuery] = useState('');

  const filteredLogs = useMemo(() => {
    return snapshot.replyLogs.filter((log) => {
      if (filter !== 'ALL' && log.chatType !== filter) return false;
      if (query.trim()) {
        const q = query.toLowerCase();
        return (
          log.chatTitle.toLowerCase().includes(q) ||
          log.senderName.toLowerCase().includes(q) ||
          log.incomingText.toLowerCase().includes(q) ||
          log.generatedReply.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [snapshot.replyLogs, filter, query]);

  async function handleClear() {
    await authFetch('/api/logs', { method: 'DELETE' });
    await onRefresh();
    onNotify('Historial de respuestas limpiado.', 'success');
  }

  return (
    <div className="space-y-6">
      <ActivityChart logs={snapshot.replyLogs} />

      <section className="bg-[#111827] border border-[#1F2937] rounded-xl overflow-hidden">
      {/* Toolbar */}
      <div className="p-5 border-b border-[#1F2937] flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B111A] border border-[#1F2937]">
          {(['ALL', 'PV', 'Grupo', 'Simulador'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                filter === tab
                  ? 'bg-[#1F2937] text-[#F3F4F6]'
                  : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
              }`}
            >
              {tab === 'ALL' ? 'Todos' : tab === 'Grupo' ? 'Grupo (histórico)' : tab}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 flex-1 max-w-md justify-end">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar por chat o texto..."
              className="w-full pl-9 pr-3.5 py-2 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#2AABEE]"
            />
          </div>

          {snapshot.replyLogs.length > 0 && (
            <button
              type="button"
              onClick={handleClear}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1F2937] hover:border-[#DC2626]/50 text-xs text-[#9CA3AF] hover:text-[#FCA5A5] transition-colors whitespace-nowrap shrink-0"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Limpiar
            </button>
          )}
        </div>
      </div>

      {/* Table */}
      {filteredLogs.length === 0 ? (
        <div className="p-12 text-center space-y-1">
          <p className="text-sm font-medium text-[#F3F4F6]">Sin respuestas registradas aún</p>
          <p className="text-xs text-[#9CA3AF]">
            Aquí aparecerán todas las conversaciones guardadas en PV (entrantes, respuestas manuales tuyas y respuestas automáticas) o desde el simulador.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-[#1F2937] text-xs text-[#9CA3AF] bg-[#0E1520]">
                <th className="py-3 px-4 font-medium">Hora</th>
                <th className="py-3 px-4 font-medium">Origen</th>
                <th className="py-3 px-4 font-medium">Mensaje entrante</th>
                <th className="py-3 px-4 font-medium">Respuesta generada</th>
                <th className="py-3 px-4 font-medium text-right">Latencia</th>
                <th className="py-3 px-4 font-medium">Estado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1F2937]">
              {filteredLogs.map((log) => (
                <tr key={log.id} className="hover:bg-[#1F2937]/30 transition-colors align-top">
                  <td className="py-3 px-4 font-mono text-xs tabular-nums text-[#9CA3AF] whitespace-nowrap">
                    {new Date(log.timestamp).toLocaleTimeString('es-ES', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </td>
                  <td className="py-3 px-4 whitespace-nowrap">
                    <div className="text-xs font-medium text-[#F3F4F6]">{log.chatTitle}</div>
                    <div className="text-[11px] text-[#9CA3AF]">
                      {log.chatType} · {log.senderName}
                    </div>
                  </td>
                  <td className="py-3 px-4 text-xs text-[#D1D5DB] max-w-xs">
                    {log.mediaKind && (
                      <div className="text-[11px] font-mono text-[#2AABEE] mb-0.5">
                        {log.mediaKind === 'voice' ? '[Nota de voz]' : '[Foto]'}
                      </div>
                    )}
                    {log.incomingText}
                  </td>
                  <td className="py-3 px-4 text-xs text-[#F3F4F6] max-w-sm whitespace-pre-wrap">
                    {log.generatedReply || log.errorMessage || (
                      <span className="text-[#6B7280] italic">
                        (Guardado en historial — sin respuesta automática)
                      </span>
                    )}
                    {log.bubblesCount && log.bubblesCount > 1 && (
                      <div className="text-[11px] font-mono tabular-nums text-[#9CA3AF] mt-1">
                        {log.bubblesCount} mensajes cortos seguidos
                      </div>
                    )}
                  </td>
                  <td className="py-3 px-4 font-mono text-xs tabular-nums text-[#9CA3AF] text-right whitespace-nowrap">
                    {log.latencyMs} ms
                  </td>
                  <td className="py-3 px-4 text-xs whitespace-nowrap">
                    {log.status === 'sent' ? (
                      <span className="text-[#16A34A] font-medium">Enviado</span>
                    ) : log.status === 'simulated' ? (
                      <span className="text-[#2AABEE] font-medium">Simulado</span>
                    ) : (
                      <span className="text-[#DC2626] font-medium">Error</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </section>
    </div>
  );
}
