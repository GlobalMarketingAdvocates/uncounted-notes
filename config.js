// Uncounted public frontend config.
// The Supabase publishable/anon key is PUBLIC by design — row-level
// security protects the data. Never put service-role, Stripe, or AI
// secrets here; those live only in Supabase edge-function secrets.
// Empty values = guest/local mode (IndexedDB only), clearly labeled in-app.
window.UNCOUNTED_CONFIG = {
  // Brand name is OPEN (James, Dec 13) — rename here first; static
  // landing copy in index.html also mentions it (see README rename note).
  appName: "Uncounted",
  supabaseUrl: "https://cwjddymusafiavdbazfc.supabase.co",
  supabaseAnonKey: "sb_publishable_LFlxaGi2UVtIIbKgHrK6KA_NhKqON1g"
};
