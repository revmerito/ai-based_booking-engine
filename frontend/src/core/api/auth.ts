// Auth API Service - Supabase Registration
import { apiClient } from './client';
import { User } from '@/core/types/api';
import { supabase } from '@/core/lib/supabase';

export const authApi = {
  /**
   * Current user profile backend database se nikalne ke liye.
   */
  getCurrentUser: async (): Promise<User> => {
    return apiClient.get<User>('/users/me');
  },

  /**
   * Request password reset email using Supabase.
   */
  forgotPassword: async (email: string, captchaToken?: string): Promise<void> => {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/reset-password`,
      ...(captchaToken ? { captchaToken } : {}),
    });
    if (error) throw error;
  },

  /**
   * Reset password using the verification token/code and set a new password.
   */
  resetPassword: async (token: string, password: string): Promise<void> => {
    // Try verifying via OTP token_hash first (implicit flow recovery)
    const { error: otpError } = await supabase.auth.verifyOtp({
      token_hash: token,
      type: 'recovery',
    });

    if (otpError) {
      // Fallback to exchanging code for session (PKCE/code flow)
      const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(token);
      if (exchangeError) {
        throw new Error(otpError.message || exchangeError.message || 'Verification failed');
      }
    }

    // Now update user password since the session is established
    const { error: updateError } = await supabase.auth.updateUser({
      password,
    });

    if (updateError) {
      throw updateError;
    }
  },
};



export default authApi;
