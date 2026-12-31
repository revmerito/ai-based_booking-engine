import React, { useState, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useHotelPath } from '@/core/lib/hotelPath';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useHotelWebSocket } from '@/core/hooks/useHotelWebSocket';
import { XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, BarChart, Bar } from 'recharts';
import { apiClient as api } from '@/core/api/client';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { AlertCircle, Bed, Calendar, DollarSign, Download, MessageCircle, TrendingDown, TrendingUp, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { useMoney } from '@/core/hooks/useMoney';
import { countryName } from '@/core/utils/country';
import { plural, shortDay } from './advice';
import { BarList, Overview, Panel, type OverviewData } from './Overview';

interface AnalyticsData extends OverviewData {
  device_stats: { type: string; count: number }[];
  chart_data: { date: string; visitors: number; revenue?: number; occupancy?: number; cancellations?: number }[];
  channel_mix?: { channel: string; bookings: number; revenue: number }[];
  avg_daily_rate: number;
  rev_par: number;
  geo_stats?: { country: string; code: string; visitors: number; percentage: number; trend?: string }[];
  most_booked_rooms?: { id: string; name: string; count: number }[];
  promo_stats?: { code: string; bookings: number }[];
  commission_saved?: number;
  ai_resolution_rate?: number;
  ai_revenue?: number;
  ai_assisted_bookings?: number;
  popular_questions?: { text: string; value: number }[];
  total_leads?: number;
  revenue_by_room_type?: { name: string; value: number }[];
  booking_window_data?: { window: string; count: number }[];
  occupancy_forecast?: { date: string; occupancy: number; rooms?: number }[];
  pickup_stats?: { today: number; yesterday: number; trend: 'up' | 'down' };
  lost_revenue?: number;
  cancellation_fees_collected?: number;
}

interface AgentUsageInfo {
  label: string;
  today_tokens: number;
  daily_limit: number;
  pct_of_limit_used_today: number | null;
  messages_today: number;
  unique_users_today: number;
  estimated_conversations_today: number;
  daily_history: Record<string, number>;
}

interface AIUsageData {
  data_available: boolean;
  agents: {
    hotelier: AgentUsageInfo;
    guest: AgentUsageInfo;
    whatsapp: AgentUsageInfo;
  };
}

const countryFlag = (code: string): string => {
  if (!/^[a-z]{2}$/i.test(code || '')) return '🌐';
  const flagChars = [...code.toUpperCase()].map(c =>
    String.fromCodePoint(0x1F1E6 + c.charCodeAt(0) - 65)
  );
  return flagChars.join('');
};

/** Time for today's visits, day and time for older ones. */
const visitTime = (iso?: string | null): string => {
  if (!iso) return '--:--';
  const at = new Date(iso);
  const time = at.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === new Date().toDateString()) return time;
  return `${at.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, ${time}`;
};

const DEVICES: Record<string, string> = { mobile: 'Phone', desktop: 'Computer', tablet: 'Tablet' };

const CHANNELS: Record<string, string> = {
  Direct: 'Direct (your website, phone, walk-in)',
  'AI Agent': 'AI assistant',
  OTA: 'Travel sites (Booking.com, Agoda...)',
  'Offline / Agent': 'Travel agents and companies',
};

const TABS = [
  { value: 'overview', label: 'Overview' },
  { value: 'revenue', label: 'Money & rooms' },
  { value: 'traffic', label: 'Website visitors' },
  { value: 'ai', label: 'AI assistant' },
  { value: 'cancellations', label: 'Cancellations' },
];

// ─── Sub-components ───────────────────────────────────────────────────────────

