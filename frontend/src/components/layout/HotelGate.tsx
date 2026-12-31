import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Building2, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { apiClient } from '@/core/api/client';
import { impersonationToken } from '@/core/api/impersonation';
import { useAuth } from '@/core/contexts/AuthContext';
import { isHotelLink } from '@/core/lib/hotelPath';

type Property = { id: string; name: string; slug: string };

const Screen = ({ children }: { children: React.ReactNode }) => (
  <div className="flex min-h-screen w-full items-center justify-center bg-muted/30 p-6">
    <div className="flex max-w-md flex-col items-center gap-3 rounded-2xl border border-border bg-card px-8 py-8 text-center shadow-sm">
      {children}
    </div>
  </div>
);

/**
 * Shown instead of the dashboard while the address names another hotel than the
 * one that is open. Opens it if this login has it; the API checks that again.
 * No page of either hotel is on screen meanwhile.
 */
export function HotelGate({ hotelSlug }: { hotelSlug: string }) {
  const { hotel, refreshHotel } = useAuth();
  const queryClient = useQueryClient();
  const [opening, setOpening] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const started = useRef(false);

  const { data: properties = [], isFetching, isError, refetch } = useQuery<Property[]>({
    queryKey: ['properties'],
    queryFn: () => apiClient.get<Property[]>('/properties'),
    // The saved list may be older than a hotel that was just added.
    refetchOnMount: 'always',
  });
  // Staff "Login As" opens one hotel only.
  const target = impersonationToken() ? undefined : properties.find((p) => isHotelLink(p, hotelSlug));

  const open = async (property: Property) => {
    started.current = true;
    setFailed(false);
    setOpening(property.name);
    try {
      await apiClient.post(`/properties/switch/${property.id}`, {});
      // Nothing loaded for the old hotel may show up in the new one.
      queryClient.clear();
      if (!(await refreshHotel())) throw new Error('Hotel did not load');
    } catch {
      setOpening(null);
      setFailed(true);
    }
  };

  useEffect(() => {
    if (target && !started.current) void open(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  if (failed || (isError && !opening)) {
    return (
      <Screen>
        <h1 className="text-lg font-bold text-foreground">Could not open this hotel</h1>
        <p className="text-sm text-muted-foreground">Please check your connection and try again.</p>
        <Button onClick={() => (target ? open(target) : refetch())}>Try again</Button>
      </Screen>
    );
  }
  if (opening || target || isFetching) {
    return (
      <Screen>
        <Loader2 className="h-8 w-8 animate-spin text-indigo-600" />
        <p className="text-sm font-semibold text-foreground">Opening {opening || target?.name || 'hotel'}…</p>
      </Screen>
    );
  }
  // The same words whether or not such a hotel exists.
  return (
    <Screen>
      <Building2 className="h-8 w-8 text-muted-foreground" />
      <h1 className="text-lg font-bold text-foreground">This hotel is not on your login</h1>
      <p className="text-sm text-muted-foreground">Check the link, or ask the hotel owner to give you access.</p>
      <Button asChild>
        <Link to="/dashboard" replace>{hotel?.name ? `Go to ${hotel.name}` : 'Go to my dashboard'}</Link>
      </Button>
    </Screen>
  );
}

/** Another tab opened another hotel. Nothing was saved from this one. */
export function HotelChangedElsewhere() {
  const { hotel } = useAuth();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const resume = async () => {
    setBusy(true);
    try {
      await apiClient.post(`/properties/switch/${hotel!.id}`, {});
      queryClient.clear();
      window.location.reload();
    } catch {
      setBusy(false);
    }
  };
  return (
    <Screen>
      <Building2 className="h-8 w-8 text-muted-foreground" />
      <h1 className="text-lg font-bold text-foreground">Another hotel is open in a different tab</h1>
      <p className="text-sm text-muted-foreground">
        To keep the hotels apart, this tab was paused. Your last change here may not have been saved.
      </p>
      <Button onClick={resume} disabled={busy}>
        {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Continue with {hotel?.name || 'this hotel'}
      </Button>
    </Screen>
  );
}
