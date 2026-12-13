/**
 * What the jobs module needs from private file storage (ADR 0026). The apps wire a provider adapter
 * in; business code never names one. Links are short-lived and signed; nothing is public.
 */
export interface MediaStore {
  uploadUrl(o: { key: string; contentType: string; bytes: number; expiresInSeconds: number }): Promise<{ url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: Date }>;
  downloadUrl(key: string, expiresInSeconds: number): Promise<{ url: string; expiresAt: Date }>;
  head(key: string): Promise<{ bytes: number; contentType: string | null } | null>;
  remove(keys: readonly string[]): Promise<void>;
}
