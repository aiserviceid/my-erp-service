import { createClient } from '@supabase/supabase-js';

const DIRECT_SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || 'https://jgnyjgzwzksvheqhysye.supabase.co';
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || 'sb_publishable_q9maq-FDzXKyyEl27EQXUw_SbuEagqv';

const isBrowserOnWeb = typeof window !== 'undefined'
  && window.location.hostname !== 'localhost'
  && window.location.hostname !== '127.0.0.1'
  && window.location.protocol.startsWith('http');

const SUPABASE_URL = isBrowserOnWeb && DIRECT_SUPABASE_URL === 'https://jgnyjgzwzksvheqhysye.supabase.co'
  ? `${window.location.origin}/supabase`
  : DIRECT_SUPABASE_URL;

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
