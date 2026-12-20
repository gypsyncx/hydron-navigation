/**
 * Supabase bağlantısı (üyelik, gruplar, konum paylaşımı).
 * Anon/publishable anahtar herkese açık olacak şekilde tasarlanmıştır; güvenlik
 * veritabanındaki satır düzeyi kurallarla sağlanır (backend/supabase-schema.sql).
 * service_role anahtarını asla buraya koymayın.
 */
const local = (() => { try { return JSON.parse(localStorage.getItem('hydron.supabase') || 'null'); } catch { return null; } })();
export const SUPABASE_URL = local?.url || 'https://sfzmysstrdsqcgiokplb.supabase.co';
export const SUPABASE_KEY = local?.key || 'sb_publishable_tNpNRagnMV6QOBNH0_1nKQ_J5mbm0zJ';
