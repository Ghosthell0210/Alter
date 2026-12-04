import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { ReplyLogEntry } from '../types';

interface ActivityChartProps {
  logs: ReplyLogEntry[];
}

export function ActivityChart({ logs }: ActivityChartProps) {
  const [metric, setMetric] = useState<'all' | 'sent' | 'simulated'>('all');

  const chartData = useMemo(() => {
    const now = Date.now();
    const oneDayAgo = now - 24 * 3600 * 1000;

    // Build 24 hourly buckets starting from 24 hours ago
    const buckets: Array<{ timeLabel: string; hourTimestamp: number; count: number; sent: number; simulated: number }> = [];
    
    for (let i = 23; i >= 0; i--) {
      const d = new Date(now - i * 3600 * 1000);
      d.setMinutes(0, 0, 0);
      const hourTimestamp = d.getTime();
      const timeLabel = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
      buckets.push({ timeLabel, hourTimestamp, count: 0, sent: 0, simulated: 0 });
    }

    for (const log of logs) {
      const logTime = new Date(log.timestamp).getTime();
      if (logTime < oneDayAgo || logTime > now) continue;

      // Find matching hour bucket
      const bucket = buckets.find((b, idx) => {
        const nextTime = idx < buckets.length - 1 ? buckets[idx + 1].hourTimestamp : now + 3600000;
        return logTime >= b.hourTimestamp && logTime < nextTime;
      });

      if (bucket) {
        if (log.status === 'sent') bucket.sent++;
        if (log.status === 'simulated') bucket.simulated++;
        bucket.count++;
      }
    }

    return buckets.map((b) => ({
      time: b.timeLabel,
      Mensajes: metric === 'sent' ? b.sent : metric === 'simulated' ? b.simulated : b.count,
    }));
  }, [logs, metric]);

  const total24h = useMemo(() => {
    return chartData.reduce((acc, curr) => acc + curr.Mensajes, 0);
  }, [chartData]);

  return (
    <div className="bg-[#111827] border border-[#1F2937] rounded-xl p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h3 className="text-base font-semibold text-[#F3F4F6]">
            Actividad de Mensajes (Últimas 24 Horas)
          </h3>
          <p className="text-xs text-[#9CA3AF]">
            Total procesados en 24h: <span className="font-mono tabular-nums text-[#2AABEE] font-medium">{total24h}</span> mensajes
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0B111A] border border-[#1F2937] text-xs">
          {(['all', 'sent', 'simulated'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMetric(m)}
              className={`px-3 py-1 rounded-md font-medium transition-colors ${
                metric === m ? 'bg-[#1F2937] text-[#F3F4F6]' : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
              }`}
            >
              {m === 'all' ? 'Todos' : m === 'sent' ? 'Enviados' : 'Simulados'}
            </button>
          ))}
        </div>
      </div>

      <div className="h-64 w-full pt-2">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={chartData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#1F2937" vertical={false} />
            <XAxis
              dataKey="time"
              stroke="#6B7280"
              fontSize={11}
              tickLine={false}
              axisLine={{ stroke: '#1F2937' }}
            />
            <YAxis
              stroke="#6B7280"
              fontSize={11}
              tickLine={false}
              axisLine={{ stroke: '#1F2937' }}
              allowDecimals={false}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: '#0E1520',
                borderColor: '#1F2937',
                borderRadius: '0.5rem',
                color: '#F3F4F6',
                fontSize: '12px',
              }}
              cursor={{ fill: 'rgba(42, 171, 238, 0.08)' }}
            />
            <Bar dataKey="Mensajes" fill="#2AABEE" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
