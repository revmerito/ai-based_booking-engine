import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { ChatWidget } from '@/guest_booking/components/public/ChatWidget';
import { PremiumLockNotice } from '@/settings/components/integration/PremiumLockNotice';

interface ChatWidgetTabProps {
    hotel: any;
    activeHotelSlug: string;
    copyToClipboard: (text: string) => void;
}

export const ChatWidgetTab = ({ hotel, activeHotelSlug, copyToClipboard }: ChatWidgetTabProps) => {
    const slug = activeHotelSlug || hotel?.slug || '';

    const snippet = `<!-- Staybooker Chat Widget -->
<script>
  (function() {
    var script = document.createElement('script');
    script.src = '${window.location.origin}/chat-loader.js';
    script.async = true;
    script.onload = function() {
      HotelierChat.init({ hotelSlug: '${slug}' });
    };
    document.head.appendChild(script);
  })();
</script>`;

    return (
        <div className="space-y-6">
            <Card>
                <CardHeader>
                    <CardTitle>Embed Chat Widget</CardTitle>
                    <CardDescription>Add an AI assistant to your website that answers guests and helps them book</CardDescription>
                </CardHeader>
                <CardContent>
                    {!hotel?.feature_guest_bot ? (
                        <PremiumLockNotice
                            title="The guest chat is not in your plan"
                            description="Upgrade to answer guest questions on your website and booking page day and night."
                            bullets={['Answers about rooms, prices and policies', 'Takes guests straight to checkout', 'Uses your logo and brand colour']}
                        />
                    ) : (
                        <div className="space-y-3">
                            <Label className="block">Embed Code</Label>
                            <pre className="p-4 bg-muted rounded-lg overflow-x-auto text-xs font-mono">{snippet}</pre>
                            <Button size="sm" variant="outline" onClick={() => copyToClipboard(snippet)}>Copy Code</Button>
                            <p className="text-xs text-muted-foreground">
                                Paste it once, just before the closing &lt;/body&gt; tag. If your site already has the Search Widget,
                                you don&apos;t need this: that widget brings the chat with it.
                            </p>
                        </div>
                    )}
                </CardContent>
            </Card>

            {hotel?.feature_guest_bot && slug && (
                <div className="border rounded-2xl overflow-hidden bg-muted/40 h-[660px] relative shadow-sm">
                    <div className="absolute inset-0 flex items-center justify-center p-8 text-center flex-col pointer-events-none">
                        <h2 className="text-2xl font-bold text-foreground mb-2">Live Preview</h2>
                        <p className="text-muted-foreground max-w-xs">Click the chat button to try it. The answers are real.</p>
                    </div>
                    <ChatWidget hotelSlug={slug} isStaticPreview={true} />
                </div>
            )}
        </div>
    );
};
