// Auth API Service - Supabase Registration
import { apiClient } from './client';
import { User } from '@/core/types/api';
import { supabase } from '@/core/lib/supabase';

export interface RegisterResponse {
  message: string;
  user: User;
  hotel?: any;
}

export const authApi = {
  /**
   * Onboarding - Hotel setup after signup/login.
   *
   * NOTE: `register` and `registerFull` used to live here, pointing at
   * /auth/register and /auth/register-full. Neither route exists on the
   * backend (self-signup was replaced by the invite-only /request-access
   * flow) and nothing called them, so they were removed rather than left
   * as a trap for the next caller.
   */
  onboarding: async (hotelName: string): Promise<RegisterResponse> => {
    return apiClient.post<RegisterResponse>('/auth/onboarding', {
      name: '', // Required by schema but not used
      hotel_name: hotelName,
    });
  },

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
