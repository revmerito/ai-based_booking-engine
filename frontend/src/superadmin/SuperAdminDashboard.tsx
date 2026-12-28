import { useState } from 'react';
import { useQuery, useMutation } from '@tanstack/react-query';
import { useParams, useNavigate } from 'react-router-dom';
import {
    LogOut, Sun, Moon, ShieldCheck, Building2, Users, LayoutGrid,
    Radio, ClipboardList, BarChart3, RefreshCw, ChevronRight, Menu, X,
    Zap, Crown, Heart, DollarSign, Database, Shield, Download, Network,
    Percent, Banknote, Ticket, Settings2
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { apiClient, tokenStorage } from '@/core/api/client';
import { useTheme } from '@/core/contexts/ThemeContext';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { useAuth } from '@/core/contexts/AuthContext';
import { HotelsTab } from '@/superadmin/components/HotelsTab';
import { HotelWorkspace } from '@/superadmin/components/HotelWorkspace';
import { UsersTab } from '@/superadmin/components/UsersTab';
import { ChainsTab } from '@/superadmin/components/ChainsTab';
import { toast } from 'sonner';
import { cn } from '@/core/lib/utils';

const SUPERADMIN_ORIGINAL_TOKENS_KEY = 'superadmin_original_tokens';

type NavSection = 'hotels' | 'single' | 'chains' | 'users';

// Onboarding opens into its two kinds of customer.
const ONBOARDING_ITEMS: { id: NavSection; label: string; icon: any }[] = [
    { id: 'single',      label: 'Single Hotels',   icon: Building2 },
    { id: 'chains',      label: 'Chain Hotels',    icon: Network },
];

const NAV_ITEMS: { id: NavSection; label: string; icon: any; group?: string }[] = [
    { id: 'hotels',      label: 'All Properties',  icon: LayoutGrid,    group: 'main' },
    { id: 'users',       label: 'Users',           icon: Users,         group: 'main' },
];

export default function SuperAdminDashboard() {
    const { user, logout, isLoading: authLoading } = useAuth();
    const { theme, toggleTheme } = useTheme();
    const { section = 'hotels' } = useParams<{ section?: string }>();
    const activeSection = section as NavSection;
    const navigate = useNavigate();

    // /overview has no content — redirect to /hotels immediately
    if (activeSection === 'overview' as any) {
        navigate('/hotels', { replace: true });
    }

    const [selectedHotelId, setSelectedHotelId] = useState<string | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [sidebarOpen, setSidebarOpen] = useState(true);

    // Effective sub-role + allowed nav tabs for this admin.
    // Founders (no sub-role) come back as is_owner=true → see everything.
    const { data: access } = useQuery<{ tier: string; is_owner: boolean; allowed_tabs: string[] }>({
        queryKey: ['superadmin-my-access'],
        queryFn: () => apiClient.get('/superadmin/me/access'),
        staleTime: 1000 * 60 * 5,
        enabled: !!user && user.role === 'SUPER_ADMIN',
    });

    const isOwnerAdmin = access?.is_owner ?? true;
    const allowedTabs = access?.allowed_tabs ?? [];
    const canView = (tab: string) =>
        tab === 'overview' || isOwnerAdmin || allowedTabs.includes(tab === 'single' ? 'hotels' : tab);
    const visibleNavItems = NAV_ITEMS.filter(n => canView(n.id));
    const visibleOnboarding = ONBOARDING_ITEMS.filter(n => canView(n.id));
    const inOnboarding = ONBOARDING_ITEMS.some(n => n.id === activeSection);
    const [onboardingOpen, setOnboardingOpen] = useState(true);

    const { data: hotels = [], isLoading, refetch } = useQuery<any[]>({
        queryKey: ['superadmin-hotels'],
        queryFn: () => apiClient.get('/superadmin/hotels'),
        staleTime: 1000 * 60 * 2,
        enabled: !!user && user.role === 'SUPER_ADMIN' && 
            ['overview', 'hotels', 'single', 'chains', 'brands', 'analytics', 'cache', 'commissions', 'payouts', 'tickets', 'platform'].includes(activeSection),
    });

    const selectedHotel = hotels.find((h: any) => h.id === selectedHotelId) || null;
    const handleSelectHotel = (h: any) => setSelectedHotelId(h ? h.id : null);

    const { data: users = [] } = useQuery<any[]>({
        queryKey: ['superadmin-users'],
        queryFn: () => apiClient.get('/superadmin/users'),
        staleTime: 1000 * 60 * 2,
        enabled: !!user && user.role === 'SUPER_ADMIN' &&
            ['overview', 'hotels', 'single', 'chains', 'brands', 'analytics', 'tickets', 'platform'].includes(activeSection),
    });

    const impersonateMutation = useMutation({
        mutationFn: (hotelId: string) => apiClient.post(`/superadmin/impersonate/${hotelId}`, {}),
        onSuccess: (data: any) => {
            if (!data?.access_token) {
                toast.error("Impersonation failed: no access token returned");
                return;
            }
            try {
                const originalAccess = tokenStorage.getAccessToken();
                const originalRefresh = tokenStorage.getRefreshToken();
                if (!originalAccess) {
                    toast.error("Cannot impersonate: super-admin session is missing");
                    return;
                }
                localStorage.setItem(
                    SUPERADMIN_ORIGINAL_TOKENS_KEY,
                    JSON.stringify({ access_token: originalAccess, refresh_token: originalRefresh ?? '' })
                );
                tokenStorage.setTokens({
                    access_token: data.access_token,
                    refresh_token: data.refresh_token ?? '',
                    token_type: 'Bearer',
                    expires_in: data.expires_in ?? 3600,
                });
                
                // Redirect to the normal hotel dashboard (app subdomain) instead of staying on superadmin
                const appUrl = window.location.hostname.includes('superadmin.')
                    ? window.location.origin.replace('superadmin.', 'app.')
                    : window.location.origin;
                window.location.href = `${appUrl}/dashboard`;
            } catch (err) {
                localStorage.removeItem(SUPERADMIN_ORIGINAL_TOKENS_KEY);
                tokenStorage.clearTokens();
                toast.error("Impersonation failed — please log in again");
            }
        },
        onError: (err: any) => toast.error(err?.message || 'Failed to impersonate'),
    });

    if (authLoading) return (
        <div className="min-h-screen flex items-center justify-center bg-background">
            <div className="flex flex-col items-center gap-3">
                <div className="w-8 h-8 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
                <p className="text-sm font-medium text-muted-foreground">Loading admin panel…</p>
            </div>
        </div>
    );

    if (!user || user.role !== 'SUPER_ADMIN') return (
        <div className="min-h-screen flex items-center justify-center bg-background">
            <div className="p-8 text-center border border-red-200 dark:border-red-900 rounded-2xl bg-red-50 dark:bg-red-950/20">
                <ShieldCheck className="w-10 h-10 text-red-500 mx-auto mb-3" />
                <p className="font-black text-red-700 dark:text-red-400 text-lg">Access Denied</p>
                <p className="text-sm text-muted-foreground mt-1">Super admin credentials required.</p>
            </div>
        </div>
    );

    const filteredHotels = hotels.filter((h: any) => activeSection !== 'single' || !h.chain_id).filter((h: any) =>
        h.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        h.slug?.toLowerCase().includes(searchQuery.toLowerCase()) ||
        h.owner_email?.toLowerCase().includes(searchQuery.toLowerCase())
    );

    const listedHotels = activeSection === 'single' ? hotels.filter((h: any) => !h.chain_id) : hotels;
    const activeHotels = listedHotels.filter((h: any) => h.is_active && !h.is_paused).length;

    return (
        <div className="flex h-screen bg-background overflow-hidden">

            {/* ── Sidebar ──────────────────────────────────────────── */}
            <AnimatePresence>
                {sidebarOpen && (
                    <motion.aside
                        initial={{ width: 0, opacity: 0 }}
                        animate={{ width: 240, opacity: 1 }}
                        exit={{ width: 0, opacity: 0 }}
                        transition={{ duration: 0.2 }}
                        className="flex-shrink-0 h-full bg-background border-r border-border flex flex-col overflow-hidden z-30"
                    >
                        {/* Logo */}
                        <div className="h-16 px-5 flex items-center gap-3 border-b border-border shrink-0">
                            <div className="w-8 h-8 bg-indigo-600 rounded-lg flex items-center justify-center shrink-0">
                                <ShieldCheck className="text-white w-4 h-4" />
                            </div>
                            <div>
                                <p className="text-sm font-black text-foreground leading-none">Staybooker</p>
                                <p className="text-[10px] text-indigo-600 font-bold uppercase tracking-wider">Admin Console</p>
                            </div>
                        </div>

                        {/* Nav */}
                        <nav className="flex-1 overflow-y-auto py-3 px-3 space-y-4">
                            {visibleOnboarding.length > 0 && (
                                <div>
                                    <button
                                        type="button"
                                        aria-expanded={onboardingOpen}
                                        onClick={() => setOnboardingOpen(o => !o)}
                                        className={cn(
                                            "w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold hover:bg-muted/60 transition-colors",
                                            inOnboarding ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                                        )}
                                    >
                                        <ClipboardList className="w-4 h-4 shrink-0" />
                                        <span className="flex-1 text-left">Onboarding</span>
                                        <ChevronRight className={cn("w-3.5 h-3.5 transition-transform", onboardingOpen && "rotate-90")} />
                                    </button>
                                    {onboardingOpen && (
                                        <div className="mt-0.5 ml-5 pl-2 border-l border-border space-y-0.5">
                                            {visibleOnboarding.map(item => (
                                                <button
                                                    key={item.id}
                                                    onClick={() => { navigate(`/${item.id}`); setSelectedHotelId(null); }}
                                                    className={cn(
                                                        "w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-sm font-semibold transition-colors",
                                                        activeSection === item.id
                                                            ? "bg-indigo-600 text-white shadow-sm"
                                                            : "text-muted-foreground hover:text-foreground hover:bg-muted/60"
                                                    )}
                                                >
                                                    <item.icon className="w-4 h-4 shrink-0" />
                                                    <span className="truncate">{item.label}</span>
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}
                            {(['main', 'finance', 'support', 'insights', 'system'] as const).map(group => {
                                const items = visibleNavItems.filter(n => n.group === group);
                                if (items.length === 0) return null;
                                const groupLabel = group === 'main' ? 'Management'
                                    : group === 'finance' ? 'Finance'
                                    : group === 'support' ? 'Support'
                                    : group === 'insights' ? 'Insights'
                                    : 'System';
                                return (
                                    <div key={group}>
                                        <p className="text-[9px] font-black uppercase tracking-widest text-muted-foreground px-3 mb-1">{groupLabel}</p>
                                        <div className="space-y-0.5">
                                            {items.map(item => (
                                                <button
                                                    key={item.id}
                                                    onClick={() => { navigate(`/${item.id}`); setSelectedHotelId(null); }}
                                                    className={cn(
                                                        "w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-semibold transition-all duration-150",
                                                        activeSection === item.id
                                                            ? "bg-indigo-600 text-white shadow-sm"
                                                            : "text-muted-foreground hover:text-foreground hover:bg-muted/60"
                                                    )}
                                                >
                                                    <item.icon className="w-4 h-4 shrink-0" />
                                                    <span className="truncate">{item.label}</span>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                );
                            })}
                        </nav>

                        {/* User info at bottom */}
                        <div className="p-3 border-t border-border shrink-0">
                            <div className="flex items-center gap-3 px-2 py-2 rounded-xl bg-muted/40">
                                <div className="w-7 h-7 rounded-lg bg-indigo-600 flex items-center justify-center text-white text-xs font-black shrink-0">
                                    {user.name?.[0]?.toUpperCase() ?? 'A'}
                                </div>
                                <div className="min-w-0 flex-1">
                                    <p className="text-xs font-bold text-foreground truncate">{user.name || 'Admin'}</p>
                                    <p className="text-[9px] text-muted-foreground truncate">{user.email}</p>
                                </div>
                            </div>
                        </div>
                    </motion.aside>
                )}
            </AnimatePresence>

            {/* ── Main Area ─────────────────────────────────────────── */}
            <div className="flex-1 flex flex-col min-w-0 overflow-hidden">

                {/* Top bar */}
                <header className="h-16 px-5 flex items-center justify-between border-b border-border bg-background/90 backdrop-blur-sm shrink-0 z-20">
                    <div className="flex items-center gap-3">
                        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setSidebarOpen(s => !s)}>
                            {sidebarOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
                        </Button>
                        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                            <span className="font-semibold text-foreground">
                                {[...ONBOARDING_ITEMS, ...NAV_ITEMS].find(n => n.id === activeSection)?.label}
                            </span>
                            {selectedHotel && (
                                <>
                                    <ChevronRight className="w-3.5 h-3.5" />
                                    <span className="font-bold text-foreground">{selectedHotel.name}</span>
                                </>
                            )}
                        </div>
                    </div>

                    <div className="flex items-center gap-2">
                        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={toggleTheme}>
                            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                        </Button>
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => logout()}
                            className="h-8 text-muted-foreground hover:text-red-600 gap-1.5 text-xs font-semibold"
                        >
                            <LogOut className="w-3.5 h-3.5" /> Sign out
                        </Button>
                    </div>
                </header>

                {/* Content */}
                <main className="flex-1 overflow-y-auto">
                    <div className="max-w-[1400px] mx-auto p-6 space-y-6">

                        {/* Block direct-URL access to a tab this admin's role can't see */}
                        {!canView(activeSection) ? (
                            <div className="p-8 text-center border border-amber-200 dark:border-amber-900 rounded-2xl bg-amber-50 dark:bg-amber-950/20">
                                <ShieldCheck className="w-10 h-10 text-amber-500 mx-auto mb-3" />
                                <p className="font-black text-amber-700 dark:text-amber-400 text-lg">Restricted</p>
                                <p className="text-sm text-muted-foreground mt-1">
                                    Your admin role ({access?.tier}) does not have access to this section.
                                </p>
                                <Button variant="outline" size="sm" className="mt-4 rounded-xl" onClick={() => navigate('/hotels')}>
                                    Back to Overview
                                </Button>
                            </div>
                        ) : selectedHotel ? (
                            <HotelWorkspace
                                hotel={selectedHotel}
                                users={users}
                                onBack={() => setSelectedHotelId(null)}
                                onImpersonate={() => impersonateMutation.mutate(selectedHotel.id)}
                                isImpersonating={impersonateMutation.isPending}
                            />
                        ) : (
                            <>
                                {(activeSection === 'hotels' || activeSection === 'single') && (
                                    <div className="space-y-5">
                                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                            <div>
                                                <h1 className="text-2xl font-black text-foreground">{activeSection === 'single' ? 'Single Hotels' : 'All Properties'}</h1>
                                                <p className="text-sm text-muted-foreground">{listedHotels.length} total · {activeHotels} active</p>
                                            </div>
                                            <div className="flex items-center gap-3">
                                                <div className="relative">
                                                    <input
                                                        placeholder="Search by name, slug, email…"
                                                        className="bg-muted/50 border border-border rounded-xl pl-4 pr-10 py-2 text-sm w-72 focus:ring-2 focus:ring-indigo-500/30 focus:border-indigo-400 outline-none transition-all"
                                                        value={searchQuery}
                                                        onChange={(e) => setSearchQuery(e.target.value)}
                                                    />
                                                </div>
                                                <Button onClick={() => refetch()} variant="outline" size="sm" className="rounded-xl h-9 gap-1.5 font-semibold">
                                                    <RefreshCw className={cn("w-3.5 h-3.5", isLoading && "animate-spin")} /> Refresh
                                                </Button>
                                            </div>
                                        </div>
                                        <HotelsTab
                                            key={activeSection}
                                            canAdd={activeSection === 'single'}
                                            hotels={filteredHotels}
                                            users={users}
                                            onSelectHotel={handleSelectHotel}
                                            onImpersonate={(id) => impersonateMutation.mutate(id)}
                                            isImpersonating={impersonateMutation.isPending}
                                        />
                                    </div>
                                )}

                                {activeSection === 'chains' && <ChainsTab hotels={hotels} users={users} onSelectHotel={handleSelectHotel} />}
                                {activeSection === 'users' && <UsersTab />}
                            </>
                        )}
                    </div>
                </main>
            </div>

        </div>
    );
}


