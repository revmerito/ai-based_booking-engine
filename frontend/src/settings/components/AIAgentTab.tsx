import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Sparkles, ShieldCheck, AlertCircle, CheckCircle2 } from 'lucide-react';
import { Hotel } from '@/core/types/api';

/**
 * AI Agent status — HOTELIER-FACING, read-only. The feature and its provider
 * credentials are managed by Staybooker in the Super Admin console.
 */
export function AIAgentTab({ hotel }: { hotel: Hotel }) {
  const { feature_ai_agent: isAIEnabled, has_ai_key: hasAIKey, ai_provider: aiProvider, ai_model: aiModel } =
    hotel as Hotel & { feature_ai_agent?: boolean; has_ai_key?: boolean; ai_provider?: string; ai_model?: string };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Sparkles className="h-5 w-5 text-primary" />
                WhatsApp AI Agent
              </CardTitle>
              <CardDescription>
                The AI agent chats with guests, answers questions and sends booking links on WhatsApp. Staybooker turns it on or off for your property.
              </CardDescription>
            </div>
            <div className="flex items-center space-x-2">
              <Label className="font-semibold flex items-center gap-2">
                {isAIEnabled ? "Active" : "Disabled"}
              </Label>
            </div>
          </div>
        </CardHeader>

        {isAIEnabled && (
          <CardContent className="space-y-6 pt-0 mt-4 border-t">
            {hasAIKey ? (
              <div className="bg-emerald-50 dark:bg-emerald-950/30 p-4 rounded-lg flex items-start gap-3 mt-4 text-sm text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="w-5 h-5 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium mb-1">AI Provider Configured</p>
                  <p>
                    Your AI agent is connected to <strong>{aiProvider || 'the platform default provider'}</strong>
                    {aiModel ? <> using <code className="bg-emerald-100 dark:bg-emerald-900/50 px-1 rounded">{aiModel}</code></> : null}.
                    Provider credentials are securely managed by your platform admin.
                  </p>
                </div>
              </div>
            ) : (
              <div className="bg-amber-50 dark:bg-amber-950/30 p-4 rounded-lg flex items-start gap-3 mt-4 text-sm text-amber-800 dark:text-amber-300">
                <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium mb-1">Provider not configured yet</p>
                  <p>
                    You've enabled the AI Agent, but no AI provider credentials have been
                    configured for this property. Your platform admin can set this up — once
                    configured, this widget will go live.
                  </p>
                </div>
              </div>
            )}

            <div className="bg-slate-50 dark:bg-slate-900/50 p-4 rounded-lg flex items-start gap-3 text-sm text-slate-700 dark:text-slate-300">
              <ShieldCheck className="w-5 h-5 flex-shrink-0 mt-0.5" />
              <div>
                <p className="font-medium mb-1">Why you don't see API keys here</p>
                <p>
                  AI provider credentials are shared across all hotels on your platform
                  subscription and are managed centrally for security. To request a change,
                  contact your platform admin.
                </p>
              </div>
            </div>
          </CardContent>
        )}
      </Card>
    </div>
  );
}