const KPICard: React.FC<{
  label: string;
  value: string;
  sub?: string;
  icon: React.ReactNode;
  accent?: string;
}> = ({ label, value, sub, icon, accent = 'text-foreground' }) => (
  <div className="bg-card border border-border rounded-2xl p-5 flex flex-col gap-3 hover:shadow-md transition-all duration-200">
    <div className="flex items-start justify-between">
      <div className="p-2 bg-muted border border-border rounded-xl text-muted-foreground">
        {icon}
      </div>
    </div>
    <div>
      <p className="text-sm font-semibold text-muted-foreground mb-1">{label}</p>
      <h3 className={`text-2xl font-bold tabular-nums ${accent}`}>{value}</h3>
      {sub && <p className="text-sm text-muted-foreground mt-0.5">{sub}</p>}
    </div>
  </div>
);

const SectionCard: React.FC<{ title: string; subtitle?: string; icon?: React.ReactNode; children: React.ReactNode; className?: string }> = 
  ({ title, subtitle, icon, children, className = '' }) => (
  <div className={`bg-card border border-border rounded-2xl p-6 hover:shadow-md transition-shadow duration-200 ${className}`}>
    <div className="flex items-start justify-between mb-5">
      <div>
        <h2 className="text-base font-bold text-foreground">{title}</h2>
        {subtitle && <p className="text-xs text-muted-foreground font-medium mt-0.5">{subtitle}</p>}
      </div>
      {icon && <div className="text-muted-foreground">{icon}</div>}
    </div>
    {children}
  </div>
);

const EmptyState: React.FC<{ message: string }> = ({ message }) => (
  <div className="flex flex-col items-center justify-center py-12 text-muted-foreground gap-2">
    <AlertCircle className="w-8 h-8 opacity-30" />
    <p className="text-sm font-medium">{message}</p>
  </div>
);

// ─── Main Component ───────────────────────────────────────────────────────────

