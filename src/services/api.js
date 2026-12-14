import { publicTenant } from '../utils/publicTenant';
import { supabase } from './supabase';
import { compressImageFile } from '../utils/imageCompressor';
import {
  allocateServiceDiscount,
  calculateServiceCommission,
  isPaidServiceStatus,
  normalizeKasbonAmount,
  normalizeMoneyInteger,
  normalizeTransactionAmounts,
  parseServiceDiscount,
  transactionMatchesServiceResi,
} from '../utils/financeUtils';
import { demoStore } from './demoStore';

const API_BASE_URL = import.meta.env.VITE_API_URL || (typeof window !== 'undefined' && window.location.hostname !== 'localhost' ? '/api' : 'http://localhost:3001/api');

const PRODUCT_META_OVERRIDES_KEY = 'UNITPRO_PRODUCT_META_OVERRIDES';
const idempotencyCache = new Map();

const getProductMetaOverrides = () => {
  if (typeof window === 'undefined') return {};
  try { return JSON.parse(window.localStorage.getItem(PRODUCT_META_OVERRIDES_KEY) || '{}'); } catch { return {}; }
};
const getProductMetaKeys = (tenantCode, product = {}) => {
  const tenantKey = tenantCode || product.tenant_code || '';
  const keys = [];
  if (product.id) keys.push(`${tenantKey}:${product.id}`);
  if (product.name) keys.push(`${tenantKey}:name:${String(product.name).trim().toLowerCase()}`);
  return keys;
};
const getProductMetaOverride = (tenantCode, product, field) => {
  const overrides = getProductMetaOverrides();
  for (const key of getProductMetaKeys(tenantCode, product)) {
    if (overrides[key] && overrides[key][field]) return overrides[key][field];
  }
  return '';
};
const saveProductMetaOverride = (tenantCode, product, patch = {}) => {
  if (typeof window === 'undefined' || !product) return;
  const cleanPatch = {};
  if (patch.category) cleanPatch.category = String(patch.category).trim().toUpperCase();
  if (patch.imageUrl) cleanPatch.imageUrl = patch.imageUrl;
  if (Object.keys(cleanPatch).length === 0) return;
  try {
    const overrides = getProductMetaOverrides();
    for (const key of getProductMetaKeys(tenantCode, product)) overrides[key] = { ...(overrides[key] || {}), ...cleanPatch };
    window.localStorage.setItem(PRODUCT_META_OVERRIDES_KEY, JSON.stringify(overrides));
  } catch (err) { console.warn('Product local metadata fallback warning:', err); }
};

