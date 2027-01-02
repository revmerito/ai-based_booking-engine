import { useState, useEffect } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Code, Key, Globe, Search, MessageCircle, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { apiClient, ApiClientError } from '@/core/api/client';
import { useAuth } from '@/core/contexts/AuthContext';
import { PageShell } from '@/components/layout/PageShell';
import { useParams, useNavigate } from 'react-router-dom';
import { copyText } from '@/core/lib/copyText';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { useHotelPath } from '@/core/lib/hotelPath';
import { ApiKeysTab } from '@/settings/components/integration/ApiKeysTab';
import { ExternalServicesTab } from '@/settings/components/integration/ExternalServicesTab';
import { BookingWidgetTab } from '@/settings/components/integration/BookingWidgetTab';
import { ChatWidgetTab } from '@/settings/components/integration/ChatWidgetTab';
import { SearchWidgetTab } from '@/settings/components/integration/SearchWidgetTab';

interface ApiKey {
    id: string;
    name: string;
    key_prefix: string;
    is_active: boolean;
    request_count: number;
    created_at: string;
}

interface IntegrationSettings {
    widget_enabled: boolean;
    widget_primary_color: string;
    widget_background_color: string;
    allowed_domains: string;
    webhook_url?: string;
    google_sheet_url?: string;
    widget_layout?: string;
    widget_custom_css?: string;
    widget_custom_js?: string;
    widget_theme?: string;
    widget_min_nights?: number;
    widget_advance_purchase_days?: number;
    widget_show_promo?: boolean;
    widget_show_packages?: boolean;
    widget_show_flexible_dates?: boolean;
}

interface WidgetCode {
    html_code: string;
    javascript_code: string;
    instructions: string;
}

