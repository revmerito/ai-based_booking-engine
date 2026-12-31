import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Link } from 'react-router-dom';

interface BookingWidgetTabProps {
    slug: string;
    copyToClipboard: (text: string) => void;
}

export const BookingWidgetTab = ({ slug, copyToClipboard }: BookingWidgetTabProps) => {
    const link = `${window.location.origin}/book/${slug}/rooms`;

    return (
        <Card>
            <CardHeader>
                <CardTitle>Booking Page Link</CardTitle>
                <CardDescription>Share this link, or use it for a &quot;Book Now&quot; button on your website</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
                <div className="space-y-2">
                    <Label htmlFor="bookingLink">Direct Booking Link</Label>
                    <div className="flex gap-2">
                        <Input id="bookingLink" value={slug ? link : ''} readOnly />
                        <Button variant="outline" disabled={!slug} onClick={() => copyToClipboard(link)}>Copy</Button>
                    </div>
                </div>
                <Alert>
                    <AlertDescription>
                        To put a search bar on your website, or to change colours, promo codes, packages, flexible dates and
                        custom CSS, open the <Link to="/integration/search-widget" className="font-semibold underline">Search Widget</Link> tab.
                    </AlertDescription>
                </Alert>
            </CardContent>
        </Card>
    );
};