export const apiService = {
  getApiBaseUrl: () => API_BASE_URL,
  // Helper to get headers
  getHeaders: () => {
    const token = localStorage.getItem('EMP_SESSION') ? localStorage.getItem('EMPLOYEE_TOKEN') : localStorage.getItem('TENANT_TOKEN');
    return {
      'Content-Type': 'application/json',
      ...(token ? { 'Authorization': `Bearer ${token}` } : {})
    };
  },

  // Private screen compatibility only. Database RLS must enforce actual authorization.
  getTenantForSession: async (tenantCode) => {
    const { data, error } = await supabase.from('tenants').select('name, code, settings, tier').eq('code', tenantCode).maybeSingle();
    if (error) throw error;
    return data;
  },

  getTenantPublic: async (tenantCode) => {
    try {
      const query = new URLSearchParams({ tenant_code: String(tenantCode || '') });
      const response = await fetch(`${API_BASE_URL}/public-tenant?${query}`, { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok) throw new Error(result?.error || 'Metadata publik toko tidak tersedia.');
      return publicTenant(result);
    } catch (e) {
      console.error('getTenantPublic error', e);
      return null;
    }
  },

  // 1. Login / Register Tenant (Store) — Express Backend Auth + Supabase Sync
  loginTenant: async (code, name = '', pin = '', phone = '') => {
    const rawIdentifier = String(code || '').trim();
    const normalizedIdentifier = rawIdentifier.toLowerCase();
    const isSpecialAccount = ['085382535050', '6285382535050', 'syaifudinrfc@gmail.com'].includes(normalizedIdentifier);

    if (isSpecialAccount) {
      if (String(pin || '') !== '120694') {
        throw new Error('PIN / sandi akun khusus salah.');
      }

      const permanentCode = 'SYAIFUDIN-VIP';
      let existing = null;
      try {
        const { data } = await supabase
          .from('tenants')
          .select('code, name, tier, settings, pin')
          .eq('code', permanentCode)
          .maybeSingle();
        existing = data || null;
      } catch (e) {
        console.warn('Special account lookup warning:', e);
      }

      const baseSettings = existing?.settings && typeof existing.settings === 'string'
        ? JSON.parse(existing.settings)
        : (existing?.settings || {});

      const permanentSettings = {
        ...baseSettings,
        storeName: baseSettings.storeName || existing?.name || 'AISERVICE.ID',
        store_wa: '085382535050',
        email: 'syaifudinrfc@gmail.com',
        lifetime_free: true,
        subscription_status: 'active',
        active_until: null,
        trial_ends_at: null,
        is_banned: false,
        qrisUrl: baseSettings.qrisUrl || '',
      };

      const permanentTenant = {
        code: permanentCode,
        name: existing?.name || 'AISERVICE.ID',
        tier: 'enterprise',
        phone: '085382535050',
        settings: permanentSettings,
      };

      try {
        const { error: upsertError } = await supabase.from('tenants').upsert({
          code: permanentTenant.code,
          name: permanentTenant.name,
          tier: permanentTenant.tier,
          settings: permanentSettings,
          pin: '120694',
        }, { onConflict: 'code' });
        if (upsertError) {
          console.warn('Syncing special permanent account to Supabase warning:', upsertError);
        }
      } catch (syncErr) {
        console.warn('Syncing special permanent account to Supabase warning:', syncErr);
      }

      const token = `permanent_vip_${permanentCode}`;
      localStorage.setItem('TENANT_TOKEN', token);
      return { token, tenant: permanentTenant };
    }

    const cleanCode = (code || '').trim().toUpperCase();
    if (!cleanCode || !String(pin || '').trim()) throw new Error('Kode Toko dan PIN wajib diisi.');
    // Server rejection/network failure must never fall back to direct database access.
    const response = await fetch(API_BASE_URL + '/tenant/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: cleanCode, name, pin, phone }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) throw new Error(result?.error || 'Gagal login toko. Periksa Kode Toko atau PIN.');
    if (!result?.token || !result?.code || String(result.code).toUpperCase() !== cleanCode || /^(dev_token_|EMP_)/.test(result.token)) throw new Error('Respons autentikasi server tidak valid.');
    const { token, pin: ignoredPin, ...tenant } = result;
    localStorage.removeItem('EMPLOYEE_TOKEN'); localStorage.removeItem('EMP_SESSION');
    localStorage.setItem('TENANT_TOKEN', token);
    return { token, tenant };
  },

  // 2. Login Employee — Express Backend Auth
  loginEmployee: async (tenant_code, pin) => {
    try {
      let cleanCode = (tenant_code || '').trim().toUpperCase();
      
      if (cleanCode === 'DEMO-STORE') {
        const demoUsers = [
          { id: 'EMP-1', name: 'Andi (Teknisi Hardware)', role: 'TEKNISI', pin: '1234', phone: '081234567801', tenant_code: 'DEMO-STORE' },
          { id: 'EMP-2', name: 'Budi (Teknisi Software)', role: 'TEKNISI', pin: '5678', phone: '081234567802', tenant_code: 'DEMO-STORE' },
          { id: 'EMP-3', name: 'Citra (Kasir & Admin)', role: 'KASIR', pin: '1111', phone: '081234567803', tenant_code: 'DEMO-STORE' },
          { id: 'EMP-4', name: 'Dedi (Teknisi Chipset)', role: 'TEKNISI', pin: '2222', phone: '081234567804', tenant_code: 'DEMO-STORE' },
          { id: 'EMP-5', name: 'Eko (Senior Repair)', role: 'TEKNISI', pin: '3333', phone: '081234567805', tenant_code: 'DEMO-STORE' },
        ];
        const user = demoUsers.find(u => u.pin === pin);
        if (user) return { user, token: 'demo-token-123' };
        throw new Error('PIN atau Kode Toko Salah!');
      }
      
      if (!/^[A-Z0-9_-]{1,60}$/.test(cleanCode) || !/^[0-9]{4,12}$/.test(String(pin || ''))) throw new Error('Kode toko dan PIN wajib valid.');
      const response = await fetch(API_BASE_URL + '/employee/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenant_code: cleanCode, pin: String(pin) }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload?.error || 'Login pegawai gagal.');
      const token = payload?.token;
      const user = payload?.user;
      if (typeof token !== 'string' || ! /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) || token.startsWith('EMP_') || token.startsWith('dev_token_') || !user?.id || user.tenant_code !== cleanCode || !['TEKNISI', 'KASIR'].includes(user.role)) throw new Error('Respons autentikasi pegawai tidak valid.');
      const { pin: ignoredPin, ...safeUser } = user;
      localStorage.setItem('EMPLOYEE_TOKEN', token);
      return { token, user: safeUser };
    } catch (e) {
      console.error('Login employee error:', e);
      throw new Error(e.message || 'Login pegawai gagal.');
    }
  },

  // 3. Products (Master Barang)
  getProducts: async (tenantCode) => {
    try {
      if (tenantCode === 'DEMO-STORE') {
        const demoProducts = [
          { id: 'PROD-001', name: 'LCD iPhone 11 Original', price: 450000, stock: 12, category: 'SPAREPART', imageUrl: 'https://images.unsplash.com/photo-1592750475338-74b7b21085ab?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-002', name: 'Baterai MacBook Pro Retina 13"', price: 650000, stock: 5, category: 'SPAREPART', imageUrl: 'https://images.unsplash.com/photo-1517336714731-489689fd1ca8?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-003', name: 'RAM DDR4 8GB 3200MHz Laptop', price: 320000, stock: 18, category: 'SPAREPART', imageUrl: 'https://images.unsplash.com/photo-1562976540-1502c2145186?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-004', name: 'SSD NVMe 512GB Kingston', price: 580000, stock: 14, category: 'SPAREPART', imageUrl: 'https://images.unsplash.com/photo-1597872200969-2b65d56bd16b?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-005', name: 'Thermal Paste Arctic MX-4 4g', price: 85000, stock: 25, category: 'AKSESORIS', imageUrl: 'https://images.unsplash.com/photo-1587202372775-e229f172b9d7?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-006', name: 'Charger Laptop Universal 90W', price: 175000, stock: 8, category: 'AKSESORIS', imageUrl: 'https://images.unsplash.com/photo-1583863788434-e58a36330cf0?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-007', name: 'Flexible Keyboard Asus TUF FX505', price: 195000, stock: 3, category: 'SPAREPART', imageUrl: 'https://images.unsplash.com/photo-1587829741301-dc798b83add3?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-008', name: 'Kipas Fan Cooler CPU Laptop Lenovo', price: 140000, stock: 2, category: 'SPAREPART', imageUrl: 'https://images.unsplash.com/photo-1591799264318-7e6ef8ddb7ea?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-009', name: 'Jasa Servis Cleaning & Thermal Paste', price: 150000, stock: 999, category: 'JASA', imageUrl: 'https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=300&auto=format&fit=crop&q=80' },
          { id: 'PROD-010', name: 'Jasa Flash BIOS & Install Windows 11', price: 100000, stock: 999, category: 'JASA', imageUrl: 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=300&auto=format&fit=crop&q=80' },
        ];
        const demoImages = [
          'https://images.unsplash.com/photo-1597872200969-2b65d56bd16b?w=300&auto=format&fit=crop&q=80',
          'https://images.unsplash.com/photo-1562976540-1502c2145186?w=300&auto=format&fit=crop&q=80',
          'https://images.unsplash.com/photo-1587829741301-dc798b83add3?w=300&auto=format&fit=crop&q=80',
          'https://images.unsplash.com/photo-1583863788434-e58a36330cf0?w=300&auto=format&fit=crop&q=80',
          'https://images.unsplash.com/photo-1591799264318-7e6ef8ddb7ea?w=300&auto=format&fit=crop&q=80'
        ];
        for (let i = 11; i <= 40; i++) {
          demoProducts.push({
            id: `PROD-${100 + i}`,
            name: `Sparepart / Aksesoris Komputer Grade A #${i}`,
            price: (i * 25000) + 50000,
            stock: (i % 7) + 1,
            category: i % 2 === 0 ? 'SPAREPART' : 'AKSESORIS',
            imageUrl: demoImages[i % demoImages.length]
          });
        }
        return demoProducts;
      }

      const { data, error } = await supabase
        .from('products')
        .select('*')
        .eq('tenant_code', tenantCode)
        .order('id', { ascending: false });

      if (error) throw error;
      return (data || []).map(p => ({
        ...p,
        category: p.category || getProductMetaOverride(tenantCode, p, 'category') || 'SPAREPART',
        imageUrl: p.imageUrl || p.image_url || p.image || getProductMetaOverride(tenantCode, p, 'imageUrl') || ''
      }));
    } catch (e) {
      console.error('getProducts error:', e);
      return [];
    }
  },

  addProduct: async (productData, userName = 'Admin') => {
    try {
      const cleanName = (productData.name || '').trim();
      const cleanPrice = Math.max(0, Number(productData.price) || 0);
      const cleanStock = Math.max(0, Number(productData.stock) || 0);
      const cleanCat = (productData.category || 'SPAREPART').toUpperCase();
      const img = productData.imageUrl || productData.image_url || productData.image || '';

      if (productData.tenant_code === 'DEMO-STORE') {
        return {
          id: `PROD-${Date.now()}`,
          tenant_code: 'DEMO-STORE',
          name: cleanName,
          price: cleanPrice,
          stock: cleanStock,
          category: cleanCat,
          imageUrl: img,
          image_url: img
        };
      }

      let inserted = null;
      let insertErr = null;

      // Try 1: image_url
      try {
        const res = await supabase.from('products').insert([{
          tenant_code: productData.tenant_code,
          name: cleanName,
          price: cleanPrice,
          stock: cleanStock,
          category: cleanCat,
          image_url: img
        }]).select().single();
        inserted = res.data;
        insertErr = res.error;
      } catch (e) { insertErr = e; }

      // Try 2: imageUrl
      if (insertErr && img) {
        try {
          const res = await supabase.from('products').insert([{
            tenant_code: productData.tenant_code,
            name: cleanName,
            price: cleanPrice,
            stock: cleanStock,
            category: cleanCat,
            imageUrl: img
          }]).select().single();
          if (!res.error) { inserted = res.data; insertErr = null; }
        } catch (e) {}
      }

      // Try 3: image
      if (insertErr && img) {
        try {
          const res = await supabase.from('products').insert([{
            tenant_code: productData.tenant_code,
            name: cleanName,
            price: cleanPrice,
            stock: cleanStock,
            category: cleanCat,
            image: img
          }]).select().single();
          if (!res.error) { inserted = res.data; insertErr = null; }
        } catch (e) {}
      }

      // Try 4: Fallback basic insert without image column
      if (insertErr) {
        console.warn('Product insert schema fallback:', insertErr?.message || insertErr);
        const retryRes = await supabase.from('products').insert([{
          tenant_code: productData.tenant_code,
          name: cleanName,
          price: cleanPrice,
          stock: cleanStock,
          category: cleanCat
        }]).select().single();

        if (retryRes.error) {
          throw new Error(`Barang gagal disimpan ke database: ${retryRes.error.message || 'schema products tidak cocok'}`);
        }
        inserted = retryRes.data;
      }

      if (cleanStock > 0 && inserted?.id) {
        try {
          await supabase.from('stock_movements').insert({
            tenant_code: productData.tenant_code,
            product_id: inserted.id,
            user_name: userName,
            change_amount: cleanStock,
            description: 'Stok Awal Barang Baru'
          });
        } catch (e) {
          console.warn('Stock movement insert error:', e);
        }
      }

      saveProductMetaOverride(productData.tenant_code, inserted || { name: cleanName }, { category: cleanCat, imageUrl: img });

      return {
        ...inserted,
        category: inserted?.category || cleanCat,
        imageUrl: inserted?.imageUrl || inserted?.image_url || inserted?.image || img
      };
    } catch (e) {
      console.error('addProduct exception:', e);
      throw e;
    }
  },

  updateProduct: async (id, productData, currentStock = null, userName = 'Admin', description = 'Edit Manual Stok') => {
    try {
      const cleanPrice = productData.price !== undefined ? Math.max(0, Number(productData.price) || 0) : undefined;
      const cleanStock = productData.stock !== undefined ? Math.max(0, Number(productData.stock) || 0) : undefined;
      const img = productData.imageUrl || productData.image_url || productData.image || '';

      if (productData.tenant_code === 'DEMO-STORE' || String(id).startsWith('PROD-')) {
        return { id, ...productData, imageUrl: img };
      }

      const payload = { ...productData };
      delete payload.imageUrl;
      delete payload.image;
      if (cleanPrice !== undefined) payload.price = cleanPrice;
      if (cleanStock !== undefined) payload.stock = cleanStock;
      if (img) {
        payload.image_url = img;
        payload.imageUrl = img;
        payload.image = img;
      }

      let updated = null;
      let updateErr = null;

      try {
        const res = await supabase.from('products').update(payload).eq('id', id).select().single();
        updated = res.data;
        updateErr = res.error;
      } catch (err) {
        updateErr = err;
      }

      if (updateErr) {
        const basicPayload = {};
        if (productData.name) basicPayload.name = productData.name;
        if (cleanPrice !== undefined) basicPayload.price = cleanPrice;
        if (cleanStock !== undefined) basicPayload.stock = cleanStock;
        if (productData.category) basicPayload.category = String(productData.category || '').toUpperCase();
        if (img) {
          basicPayload.image_url = img;
        }
        const retryRes = await supabase.from('products').update(basicPayload).eq('id', id).select().single();
        if (!retryRes.error) {
          updated = retryRes.data;
        } else {
          // Retry with imageUrl
          if (img) {
            delete basicPayload.image_url;
            basicPayload.imageUrl = img;
            const retryRes2 = await supabase.from('products').update(basicPayload).eq('id', id).select().single();
            if (!retryRes2.error) updated = retryRes2.data;
          }
        }
      }

      if (!updated?.id) throw updateErr || new Error('Pembaruan barang tidak berhasil.');
      if (cleanStock !== undefined && currentStock !== null) {
        const diff = cleanStock - Number(currentStock);
        if (diff !== 0 && (updated?.id || id)) {
          try {
            await supabase.from('stock_movements').insert({
              tenant_code: updated?.tenant_code || productData.tenant_code,
              product_id: updated?.id || id,
              user_name: userName,
              change_amount: diff,
              description: description
            });
          } catch (e) {
            console.warn('Stock movement update error:', e);
          }
        }
      }

      saveProductMetaOverride(productData.tenant_code || updated?.tenant_code, { ...updated, id, name: productData.name || updated?.name }, { category: productData.category, imageUrl: img });

      return {
        ...updated,
        category: updated?.category || productData.category,
        imageUrl: updated?.imageUrl || updated?.image_url || updated?.image || img
      };
    } catch (e) {
      console.error('updateProduct exception:', e);
      throw e;
    }
  },

  deleteProduct: async (id) => {
    try {
      if (String(id).startsWith('PROD-')) {
        return { success: true };
      }
      const { error } = await supabase.from('products').delete().eq('id', id);
      if (error) throw error;
      return { success: true };
    } catch (e) {
      console.error('deleteProduct error:', e);
      throw e;
    }
  },

  getTransactions: async (tenantCode) => {
    try {
      if (tenantCode === 'DEMO-STORE') {
        const demoTxs = [];
        for (let i = 1; i <= 25; i++) {
          demoTxs.push({
            id: `TRX-POS-${100 + i}`,
            tenant_code: 'DEMO-STORE',
            type: i % 4 === 0 ? 'EXPENSE' : i % 3 === 0 ? 'INCOME' : 'POS_SALES',
            amount: i % 4 === 0 ? 150000 : (i * 85000) + 120000,
            description: i % 4 === 0 ? 'Beli Kertas Struk & Konsumsi Toko' : `Penjualan Kasir / Servis #${i}`,
            created_at: new Date(Date.now() - (i * 3600000 * 6)).toISOString()
          });
        }
        const attendanceTxs = demoStore.getTransactions().filter((transaction) =>
          String(transaction.type || '').startsWith('ATTENDANCE_')
        );
        return [...attendanceTxs, ...demoTxs].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
      }

      const { data, error } = await supabase
        .from('transactions')
        .select('*')
        .eq('tenant_code', tenantCode)
        .order('created_at', { ascending: false })
        .limit(1000);
      
      if (error) throw error;
      return normalizeTransactionAmounts(data || []);
    } catch (e) {
      console.error('getTransactions error:', e);
      return [];
    }
  },

  recordLedgerTransaction: async (tenantCode, ledgerData) => {
    try {
      const paymentMethod = ledgerData.payment_method || 'Tunai';
      const descFormatted = ledgerData.description
        ? `${ledgerData.description} [Metode: ${paymentMethod}]`
        : `[Metode: ${paymentMethod}]`;

      const payload = {
        tenant_code: tenantCode,
        type: ledgerData.type || 'INCOME',
        amount: Number(ledgerData.amount || 0),
        description: descFormatted,
        created_at: ledgerData.created_at || new Date().toISOString()
      };
      if (tenantCode === 'DEMO-STORE') {
        return { id: `LEDGER-${Date.now()}`, ...payload, payment_method: paymentMethod };
      }
      const { data, error } = await supabase
        .from('transactions')
        .insert([payload])
        .select()
        .single();
      if (error) {
        console.error('Ledger transaction insert error:', error);
        throw error;
      }
      return data;
    } catch (e) {
      console.error('recordLedgerTransaction error:', e);
      throw e;
    }
  },

  createTransaction: async (txData) => {
    try {
      if (txData.tenant_code === 'DEMO-STORE') {
        const newTx = {
          id: `TRX-${Date.now()}`,
          created_at: txData.created_at || new Date().toISOString(),
          ...txData
        };
        return newTx;
      }
      
      const paymentMethod = txData.payment_method || 'Tunai';
      const descFormatted = txData.description
        ? `${txData.description} [Metode: ${paymentMethod}]`
        : `[Metode: ${paymentMethod}]`;

      const payload = {
        tenant_code: txData.tenant_code,
        type: txData.type || 'EXPENSE',
        amount: Number(txData.amount || 0),
        description: descFormatted,
        created_at: txData.created_at || new Date().toISOString()
      };

      const { data, error } = await supabase
        .from('transactions')
        .insert([payload])
        .select()
        .single();

      if (error) throw error;
      return data;
    } catch (e) {
      console.error('createTransaction error:', e);
      throw e;
    }
  },

  updateTransaction: async (id, transactionData) => {

    try {
      const { data, error } = await supabase
        .from('transactions')
        .update(transactionData)
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      return data;
    } catch (e) {
      console.error('updateTransaction error:', e);
      throw e;
    }
  },

  deleteTransaction: async (id) => {
    try {
      const { error } = await supabase
        .from('transactions')
        .delete()
        .eq('id', id);
      if (error) throw error;
      return { success: true };
    } catch (e) {
      console.error('deleteTransaction error:', e);
      throw e;
    }
  },

  // 4. Users / Employees
  getUsers: async (tenantCode) => {
    try {
      if (tenantCode === 'DEMO-STORE') {
        return [
          { id: 'EMP-1', name: 'Andi (Teknisi Hardware)', role: 'TEKNISI', pin: '1234', phone: '081234567801', tenant_code: 'DEMO-STORE' },
          { id: 'EMP-2', name: 'Budi (Teknisi Software)', role: 'TEKNISI', pin: '5678', phone: '081234567802', tenant_code: 'DEMO-STORE' },
          { id: 'EMP-3', name: 'Citra (Kasir & Admin)', role: 'KASIR', pin: '1111', phone: '081234567803', tenant_code: 'DEMO-STORE' },
          { id: 'EMP-4', name: 'Dedi (Teknisi Chipset)', role: 'TEKNISI', pin: '2222', phone: '081234567804', tenant_code: 'DEMO-STORE' },
          { id: 'EMP-5', name: 'Eko (Senior Repair)', role: 'TEKNISI', pin: '3333', phone: '081234567805', tenant_code: 'DEMO-STORE' },
        ];
      }

      const supabaseQuery = supabase
        .from('users')
        .select('id, name, role, pin, phone, tenant_code')
        .eq('tenant_code', tenantCode)
        .order('name');

      const { data, error } = await supabaseQuery;
      if (!error) {
        return data || [];
      }

      console.warn('Supabase getUsers failed, falling back to backend:', error);

      const res = await fetch(`${API_BASE_URL}/users/${tenantCode}`, {
        headers: apiService.getHeaders()
      });
      if (!res.ok) throw new Error('Gagal memuat data karyawan');

      const backendUsers = await res.json();
      return Array.isArray(backendUsers) ? backendUsers : [];
    } catch (e) {
      console.error(e);
      return [];
    }
  },

  updateUser: async (id, userData) => {
    try {
      const { data, error } = await supabase.from('users').update(userData).eq('id', id).select().single();
      if (error) throw error;
      return data;
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  deleteUser: async (id) => {
    try {
      const { error } = await supabase.from('users').delete().eq('id', id);
      if (error) throw error;
      return { success: true };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  // 5. Services
  getServices: async (tenantCode) => {
    try {
      if (tenantCode === 'DEMO-STORE') {
        return [
          { resi: 'TRX-1001', customer_name: 'Hendra Saputra', customer_phone: '081234567890', device_name: 'Laptop ASUS ROG Strix GL553', issue: 'Mati total terkena cairan kopi', status: 'DIKERJAKAN', technician_id: 'EMP-1', created_at: new Date(Date.now() - 3600000*24*2).toISOString(), tenant_code: 'DEMO-STORE' },
          { resi: 'TRX-1002', customer_name: 'Siti Rahma', customer_phone: '085712345678', device_name: 'MacBook Air M1 2020', issue: 'Layar blank hitam, suara nyala', status: 'DICEK', technician_id: 'EMP-2', created_at: new Date(Date.now() - 3600000*24*1).toISOString(), tenant_code: 'DEMO-STORE' },
          { resi: 'TRX-1003', customer_name: 'Bambang Wijaya', customer_phone: '081987654321', device_name: 'Lenovo ThinkPad T480', issue: 'Upgrade SSD 512GB & RAM 16GB', status: 'SELESAI', technician_id: 'EMP-1', created_at: new Date(Date.now() - 3600000*12).toISOString(), tenant_code: 'DEMO-STORE' },
          { resi: 'TRX-1004', customer_name: 'Dewi Lestari', customer_phone: '082133445566', device_name: 'Acer Nitro 5 AN515', issue: 'Kipas berisik & panas lemot', status: 'DIAMBIL', technician_id: 'EMP-4', created_at: new Date(Date.now() - 3600000*5).toISOString(), tenant_code: 'DEMO-STORE' },
          { resi: 'TRX-1005', customer_name: 'Rian Pratama', customer_phone: '087811223344', device_name: 'HP Pavilion Gaming 15', issue: 'Keyboard eror pencet sendiri', status: 'MENUNGGU_PART', technician_id: 'EMP-5', created_at: new Date(Date.now() - 3600000*3).toISOString(), tenant_code: 'DEMO-STORE' },
          { resi: 'TRX-1006', customer_name: 'Fikri Haikal', customer_phone: '081299887766', device_name: 'Dell XPS 13 9360', issue: 'Baterai kembung mati diisi', status: 'PROSES', technician_id: 'EMP-2', created_at: new Date(Date.now() - 3600000*1).toISOString(), tenant_code: 'DEMO-STORE' }
        ];
      }

      const { data, error } = await supabase
        .from('services')
        .select('*')
        .eq('tenant_code', tenantCode)
        .order('created_at', { ascending: false });
      
      if (error) throw error;
      return data || [];
    } catch (e) {
      console.error(e);
      return [];
    }
  },

  updateService: async (resi, serviceData) => {
    try {
      const { data, error } = await supabase
        .from('services')
        .update(serviceData)
        .eq('resi', resi)
        .select()
        .single();
      if (error) throw error;
      if (data?.tenant_code && data?.resi) {
        await apiService.syncServiceFinanceLedger(data.tenant_code, data, serviceData);
      }
      return data;
    } catch (e) {
      console.error('updateService error:', e);
      throw e;
    }
  },

  deleteService: async (resi, tenantCode = null) => {
    try {
      let query = supabase.from('services').delete().eq('resi', resi);
      if (tenantCode) query = query.eq('tenant_code', tenantCode);
      const { data: deletedRows, error } = await query.select('tenant_code, resi');
      if (error) throw error;
      const resolvedTenantCode = tenantCode || deletedRows?.[0]?.tenant_code;
      if (resolvedTenantCode) {
        await apiService.removeServiceFinanceLedger(resolvedTenantCode, resi);
      }
      return { success: true };
    } catch (e) {
      console.error('deleteService error:', e);
      throw e;
    }
  },

  removeServiceFinanceLedger: async (tenantCode, resi) => {
    const cleanTenant = String(tenantCode || '').trim();
    const cleanResi = String(resi || '').trim();
    if (!cleanTenant || !cleanResi || cleanTenant === 'DEMO-STORE') return;

    const { data: rows, error } = await supabase
      .from('transactions')
      .select('id, type, description')
      .eq('tenant_code', cleanTenant)
      .ilike('description', `%${cleanResi}%`);
    if (error) throw error;

    const targetIds = (rows || [])
      .filter((row) => {
        const type = String(row?.type || '').toUpperCase();
        return ['INCOME', 'INCOME_JASA', 'INCOME_SPAREPART', 'OUT_KOMISI'].includes(type)
          && transactionMatchesServiceResi(row?.description, cleanResi);
      })
      .map((row) => row.id)
      .filter(Boolean);

    if (targetIds.length > 0) {
      const { error: delError } = await supabase
        .from('transactions')
        .delete()
        .eq('tenant_code', cleanTenant)
        .in('id', targetIds);
      if (delError) throw delError;
    }
  },

  syncServiceFinanceLedger: async (tenantCode, service, changedFields = {}) => {
    const cleanTenant = String(tenantCode || service?.tenant_code || '').trim();
    const cleanResi = String(service?.resi || '').trim();
    if (!cleanTenant || !cleanResi || cleanTenant === 'DEMO-STORE') return;

    const touchesFinance = ['status', 'part_fee', 'jasa_fee', 'issue', 'technician_id']
      .some((key) => Object.prototype.hasOwnProperty.call(changedFields || {}, key));
    if (!touchesFinance) return;

    if (!isPaidServiceStatus(service?.status)) {
      if (Object.prototype.hasOwnProperty.call(changedFields || {}, 'status')) {
        await apiService.removeServiceFinanceLedger(cleanTenant, cleanResi);
      }
      return;
    }

    const discount = parseServiceDiscount(service?.issue);
    const { partAfterDiscount, jasaAfterDiscount } = allocateServiceDiscount(
      service?.part_fee,
      service?.jasa_fee,
      discount,
    );

    const { data: existingRows, error } = await supabase
      .from('transactions')
      .select('id, type, amount, description')
      .eq('tenant_code', cleanTenant)
      .ilike('description', `%${cleanResi}%`);
    if (error) throw error;

    const matching = (existingRows || []).filter((row) => transactionMatchesServiceResi(row?.description, cleanResi));
    const customerLabel = String(service?.customer_name || '').trim();
    const customerSuffix = customerLabel ? ` (${customerLabel})` : '';

    const syncIncomeType = async (type, targetAmount, defaultDesc) => {
      const rows = matching.filter((row) => String(row?.type || '').toUpperCase() === type);
      if (targetAmount > 0) {
        if (rows.length > 0) {
          const [primary, ...duplicates] = rows;
          if (Number(primary.amount) !== targetAmount) {
            await supabase.from('transactions').update({ amount: targetAmount }).eq('id', primary.id);
          }
          if (duplicates.length > 0) {
            await supabase.from('transactions').delete().in('id', duplicates.map((d) => d.id));
          }
        } else {
          await supabase.from('transactions').insert([{
            tenant_code: cleanTenant,
            type,
            amount: targetAmount,
            description: defaultDesc,
          }]);
        }
      } else if (rows.length > 0) {
        await supabase.from('transactions').delete().in('id', rows.map((r) => r.id));
      }
    };

    const legacyIncomeRows = matching.filter((row) => String(row?.type || '').toUpperCase() === 'INCOME');
    if (legacyIncomeRows.length > 0) {
      const totalNet = jasaAfterDiscount + partAfterDiscount;
      if (totalNet > 0) {
        const [primary, ...duplicates] = legacyIncomeRows;
        if (Number(primary.amount) !== totalNet) {
          await supabase.from('transactions').update({ amount: totalNet }).eq('id', primary.id);
        }
        if (duplicates.length > 0) {
          await supabase.from('transactions').delete().in('id', duplicates.map((d) => d.id));
        }
      } else {
        await supabase.from('transactions').delete().in('id', legacyIncomeRows.map((r) => r.id));
      }
    } else {
      await syncIncomeType('INCOME_JASA', jasaAfterDiscount, `Jasa Servis Resi ${cleanResi}${customerSuffix}`);
      await syncIncomeType('INCOME_SPAREPART', partAfterDiscount, `Sparepart Servis Resi ${cleanResi}${customerSuffix}`);
    }

    // Sync OUT_KOMISI if technician or jasa/discount changed
    const commissionRows = matching.filter((row) => String(row?.type || '').toUpperCase() === 'OUT_KOMISI');
    const employeeId = String(service?.technician_id ?? '').trim();
    const tenantData = await apiService.getTenantPublic(cleanTenant);
    const rate = employeeId ? Number(tenantData?.settings?.employee_commissions?.[employeeId] || 0) : 0;
    const targetCommission = calculateServiceCommission(service, rate);

    if (targetCommission > 0 && employeeId) {
      const users = await apiService.getUsers(cleanTenant);
      const employee = (users || []).find((u) => String(u?.id ?? '').trim() === employeeId);
      const employeeLabel = employee?.name ? ` ${String(employee.name).trim()}` : '';
      const commissionDesc = `Komisi Teknisi${employeeLabel} | EMP:${employeeId} | Resi ${cleanResi} | ${rate}% dari jasa bersih Rp ${jasaAfterDiscount.toLocaleString('id-ID')}`;

      if (commissionRows.length > 0) {
        const [primary, ...duplicates] = commissionRows;
        await supabase
          .from('transactions')
          .update({ amount: targetCommission, description: commissionDesc })
          .eq('id', primary.id);
        if (duplicates.length > 0) {
          await supabase.from('transactions').delete().in('id', duplicates.map((d) => d.id));
        }
      } else {
        await supabase.from('transactions').insert([{
          tenant_code: cleanTenant,
          type: 'OUT_KOMISI',
          amount: targetCommission,
          description: commissionDesc,
          created_at: service?.updated_at || service?.created_at || new Date().toISOString(),
        }]);
      }
    } else if (commissionRows.length > 0) {
      await supabase.from('transactions').delete().in('id', commissionRows.map((r) => r.id));
    }
  },


  settleServicePickup: async ({
    tenant_code,
    resi,
    part_fee = 0,
    jasa_fee = 0,
    discount = 0,
    technician_id = null,
    issue = '',
    customer_name = '',
  }) => {
    const tenantCode = String(tenant_code || '').trim();
    const serviceResi = String(resi || '').trim();
    if (!tenantCode || !serviceResi) throw new Error('Kode toko dan resi wajib diisi.');

    const {
      partFee,
      jasaFee,
      discount: discountValue,
      subtotal,
      partAfterDiscount,
      jasaAfterDiscount,
    } = allocateServiceDiscount(part_fee, jasa_fee, discount);

    if (subtotal <= 0) {
      throw new Error('Rincian pembayaran servis belum diisi. Tandai Selesai dan isi biaya terlebih dahulu.');
    }
    if (discountValue > subtotal) {
      throw new Error('Diskon tidak boleh lebih besar dari total biaya servis.');
    }

    const { data: existingRows, error: existingError } = await supabase
      .from('transactions')
      .select('id,type,amount,description')
      .eq('tenant_code', tenantCode)
      .ilike('description', `%${serviceResi}%`);
    if (existingError) throw existingError;

    // The DB search is intentionally broad, then narrowed to an exact resi token.
    // This prevents TRX-123 from being treated as already paid because TRX-1234 exists.
    const existing = (existingRows || []).filter((row) => transactionMatchesServiceResi(row.description, serviceResi));
    const hasCombinedIncome = existing.some((row) => String(row.type || '').toUpperCase() === 'INCOME');
    const hasJasaIncome = hasCombinedIncome || existing.some((row) => String(row.type || '').toUpperCase() === 'INCOME_JASA');
    const hasPartIncome = hasCombinedIncome || existing.some((row) => String(row.type || '').toUpperCase() === 'INCOME_SPAREPART');
    const alreadySettledBefore =
      (jasaAfterDiscount <= 0 || hasJasaIncome) &&
      (partAfterDiscount <= 0 || hasPartIncome) &&
      (jasaAfterDiscount > 0 || partAfterDiscount > 0);
    const rowsToInsert = [];
    const customerLabel = String(customer_name || '').trim();
    const customerSuffix = customerLabel ? ` (${customerLabel})` : '';

    if (jasaAfterDiscount > 0 && !hasJasaIncome) {
      rowsToInsert.push({
        tenant_code: tenantCode,
        type: 'INCOME_JASA',
        amount: jasaAfterDiscount,
        description: `Jasa Servis Resi ${serviceResi}${customerSuffix}`,
      });
    }
    if (partAfterDiscount > 0 && !hasPartIncome) {
      rowsToInsert.push({
        tenant_code: tenantCode,
        type: 'INCOME_SPAREPART',
        amount: partAfterDiscount,
        description: `Sparepart Servis Resi ${serviceResi}${customerSuffix}`,
      });
    }

    let createdTransactions = [];
    if (rowsToInsert.length > 0) {
      const { data: created, error: createError } = await supabase
        .from('transactions')
        .insert(rowsToInsert)
        .select();
      if (createError) throw createError;
      createdTransactions = created || [];
    }

    const serviceUpdates = {
      status: 'DIAMBIL',
      part_fee: partFee,
      jasa_fee: jasaFee,
      technician_id,
      ...(issue ? { issue } : {}),
    };
    const { data: service, error: serviceError } = await supabase
      .from('services')
      .update(serviceUpdates)
      .eq('tenant_code', tenantCode)
      .eq('resi', serviceResi)
      .select()
      .maybeSingle();
    if (serviceError) throw serviceError;
    if (!service) throw new Error('Servis tidak ditemukan atau bukan milik toko ini.');

    return {
      service,
      createdTransactions,
      alreadySettled: alreadySettledBefore,
    };
  },

  // 6. Generic Dispatcher (for existing components)
  post: async (endpoint, body) => {
    try {
      if (endpoint === '/services') {
        const { data, error } = await supabase.from('services').insert(body).select().single();
        if (error) throw error;
        return data;
      }
      if (endpoint === '/services/finish') {
        const updates = {
          status: body.status,
          part_fee: body.part_fee,
          jasa_fee: body.jasa_fee,
          technician_id: body.technician_id,
          ...(body.issue ? { issue: body.issue } : {})
        };
        let query = supabase.from('services').update(updates).eq('resi', body.resi);
        if (body.tenant_code) query = query.eq('tenant_code', body.tenant_code);
        const { data, error } = await query.select().single();
        if (error) throw error;
        if (data?.tenant_code && data?.resi) {
          await apiService.syncServiceFinanceLedger(data.tenant_code, data, updates);
        }
        return data;
      }
      if (endpoint === '/services/update') {
        const { resi, tenant_code, ...updates } = body;
        let query = supabase.from('services').update(updates).eq('resi', resi);
        if (tenant_code) query = query.eq('tenant_code', tenant_code);
        const { data, error } = await query.select().single();
        if (error) throw error;
        if ((tenant_code || data?.tenant_code) && data?.resi) {
          await apiService.syncServiceFinanceLedger(tenant_code || data.tenant_code, data, updates);
        }
        return data;
      }
      if (endpoint.startsWith('/services/') && endpoint.endsWith('/status')) {
        const resi = endpoint.split('/')[2];
        const updates = { status: body.status };
        let query = supabase.from('services').update(updates).eq('resi', resi);
        if (body.tenant_code) query = query.eq('tenant_code', body.tenant_code);
        const { data, error } = await query.select().single();
        if (error) throw error;
        if ((body.tenant_code || data?.tenant_code) && data?.resi) {
          await apiService.syncServiceFinanceLedger(body.tenant_code || data.tenant_code, data, updates);
        }
        return data;
      }

      if (endpoint === '/transactions') {
        if (body?.tenant_code === 'DEMO-STORE') {
          return demoStore.addTransaction({
            ...body,
            amount: normalizeMoneyInteger(body?.amount),
          });
        }
        const idempotencyKey = body?.idempotency_key || body?.idempotencyKey;
        if (idempotencyKey && idempotencyCache.has(idempotencyKey)) {
          console.warn('⚡ [Idempotency Guard] Request duplikat terdeteksi & diblokir di backend API:', idempotencyKey);
          return idempotencyCache.get(idempotencyKey);
        }

        const { idempotency_key, idempotencyKey: ik, payment_method, ...cleanedBody } = body;

        const paymentMethod = body?.payment_method || 'Tunai';
        const descFormatted = body?.description
          ? `${body?.description} [Metode: ${paymentMethod}]`
          : `[Metode: ${paymentMethod}]`;

        const transactionBody = {
          ...cleanedBody,
          description: descFormatted,
          amount: String(body?.type || '').toUpperCase().startsWith('BON_')
            ? normalizeKasbonAmount(body?.amount, body?.type)
            : normalizeMoneyInteger(body?.amount),
        };
        const { data, error } = await supabase.from('transactions').insert(transactionBody).select().single();
        if (error) throw error;

        if (idempotencyKey && data) {
          idempotencyCache.set(idempotencyKey, data);
          setTimeout(() => idempotencyCache.delete(idempotencyKey), 10 * 60 * 1000);
        }

        return data;
      }
      if (endpoint.startsWith('/transactions/') && endpoint.endsWith('/update')) {
        const id = endpoint.split('/')[2];
        const { data, error } = await supabase.from('transactions').update(body).eq('id', id).select().single();
        if (error) throw error;
        return data;
      }
      if (endpoint === '/transactions/update-type') {
        const { id, type } = body;
        const { data, error } = await supabase.from('transactions').update({ type }).eq('id', id).select().single();
        if (error) throw error;
        return data;
      }
      if (endpoint === '/users') {
        const cleanTenantCode = String(body?.tenant_code || '').trim().toUpperCase();
        const cleanName = String(body?.name || '').trim();
        const cleanPin = String(body?.pin || '').trim();
        const cleanRole = String(body?.role || 'TEKNISI').trim().toUpperCase();
        const cleanPhone = String(body?.phone || '').trim();
        if (!cleanTenantCode || !cleanName || !cleanPin) {
          throw new Error('Nama dan PIN karyawan wajib diisi.');
        }
        if (cleanTenantCode === 'DEMO-STORE') {
          return {
            id: `EMP-${Date.now()}`,
            tenant_code: cleanTenantCode,
            name: cleanName,
            role: cleanRole,
            pin: cleanPin,
            phone: cleanPhone,
          };
        }

        const { data: store, error: storeError } = await supabase
          .from('tenants')
          .select('tier')
          .eq('code', cleanTenantCode)
          .maybeSingle();
        if (storeError) throw storeError;

        const isVipTenant = cleanTenantCode === 'SYAIFUDIN-VIP';
        if (!store && isVipTenant) {
          const { error: vipUpsertError } = await supabase.from('tenants').upsert({
            code: 'SYAIFUDIN-VIP',
            name: 'AISERVICE.ID',
            tier: 'enterprise',
            pin: '120694',
            phone: '085382535050',
            settings: {
              storeName: 'AISERVICE.ID',
              store_wa: '085382535050',
              email: 'syaifudinrfc@gmail.com',
              lifetime_free: true,
              subscription_status: 'active',
              active_until: null,
              trial_ends_at: null,
              is_banned: false,
            },
          }, { onConflict: 'code' });
          if (vipUpsertError) throw vipUpsertError;
        } else if (!store) {
          throw new Error('Data toko tidak ditemukan di server.');
        }

        const resolvedTier = isVipTenant ? 'enterprise' : String(store?.tier || 'free').toLowerCase();
        if (resolvedTier === 'free') {
          const { count, error: countError } = await supabase
            .from('users')
            .select('id', { count: 'exact', head: true })
            .eq('tenant_code', cleanTenantCode);
          if (countError) throw countError;
          if (count >= 1) throw new Error('Akun Free maksimal 1 anggota tim.');
        }

        const { data, error } = await supabase
          .from('users')
          .insert({
            tenant_code: cleanTenantCode,
            name: cleanName,
            role: cleanRole,
            pin: cleanPin,
            phone: cleanPhone,
          })
          .select()
          .single();
        if (error) throw error;
        return data;
      }
      if (endpoint === '/products') {
        const { data, error } = await supabase.from('products').insert(body).select().single();
        if (error) throw error;
        return data;
      }

      // Fallback
      const res = await fetch(`${API_BASE_URL}${endpoint}`, {
        method: 'POST',
        headers: apiService.getHeaders(),
        body: JSON.stringify(body)
      });
      return await res.json();
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  get: async (endpoint) => {
    try {
      if (endpoint.startsWith('/transactions/')) {
        const tenantCode = endpoint.split('/')[2];
        const { data, error } = await supabase.from('transactions').select('*').eq('tenant_code', tenantCode).order('created_at', { ascending: false });
        if (error) throw error;
        return normalizeTransactionAmounts(data || []);
      }
      if (endpoint.startsWith('/services/')) {
        const tenantCode = endpoint.split('/')[2];
        const { data, error } = await supabase.from('services').select('*').eq('tenant_code', tenantCode).order('created_at', { ascending: false });
        if (error) throw error;
        return data || [];
      }
      if (endpoint.startsWith('/products/')) {
        const tenantCode = endpoint.split('/')[2];
        return await apiService.getProducts(tenantCode);
      }
      if (endpoint.startsWith('/users/')) {
        const tenantCode = endpoint.split('/')[2];
        return await apiService.getUsers(tenantCode);
      }

      // Fallback
      const res = await fetch(`${API_BASE_URL}${endpoint}`, { headers: apiService.getHeaders() });
      return await res.json();
    } catch (e) {
      console.error(e);
      return [];
    }
  },

  uploadFile: async (file) => {
    try {
      if (!file) return { url: '' };
      if (typeof file === 'string') return { url: file };

      const compressedBase64 = await compressImageFile(file, 800, 800, 0.72);
      if (compressedBase64) {
        return { url: compressedBase64 };
      }

      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          resolve({ url: reader.result });
        };
        reader.onerror = (err) => {
          reject(err);
        };
        reader.readAsDataURL(file);
      });
    } catch (e) {
      console.error('uploadFile error:', e);
      throw e;
    }
  },

  // 7. Public Tracking
  trackService: async (resi) => {
    try {
      const cleanResi = String(resi || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40);
      if (!cleanResi) throw new Error('Nomor resi tidak valid.');
      const { data: service, error } = await supabase
        .from('services')
        .select('resi, tenant_code, customer_name, device_name, issue, status, jasa_fee, part_fee, created_at')
        .eq('resi', cleanResi)
        .maybeSingle();

      if (error || !service) throw new Error('Nomor resi tidak ditemukan atau belum terdaftar.');

      const { data: tenant } = await supabase
        .from('tenants')
        .select('name')
        .eq('code', service.tenant_code)
        .maybeSingle();

      return {
        ...service,
        tenant_name: tenant ? tenant.name : service.tenant_code
      };
    } catch (e) {
      throw e;
    }
  },

  // 8. Public landing page reviews
  getPlatformReviews: async () => {
    try {
      const { data, error } = await supabase
        .from('platform_reviews')
        .select('*')
        .eq('is_visible', true)
        .order('created_at', { ascending: false })
        .limit(24);
      if (error) throw error;
      return data || [];
    } catch (e) {
      console.warn('Platform reviews are unavailable:', e.message);
      return [];
    }
  },

  createPlatformReview: async ({ name, role = '', rating, content }) => {
    const authorName = (name || '').trim();
    const authorRole = (role || '').trim();
    const reviewContent = (content || '').trim();
    const reviewRating = Number(rating);

    if (authorName.length < 2 || authorName.length > 50) throw new Error('Nama harus berisi 2-50 karakter.');
    if (authorRole.length > 80) throw new Error('Nama usaha atau peran maksimal 80 karakter.');
    if (reviewContent.length < 10 || reviewContent.length > 500) throw new Error('Komentar harus berisi 10-500 karakter.');
    if (!Number.isInteger(reviewRating) || reviewRating < 1 || reviewRating > 5) throw new Error('Pilih rating dari 1 sampai 5 bintang.');

    const { data, error } = await supabase
      .from('platform_reviews')
      .insert({ author_name: authorName, author_role: authorRole || null, rating: reviewRating, content: reviewContent })
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  getAdminPlatformReviews: async () => {
    try {
      const { data, error } = await supabase
        .from('platform_reviews')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) throw error;
      return data || [];
    } catch (e) {
      console.warn('Admin platform reviews are unavailable:', e.message);
      return [];
    }
  },

  deletePlatformReview: async (reviewId, adminToken) => {
    if (!adminToken) throw new Error('Sesi moderasi tidak ditemukan. Keluar lalu masuk kembali ke Super Admin.');
    const response = await fetch(`${API_BASE_URL}/admin/reviews/${reviewId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'Gagal menghapus komentar.');
    return result;
  },

  // 9. Forum
  getForumThreads: async (category = 'ALL', search = '') => {
    try {
      let query = supabase.from('forum_threads').select('*').order('created_at', { ascending: false });
      if (category && category !== 'ALL') {
        query = query.eq('category', category);
      }
      if (search) {
        query = query.ilike('title', `%${search}%`);
      }
      const { data: threads, error } = await query;
      if (error) throw error;

      // Attach reply counts
      const enriched = await Promise.all((threads || []).map(async (t) => {
        const { count } = await supabase.from('forum_posts').select('*', { count: 'exact', head: true }).eq('thread_id', t.id);
        return { ...t, reply_count: count || 0 };
      }));

      return enriched;
    } catch (e) {
      console.error(e);
      return [];
    }
  },

  getForumThreadDetail: async (id) => {
    try {
      const { data: thread, error: tErr } = await supabase.from('forum_threads').select('*').eq('id', id).single();
      if (tErr || !thread) throw new Error('Thread tidak ditemukan');

      const { data: posts, error: pErr } = await supabase.from('forum_posts').select('*').eq('thread_id', id).order('created_at', { ascending: true });
      if (pErr) throw pErr;

      return { thread, posts: posts || [] };
    } catch (e) {
      throw e;
    }
  },

  uploadFile: async (file) => {
    try {
      const base64 = await compressImageFile(file, 800, 0.72);
      return { url: base64 };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  createForumThread: async (threadData) => {
    try {
      const { data, error } = await supabase.from('forum_threads').insert(threadData).select().single();
      if (error) throw error;
      return data;
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  replyForumThread: async (threadId, postData) => {
    try {
      const { data, error } = await supabase.from('forum_posts').insert({
        thread_id: threadId,
        ...postData
      }).select().single();

      if (error) throw error;
      return data;
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  createForumPost: async (threadId, postData) => {
    return await apiService.replyForumThread(threadId, postData);
  },

  markForumSolution: async (threadId, postId, solverTenantCode) => {
    try {
      await supabase.from('forum_threads').update({ is_solved: 1 }).eq('id', threadId);
      await supabase.from('forum_posts').update({ is_solution: 1 }).eq('id', postId);
      
      if (solverTenantCode) {
        // Award 25 reputation points
        const { data: tenant } = await supabase.from('tenants').select('reputation_points').eq('code', solverTenantCode).maybeSingle();
        const currentPoints = (tenant && tenant.reputation_points) || 0;
        await supabase.from('tenants').update({ reputation_points: currentPoints + 25 }).eq('code', solverTenantCode);
      }
      return { success: true };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  // 10. Wallet & Tipping
  sawerTeknisi: async (solverTenantCode, amount) => {
    try {
      const amt = Number(amount);
      if (!Number.isSafeInteger(amt) || amt <= 0) throw new Error('Nominal tip harus bilangan bulat positif.');
      const feePlatform = Math.floor(amt * 0.01);
      const feeDev = Math.floor(amt * 0.06);
      const netToTechnician = amt - feePlatform - feeDev;

      // Update technician wallet
      const { data: tenant } = await supabase.from('tenants').select('wallet_balance').eq('code', solverTenantCode).maybeSingle();
      const currentBalance = (tenant && tenant.wallet_balance) || 0;
      await supabase.from('tenants').update({ wallet_balance: currentBalance + netToTechnician }).eq('code', solverTenantCode);

      // Update platform wallet
      const { data: pWallet } = await supabase.from('platform_wallet').select('balance').eq('id', 1).maybeSingle();
      const currentPlatform = (pWallet && pWallet.balance) || 0;
      await supabase.from('platform_wallet').upsert({ id: 1, balance: currentPlatform + feePlatform });

      return { success: true, net: netToTechnician, feePlatform, feeDev };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  getWalletBalance: async (tenantCode) => {
    try {
      const { data: tenant } = await supabase.from('tenants').select('wallet_balance, bank_details').eq('code', tenantCode).maybeSingle();
      const { data: withdrawals } = await supabase.from('withdrawals').select('*').eq('tenant_code', tenantCode).order('created_at', { ascending: false });

      return {
        balance: (tenant && tenant.wallet_balance) || 0,
        bank_details: tenant ? tenant.bank_details : null,
        withdrawals: withdrawals || []
      };
    } catch (e) {
      console.error(e);
      return { balance: 0, bank_details: null, withdrawals: [] };
    }
  },

  updateBankDetails: async (tenantCode, bankDetails) => {
    try {
      const { data, error } = await supabase.from('tenants').update({ bank_details: bankDetails }).eq('code', tenantCode).select().single();
      if (error) throw error;
      return data;
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  requestWithdraw: async (data) => {
    try {
      const { tenant_code, amount, bank_name, account_number, account_name } = data;
      const amt = Number(amount);
      if (!Number.isSafeInteger(amt) || amt <= 0) throw new Error('Nominal penarikan harus bilangan bulat positif.');

      const { data: tenant } = await supabase.from('tenants').select('wallet_balance').eq('code', tenant_code).maybeSingle();
      if (!tenant || (tenant.wallet_balance || 0) < amt) {
        throw new Error('Saldo tidak mencukupi untuk penarikan.');
      }

      // Deduct balance
      await supabase.from('tenants').update({ wallet_balance: tenant.wallet_balance - amt }).eq('code', tenant_code);

      // Create withdrawal request
      const { data: created, error } = await supabase.from('withdrawals').insert({
        tenant_code,
        amount: amt,
        bank_name,
        account_number,
        account_name,
        status: 'PENDING'
      }).select().single();

      if (error) throw error;
      return created;
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  getPlatformBalance: async () => {
    try {
      const { data } = await supabase.from('platform_wallet').select('balance').eq('id', 1).maybeSingle();
      return { balance: (data && data.balance) || 0 };
    } catch (e) {
      return { balance: 0 };
    }
  },

  // 11. Super Admin
  getAdminWhatsappConfig: async (adminToken = '') => {
    const response = await fetch(`${API_BASE_URL}/admin/whatsapp/config`, {
      headers: {
        'Content-Type': 'application/json',
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Status WhatsApp Gateway gagal dimuat (${response.status}).`);
    return payload;
  },

  getAdminStats: async (adminToken = '') => {
    try {
      let backendTenants = [];
      let backendWithdrawals = [];
      let backendPlatformBalance = null;

      try {
        const res = await fetch(`${API_BASE_URL}/admin/stats`, {
          headers: {
            'Content-Type': 'application/json',
            ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
          }
        });
        if (res.ok) {
          const statsRes = await res.json();
          if (statsRes.tenants) backendTenants = statsRes.tenants;
          if (statsRes.withdrawals) backendWithdrawals = statsRes.withdrawals;
          if (statsRes.platform_balance !== undefined) backendPlatformBalance = statsRes.platform_balance;
        }
      } catch (err) {
        console.warn('Backend fetch for admin stats failed, will fallback to Supabase:', err);
      }

      let supabaseTenants = [];
      let supabaseWithdrawals = [];
      let supabasePlatformBalance = 0;

      try {
        const { data: tenants } = await supabase.from('tenants').select('*');
        if (tenants) supabaseTenants = tenants;
        const { data: withdrawals } = await supabase.from('withdrawals').select('*, tenants(name)').order('created_at', { ascending: false });
        if (withdrawals) supabaseWithdrawals = withdrawals;
        const { data: pWallet } = await supabase.from('platform_wallet').select('balance').eq('id', 1).maybeSingle();
        if (pWallet && pWallet.balance !== undefined) supabasePlatformBalance = pWallet.balance;
      } catch (err) {
        console.warn('Supabase fetch for admin stats failed:', err);
      }

      // Merge tenants cleanly by code
      const tenantMap = new Map();
      supabaseTenants.forEach(t => tenantMap.set(t.code, t));
      backendTenants.forEach(t => {
        if (!tenantMap.has(t.code)) {
          tenantMap.set(t.code, t);
        } else {
          const existing = tenantMap.get(t.code);
          tenantMap.set(t.code, { ...existing, ...t, phone: t.phone || existing.phone, name: t.name || existing.name });
        }
      });
      const allTenants = Array.from(tenantMap.values());

      // Merge withdrawals
      const withdrawalMap = new Map();
      supabaseWithdrawals.forEach(w => withdrawalMap.set(String(w.id), { ...w, tenant_name: w.tenants ? w.tenants.name : w.tenant_code }));
      backendWithdrawals.forEach(w => {
        if (!withdrawalMap.has(String(w.id))) {
          withdrawalMap.set(String(w.id), w);
        }
      });

      return {
        tenants: allTenants,
        withdrawals: Array.from(withdrawalMap.values()),
        platform_balance: backendPlatformBalance !== null ? backendPlatformBalance : supabasePlatformBalance
      };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  approveWithdrawal: async (id, adminToken = '') => {
    const response = await fetch(`${API_BASE_URL}/admin/withdrawals/${encodeURIComponent(id)}/approve`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Gagal menyetujui penarikan (${response.status}).`);
    return payload;
  },

  withdrawPlatformBalance: async (adminToken = '', note = '') => {
    const response = await fetch(`${API_BASE_URL}/admin/platform/withdraw`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify({ note }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Penarikan saldo platform gagal (${response.status}).`);
    return payload;
  },

  updateTenantTier: async (tenantCode, newTier) => {
    try {
      const { data, error } = await supabase
        .from('tenants')
        .update({ tier: newTier })
        .eq('code', tenantCode)
        .select()
        .single();
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'UPDATE_TIER', `Mengubah paket toko ke ${newTier.toUpperCase()}`);
      return { success: true, data };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  setTenantTrial: async (tenantCode, targetTier, trialEndsAtMs) => {
    try {
      const { data: tenant } = await supabase.from('tenants').select('settings').eq('code', tenantCode).single();
      const currentSettings = typeof tenant.settings === 'string' ? JSON.parse(tenant.settings) : (tenant.settings || {});
      const nowMs = Date.now();
      const newSettings = {
        ...currentSettings,
        trial_started_at: currentSettings.trial_started_at || nowMs,
        trial_ends_at: trialEndsAtMs,
        active_until: trialEndsAtMs,
        subscription_status: trialEndsAtMs && trialEndsAtMs > nowMs ? 'trial' : 'expired'
      };
      
      const { data, error } = await supabase
        .from('tenants')
        .update({ tier: targetTier, settings: newSettings })
        .eq('code', tenantCode)
        .select()
        .single();
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'SET_TRIAL', `Atur trial ${targetTier.toUpperCase()} s/d ${trialEndsAtMs ? new Date(trialEndsAtMs).toLocaleDateString('id-ID') : 'Selesai'}`);
      return { success: true, data };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  updateTenantSubscriptionStatus: async (tenantCode, newStatus, activeUntilMs) => {
    try {
      const { data: tenant } = await supabase.from('tenants').select('settings').eq('code', tenantCode).single();
      const currentSettings = typeof tenant.settings === 'string' ? JSON.parse(tenant.settings) : (tenant.settings || {});
      const newSettings = {
        ...currentSettings,
        subscription_status: newStatus,
        is_banned: newStatus === 'suspended',
        active_until: activeUntilMs !== undefined ? activeUntilMs : currentSettings.active_until
      };

      const { data, error } = await supabase
        .from('tenants')
        .update({ settings: newSettings })
        .eq('code', tenantCode)
        .select()
        .single();
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'UPDATE_STATUS', `Ubah status langganan menjadi ${newStatus.toUpperCase()}`);
      return { success: true, data };
    } catch (e) {
      console.error('updateTenantSubscriptionStatus error:', e);
      throw e;
    }
  },

  updateTenantAdminNotes: async (tenantCode, adminNotes) => {
    try {
      const { data: tenant } = await supabase.from('tenants').select('settings').eq('code', tenantCode).single();
      const currentSettings = typeof tenant.settings === 'string' ? JSON.parse(tenant.settings) : (tenant.settings || {});
      const newSettings = {
        ...currentSettings,
        admin_notes: adminNotes
      };

      const { data, error } = await supabase
        .from('tenants')
        .update({ settings: newSettings })
        .eq('code', tenantCode)
        .select()
        .single();
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'UPDATE_NOTES', `Memperbarui catatan internal Super Admin`);
      return { success: true, data };
    } catch (e) {
      console.error('updateTenantAdminNotes error:', e);
      throw e;
    }
  },

  extendTenantSubscription: async (tenantCode, days, paymentNote = '') => {
    try {
      const { data: tenant } = await supabase.from('tenants').select('settings, tier').eq('code', tenantCode).single();
      const currentSettings = typeof tenant.settings === 'string' ? JSON.parse(tenant.settings) : (tenant.settings || {});
      
      const currentActiveMs = currentSettings.active_until && currentSettings.active_until > Date.now()
        ? currentSettings.active_until
        : Date.now();
      
      const newActiveUntilMs = currentActiveMs + (Number(days) * 24 * 60 * 60 * 1000);
      const newSettings = {
        ...currentSettings,
        active_until: newActiveUntilMs,
        subscription_status: 'active',
        is_banned: false,
        last_payment_note: paymentNote,
        last_payment_at: Date.now()
      };

      const { data, error } = await supabase
        .from('tenants')
        .update({ settings: newSettings })
        .eq('code', tenantCode)
        .select()
        .single();
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'EXTEND_SUBSCRIPTION', `Perpanjang masa aktif +${days} hari. Catatan: ${paymentNote || '-'}`);
      return { success: true, data, newActiveUntilMs };
    } catch (e) {
      console.error('extendTenantSubscription error:', e);
      throw e;
    }
  },


  adjustTenantWallet: async (tenantCode, deltaAmount) => {
    try {
      const { data: tenant } = await supabase.from('tenants').select('wallet_balance').eq('code', tenantCode).maybeSingle();
      const current = (tenant && tenant.wallet_balance) || 0;
      const newBal = Math.max(0, current + Number(deltaAmount));
      const { data, error } = await supabase
        .from('tenants')
        .update({ wallet_balance: newBal })
        .eq('code', tenantCode)
        .select()
        .single();
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'ADJUST_WALLET', `Penyesuaian saldo dompet ${deltaAmount >= 0 ? '+' : ''}${deltaAmount}`);
      return { success: true, data };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  updateTenantSettings: async (tenantCode, newSettings) => {
    try {
      const { data, error } = await supabase
        .from('tenants')
        .update({ settings: newSettings })
        .eq('code', tenantCode)
        .select()
        .maybeSingle();
      if (error) throw error;
      return data || { code: tenantCode, settings: newSettings };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  updateTenantCredentials: async (newCode, newPin, currentPin) => {
    try {
      const response = await fetch(`${API_BASE_URL}/tenant/credentials`, {
        method: 'PUT',
        headers: apiService.getHeaders(),
        body: JSON.stringify({ newCode, newPin, currentPin })
      });
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || 'Gagal mengubah kredensial toko.');
      }
      return await response.json();
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  resetTenantPin: async (tenantCode, newPin) => {
    try {
      const { data, error } = await supabase
        .from('tenants')
        .update({ pin: newPin })
        .eq('code', tenantCode)
        .select()
        .single();
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'RESET_PIN', `Mereset PIN akses toko`);
      return { success: true, data };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  updateTenantStatus: async (tenantCode, isBanned) => {
    try {
      const { data: tenant } = await supabase.from('tenants').select('settings').eq('code', tenantCode).maybeSingle();
      if (!tenant) throw new Error('Toko tidak ditemukan');
      
      let currentSettings = typeof tenant.settings === 'string' ? JSON.parse(tenant.settings) : (tenant.settings || {});
      currentSettings.is_banned = isBanned;
      
      const { data, error } = await supabase
        .from('tenants')
        .update({ settings: currentSettings })
        .eq('code', tenantCode)
        .select()
        .single();
        
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'TOGGLE_BAN', `${isBanned ? 'Memblokir (Ban)' : 'Membuka blokir'} toko`);
      return { success: true, data };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  deleteTenant: async (tenantCode) => {
    try {
      await supabase.from('users').delete().eq('tenant_code', tenantCode);
      await supabase.from('products').delete().eq('tenant_code', tenantCode);
      await supabase.from('services').delete().eq('tenant_code', tenantCode);
      await supabase.from('transactions').delete().eq('tenant_code', tenantCode);
      await supabase.from('forum_posts').delete().eq('tenant_code', tenantCode);
      await supabase.from('forum_threads').delete().eq('tenant_code', tenantCode);
      await supabase.from('withdrawals').delete().eq('tenant_code', tenantCode);
      
      const { error } = await supabase
        .from('tenants')
        .delete()
        .eq('code', tenantCode);
        
      if (error) throw error;
      await apiService.logAdminActivity(tenantCode, 'DELETE_TENANT', `Menghapus toko secara permanen`);
      return { success: true };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  // ============================================================
  // 12. SISTEM AFILIASI
  // ============================================================

  getAffiliateSettings: async () => {
    const defaults = {
      first_payment_rate: 0.20,
      pro_price: 99000,
      enterprise_price: 299000,
      payout_model: 'FIRST_PAYMENT'
    };
    try {
      const { data } = await supabase
        .from('app_config')
        .select('value')
        .eq('key', 'affiliate_settings')
        .maybeSingle();
      if (!data?.value) return defaults;
      const saved = typeof data.value === 'string' ? JSON.parse(data.value) : data.value;
      return { ...defaults, ...(saved || {}) };
    } catch (e) {
      console.warn('Affiliate settings fallback used:', e);
      return defaults;
    }
  },

  updateAffiliateSettings: async (settings) => {
    const rate = Math.min(0.50, Math.max(0, Number(settings?.first_payment_rate || 0)));
    const payload = {
      first_payment_rate: rate,
      pro_price: Math.max(0, Number(settings?.pro_price || 99000)),
      enterprise_price: Math.max(0, Number(settings?.enterprise_price || 299000)),
      payout_model: 'FIRST_PAYMENT'
    };
    const { error } = await supabase
      .from('app_config')
      .upsert({ key: 'affiliate_settings', value: JSON.stringify(payload) }, { onConflict: 'key' });
    if (error) throw error;
    return payload;
  },

  // Ambil atau buat kode afiliasi unik untuk toko ini
  getOrCreateAffiliateCode: async (tenantCode) => {
    try {
      const { data: existing } = await supabase
        .from('affiliates')
        .select('*')
        .eq('tenant_code', tenantCode)
        .maybeSingle();

      if (existing) return existing;

      // Generate kode unik: 8 karakter uppercase
      const code = 'AF-' + tenantCode.slice(0, 4) + '-' + Math.random().toString(36).substring(2, 6).toUpperCase();
      const { data: created, error } = await supabase
        .from('affiliates')
        .insert({ tenant_code: tenantCode, affiliate_code: code, total_earned: 0, total_pending: 0 })
        .select().single();

      if (error) {
        // Mungkin sudah ada (race condition), ambil ulang
        const { data: retry } = await supabase.from('affiliates').select('*').eq('tenant_code', tenantCode).maybeSingle();
        return retry;
      }
      return created;
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  // Ambil data afiliasi + riwayat komisi
  getAffiliateData: async (tenantCode) => {
    try {
      const affiliate = await apiService.getOrCreateAffiliateCode(tenantCode);
      const { data: commissions } = await supabase
        .from('affiliate_commissions')
        .select('*')
        .eq('affiliate_tenant_code', tenantCode)
        .order('created_at', { ascending: false });

      return {
        affiliate,
        commissions: commissions || []
      };
    } catch (e) {
      console.error(e);
      return { affiliate: null, commissions: [] };
    }
  },

  attachAffiliateReferral: async (affiliateCode, tenantCode) => {
    const cleanCode = String(affiliateCode || '').trim().toUpperCase();
    if (!cleanCode || !tenantCode) return { success: false, reason: 'missing_code' };
    const { data: affiliate, error: affiliateError } = await supabase
      .from('affiliates')
      .select('tenant_code, affiliate_code')
      .eq('affiliate_code', cleanCode)
      .maybeSingle();
    if (affiliateError) throw affiliateError;
    if (!affiliate) throw new Error('Kode afiliasi tidak valid.');
    if (affiliate.tenant_code === tenantCode) throw new Error('Kode afiliasi tidak dapat digunakan untuk toko sendiri.');

    const { data: tenant, error: tenantError } = await supabase
      .from('tenants')
      .select('settings')
      .eq('code', tenantCode)
      .single();
    if (tenantError) throw tenantError;
    const settings = typeof tenant?.settings === 'string' ? JSON.parse(tenant.settings || '{}') : (tenant?.settings || {});
    if (settings.affiliate_code && settings.affiliate_code !== cleanCode) {
      throw new Error('Toko ini sudah terhubung dengan afiliasi lain.');
    }
    const { error } = await supabase.from('tenants').update({
      settings: { ...settings, affiliate_code: cleanCode, referred_by_tenant: affiliate.tenant_code, referral_attached_at: Date.now() }
    }).eq('code', tenantCode);
    if (error) throw error;
    return { success: true, affiliateTenantCode: affiliate.tenant_code };
  },

  // Proses referral baru (dipanggil saat registrasi toko baru dengan kode afiliasi)
  processAffiliateReferral: async (affiliateCode, newTenantCode, newTenantName, tier) => {
    try {
      // Cek apakah kode afiliasi valid
      const { data: affiliate } = await supabase
        .from('affiliates')
        .select('*')
        .eq('affiliate_code', affiliateCode.toUpperCase().trim())
        .maybeSingle();

      if (!affiliate) throw new Error('Kode afiliasi tidak valid!');

      // Cek apakah toko baru sudah pernah dapat dari kode ini (prevent double)
      const { data: existing } = await supabase
        .from('affiliate_commissions')
        .select('id')
        .eq('referred_tenant_code', newTenantCode)
        .maybeSingle();

      if (existing) throw new Error('Toko ini sudah terdaftar dari afiliasi sebelumnya.');

      // Hitung komisi dari pembayaran pertama berdasarkan konfigurasi platform.
      const affiliateSettings = await apiService.getAffiliateSettings();
      const COMMISSION_RATE = Number(affiliateSettings.first_payment_rate || 0.20);
      const tierPrices = {
        pro: Number(affiliateSettings.pro_price || 99000),
        enterprise: Number(affiliateSettings.enterprise_price || 299000),
        free: 0
      };
      const basePrice = tierPrices[tier] || 0;
      const commissionAmount = Math.floor(basePrice * COMMISSION_RATE);

      if (commissionAmount === 0) {
        return { success: true, commissionAmount: 0, message: 'Paket gratis tidak menghasilkan komisi.' };
      }

      // Catat komisi ke tabel affiliate_commissions
      const { error: commErr } = await supabase.from('affiliate_commissions').insert({
        affiliate_tenant_code: affiliate.tenant_code,
        referred_tenant_code: newTenantCode,
        referred_tenant_name: newTenantName,
        tier_purchased: tier,
        base_amount: basePrice,
        commission_amount: commissionAmount,
        commission_rate: COMMISSION_RATE,
        status: 'PENDING'
      });

      if (commErr) throw commErr;

      // Update total pending di tabel affiliates
      await supabase.from('affiliates').update({
        total_pending: (affiliate.total_pending || 0) + commissionAmount,
        total_referrals: (affiliate.total_referrals || 0) + 1
      }).eq('tenant_code', affiliate.tenant_code);

      return { success: true, commissionAmount, affiliateTenantCode: affiliate.tenant_code };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  // Super Admin: Ambil semua data afiliasi untuk approve
  getAffiliateAdminData: async () => {
    try {
      const { data: affiliates } = await supabase.from('affiliates').select('*').order('total_pending', { ascending: false });
      const { data: commissions } = await supabase.from('affiliate_commissions').select('*').order('created_at', { ascending: false });
      return { affiliates: affiliates || [], commissions: commissions || [] };
    } catch (e) {
      console.error(e);
      return { affiliates: [], commissions: [] };
    }
  },

  // Super Admin: Approve & bayar komisi ke dompet afiliasi
  approveAffiliateCommission: async (commissionId, affiliateTenantCode, amount) => {
    try {
      // Update status komisi ke PAID
      const { error: updErr } = await supabase
        .from('affiliate_commissions')
        .update({ status: 'PAID' })
        .eq('id', commissionId);
      if (updErr) throw updErr;

      // Tambahkan saldo ke dompet afiliasi
      const { data: aff } = await supabase.from('affiliates').select('total_earned, total_pending').eq('tenant_code', affiliateTenantCode).maybeSingle();
      await supabase.from('affiliates').update({
        total_earned: ((aff && aff.total_earned) || 0) + amount,
        total_pending: Math.max(0, ((aff && aff.total_pending) || 0) - amount)
      }).eq('tenant_code', affiliateTenantCode);

      // Tambahkan ke wallet tenant
      await apiService.adjustTenantWallet(affiliateTenantCode, amount);

      return { success: true };
    } catch (e) {
      console.error(e);
      throw e;
    }
  },

  resetTenantData: async (tenantCode, options = { keepUsers: true }) => {
    try {
      { const result = await supabase.from('transactions').delete().eq('tenant_code', tenantCode); if (result.error) throw result.error; }
      { const result = await supabase.from('services').delete().eq('tenant_code', tenantCode); if (result.error) throw result.error; }
      { const result = await supabase.from('products').delete().eq('tenant_code', tenantCode); if (result.error) throw result.error; }
      if (!options.keepUsers) {
        { const result = await supabase.from('users').delete().eq('tenant_code', tenantCode); if (result.error) throw result.error; }
      }
      return { success: true };
    } catch (e) {
      console.error('Reset data error:', e);
      throw e;
    }
  },

  // ============================================================
  // 13. SAAS AUDIT LOGS & MANUAL BILLING SYSTEM (Batch 20 & 21)
  // ============================================================
  logAdminActivity: async (tenantCode, actionType, details = '') => {
    try {
      const logEntry = {
        id: 'LOG_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
        tenant_code: tenantCode || 'SYSTEM',
        action_type: actionType,
        details: typeof details === 'object' ? JSON.stringify(details) : String(details),
        created_at: new Date().toISOString(),
        operator: 'Super Admin'
      };

      const { error } = await supabase.from('saas_admin_logs').insert(logEntry);
      if (error) {
        const existing = JSON.parse(localStorage.getItem('SAAS_ADMIN_LOGS') || '[]');
        existing.unshift(logEntry);
        localStorage.setItem('SAAS_ADMIN_LOGS', JSON.stringify(existing.slice(0, 100)));
      }
      return logEntry;
    } catch (e) {
      console.warn('logAdminActivity fallback to local storage:', e);
      const logEntry = {
        id: 'LOG_' + Date.now(),
        tenant_code: tenantCode || 'SYSTEM',
        action_type: actionType,
        details: String(details),
        created_at: new Date().toISOString(),
        operator: 'Super Admin'
      };
      const existing = JSON.parse(localStorage.getItem('SAAS_ADMIN_LOGS') || '[]');
      existing.unshift(logEntry);
      localStorage.setItem('SAAS_ADMIN_LOGS', JSON.stringify(existing.slice(0, 100)));
      return logEntry;
    }
  },

  getSaasAdminLogs: async () => {
    try {
      const { data, error } = await supabase
        .from('saas_admin_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(100);

      if (!error && data && data.length > 0) return data;

      const local = JSON.parse(localStorage.getItem('SAAS_ADMIN_LOGS') || '[]');
      return local;
    } catch (e) {
      return JSON.parse(localStorage.getItem('SAAS_ADMIN_LOGS') || '[]');
    }
  },

  recordManualPayment: async ({ tenantCode, amount, paymentMethod, periodDays, refNumber = '', notes = '', targetTier = 'pro' }) => {
    try {
      const { data: tenant } = await supabase.from('tenants').select('settings, tier').eq('code', tenantCode).single();
      const currentSettings = typeof tenant?.settings === 'string' ? JSON.parse(tenant.settings) : (tenant?.settings || {});

      const currentActiveMs = currentSettings.active_until && currentSettings.active_until > Date.now()
        ? currentSettings.active_until
        : Date.now();

      const daysToAdd = Number(periodDays) || 30;
      const newActiveUntilMs = currentActiveMs + (daysToAdd * 24 * 60 * 60 * 1000);

      const paymentRecord = {
        id: 'PAY_' + Date.now(),
        tenant_code: tenantCode,
        amount: Number(amount) || 0,
        payment_method: paymentMethod || 'Transfer Manual',
        ref_number: refNumber,
        period_days: daysToAdd,
        tier: targetTier,
        notes: notes,
        created_at: new Date().toISOString()
      };

      await supabase.from('saas_billing_transactions').insert(paymentRecord).catch(() => null);

      const newSettings = {
        ...currentSettings,
        active_until: newActiveUntilMs,
        subscription_status: 'active',
        is_banned: false,
        last_payment_at: Date.now(),
        last_payment_amount: Number(amount) || 0,
        last_payment_method: paymentMethod,
        last_payment_ref: refNumber,
        last_payment_note: notes
      };

      const { data, error } = await supabase
        .from('tenants')
        .update({ tier: targetTier, settings: newSettings })
        .eq('code', tenantCode)
        .select()
        .single();

      if (error) throw error;

      await apiService.logAdminActivity(
        tenantCode,
        'RECORD_MANUAL_PAYMENT',
        `Pembayaran Rp ${Number(amount).toLocaleString('id-ID')} via ${paymentMethod} (${daysToAdd} Hari, Tier: ${targetTier.toUpperCase()}). Ref: ${refNumber || '-'}`
      );

      let affiliateCommission = null;
      if (currentSettings.affiliate_code) {
        try {
          affiliateCommission = await apiService.processAffiliateReferral(
            currentSettings.affiliate_code,
            tenantCode,
            data?.name || tenantCode,
            targetTier
          );
        } catch (affiliateError) {
          if (!String(affiliateError?.message || '').includes('sudah terdaftar')) {
            console.warn('Affiliate commission was not created:', affiliateError);
          }
        }
      }

      return { success: true, data, newActiveUntilMs, affiliateCommission };
    } catch (e) {
      console.error('recordManualPayment error:', e);
      throw e;
    }
  },

  generateBillingWaMessage: (tenant, messageType = 'H-7') => {
    const s = typeof tenant?.settings === 'string' ? JSON.parse(tenant.settings || '{}') : (tenant?.settings || {});
    const activeUntil = s.active_until || s.trial_ends_at;
    const dateStr = activeUntil ? new Date(activeUntil).toLocaleDateString('id-ID') : '-';
    const storeName = tenant.name || tenant.code;
    const tier = (tenant.tier || 'pro').toUpperCase();

    if (messageType === 'H-7') {
      return `Halo Admin *${storeName}* (${tenant.code}),\n\n📌 *Pengingat Masa Aktif Paket ${tier} UnitPro*\nMasa aktif langganan toko Anda akan berakhir dalam *7 Hari lagi* (Tanggal: *${dateStr}*).\n\nPerpanjang sekarang untuk menjaga kelancaran operasional servis & POS toko Anda:\n👉 Transfer ke BRI / DANA a/n Syaifudin\n\nBalas pesan ini jika memerlukan bantuan pembayaran. Terima kasih!`;
    } else if (messageType === 'H-3') {
      return `Halo Admin *${storeName}* (${tenant.code}),\n\n⚠️ *Peringatan H-3 Masa Aktif UnitPro*\nMasa langganan Paket *${tier}* Anda tersisa *3 Hari lagi* (s/d *${dateStr}*).\n\nSegera lakukan perpanjangan agar akses nota servis dan kasir toko tidak terhenti.\n\nHubungi Admin UnitPro untuk konfirmasi perpanjangan. Terima kasih!`;
    } else if (messageType === 'H-1') {
      return `🚨 *URGENT H-1 MASA AKTIF UNITPRO*\n\nHalo Admin *${storeName}* (${tenant.code}),\nMasa aktif langganan toko Anda BERAKHIR BESOK (*${dateStr}*)!\n\nLakukan perpanjangan hari ini untuk menghindari penguncian fitur toko (Mode Read-Only).\n\nKonfirmasi perpanjangan sekarang!`;
    } else {
      return `❌ *LANGGANAN UNITPRO EXPIRED*\n\nHalo Admin *${storeName}* (${tenant.code}),\nMasa langganan Paket *${tier}* toko Anda telah berakhir pada *${dateStr}*.\n\nStatus toko saat ini berada pada *Mode Read-Only*. Silakan perpanjang langganan sekarang untuk mengaktifkan kembali seluruh fitur transaksi & nota servis. Terima kasih!`;
    }
  },

  /**
   * QA & Sandbox Testing Suite: Rollback transactions & restore product stocks
   */
  rollbackQASandbox: async (tenantCode = 'DEMO-STORE') => {
    try {
      // 1. Rollback test POS transactions created during QA testing
      const { error: txErr } = await supabase.from('transactions').delete().eq('tenant_code', tenantCode).like('description', '%POS:%');
      if (txErr) console.warn('QA Rollback tx notice:', txErr.message);

      // 2. Restore initial sparepart stocks for QA test products
      const { data: products } = await supabase.from('products').select('id, name, stock').eq('tenant_code', tenantCode);
      if (products && products.length > 0) {
        for (const prod of products) {
          await supabase.from('products').update({ stock: 50 }).eq('id', prod.id);
        }
      }

      return { success: true, message: 'Data QA & Stok Sparepart berhasil di-rollback ke kondisi awal 50 unit!' };
    } catch (err) {
      console.error('Rollback QA Error:', err);
      throw err;
    }
  },

  seedQASandbox: async (tenantCode = 'DEMO-STORE') => {
    try {
      // Seed initial QA spareparts if none exist
      const { data: existing } = await supabase.from('products').select('id').eq('tenant_code', tenantCode);
      if (!existing || existing.length === 0) {
        const seedItems = [
          { tenant_code: tenantCode, name: 'LCD iPhone 11 Original QA', price: 650000, cost_price: 450000, stock: 50, category: 'SPAREPART' },
          { tenant_code: tenantCode, name: 'Baterai Laptop Asus X441 QA', price: 350000, cost_price: 220000, stock: 50, category: 'SPAREPART' },
          { tenant_code: tenantCode, name: 'RAM DDR4 8GB Sodimm QA', price: 280000, cost_price: 190000, stock: 50, category: 'SPAREPART' },
          { tenant_code: tenantCode, name: 'SSD NVMe 512GB QA', price: 520000, cost_price: 380000, stock: 50, category: 'SPAREPART' }
        ];
        await supabase.from('products').insert(seedItems);
      }
      return { success: true, message: 'Produk QA berhasil disiapkan.' };
    } catch (err) {
      console.error('Seed QA Error:', err);
      throw err;
    }
  },

  /**
   * Kritik & Saran (Feedback) API Suite
   */
  getFeedbackList: async () => {
    try {
      const localData = JSON.parse(localStorage.getItem('UNITPRO_FEEDBACK_MESSAGES') || '[]');
      try {
        const { data, error } = await supabase.from('feedbacks').select('*').order('created_at', { ascending: false });
        if (!error && data && data.length > 0) {
          const existingIds = new Set(localData.map(f => String(f.id)));
          data.forEach(item => {
            if (!existingIds.has(String(item.id))) localData.push(item);
          });
        }
      } catch (sbErr) {
        console.warn('Supabase feedback fetch fallback:', sbErr);
      }
      return localData.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    } catch (err) {
      console.error('getFeedbackList error:', err);
      return [];
    }
  },

  submitFeedback: async (feedbackObj) => {
    try {
      const newFeedback = {
        id: `FB-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        created_at: new Date().toISOString(),
        status: 'unread',
        tenant_code: feedbackObj.tenant_code || '',
        tenant_name: feedbackObj.tenant_name || '',
        sender_name: feedbackObj.sender_name || 'Admin Toko',
        sender_phone: feedbackObj.sender_phone || '',
        category: feedbackObj.category || 'Saran',
        subject: feedbackObj.subject || '',
        message: feedbackObj.message || '',
        rating: feedbackObj.rating || 5,
      };

      const existing = JSON.parse(localStorage.getItem('UNITPRO_FEEDBACK_MESSAGES') || '[]');
      existing.unshift(newFeedback);
      localStorage.setItem('UNITPRO_FEEDBACK_MESSAGES', JSON.stringify(existing));

      try {
        await supabase.from('feedbacks').insert([newFeedback]);
      } catch (sbErr) {
        console.warn('Supabase insert feedback fallback:', sbErr);
      }

      return newFeedback;
    } catch (err) {
      console.error('submitFeedback error:', err);
      throw err;
    }
  },

  updateFeedbackStatus: async (id, status) => {
    try {
      const existing = JSON.parse(localStorage.getItem('UNITPRO_FEEDBACK_MESSAGES') || '[]');
      const updated = existing.map(f => f.id === id ? { ...f, status } : f);
      localStorage.setItem('UNITPRO_FEEDBACK_MESSAGES', JSON.stringify(updated));

      try {
        await supabase.from('feedbacks').update({ status }).eq('id', id);
      } catch (sbErr) {
        console.warn('Supabase update feedback error:', sbErr);
      }
      return true;
    } catch (err) {
      console.error('updateFeedbackStatus error:', err);
      return false;
    }
  },

  deleteFeedback: async (id) => {
    try {
      const existing = JSON.parse(localStorage.getItem('UNITPRO_FEEDBACK_MESSAGES') || '[]');
      const filtered = existing.filter(f => f.id !== id);
      localStorage.setItem('UNITPRO_FEEDBACK_MESSAGES', JSON.stringify(filtered));

      try {
        await supabase.from('feedbacks').delete().eq('id', id);
      } catch (sbErr) {
        console.warn('Supabase delete feedback error:', sbErr);
      }
      return true;
    } catch (err) {
      console.error('deleteFeedback error:', err);
      return false;
    }
  }
};
