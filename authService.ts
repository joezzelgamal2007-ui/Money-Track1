import { Capacitor } from '@capacitor/core';
import type { AuthChangeEvent, Session, User } from '@supabase/supabase-js';
import { getSupabaseClient, isSupabaseConfigured } from './supabaseClient';

// التحقق الصارم من إن المدخل اسم مستخدم فقط وليس إيميل وتحويله في الخلفية
function formatUsernameOnly(username: string): string {
  const clean = username.trim().toLowerCase();
  if (!clean) {
    throw new Error('يرجى إدخال اسم المستخدم');
  }
  if (clean.includes('@')) {
    throw new Error('ممنوع إدخال بريد إلكتروني، اكتب اسم المستخدم فقط');
  }
  // التأكد إن اسم المستخدم حروف إنجليزية وأرقام وشرطة سفلية أو نقطة فقط
  if (!/^[a-z0-9._-]+$/.test(clean)) {
    throw new Error('اسم المستخدم يجب أن يحتوي على حروف إنجليزية أو أرقام فقط بدون مسافات');
  }
  return `${clean}@moneytrack.app`;
}

export function getAuthRedirectUrl(): string {
  if (Capacitor.isNativePlatform()) {
    return 'com.moneytrack.eg://auth/callback';
  }
  return window.location.origin + window.location.pathname;
}

export async function getCurrentSession(): Promise<Session | null> {
  if (!isSupabaseConfigured()) return null;
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.auth.getSession();
  if (error) return null;
  return data.session;
}

export async function getCurrentUser(): Promise<User | null> {
  const session = await getCurrentSession();
  return session?.user ?? null;
}

export async function signInWithPassword(username: string, password: string) {
  const supabase = getSupabaseClient();
  return supabase.auth.signInWithPassword({
    email: formatUsernameOnly(username),
    password
  });
}

export async function signUpWithPassword(username: string, password: string) {
  const supabase = getSupabaseClient();
  return supabase.auth.signUp({
    email: formatUsernameOnly(username),
    password,
    options: {
      emailRedirectTo: getAuthRedirectUrl()
    }
  });
}

export async function sendPasswordReset(username: string) {
  const supabase = getSupabaseClient();
  return supabase.auth.resetPasswordForEmail(formatUsernameOnly(username), {
    redirectTo: getAuthRedirectUrl()
  });
}

export async function signOutUser(): Promise<void> {
  if (!isSupabaseConfigured()) return;
  const supabase = getSupabaseClient();
  await supabase.auth.signOut();
}

export function subscribeAuthChanges(
  callback: (event: AuthChangeEvent, session: Session | null) => void
): () => void {
  if (!isSupabaseConfigured()) return () => {};
  const supabase = getSupabaseClient();
  const { data } = supabase.auth.onAuthStateChange(callback);
  return () => data.subscription.unsubscribe();
}