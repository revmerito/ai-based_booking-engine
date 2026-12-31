import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { TabsContent } from '@/components/ui/tabs';
import { Globe } from 'lucide-react';

// The rates feed (/google/feed/ari.xml) still returns no prices, so there is
// nothing a hotel could connect yet.
export function GoogleHotelAdsTab() {
  return (
    <TabsContent value="google-hotel-ads" className="space-y-6 mt-0">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Globe className="h-5 w-5 text-blue-500" />
            Google Hotel Ads
            <Badge variant="secondary">Coming soon</Badge>
          </CardTitle>
          <CardDescription>Show your live prices on Google Search and Maps.</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            We are still building this connection. There is nothing to set up yet.
          </p>
        </CardContent>
      </Card>
    </TabsContent>
  );
}
