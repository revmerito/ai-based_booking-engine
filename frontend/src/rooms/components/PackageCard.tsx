import { Edit, Trash2, Package, Check, CalendarRange } from 'lucide-react';
import { Card, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { RatePlan } from '@/core/types/api';
import { cn } from '@/core/lib/utils';
import { useMoney } from '@/core/hooks/useMoney';

interface PackageCardProps {
  pkg: RatePlan;
  onEdit: (pkg: RatePlan) => void;
  onDelete: (id: string) => void;
}

export function PackageCard({ pkg, onEdit, onDelete }: PackageCardProps) {
  const { money } = useMoney();
  const formatCurrency = money;

  // Savings = market (strike-through) price minus the actual add-on price.
  const addOn = pkg.price_adjustment ?? 0;
  const savings = pkg.market_price && pkg.market_price > addOn ? pkg.market_price - addOn : 0;

  const fmtDate = (d?: string | null) =>
    d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : null;
  const validFrom = fmtDate(pkg.valid_from);
  const validTo = fmtDate(pkg.valid_to);
  const validityLabel = validFrom && validTo
    ? `${validFrom} – ${validTo}`
    : validFrom
      ? `From ${validFrom}`
      : validTo
        ? `Until ${validTo}`
        : null;

  return (
    <Card className="overflow-hidden group hover:shadow-md transition-all duration-200 border border-border bg-background rounded-xl relative">
      <CardHeader className="p-0 relative">
        <div className="h-24 bg-muted/30 flex items-center justify-center relative overflow-hidden border-b border-border">
          <div className="w-12 h-12 rounded-lg bg-background flex items-center justify-center shadow-sm border border-border group-hover:scale-105 transition-transform">
            <Package className="h-6 w-6 text-indigo-600" />
          </div>
        </div>

        <div className="absolute top-3 right-3 flex gap-2">
            {savings > 0 && (
              <Badge className="text-[10px] font-bold px-2 py-0.5 border-none bg-amber-500 hover:bg-amber-600">
                Save {formatCurrency(savings)}
              </Badge>
            )}
            <Badge variant={pkg.is_active ? "default" : "secondary"} className={cn(
                "text-[10px] font-bold px-2 py-0.5 border-none",
                pkg.is_active ? "bg-green-500 hover:bg-green-600" : "bg-slate-200 text-muted-foreground"
            )}>
                {pkg.is_active ? 'Active' : 'Paused'}
            </Badge>
        </div>
      </CardHeader>

      <CardContent className="p-5">
        <div className="flex justify-between items-start mb-2">
          <h3 className="text-lg font-bold text-foreground group-hover:text-indigo-600 transition-colors">{pkg.name}</h3>
        </div>
        
        <p className="text-xs font-medium text-muted-foreground line-clamp-2 mb-5 min-h-[32px]">
          {pkg.description || 'No description provided for this package.'}
        </p>

        <div className="space-y-3">
          <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider">Package Inclusions</p>
          
          <div className="flex flex-wrap gap-1.5">
            {(pkg.package_items || []).slice(0, 3).map((item, idx) => (
              <div key={idx} className="flex items-center gap-1.5 bg-muted/30 border border-border px-2 py-1 rounded-md">
                <Check className="h-3 w-3 text-green-600" />
                <span className="text-[10px] font-medium text-muted-foreground">{item}</span>
              </div>
            ))}
            {(pkg.package_items || []).length > 3 && (
              <div className="px-2 py-1 rounded-md bg-indigo-50 text-[10px] font-bold text-indigo-600">
                +{(pkg.package_items || []).length - 3} More
              </div>
            )}
          </div>

          {validityLabel && (
            <div className="flex items-center gap-1.5 pt-1">
              <CalendarRange className="h-3 w-3 text-muted-foreground" />
              <span className="text-[10px] font-medium text-muted-foreground">Valid {validityLabel}</span>
            </div>
          )}
        </div>
      </CardContent>

      <CardFooter className="p-5 pt-0 flex items-center justify-between border-t border-slate-50 mt-2">
        <div className="flex flex-col pt-3">
            <span className="text-[9px] uppercase font-bold text-muted-foreground tracking-wider mb-0.5">Package Add-on</span>
            <div className="flex items-baseline gap-1">
                <span className="text-lg font-bold text-indigo-600">
                    +{formatCurrency(pkg.price_adjustment ?? 0)}
                </span>
                <span className="text-[10px] font-medium text-muted-foreground">/night</span>
            </div>
        </div>

        <div className="flex gap-2 pt-3">
            <Button 
                variant="outline" 
                size="icon" 
                className="h-8 w-8 rounded-lg text-muted-foreground hover:text-indigo-600 hover:bg-indigo-50 border-border" 
                onClick={() => onEdit(pkg)}
            >
                <Edit className="h-4 w-4" />
            </Button>
            <Button 
                variant="outline" 
                size="icon" 
                className="h-8 w-8 rounded-lg text-muted-foreground hover:text-red-600 hover:bg-red-50 border-border" 
                onClick={() => onDelete(pkg.id)}
            >
                <Trash2 className="h-4 w-4" />
            </Button>
        </div>
      </CardFooter>
    </Card>
  );
}
