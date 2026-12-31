// Main Application Sidebar — Professional Light Design with Dark Mode
import { useEffect, useState } from 'react';
import { canOpenPath } from '@/core/lib/rolePermissions';
import { useHotelPath } from '@/core/lib/hotelPath';
import {
  LayoutDashboard, Bed, IndianRupee, Calendar, BookOpen,
  Users, CreditCard, Settings, LogOut, Building2, Plug,
  Sparkles, Link2, TrendingUp, Bot, LineChart, Percent, Star, Gift,
  Zap, Send, FileBarChart2, ChevronRight, type LucideIcon,
} from 'lucide-react';
import { NavLink } from '@/components/layout/NavLink';
import { useAuth } from '@/core/contexts/AuthContext';
import { cn } from '@/core/lib/utils';
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup,
  SidebarGroupContent, SidebarHeader,
  SidebarMenu, SidebarMenuButton, SidebarMenuItem,
  SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem, useSidebar,
} from '@/components/ui/sidebar';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';

type NavItem = { title: string; url: string; icon: LucideIcon };
type NavGroup = { title: string; icon: LucideIcon; items: NavItem[] };

// The menu stays short: pages used all day are direct links, the rest sit
// inside a group. A group with a single allowed page shows as that page.
const NAV: (NavItem | NavGroup)[] = [
  { title: 'Brand Console', url: '/chain/dashboard', icon: Building2 },
  { title: 'Dashboard', url: '/dashboard', icon: LayoutDashboard },
  { title: 'AI Assistant', url: '/agent', icon: Bot },
  { title: 'Bookings', icon: BookOpen, items: [
    { title: 'All Bookings', url: '/bookings', icon: BookOpen },
    { title: 'Calendar', url: '/availability', icon: Calendar },
    { title: 'Guests', url: '/guests', icon: Users },
    { title: 'Payments', url: '/payments', icon: CreditCard },
  ] },
  { title: 'Rooms & Rates', icon: Bed, items: [
    { title: 'Rooms', url: '/rooms', icon: Bed },
    { title: 'Rate Plans', url: '/rates', icon: IndianRupee },
    { title: 'Dynamic Pricing', url: '/revenue/pricing', icon: Zap },
    { title: 'Rate Shopper', url: '/rate-shopper', icon: TrendingUp },
    { title: 'Taxes', url: '/taxes', icon: Percent },
    { title: 'Channel Manager', url: '/channel-settings', icon: Link2 },
  ] },
  { title: 'Marketing', icon: Gift, items: [
    { title: 'Loyalty & Upsells', url: '/loyalty', icon: Gift },
    { title: 'Add-on Upsells', url: '/addons', icon: Sparkles },
    { title: 'Guest Recovery', url: '/revenue/recovery', icon: Send },
    { title: 'Google Reviews', url: '/reviews', icon: Star },
  ] },
  { title: 'Reports', icon: LineChart, items: [
    { title: 'Analytics', url: '/analytics', icon: LineChart },
    { title: 'BI Report', url: '/reports', icon: FileBarChart2 },
  ] },
  { title: 'Settings', icon: Settings, items: [
    { title: 'Hotel Settings', url: '/settings', icon: Settings },
    { title: 'Integration', url: '/integration', icon: Plug },
  ] },
];

const rowClass = (active: boolean) => cn(
  'h-9 rounded-lg transition-colors px-2.5 gap-2.5 text-sm font-medium',
  active
    ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-400'
    : 'text-muted-foreground hover:bg-muted/30 dark:hover:bg-slate-800 hover:text-foreground dark:hover:text-slate-200',
);

