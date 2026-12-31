import { Save, Loader2, Globe, Palette, Upload, Image, Mail, MessageSquare, Shield, Lock } from 'lucide-react';
import { Separator } from '@/components/ui/separator';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { TabsContent } from '@/components/ui/tabs';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/core/hooks/use-toast';
import { apiClient } from '@/core/api/client';


export function PoliciesTab({ formData, handleUpdate, handleSave, isSaving, hotel }: any) {
  const { toast } = useToast();
  return (
    <>
          <TabsContent value="policies" className="space-y-6 mt-0">
            <Card>
              <CardHeader>
                <CardTitle>Hotel Policies</CardTitle>
                <CardDescription>
                  Define your hotel's rules and terms for guests
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <div className="grid gap-6">
                  <div className="space-y-2">
                    <Label htmlFor="cancellation_policy">Cancellation Policy</Label>
                    <Textarea
                      id="cancellation_policy"
                      placeholder="e.g. Free cancellation up to 24 hours before arrival..."
                      value={formData.settings.cancellation_policy}
                      onChange={(e) => handleUpdate('settings', 'cancellation_policy', e.target.value)}
                      className="min-h-[100px]"
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="cancellation_mode">Cancellation Mode</Label>
                    <Select
                      value={formData.settings.cancellation_mode || 'instant'}
                      onValueChange={(val) => handleUpdate('settings', 'cancellation_mode', val)}
                    >
                      <SelectTrigger id="cancellation_mode" className="w-full">
                        <SelectValue placeholder="Select cancellation mode" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="instant">Instant Self-Cancellation (Guests cancel immediately)</SelectItem>
                        <SelectItem value="request">Approval-Based Request (Requires manager approval)</SelectItem>
                        <SelectItem value="disabled">No Online Cancellation (Guest must contact the hotel)</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      Choose whether guests cancel instantly online, send a request your staff approves in Bookings, or cannot cancel online at all (they see your contact details instead). What a late cancellation costs is set per rate plan in Rates.
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="free_cancellation_grace_minutes">Free Cancellation Grace Period (minutes)</Label>
                    <Input
                      id="free_cancellation_grace_minutes"
                      type="number"
                      min={0}
                      max={1440}
                      step={1}
                      placeholder="0"
                      value={formData.settings.free_cancellation_grace_minutes ?? 0}
                      onChange={(e) => {
                        const v = Math.round(Number(e.target.value));
                        handleUpdate('settings', 'free_cancellation_grace_minutes', Number.isFinite(v) ? Math.min(1440, Math.max(0, v)) : 0);
                      }}
                      className="w-40"
                    />
                    <p className="text-xs text-muted-foreground">
                      A guest who cancels within this many minutes of booking pays no cancellation fee, even if the rate's free-cancellation deadline has passed (for example a same-day booking). Applies to all rates, including non-refundable. 0 = off.
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="payment_mode">Online Payment Mode</Label>
                    <Select
                      value={formData.settings.payment_mode || 'both'}
                      onValueChange={(val) => handleUpdate('settings', 'payment_mode', val)}
                    >
                      <SelectTrigger id="payment_mode" className="w-full">
                        <SelectValue placeholder="Select payment mode" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="online_only">Pay Now Only (Razorpay online payment required)</SelectItem>
                        <SelectItem value="property_only">Pay at Property Only (No online payment)</SelectItem>
                        <SelectItem value="both">Both Options (Guest can choose)</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      Control how guests can pay on the public booking page. "Both" lets guests choose between paying online now or at the property.
                    </p>
                    {formData.settings.payment_mode === 'online_only' && !hotel?.settings?.razorpay_key_id && (
                      <p role="alert" className="text-xs font-medium text-amber-700 dark:text-amber-400">
                        Razorpay is not connected for this hotel, so guests cannot book with this option. Ask Staybooker to connect it first.
                      </p>
                    )}
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="payment_policy">Payment Policy</Label>
                    <Textarea
                      id="payment_policy"
                      placeholder="e.g. 50% deposit required at booking..."
                      value={formData.settings.payment_policy}
                      onChange={(e) => handleUpdate('settings', 'payment_policy', e.target.value)}
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="child_policy">Child & Extra Bed Policy</Label>
                    <Textarea
                      id="child_policy"
                      placeholder="e.g. Children under 5 stay for free..."
                      value={formData.settings.child_policy}
                      onChange={(e) => handleUpdate('settings', 'child_policy', e.target.value)}
                    />
                  </div>

                  <Separator />

                  <div className="space-y-2">
                    <Label htmlFor="privacy_policy">Privacy Policy</Label>
                    <Textarea
                      id="privacy_policy"
                      placeholder="How you handle guest data..."
                      value={formData.settings.privacy_policy}
                      onChange={(e) => handleUpdate('settings', 'privacy_policy', e.target.value)}
                      className="min-h-[150px]"
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="terms_conditions">Terms & Conditions</Label>
                    <Textarea
                      id="terms_conditions"
                      placeholder="Booking terms guests agree to..."
                      value={formData.settings.terms_conditions}
                      onChange={(e) => handleUpdate('settings', 'terms_conditions', e.target.value)}
                      className="min-h-[150px]"
                    />
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="important_info">Important Information</Label>
                    <Textarea
                      id="important_info"
                      placeholder="e.g. Construction nearby, parking rules..."
                      value={formData.settings.important_info}
                      onChange={(e) => handleUpdate('settings', 'important_info', e.target.value)}
                    />
                  </div>
                </div>

                <div className="flex justify-end mt-6">
                  <Button onClick={handleSave} disabled={isSaving} className="gap-2">
                    {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                    Save Policies
                  </Button>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* Property Gallery */}

    </>
  );
}