const IntegrationPage = () => {
    const { hotel, user, refreshHotel } = useAuth();
    const { tab } = useParams<{ tab?: string }>();
    const navigate = useNavigate();
    const { to } = useHotelPath();
    
    const isSuperAdmin = user?.role === 'SUPER_ADMIN';
    // An old or mistyped link opens the first tab, not an empty page.
    const tabs = ['widget', 'search-widget', 'chat-widget', 'api-keys', ...(isSuperAdmin ? ['settings'] : [])];
    const activeTab = tab && tabs.includes(tab) ? tab : 'widget';

    const [settings, setSettings] = useState<IntegrationSettings | null>(null);
    const [activeHotelSlug, setActiveHotelSlug] = useState<string>('');
    const [properties, setProperties] = useState<any[]>([]);
    const [apiKeys, setApiKeys] = useState<ApiKey[]>([]);
    const [widgetCode, setWidgetCode] = useState<WidgetCode | null>(null);
    
    const [loadingWidget, setLoadingWidget] = useState(false);
    const [loadingSettings, setLoadingSettings] = useState(false);
    const [loadingKeys, setLoadingKeys] = useState(false);
    const [keysFailed, setKeysFailed] = useState(false);
    const [keyToDelete, setKeyToDelete] = useState<string | null>(null);

    const [isSavingSettings, setIsSavingSettings] = useState(false);
    const [isDirty, setIsDirty] = useState(false);
    
    // Chain info — populated only if user belongs to a chain
    const [chainSlug, setChainSlug] = useState<string>('');
    const [chainName, setChainName] = useState<string>('');

    // Fetch chain info once on mount
    useEffect(() => {
        if (user?.chain_id) {
            apiClient.get<{ slug: string; name: string }>('/chain/info')
                .then(info => {
                    if (info?.slug) setChainSlug(info.slug);
                    if (info?.name) setChainName(info.name);
                })
                .catch(() => {});
        }
    }, [user?.chain_id]);

    // Lazy load data based on the active tab
    useEffect(() => {
        if (activeTab === 'widget' || activeTab === 'search-widget') {
            loadWidgetData();
        }
        if (activeTab === 'widget' || activeTab === 'search-widget' || activeTab === 'chat-widget' || activeTab === 'settings') {
            loadSettingsData();
        }
        if (activeTab === 'api-keys') {
            if (apiKeys.length === 0) {
                loadKeysData();
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab]);

    const loadWidgetData = async () => {
        if (properties.length > 0 && widgetCode) return;
        setLoadingWidget(true);
        try {
            const [propertiesRes, widgetRes] = await Promise.all([
                apiClient.get<any[]>('/properties').catch(() => []),
                apiClient.get<WidgetCode>('/integration/widget-code').catch(() => null),
            ]);
            setProperties(propertiesRes);
            const currentProp = propertiesRes.find((p: any) => p.is_current) || propertiesRes[0];
            if (currentProp) setActiveHotelSlug(currentProp.slug);

            if (widgetRes) {
                const currentOrigin = window.location.origin;
                const urlRegex = /(http:\/\/localhost:8080|https:\/\/app\.gadget4me\.in|https:\/\/api\.hotelierhub\.com|https:\/\/book\.hotelierhub\.com|https:\/\/staybooker\.ai(?![\w-]))/g;
                widgetRes.html_code = widgetRes.html_code?.replace(urlRegex, currentOrigin);
                widgetRes.javascript_code = widgetRes.javascript_code?.replace(urlRegex, currentOrigin);
                widgetRes.instructions = widgetRes.instructions?.replace(urlRegex, currentOrigin);
                setWidgetCode(widgetRes);
            }
        } catch (error) {
            console.error('Error fetching widget integration data:', error);
            toast.error('Failed to load widget integration details');
        } finally {
            setLoadingWidget(false);
        }
    };

    const loadSettingsData = async () => {
        if (settings) return;
        setLoadingSettings(true);
        try {
            const settingsData = await apiClient.get<IntegrationSettings>('/integration/settings');
            setSettings(settingsData);
        } catch (error) {
            console.error('Error fetching settings:', error);
            toast.error('Failed to load integration settings');
        } finally {
            setLoadingSettings(false);
        }
    };

    // A refresh after a change keeps the tab on screen: it holds the new key,
    // which is shown only once.
    const loadKeysData = async (refresh = false) => {
        if (!refresh) setLoadingKeys(true);
        try {
            const keysData = await apiClient.get<ApiKey[]>('/integration/api-keys');
            setApiKeys(keysData);
            setKeysFailed(false);
        } catch (error) {
            console.error('Error fetching API keys:', error);
            if (!refresh) setKeysFailed(true);
            toast.error('Failed to load API keys');
        } finally {
            setLoadingKeys(false);
        }
    };

    const updateSettings = (updates: Partial<IntegrationSettings>) => {
        if (settings) {
            setSettings({ ...settings, ...updates });
            setIsDirty(true);
        }
    };

    const handleSaveSettings = async () => {
        if (!settings || isSavingSettings) return;
        setIsSavingSettings(true);
        try {
            const data = await apiClient.put<IntegrationSettings>('/integration/settings', settings);
            setSettings(data);
            setIsDirty(false);
            // Branding in Settings shows the same colour.
            void refreshHotel();
            toast.success('Integration settings saved successfully');
        } catch (error) {
            // Surface the backend's actual reason (e.g. "webhook_url: Webhook URL
            // must start with http:// or https://") instead of a blind generic
            // toast, so an invalid field is fixable rather than a silent failure.
            const msg = error instanceof ApiClientError && error.message
                ? error.message
                : 'Failed to save integration settings';
            toast.error(msg);
        } finally {
            setIsSavingSettings(false);
        }
    };

    const createAPIKey = async (name: string) => {
        try {
            const data = await apiClient.post<any>('/integration/api-keys', { name });
            loadKeysData(true);
            toast.success('API key created successfully');
            return data;
        } catch (error) {
            toast.error(error instanceof ApiClientError ? error.message : 'Failed to create API key');
        }
    };

    const toggleAPIKey = async (keyId: string) => {
        try {
            await apiClient.put(`/integration/api-keys/${keyId}/toggle`, {});
            loadKeysData(true);
            toast.success('API key updated');
        } catch (error) {
            toast.error(error instanceof ApiClientError ? error.message : 'Failed to update API key');
        }
    };

    const deleteAPIKey = async (keyId: string) => {
        try {
            await apiClient.delete(`/integration/api-keys/${keyId}`);
            loadKeysData(true);
            toast.success('API key deleted');
        } catch (error) {
            toast.error(error instanceof ApiClientError ? error.message : 'Failed to delete API key');
        }
    };

    const copyToClipboard = async (text: string) => {
        if (await copyText(text)) toast.success('Copied to clipboard');
        else toast.error('Could not copy. Please select the text and copy it.');
    };

    return (
        <PageShell
            title="Integration"
            subtitle="Connect your hotel website and manage API access"
        >
            <Tabs value={activeTab} onValueChange={(val) => navigate(to(`/integration/${val}`))} className="space-y-6">
                {/* On phones the 5 tabs overflow the viewport. Allow horizontal
                    scroll and left-align so no tab (API Keys / External Services)
                    gets clipped and unreachable. */}
                <TabsList className="bg-muted/50 p-1 w-full max-w-full justify-start overflow-x-auto">
                    <TabsTrigger value="widget" className="gap-2"><Code className="w-4 h-4" />Full Page Link</TabsTrigger>
                    <TabsTrigger value="search-widget" className="gap-2"><Search className="w-4 h-4" />Search Widget</TabsTrigger>
                    <TabsTrigger value="chat-widget" className="gap-2"><MessageCircle className="w-4 h-4" />Chat Widget</TabsTrigger>
                    <TabsTrigger value="api-keys" className="gap-2"><Key className="w-4 h-4" />API Keys</TabsTrigger>
                    {isSuperAdmin && <TabsTrigger value="settings" className="gap-2"><Globe className="w-4 h-4" />External Services</TabsTrigger>}
                </TabsList>

                <TabsContent value="widget" className="mt-0">
                    {loadingWidget || (loadingSettings && !settings) ? (
                        <div className="flex items-center justify-center h-48">
                            <Loader2 className="w-8 h-8 animate-spin text-primary" />
                        </div>
                    ) : (
                        <BookingWidgetTab 
                            widgetCode={widgetCode} 
                            hotel={hotel} 
                            activeHotelSlug={activeHotelSlug} 
                            copyToClipboard={copyToClipboard}
                            settings={settings}
                            isDirty={isDirty}
                            isSavingSettings={isSavingSettings}
                            onUpdateSettings={updateSettings}
                            onSaveSettings={handleSaveSettings}
                        />
                    )}
                </TabsContent>

                <TabsContent value="api-keys" className="mt-0">
                    {loadingKeys ? (
                        <div className="flex items-center justify-center h-48">
                            <Loader2 className="w-8 h-8 animate-spin text-primary" />
                        </div>
                    ) : keysFailed ? (
                        <p className="py-16 text-center text-muted-foreground">Could not load your API keys. Please refresh the page.</p>
                    ) : (
                        <ApiKeysTab apiKeys={apiKeys} onCreateKey={createAPIKey} onDeleteKey={async (id) => setKeyToDelete(id)} onToggleKey={toggleAPIKey} copyToClipboard={copyToClipboard} />
                    )}
                </TabsContent>

                <TabsContent value="search-widget" className="mt-0">
                    {loadingSettings || loadingWidget ? (
                        <div className="flex items-center justify-center h-48">
                            <Loader2 className="w-8 h-8 animate-spin text-primary" />
                        </div>
                    ) : settings ? (
                        <SearchWidgetTab
                            settings={settings}
                            hotel={hotel}
                            activeHotelSlug={activeHotelSlug}
                            isDirty={isDirty}
                            isSavingSettings={isSavingSettings}
                            onUpdateSettings={updateSettings}
                            onSaveSettings={handleSaveSettings}
                            widgetCode={widgetCode}
                            copyToClipboard={copyToClipboard}
                            chainSlug={chainSlug || undefined}
                            chainName={chainName || undefined}
                        />
                    ) : (
                        <div className="flex flex-col items-center justify-center h-48 text-muted-foreground">
                            <p>Failed to load settings. Please try refreshing the page.</p>
                        </div>
                    )}
                </TabsContent>

                <TabsContent value="chat-widget" className="mt-0">
                    {loadingSettings ? (
                        <div className="flex items-center justify-center h-48">
                            <Loader2 className="w-8 h-8 animate-spin text-primary" />
                        </div>
                    ) : (
                        <ChatWidgetTab hotel={hotel} activeHotelSlug={activeHotelSlug} copyToClipboard={copyToClipboard} />
                    )}
                </TabsContent>

                {isSuperAdmin && (
                    <TabsContent value="settings" className="mt-0">
                        {loadingSettings ? (
                            <div className="flex items-center justify-center h-48">
                                <Loader2 className="w-8 h-8 animate-spin text-primary" />
                            </div>
                        ) : (
                            <ExternalServicesTab settings={settings} isDirty={isDirty} isSavingSettings={isSavingSettings} onUpdateSettings={updateSettings} onSaveSettings={handleSaveSettings} />
                        )}
                    </TabsContent>
                )}

            </Tabs>
            <ConfirmDialog
                open={!!keyToDelete}
                title={`Delete the key "${apiKeys.find((k) => k.id === keyToDelete)?.name}"?`}
                description="Any website or software using it stops working at once. This cannot be undone."
                action="Delete"
                onCancel={() => setKeyToDelete(null)}
                onConfirm={() => { void deleteAPIKey(keyToDelete!); setKeyToDelete(null); }}
            />
        </PageShell>
    );
};

export default IntegrationPage;
