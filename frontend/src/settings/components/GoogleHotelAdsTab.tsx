import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { TabsContent } from '@/components/ui/tabs';
import { Copy, Save, Loader2, Globe, Lock } from 'lucide-react';
import { useToast } from '@/core/hooks/use-toast';
import { Hotel } from '@/core/types/api';
import { API_BASE_URL, apiClient } from '@/core/api/client';
import { copyText } from '@/core/lib/copyText';
import { useEffect, useState } from 'react';

interface GoogleHotelAdsTabProps {
  hotel: Hotel;
}

export function GoogleHotelAdsTab({ hotel }: GoogleHotelAdsTabProps) {
  const { toast } = useToast();
  const [isSaving, setIsSaving] = useState(false);
  const [settings, setSettings] = useState<any>(null);

  // Check if superadmin has enabled this feature for this hotel
  const isFeatureEnabled = !!(hotel as any).feature_google_ads;

  useEffect(() => {
    if (!isFeatureEnabled) return; // Don't fetch if feature not enabled
    apiClient.get('/integration/settings')
      .then(res => setSettings(res))
      .catch(console.error);
  }, [isFeatureEnabled]);

  const handleUpdate = (field: string, value: any) => {
    setSettings((prev: any) => ({ ...prev, [field]: value }));
  };

  const handleSave = async () => {
    try {
      setIsSaving(true);
      await apiClient.put('/integration/settings', {
        google_hotel_ads_enabled: settings?.google_hotel_ads_enabled,
        google_hotel_center_id: settings?.google_hotel_center_id
      });
      toast({ title: 'Settings saved', description: 'Google Hotel Ads settings updated.' });
    } catch (error: any) {
      toast({ variant: 'destructive', title: 'Error', description: error?.message || 'Failed to save settings.' });
    } finally {
      setIsSaving(false);
    }
  };

  const copyToClipboard = async (text: string) => {
    if (await copyText(text)) toast({ title: 'Copied to clipboard' });
    else toast({ variant: 'destructive', title: 'Could not copy', description: 'Please select the text and copy it.' });
  };

  const feedUrl = new URL(`${API_BASE_URL}/google/feed`, window.location.origin).href;
  const hotelListUrl = `${feedUrl}/hotels.xml`;
  const landingPagesUrl = `${feedUrl}/pos.xml`;

  return (
    <TabsContent value="google-hotel-ads" className="space-y-6 mt-0">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Globe className="h-5 w-5 text-blue-500" />
            Google Hotel Ads Integration
          </CardTitle>
          <CardDescription>
            List your property in the Google Hotel Center feed. Live prices are not sent to Google yet.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {/* Feature not enabled by superadmin — show locked state */}
          {!isFeatureEnabled ? (
            <div className="flex flex-col items-center justify-center py-12 text-center gap-4">
              <div className="w-14 h-14 rounded-2xl bg-muted flex items-center justify-center">
                <Lock className="w-7 h-7 text-muted-foreground" />
              </div>
              <div>
                <p className="font-semibold text-foreground">Google Hotel Ads Not Enabled</p>
                <p className="text-sm text-muted-foreground mt-1 max-w-sm">
                  This feature needs to be activated for your property by Staybooker. Contact support to get started.
                </p>
              </div>
              <Button
                variant="outline"
                onClick={() => window.open('mailto:support@staybooker.ai?subject=Enable%20Google%20Hotel%20Ads', '_blank')}
                className="gap-2"
              >
                <Globe className="w-4 h-4" />
                Contact Support to Enable
              </Button>
            </div>
          ) : (
            /* Feature enabled — show full config */
            <div className="space-y-6">
              <div className="flex items-center justify-between border-b pb-4">
                <div>
                  <Label className="text-base">Enable Google Hotel Ads</Label>
                  <p className="text-sm text-muted-foreground">Turn on XML feeds for Google Hotel Center</p>
                </div>
                {settings ? (
                  <Switch
                    checked={settings.google_hotel_ads_enabled || false}
                    onCheckedChange={(c) => handleUpdate('google_hotel_ads_enabled', c)}
                  />
                ) : (
                  <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
                )}
              </div>

              {settings?.google_hotel_ads_enabled && (
                <div className="space-y-4 pt-2">
                  <div className="space-y-2">
                    <Label>Google Hotel Center Account ID</Label>
                    <Input
                      placeholder="e.g. 123456789"
                      value={settings.google_hotel_center_id || ''}
                      onChange={(e) => handleUpdate('google_hotel_center_id', e.target.value)}
                    />
                    <p className="text-xs text-muted-foreground">The ID of your Google Hotel Center account.</p>
                  </div>

                  <div className="space-y-4 mt-6 bg-muted/30 p-4 rounded-lg border">
                    <h4 className="font-medium">Integration URLs</h4>
                    <p className="text-sm text-muted-foreground">Provide these URLs to Google Hotel Center for data synchronization.</p>

                    <div className="space-y-2">
                      <Label>Hotel List Feed URL (XML)</Label>
                      <div className="flex gap-2">
                        <Input readOnly value={hotelListUrl} className="bg-muted" />
                        <Button variant="outline" size="icon" onClick={() => copyToClipboard(hotelListUrl)}>
                          <Copy className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>

                    <div className="space-y-2">
                      <Label>Landing Pages Feed URL (XML)</Label>
                      <div className="flex gap-2">
                        <Input readOnly value={landingPagesUrl} className="bg-muted" />
                        <Button variant="outline" size="icon" onClick={() => copyToClipboard(landingPagesUrl)}>
                          <Copy className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <div className="flex justify-end pt-4">
                <Button onClick={handleSave} disabled={isSaving || !settings}>
                  {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Save Configuration
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </TabsContent>
  );
}