export const AnalyticsDashboard: React.FC = () => {
  const { currency, money } = useMoney();
  const [days, setDays] = useState(30);

  const { tab } = useParams<{ tab?: string }>();
  const activeTab = TABS.some(t => t.value === tab) ? tab! : 'overview';
  const navigate = useNavigate();
  const { to } = useHotelPath();

  // One request holds every tab, so the cards and all tabs always agree and
  // switching tabs is instant.
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery<AnalyticsData>({
    queryKey: ['analytics', days],
    queryFn: () => api.get<AnalyticsData>(`/analytics/dashboard?days=${days}`),
    staleTime: 1000 * 60,
  });

  // A new, changed or cancelled booking refreshes the numbers at once.
  const queryClient = useQueryClient();
  useHotelWebSocket({
    onEvent: useCallback((event: { type: string }) => {
      if (event.type.startsWith('booking_')) queryClient.invalidateQueries({ queryKey: ['analytics'] });
    }, [queryClient]),
  });

  // AI token usage — loads only when AI tab is active, 5-min stale (changes per conversation)
  const {
    data: aiUsageData,
    isFetching: isAiUsageFetching,
    isError: isAiUsageError,
    refetch: refetchAiUsage,
  } = useQuery<AIUsageData>({
    queryKey: ['agentUsage'],
    queryFn: () => api.get<AIUsageData>('/agent/usage?days=7'),
    enabled: activeTab === 'ai',
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 15,
    // One quick retry, then surface the error — never spin forever (the request
    // already has a 30s client timeout, so 3 default retries left the spinner
    // stuck for minutes when /agent/usage was failing).
    retry: 1,
  });

  // Polls every 30s and pauses while the browser tab is hidden.
  const { data: live } = useQuery({
    queryKey: ['analytics-live'],
    queryFn: async () => {
      const [active, feed] = await Promise.all([
        api.get<{ active_visitors: number }>('/analytics/live/active'),
        api.get<any[]>('/analytics/live/feed'),
      ]);
      return { active: active.active_visitors, feed };
    },
    refetchInterval: 30000,
    staleTime: 0,
  });
  const activeUsers = live?.active ?? 0;
  const handleExport = () => {
    toast.promise(
      api.get<AnalyticsData>(`/analytics/dashboard?days=${days}`).then(fullData => {
        const rows = [
          ['Metric', 'Value'],
          ['Total Visitors', fullData.total_visitors],
          ['Total Bookings', fullData.total_bookings],
          ['Conversion Rate (%)', fullData.conversion_rate],
          ['Total Revenue (' + currency + ')', fullData.revenue_total],
          ['Avg Daily Rate (ADR)', fullData.avg_daily_rate],
          ['RevPAR', fullData.rev_par],
          ['Occupancy Rate (%)', fullData.occupancy_rate],
          ['AI Assisted Revenue', fullData.ai_revenue ?? 0],
          ['Total AI Leads', fullData.total_leads ?? 0],
          ['Commission Saved', fullData.commission_saved ?? 0],
          ['Total Cancellations', fullData.cancellations_count ?? 0],
          ['Cancellation Rate (%)', fullData.cancellation_rate ?? 0],
          ['Lost Revenue (' + currency + ')', fullData.lost_revenue ?? 0],
          ['Cancellation Fees Collected (' + currency + ')', fullData.cancellation_fees_collected ?? 0],
        ];
        const csvContent = 'data:text/csv;charset=utf-8,' + rows.map(e => e.join(',')).join('\n');
        const link = document.createElement('a');
        link.setAttribute('href', encodeURI(csvContent));
        link.setAttribute('download', `analytics_${days}d.csv`);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      }),
      {
        loading: 'Preparing CSV export...',
        success: 'Analytics exported successfully',
        error: 'Failed to export analytics',
      }
    );
  };

  if (isLoading) return (
    <div className="h-screen w-full flex flex-col justify-center items-center gap-4">
      <div className="w-8 h-8 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
      <p className="text-sm font-medium text-muted-foreground">Loading dashboard…</p>
    </div>
  );

  if (!data) return (
    <div className="m-8 p-6 bg-red-50 border border-red-200 rounded-2xl flex items-center gap-4">
      <AlertCircle className="w-6 h-6 text-red-500 shrink-0" />
      <div className="flex-1">
        <p className="font-bold text-red-700">Failed to load analytics</p>
        <p className="text-sm text-red-500 mt-1">{(error as Error | null)?.message || 'Please try again.'}</p>
      </div>
      <button onClick={() => refetch()} disabled={isFetching} className="px-4 py-2 rounded-xl border border-red-200 bg-white text-xs font-bold text-red-700 disabled:opacity-50">
        Try again
      </button>
    </div>
  );

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-[1600px] mx-auto px-4 md:px-8 py-6">

        {/* ── Header ────────────────────────────────────────────────────── */}
        <header className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 mb-6">
          <div>
            <h1 className="text-2xl font-bold text-foreground tracking-tight">Analytics</h1>
            <p className="text-base text-muted-foreground mt-1">
              {data.total_bookings > 0
                ? <>In the last {days} days you got <b className="text-foreground">{plural(data.total_bookings, 'booking')}</b> worth <b className="text-foreground">{money(data.revenue_total)}</b>.</>
                : <>No bookings in the last {days} days.</>}
            </p>
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            {/* Live badge */}
            <div className="flex items-center gap-2 bg-background border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 px-3 py-1.5 rounded-xl text-xs font-bold shadow-sm">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
              </span>
              {activeUsers} on your site now
            </div>

            {/* Day filter */}
            <div className="flex items-center gap-0.5 bg-muted border border-border rounded-xl p-0.5">
              {[7, 30, 90].map(d => (
                <button
                  key={d}
                  onClick={() => setDays(d)}
                  aria-pressed={days === d}
                  className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-all ${
                    days === d
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-muted-foreground hover:bg-accent'
                  }`}
                >
                  {d} days
                </button>
              ))}
            </div>

            {/* Export */}
            <button
              onClick={handleExport}
              className="flex items-center gap-2 px-4 py-2 bg-background border border-border text-foreground rounded-xl text-xs font-bold hover:bg-muted shadow-sm transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              Download
            </button>
          </div>
        </header>

        {isError && (
          <p role="alert" className="mb-4 text-xs font-semibold text-amber-700">
            Couldn't refresh. These are the last numbers we have.
          </p>
        )}

        {/* ── Tabs ──────────────────────────────────────────────────────── */}
        <Tabs value={activeTab} onValueChange={(val) => navigate(to(`/analytics/${val}`))} className="space-y-6">
          <TabsList className="bg-muted border border-border p-0.5 rounded-xl flex h-auto w-full justify-start gap-0.5 overflow-x-auto [scrollbar-width:none] sm:inline-flex sm:w-auto">
            {TABS.map(tab => (
              <TabsTrigger
                key={tab.value}
                value={tab.value}
                className="shrink-0 px-4 py-2 text-sm font-semibold rounded-lg data-[state=active]:bg-indigo-600 data-[state=active]:text-white data-[state=active]:shadow-sm text-muted-foreground transition-all"
              >
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>

          {/* ── OVERVIEW TAB ─────────────────────────────────────────── */}
          <TabsContent value="overview" className="focus:outline-none">
            <Overview data={data} days={days} />
          </TabsContent>

          {/* ── REVENUE & ROOMS TAB ───────────────────────────────────── */}
          <TabsContent value="revenue" className="space-y-4 focus:outline-none">
            <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-4">
              <KPICard label="Average price per night" value={money(data.avg_daily_rate || 0)} sub="What guests paid per room (ADR)" icon={<DollarSign className="w-4 h-4" />} />
              <KPICard label="Earned per room per night" value={money(data.rev_par || 0)} sub="Empty rooms included (RevPAR)" icon={<Bed className="w-4 h-4" />} />
              <KPICard label="Commission you did not pay" value={money(data.commission_saved || 0)} sub="If a travel site took 15% of direct bookings" icon={<TrendingUp className="w-4 h-4" />} />
              <KPICard label="Bookings today" value={`${data.pickup_stats?.today || 0}`} sub={`Yesterday: ${data.pickup_stats?.yesterday || 0}`} icon={<Calendar className="w-4 h-4" />} />
            </div>

            <div className="grid lg:grid-cols-2 gap-4">
              <Panel title="Which rooms earn the most" hint="Room price only, before tax and extras">
                <BarList
                  empty="No bookings in this period yet."
                  items={(data.revenue_by_room_type || []).map(r => {
                    const count = data.most_booked_rooms?.find(m => m.name === r.name)?.count;
                    return { name: r.name, value: r.value, text: money(r.value), note: count ? plural(count, 'booking') : undefined };
                  })}
                />
              </Panel>
              <Panel title="Where bookings came from" hint="Direct bookings cost you no commission">
                <BarList
                  empty="No bookings in this period yet."
                  items={(data.channel_mix || []).map(c => ({
                    name: CHANNELS[c.channel] ?? c.channel, value: c.revenue, text: money(c.revenue), note: plural(c.bookings, 'booking'),
                  }))}
                />
              </Panel>
              <Panel title="How early guests book" hint="Days between booking and arrival">
                <BarList
                  empty="No bookings in this period yet."
                  items={(data.booking_window_data || []).filter(b => b.count > 0).map(b => ({ name: b.window, value: b.count, text: plural(b.count, 'booking') }))}
                />
              </Panel>
              {!!data.promo_stats?.length && (
                <Panel title="Promo codes used">
                  <BarList empty="" items={data.promo_stats.map(p => ({ name: p.code, value: p.bookings, text: plural(p.bookings, 'booking') }))} />
                </Panel>
              )}
            </div>
          </TabsContent>

          {/* ── TRAFFIC TAB ───────────────────────────────────────────── */}
          <TabsContent value="traffic" className="space-y-4 focus:outline-none">
            <div className="grid lg:grid-cols-2 gap-4">
              <Panel title="Where visitors are from">
                <BarList
                  empty="No one has opened your booking page in this period."
                  items={(data.geo_stats || []).map(g => ({ name: `${countryFlag(g.code)} ${countryName(g.country)}`, value: g.visitors, text: g.visitors.toLocaleString('en-IN') }))}
                />
              </Panel>
              <Panel title="Phone or computer" hint="Open your booking page on the one guests use most">
                <BarList
                  empty="No one has opened your booking page in this period."
                  items={[...(data.device_stats || [])].sort((a, b) => b.count - a.count).map(d => ({ name: DEVICES[d.type] ?? 'Unknown', value: d.count, text: d.count.toLocaleString('en-IN') }))}
                />
              </Panel>
              <Panel title="Latest visits" className="lg:col-span-2">
                {live?.feed.length ? (
                  <ul className="max-h-80 divide-y divide-border overflow-y-auto">
                    {live.feed.map(e => (
                      <li key={e.session_id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                        <span className="text-foreground">
                          {e.has_booked ? <b>Booked a room</b> : 'Opened your booking page'}
                          {e.country && ` from ${countryName(e.country)}`}
                        </span>
                        <span className="shrink-0 text-muted-foreground">{visitTime(e.started_at)}</span>
                      </li>
                    ))}
                  </ul>
                ) : <p className="text-sm text-muted-foreground">No visits yet.</p>}
              </Panel>
            </div>
          </TabsContent>

          {/* ── AI PERFORMANCE TAB ────────────────────────────────────── */}
          <TabsContent value="ai" className="space-y-4 focus:outline-none">
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">

                {/* AI Metrics */}
                <div className="space-y-4">
                  <div className="bg-slate-900 rounded-2xl p-6 text-white">
                    <div className="flex items-center gap-2 mb-4">
                      <BotIcon className="w-5 h-5 text-indigo-400" />
                      <h2 className="text-sm font-bold text-slate-300 uppercase tracking-wide">AI assistant</h2>
                    </div>
                    <div className="text-center py-4">
                      <span className="text-5xl font-black text-white">{data.total_leads ? `${data.ai_resolution_rate ?? 0}%` : '–'}</span>
                      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-widest mt-2">{data.total_leads ? 'Enquiries that became bookings' : 'No enquiries yet'}</p>
                    </div>
                    <div className="grid grid-cols-2 gap-3 mt-4">
                      <div className="bg-background/5 rounded-xl p-3 border border-white/10">
                        <p className="text-[10px] font-bold text-muted-foreground uppercase">Enquiries</p>
                        <p className="text-xl font-black text-white mt-1">{data.total_leads || 0}</p>
                      </div>
                      <div className="bg-indigo-600/30 rounded-xl p-3 border border-indigo-500/30">
                        <p className="text-[10px] font-bold text-indigo-300 uppercase">AI Bookings</p>
                        <p className="text-xl font-black text-indigo-400 mt-1">{data.ai_assisted_bookings || 0}</p>
                      </div>
                      <div className="bg-emerald-600/20 rounded-xl p-3 border border-emerald-500/20 col-span-2">
                        <p className="text-[10px] font-bold text-emerald-300 uppercase">Money from AI bookings</p>
                        <p className="text-xl font-black text-emerald-400 mt-1">{money(data.ai_revenue || 0)}</p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Most Enquired Rooms */}
                <SectionCard
                  title="Rooms guests ask about most"
                  subtitle="From guests who shared their details in chat"
                  icon={<Bed className="w-4 h-4" />}
                  className="lg:col-span-2"
                >
                  {data.popular_questions && data.popular_questions.length > 0 ? (
                    <div className="space-y-3">
                      {data.popular_questions.map((q: any, idx: number) => {
                        const max = data.popular_questions?.[0]?.value || 1;
                        const pct = Math.round((q.value / max) * 100);
                        return (
                          <div key={idx} className="flex items-center gap-3">
                            <span className="text-xs font-black text-slate-300 w-4 shrink-0">#{idx + 1}</span>
                            <div className="flex-1 min-w-0">
                              <div className="flex justify-between mb-1">
                                <span className="text-xs font-bold text-foreground truncate pr-2">{q.text}</span>
                                <span className="text-xs font-black text-indigo-600 shrink-0">{plural(q.value, 'enquiry', 'enquiries')}</span>
                              </div>
                              <div className="w-full bg-muted rounded-full h-1.5">
                                <div className="h-full rounded-full bg-indigo-500 transition-all" style={{ width: `${pct}%` }} />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <EmptyState message="No enquiries yet. They appear here when guests chat with your AI assistant." />
                  )}
                </SectionCard>
              </div>

            {/* AI Agent Token Usage — always shown on the AI tab. Falls back to a
                note when usage data is still loading or Redis is unavailable. */}
                <SectionCard
                  title="AI assistant today"
                  subtitle="Guests it talked to, and how much of today's chat limit is left"
                  icon={<MessageCircle className="w-4 h-4" />}
                >
                  {!aiUsageData && isAiUsageError ? (
                    // Request failed (timeout / server error). Show a clear,
                    // retryable state instead of an endless "Loading…" spinner.
                    <div className="flex flex-col items-center justify-center gap-3 py-8 text-sm">
                      <div className="flex items-center gap-2 text-muted-foreground">
                        <AlertCircle className="w-4 h-4 text-amber-500 shrink-0" />
                        Couldn't load usage data right now.
                      </div>
                      <button
                        onClick={() => refetchAiUsage()}
                        className="px-3 py-1.5 rounded-lg border border-border text-xs font-semibold hover:bg-muted transition-colors"
                      >
                        Try again
                      </button>
                    </div>
                  ) : !aiUsageData ? (
                    <div className="flex items-center justify-center py-10 text-muted-foreground text-sm">
                      <div className="w-5 h-5 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin mr-2" />
                      {isAiUsageFetching ? 'Loading usage…' : 'No usage data yet.'}
                    </div>
                  ) : !aiUsageData.data_available ? (
                    <div className="flex items-center gap-3 bg-amber-50 dark:bg-amber-900/10 border border-amber-200 dark:border-amber-800 rounded-xl p-4 text-sm text-amber-700 dark:text-amber-400">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      Live usage tracking is temporarily offline (cache reconnecting). Counts will appear here shortly — your AI agents keep working in the meantime.
                    </div>
                  ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                    {([
                      { key: 'guest' as const, color: '#10b981' },
                      { key: 'whatsapp' as const, color: '#f59e0b' },
                    ] as const).map(({ key, color }) => {
                      const info = aiUsageData.agents[key];
                      const pct = info.pct_of_limit_used_today ?? 0;
                      const barColor = pct > 90 ? '#ef4444' : pct > 70 ? '#f59e0b' : '#10b981';
                      const badgeCls = pct > 90
                        ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'
                        : pct > 70
                        ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400'
                        : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400';
                      const chartData = Object.entries(info.daily_history)
                        .sort(([a], [b]) => a.localeCompare(b))
                        .map(([date, tokens]) => ({ day: date.slice(5), tokens }));
                      return (
                        <div key={key} className="bg-muted/30 rounded-2xl border border-border p-5 space-y-4">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: color }} />
                              <span className="text-sm font-bold text-foreground">{info.label}</span>
                            </div>
                            <span className={`text-xs font-bold px-2.5 py-0.5 rounded-full ${badgeCls}`}>
                              {pct}% used
                            </span>
                          </div>

                          {/* Progress bar */}
                          <div>
                            <div className="flex justify-between text-xs text-muted-foreground mb-1.5">
                              <span>Today's chat limit</span>
                              <span>{Math.max(0, Math.round(100 - pct))}% left</span>
                            </div>
                            <div className="h-2.5 bg-muted rounded-full overflow-hidden">
                              <div
                                className="h-full rounded-full transition-all duration-500"
                                style={{ width: `${Math.min(pct, 100)}%`, backgroundColor: barColor }}
                              />
                            </div>
                          </div>

                          {/* Real interaction counts today */}
                          <div className="grid grid-cols-2 gap-2">
                            <div className="bg-background rounded-xl p-3 border border-border text-center">
                              <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Guests Today</p>
                              <p className="text-2xl font-black text-foreground mt-1">{info.unique_users_today}</p>
                            </div>
                            <div className="bg-background rounded-xl p-3 border border-border text-center">
                              <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Messages</p>
                              <p className="text-2xl font-black text-foreground mt-1">{info.messages_today}</p>
                            </div>
                          </div>

                          {/* 7-day sparkline */}
                          <div>
                            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground mb-2">Chat activity, last 7 days</p>
                            <ResponsiveContainer width="100%" height={56}>
                              <BarChart data={chartData} margin={{ top: 0, right: 0, left: 0, bottom: 0 }}>
                                <XAxis dataKey="day" tick={{ fontSize: 8 }} axisLine={false} tickLine={false} />
                                <Bar dataKey="tokens" fill={color} radius={[2, 2, 0, 0]} opacity={0.85} />
                              </BarChart>
                            </ResponsiveContainer>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  )}
                </SectionCard>
          </TabsContent>

          {/* ── CANCELLATIONS TAB ────────────────────────────────────── */}
          <TabsContent value="cancellations" className="space-y-4 focus:outline-none">
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                  <KPICard
                    label="Cancelled bookings"
                    value={`${data.cancellations_count || 0}`}
                    sub="Of bookings made in this period"
                    icon={<XCircle className="w-4 h-4 text-red-500" />}
                  />
                  <KPICard
                    label="Share cancelled"
                    value={`${data.cancellation_rate || 0}%`}
                    sub={`${data.cancellations_count || 0} of ${plural((data.cancellations_count || 0) + data.total_bookings, 'booking')}`}
                    icon={<AlertCircle className="w-4 h-4 text-amber-500" />}
                    
                  />
                  <KPICard
                    label="Value of cancelled bookings"
                    value={money(data.lost_revenue || 0)}
                    sub="Before any fee you kept"
                    icon={<TrendingDown className="w-4 h-4 text-red-500" />}
                  />
                  <KPICard
                    label="Cancellation fees you kept"
                    value={money(data.cancellation_fees_collected || 0)}
                    sub="From late cancellations"
                    icon={<DollarSign className="w-4 h-4 text-emerald-500" />}
                  />
                </div>

                {/* Cancellation Trend Chart */}
                {data.chart_data && data.chart_data.some((d: any) => (d.cancellations || 0) > 0) && (
                  <SectionCard title="Cancellations by day" subtitle="On the day the guest cancelled" icon={<XCircle className="w-4 h-4 text-red-400" />}>
                    <div className="h-56 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={data.chart_data} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
                          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                          <XAxis dataKey="date" tickFormatter={d => shortDay(d)} minTickGap={28} stroke="hsl(var(--muted-foreground))" fontSize={11} tickLine={false} axisLine={false} dy={8} />
                          <YAxis stroke="hsl(var(--muted-foreground))" fontSize={11} tickLine={false} axisLine={false} dx={-4} allowDecimals={false} />
                          <Tooltip
                            cursor={{ fill: 'hsl(var(--muted))' }}
                            contentStyle={{ borderRadius: '12px', border: 'none', boxShadow: '0 10px 25px -5px rgb(0 0 0 / 0.1)', fontSize: '12px' }}
                          />
                          <Bar dataKey="cancellations" name="Cancellations" fill="#ef4444" radius={[6, 6, 0, 0]} maxBarSize={40} />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  </SectionCard>
                )}

                <Panel title="Ways to get fewer cancellations">
                  <ul className="list-disc space-y-2 pl-5 text-sm text-muted-foreground marker:text-foreground">
                    <li><b className="text-foreground">Offer a non-refundable rate.</b> Make it a little cheaper than your flexible one.</li>
                    <li><b className="text-foreground">Set an earlier free-cancellation deadline.</b> You get more time to sell the room again.</li>
                    <li><b className="text-foreground">Take part of the payment in advance.</b> It matters most for weekends and busy dates.</li>
                  </ul>
                </Panel>
              </>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
};

// Inline SVG Bot icon
const BotIcon = ({ className }: { className?: string }) => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
    <path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/>
    <path d="M2 14h2"/><path d="M20 14h2"/>
    <path d="M15 13v2"/><path d="M9 13v2"/>
  </svg>
);

export default AnalyticsDashboard;
