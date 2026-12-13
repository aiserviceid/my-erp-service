import { useEffect } from 'react';
import { apiService } from '../services/api';
import { demoStore } from '../services/demoStore';
import { allocateServiceDiscount, transactionMatchesServiceResi } from '../utils/financeUtils';

const isDemoTenant = (tenantCode) => String(tenantCode || '').toUpperCase() === 'DEMO-STORE';

export default function DemoFlowBootstrap() {
  useEffect(() => {
    const original = {
      getProducts: apiService.getProducts,
      getUsers: apiService.getUsers,
      getServices: apiService.getServices,
      getTransactions: apiService.getTransactions,
      addProduct: apiService.addProduct,
      updateProduct: apiService.updateProduct,
      deleteProduct: apiService.deleteProduct,
      get: apiService.get,
      post: apiService.post,
      settleServicePickup: apiService.settleServicePickup,
      trackService: apiService.trackService,
    };

    apiService.getProducts = async (tenantCode) => isDemoTenant(tenantCode) ? demoStore.getProducts() : original.getProducts(tenantCode);
    apiService.getUsers = async (tenantCode) => isDemoTenant(tenantCode) ? demoStore.getUsers() : original.getUsers(tenantCode);
    apiService.getServices = async (tenantCode) => isDemoTenant(tenantCode) ? demoStore.getServices() : original.getServices(tenantCode);
    apiService.getTransactions = async (tenantCode) => isDemoTenant(tenantCode) ? demoStore.getTransactions() : original.getTransactions(tenantCode);

    apiService.addProduct = async (productData, userName) => isDemoTenant(productData?.tenant_code)
      ? demoStore.addProduct(productData)
      : original.addProduct(productData, userName);

    apiService.updateProduct = async (id, productData, currentStock, userName, description) => isDemoTenant(productData?.tenant_code) || String(id).startsWith('PROD-')
      ? demoStore.updateProduct(id, productData)
      : original.updateProduct(id, productData, currentStock, userName, description);

    apiService.deleteProduct = async (id) => String(id).startsWith('PROD-')
      ? demoStore.deleteProduct(id)
      : original.deleteProduct(id);

    apiService.get = async (endpoint) => {
      if (endpoint === '/services/DEMO-STORE') return demoStore.getServices();
      if (endpoint === '/transactions/DEMO-STORE') return demoStore.getTransactions();
      if (endpoint === '/products/DEMO-STORE') return demoStore.getProducts();
      if (endpoint === '/users/DEMO-STORE') return demoStore.getUsers();
      return original.get(endpoint);
    };

    apiService.post = async (endpoint, body = {}) => {
      if (isDemoTenant(body.tenant_code)) {
        if (endpoint === '/services') return demoStore.addService(body);
        if (endpoint === '/services/update') {
          const { resi, tenant_code, ...updates } = body;
          return demoStore.updateService(resi, updates);
        }
        if (endpoint === '/services/finish') return demoStore.updateService(body.resi, body);
        if (endpoint === '/transactions') return demoStore.addTransaction(body);
        if (endpoint === '/users') return demoStore.addUser(body);
        if (endpoint === '/products') return demoStore.addProduct(body);
      }
      if (endpoint.startsWith('/transactions/') && endpoint.endsWith('/update')) {
        const txId = endpoint.split('/')[2];
        if (String(txId).startsWith('DEMO-TX-')) {
          const allTxs = demoStore.getTransactions();
          const target = allTxs.find((t) => String(t.id) === String(txId));
          if (target) {
            const updated = { ...target, ...body };
            const STORAGE_KEY = 'UNITPRO_DEMO_STORE_V1';
            try {
              const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}');
              raw.transactions = (raw.transactions || allTxs).map((t) => String(t.id) === String(txId) ? updated : t);
              window.localStorage.setItem(STORAGE_KEY, JSON.stringify(raw));
            } catch (_) {}
            return updated;
          }
        }
      }
      return original.post(endpoint, body);
    };

    apiService.settleServicePickup = async (payload = {}) => {
      if (!isDemoTenant(payload.tenant_code)) return original.settleServicePickup(payload);
      const { resi, part_fee = 0, jasa_fee = 0, discount = 0, technician_id = null, issue = '', customer_name = '' } = payload;
      const { partFee, jasaFee, partAfterDiscount, jasaAfterDiscount, subtotal } = allocateServiceDiscount(part_fee, jasa_fee, discount);
      if (subtotal <= 0) throw new Error('Rincian pembayaran servis belum diisi. Tandai Selesai dan isi biaya terlebih dahulu.');
      const existing = demoStore.getTransactions().filter((row) => transactionMatchesServiceResi(row.description, resi));
      const hasJasa = existing.some((r) => ['INCOME', 'INCOME_JASA'].includes(String(r.type || '').toUpperCase()));
      const hasPart = existing.some((r) => ['INCOME', 'INCOME_SPAREPART'].includes(String(r.type || '').toUpperCase()));
      const createdTransactions = [];
      const customerSuffix = customer_name ? ` (${customer_name})` : '';
      if (jasaAfterDiscount > 0 && !hasJasa) {
        createdTransactions.push(demoStore.addTransaction({ tenant_code: 'DEMO-STORE', type: 'INCOME_JASA', amount: jasaAfterDiscount, description: `Jasa Servis Resi ${resi}${customerSuffix}` }));
      }
      if (partAfterDiscount > 0 && !hasPart) {
        createdTransactions.push(demoStore.addTransaction({ tenant_code: 'DEMO-STORE', type: 'INCOME_SPAREPART', amount: partAfterDiscount, description: `Sparepart Servis Resi ${resi}${customerSuffix}` }));
      }
      const service = demoStore.updateService(resi, { status: 'DIAMBIL', part_fee: partFee, jasa_fee: jasaFee, technician_id, ...(issue ? { issue } : {}) });
      return { service, createdTransactions, alreadySettled: createdTransactions.length === 0 };
    };

    apiService.trackService = async (resi) => {
      const demo = demoStore.findService(resi);
      if (demo) return { ...demo, tenant_name: 'UnitPro Demo Store' };
      return original.trackService(resi);
    };

    window.UnitProDemo = {
      reset: () => demoStore.reset(),
      load: () => ({
        products: demoStore.getProducts(),
        users: demoStore.getUsers(),
        services: demoStore.getServices(),
        transactions: demoStore.getTransactions(),
      }),
    };

    return () => {
      Object.assign(apiService, original);
      delete window.UnitProDemo;
    };
  }, []);

  return null;
}
