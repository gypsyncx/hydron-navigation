/**
 * Supabase bağlantısı (üyelik, gruplar, konum paylaşımı).
 * Anon/publishable anahtar herkese açık olacak şekilde tasarlanmıştır; güvenlik
 * veritabanındaki satır düzeyi kurallarla sağlanır (backend/supabase-schema.sql).
 * service_role anahtarını asla buraya koymayın.
 */
const local = (() => { try { return JSON.parse(localStorage.getItem('hydron.supabase') || 'null'); } catch { return null; } })();
export const SUPABASE_URL = local?.url || '';
export const SUPABASE_KEY = local?.key || '';