export function AppSidebar() {
  const { state, isMobile } = useSidebar();
  const { page, to } = useHotelPath();
  const { user, hotel, logout } = useAuth();
  // On phones the menu opens as a full panel, never as icons only.
  const collapsed = state === 'collapsed' && !isMobile;

  const isActive = (path: string) => page === path || page.startsWith(path + '/');

  const userInitials = user?.name
    ?.split(' ')
    .map((n) => n[0])
    .join('')
    .toUpperCase()
    .slice(0, 2) || 'U';

  const isAllowed = (item: NavItem) =>
    item.url.startsWith('/chain') ? !!user?.chain_id : canOpenPath(user, hotel, item.url);
  const nav = NAV.flatMap((entry): (NavItem | NavGroup)[] => {
    if ('url' in entry) return isAllowed(entry) ? [entry] : [];
    const items = entry.items.filter(isAllowed);
    return items.length > 1 ? [{ ...entry, items }] : items;
  });

  // One group is open at a time; opening a page opens its group.
  const currentGroup = NAV.find((e) => 'items' in e && e.items.some((i) => isActive(i.url)))?.title ?? null;
  const [openGroup, setOpenGroup] = useState(currentGroup);
  useEffect(() => setOpenGroup(currentGroup), [currentGroup]);

  return (
    <Sidebar
      collapsible="icon"
      className="border-r border-border dark:border-slate-800 bg-background dark:bg-slate-900"
    >
      {/* Hotel Logo & Name */}
      <SidebarHeader className="px-4 py-4 border-b border-border dark:border-slate-800">
        <div className="flex items-center gap-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm overflow-hidden">
            {hotel?.logo_url ? (
              <img src={hotel.logo_url} alt="Logo" className="h-full w-full object-cover" />
            ) : (
              <Building2 className="h-4 w-4" />
            )}
          </div>
          {!collapsed && (
            <div className="flex flex-col overflow-hidden">
              <span className="truncate text-sm font-semibold text-foreground dark:text-white leading-none mb-0.5">
                {hotel?.name || 'Staybooker'}
              </span>
              <span className="truncate text-[10px] font-medium text-muted-foreground dark:text-muted-foreground uppercase tracking-wider">
                {user?.role === 'SUPER_ADMIN' ? 'Super Admin' : user?.role || 'Admin'}
              </span>
            </div>
          )}
        </div>
      </SidebarHeader>

      {/* Main Navigation */}
      <SidebarContent className="px-2 py-3 scrollbar-thin overflow-y-auto">
        <SidebarGroup className="p-0">
          <SidebarGroupContent>
            <SidebarMenu className="gap-0.5">
              {nav.map((entry) => {
                if ('url' in entry) {
                  const active = isActive(entry.url);
                  return (
                    <SidebarMenuItem key={entry.title}>
                      <SidebarMenuButton asChild isActive={active} tooltip={entry.title} className={rowClass(active)}>
                        <NavLink to={to(entry.url)}>
                          <entry.icon className="h-4 w-4 shrink-0" />
                          <span>{entry.title}</span>
                        </NavLink>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                }
                const active = entry.title === currentGroup;
                if (collapsed) {
                  return (
                    <SidebarMenuItem key={entry.title}>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <SidebarMenuButton isActive={active} aria-label={entry.title} title={entry.title} className={rowClass(active)}>
                            <entry.icon className="h-4 w-4 shrink-0" />
                          </SidebarMenuButton>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent side="right" align="start">
                          <DropdownMenuLabel>{entry.title}</DropdownMenuLabel>
                          {entry.items.map((item) => (
                            <DropdownMenuItem key={item.url} asChild>
                              <NavLink to={to(item.url)} className={cn('gap-2', isActive(item.url) && 'text-indigo-700 dark:text-indigo-400')}>
                                <item.icon className="h-4 w-4" />
                                {item.title}
                              </NavLink>
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </SidebarMenuItem>
                  );
                }
                const open = openGroup === entry.title;
                return (
                  <SidebarMenuItem key={entry.title}>
                    <SidebarMenuButton
                      aria-expanded={open}
                      onClick={() => setOpenGroup(open ? null : entry.title)}
                      // The page itself is marked inside the open group.
                      className={rowClass(active && !open)}
                    >
                      <entry.icon className="h-4 w-4 shrink-0" />
                      <span className="flex-1">{entry.title}</span>
                      <ChevronRight className={cn('h-4 w-4 shrink-0 transition-transform', open && 'rotate-90')} />
                    </SidebarMenuButton>
                    {open && (
                      <SidebarMenuSub className="mr-0 pr-0 py-1">
                        {entry.items.map((item) => (
                          <SidebarMenuSubItem key={item.url}>
                            <SidebarMenuSubButton asChild isActive={isActive(item.url)} className={cn(rowClass(isActive(item.url)), 'h-8')}>
                              <NavLink to={to(item.url)}><span>{item.title}</span></NavLink>
                            </SidebarMenuSubButton>
                          </SidebarMenuSubItem>
                        ))}
                      </SidebarMenuSub>
                    )}
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>


      {/* User Footer */}
      <SidebarFooter className="p-3 border-t border-border dark:border-slate-800">
        <div className={cn(
          'flex items-center gap-2.5 p-2 rounded-lg hover:bg-muted/30 dark:hover:bg-slate-800 transition-colors',
          collapsed ? 'justify-center' : ''
        )}>
          <Avatar className="h-7 w-7 shrink-0 rounded-lg">
            <AvatarImage src={user?.avatar_url} />
            <AvatarFallback className="bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold rounded-lg">
              {userInitials}
            </AvatarFallback>
          </Avatar>
          {!collapsed && (
            <>
              <div className="flex flex-1 flex-col overflow-hidden min-w-0">
                <span className="truncate text-xs font-semibold text-foreground dark:text-white">
                  {user?.name || 'User'}
                </span>
                <span className="truncate text-[10px] text-muted-foreground dark:text-muted-foreground">
                  {user?.email || ''}
                </span>
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 text-muted-foreground hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 rounded-lg"
                onClick={logout}
              >
                <LogOut className="h-3.5 w-3.5" />
              </Button>
            </>
          )}
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}

export default AppSidebar;
