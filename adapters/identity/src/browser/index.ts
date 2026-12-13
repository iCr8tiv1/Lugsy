/**
 * Sign-in for LUGSY's web apps (technician app, office console). The apps know only AuthClient;
 * supabase.ts is the one place that names the identity provider (rule 9).
 */
export { AuthError, type AuthClient, type AuthSession } from './auth';
export { supabaseAuth } from './supabase';
