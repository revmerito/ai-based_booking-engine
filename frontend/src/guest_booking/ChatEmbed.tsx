import { useParams } from 'react-router-dom';
import { ChatWidget } from '@/guest_booking/components/public/ChatWidget';
import { useEffect } from 'react';

export default function ChatEmbed() {
    const { hotelSlug } = useParams();

    // Transparent Body for Iframe
    useEffect(() => {
        document.body.style.backgroundColor = 'transparent';
        document.documentElement.style.backgroundColor = 'transparent';
        document.body.style.overflow = 'hidden';
        document.documentElement.style.overflow = 'hidden';
        return () => {
            document.body.style.backgroundColor = '';
            document.documentElement.style.backgroundColor = '';
            document.body.style.overflow = '';
            document.documentElement.style.overflow = '';
        };
    }, []);

    return (
        <div className="h-screen w-screen bg-transparent pointer-events-none">
            {/* pointer-events-none lets clicks pass through the empty iframe space */}
            <div className="pointer-events-auto">
                <ChatWidget hotelSlug={hotelSlug || ''} />
            </div>
        </div>
    );
}
