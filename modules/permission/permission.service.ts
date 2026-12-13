// modules/permission/permission.service.ts
import { db } from '@/prisma/db';
import crypto from 'crypto';
import {
  ALL_PERMISSION_CODES,
  PERMISSION_CATALOG,
  PERMISSION_PACKAGES,
} from '@/lib/permissions';

export interface UserPermissionDetail {
  userId: string;
  role: string;
  permissions: string[];
}

const OFFICIAL_CODE_SET = new Set<string>(ALL_PERMISSION_CODES);

const SYSTEM_PACKAGE_CATEGORIES: Record<string, string> = {
  guru_standar: 'Pengajaran',
  koordinator_kurikulum: 'Kurikulum',
  asisten_penilai: 'Asesmen',
  wali_kelas: 'Kesiswaan',
  administrator_penuh: 'Administrasi',
};

let hasSyncedCatalog = false;
let syncInFlight: Promise<void> | null = null;

async function syncCatalogAndPackagesToDb(): Promise<void> {
  const existingPerms = await db.orm.public.Permission.all();
  const existingByCode = new Map(existingPerms.map((p) => [p.code, p]));
  const now = new Date().toISOString();

  for (const item of PERMISSION_CATALOG) {
    const existing = existingByCode.get(item.code);
    if (!existing) {
      try {
        await db.orm.public.Permission.create({
          id: crypto.randomUUID(),
          code: item.code,
          name: item.name,
          category: item.category,
          description: item.description,
          createdAt: now,
        });
      } catch {
        // Ignore race condition if another worker inserted concurrently
      }
    } else if (
      existing.name !== item.name ||
      existing.category !== item.category ||
      (existing.description ?? '') !== item.description
    ) {
      await db.orm.public.Permission.where({ id: existing.id }).update({
        name: item.name,
        category: item.category,
        description: item.description,
      });
    }
  }

  const existingPackages = await db.orm.public.PermissionPackage.all();
  const pkgById = new Map(existingPackages.map((p) => [p.id, p]));
  const pkgByName = new Map(existingPackages.map((p) => [p.name, p]));

  for (const pkg of PERMISSION_PACKAGES) {
    const existingPkg = pkgById.get(pkg.id) || pkgByName.get(pkg.name);
    const category = SYSTEM_PACKAGE_CATEGORIES[pkg.id] || 'Umum';

    if (!existingPkg) {
      try {
        await db.orm.public.PermissionPackage.create({
          id: pkg.id,
          name: pkg.name,
          category,
          badge: pkg.badge,
          description: pkg.description,
          permissions: JSON.stringify(pkg.permissions),
          isSystem: true,
          createdAt: now,
          updatedAt: now,
        });
      } catch {
        // Ignore concurrent insert race
      }
    } else if (existingPkg.isSystem) {
      let currentPerms: string[] = [];
      try {
        const parsed = JSON.parse(existingPkg.permissions);
        if (Array.isArray(parsed)) currentPerms = parsed;
      } catch {
        currentPerms = [];
      }
      const currentSet = new Set(currentPerms);
      const missingFromPkg = pkg.permissions.filter((c) => !currentSet.has(c));
      if (missingFromPkg.length > 0) {
        const merged = Array.from(new Set([...currentPerms, ...pkg.permissions]));
        await db.orm.public.PermissionPackage.where({ id: existingPkg.id }).update({
          permissions: JSON.stringify(merged),
          updatedAt: now,
        });
      }
    }
  }
}

export const permissionService = {
  /**
   * Memastikan tabel permission & permissionPackage di DB selalu sinkron dengan PERMISSION_CATALOG.
   * Mencegah kasus permission baru (seperti GRADEBOOK_CONFIG) hilang di production jika seed belum dijalankan.
   */
  async ensureCatalogSynced(force = false): Promise<void> {
    if (hasSyncedCatalog && !force) return;
    if (syncInFlight) {
      await syncInFlight;
      if (!force) return;
    }

    syncInFlight = (async () => {
      try {
        await syncCatalogAndPackagesToDb();
        hasSyncedCatalog = true;
      } finally {
        syncInFlight = null;
      }
    })();

    await syncInFlight;
  },

  /**
   * Mengambil seluruh katalog permission dari database, dikelompokkan berdasarkan kategori.
   */
  async getPermissionsCatalog() {
    await this.ensureCatalogSynced();
    const permissions = await db.orm.public.Permission.all();
    return permissions.sort((a, b) => a.category.localeCompare(b.category) || a.code.localeCompare(b.code));
  },

  /**
   * Mengambil kode permission aktif milik user tertentu.
   */
  async getUserPermissions(userId: string): Promise<string[]> {
    await this.ensureCatalogSynced();
    const user = await db.orm.public.User.where({ id: userId }).first();
    if (!user) {
      throw new Error('Pengguna tidak ditemukan.');
    }

    if (user.role === 'SUPERADMIN') {
      return [...ALL_PERMISSION_CODES];
    }

    const userPerms = await db.orm.public.UserPermission.where({ userId }).all();
    if (userPerms.length === 0) {
      return [];
    }

    const allPerms = await db.orm.public.Permission.all();
    const permMap = new Map(allPerms.map((p) => [p.id, p.code]));

    return userPerms
      .map((up) => permMap.get(up.permissionId))
      .filter((code): code is string => Boolean(code));
  },

  /**
   * Memperbarui daftar hak akses (permissions) untuk seorang pengguna.
   */
  async updateUserPermissions(userId: string, requestedCodes: string[]): Promise<string[]> {
    await this.ensureCatalogSynced();
    const user = await db.orm.public.User.where({ id: userId }).first();
    if (!user) {
      throw new Error('Pengguna tidak ditemukan.');
    }

    const uniqueRequestedCodes = Array.from(new Set(requestedCodes));

    let allPerms = await db.orm.public.Permission.all();
    let permCodeToId = new Map(allPerms.map((p) => [p.code, p.id]));

    const missingOfficial = uniqueRequestedCodes.filter(
      (code) => OFFICIAL_CODE_SET.has(code) && !permCodeToId.has(code)
    );
    if (missingOfficial.length > 0) {
      await this.ensureCatalogSynced(true);
      allPerms = await db.orm.public.Permission.all();
      permCodeToId = new Map(allPerms.map((p) => [p.code, p.id]));

      const stillMissing = missingOfficial.filter((code) => !permCodeToId.has(code));
      if (stillMissing.length > 0) {
        throw new Error(
          `Permission resmi berikut gagal disinkronkan ke database: ${stillMissing.join(', ')}`
        );
      }
    }

    // Hapus seluruh permission lama untuk user ini
    const existing = await db.orm.public.UserPermission.where({ userId }).all();
    for (const up of existing) {
      await db.orm.public.UserPermission.where({ id: up.id }).delete();
    }

    // Insert permission baru yang valid
    const validCodes: string[] = [];
    for (const code of uniqueRequestedCodes) {
      const permId = permCodeToId.get(code);
      if (permId) {
        await db.orm.public.UserPermission.create({
          id: crypto.randomUUID(),
          userId,
          permissionId: permId,
          createdAt: new Date().toISOString(),
        });
        validCodes.push(code);
      }
    }

    return validCodes;
  },

  /**
   * Mengambil seluruh pengguna guru & admin beserta daftar permission aktif masing-masing.
   */
  async getUsersWithPermissions() {
    await this.ensureCatalogSynced();
    const users = await db.orm.public.User.all();
    const targetUsers = users.filter((u) => u.role !== 'MURID');
    const allUserPerms = await db.orm.public.UserPermission.all();
    const allPerms = await db.orm.public.Permission.all();
    const permMap = new Map(allPerms.map((p) => [p.id, p.code]));

    const userPermsMap = new Map<string, string[]>();
    for (const up of allUserPerms) {
      const code = permMap.get(up.permissionId);
      if (code) {
        const list = userPermsMap.get(up.userId) || [];
        list.push(code);
        userPermsMap.set(up.userId, list);
      }
    }

    return targetUsers.map((user) => {
      const permissions =
        user.role === 'SUPERADMIN'
          ? [...ALL_PERMISSION_CODES]
          : userPermsMap.get(user.id) || [];

      return {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        isActive: user.isActive,
        createdAt: new Date(user.createdAt).toISOString(),
        permissions,
      };
    });
  },

  /**
   * Mengambil seluruh paket preset permission dari database.
   */
  async getAllPackages() {
    await this.ensureCatalogSynced();
    const rawPackages = await db.orm.public.PermissionPackage.all();
    return rawPackages
      .map((pkg) => {
        let permissions: string[] = [];
        try {
          permissions = JSON.parse(pkg.permissions);
        } catch (e) {
          permissions = [];
        }
        return {
          id: pkg.id,
          name: pkg.name,
          category: pkg.category,
          badge: pkg.badge,
          description: pkg.description || '',
          permissions,
          isSystem: pkg.isSystem,
          createdAt: new Date(pkg.createdAt).toISOString(),
          updatedAt: new Date(pkg.updatedAt).toISOString(),
        };
      })
      .sort((a, b) => (b.isSystem ? 1 : 0) - (a.isSystem ? 1 : 0) || a.name.localeCompare(b.name));
  },

  /**
   * Membuat paket permission baru.
   */
  async createPackage(data: {
    name: string;
    category?: string;
    badge?: string;
    description?: string;
    permissions: string[];
  }) {
    const existing = await db.orm.public.PermissionPackage.where({ name: data.name.trim() }).first();
    if (existing) {
      throw new Error(`Paket dengan nama "${data.name}" sudah ada.`);
    }

    const id = crypto.randomUUID();
    const created = await db.orm.public.PermissionPackage.create({
      id,
      name: data.name.trim(),
      category: data.category?.trim() || 'Umum',
      badge: data.badge?.trim() || 'Custom',
      description: data.description?.trim() || null,
      permissions: JSON.stringify(data.permissions || []),
      isSystem: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    return {
      ...created,
      permissions: data.permissions || [],
    };
  },

  /**
   * Memperbarui paket permission yang ada.
   */
  async updatePackage(
    id: string,
    data: {
      name: string;
      category?: string;
      badge?: string;
      description?: string;
      permissions: string[];
    }
  ) {
    const pkg = await db.orm.public.PermissionPackage.where({ id }).first();
    if (!pkg) {
      throw new Error('Paket permission tidak ditemukan.');
    }

    if (data.name.trim() !== pkg.name) {
      const duplicate = await db.orm.public.PermissionPackage.where({ name: data.name.trim() }).first();
      if (duplicate && duplicate.id !== id) {
        throw new Error(`Paket dengan nama "${data.name}" sudah digunakan.`);
      }
    }

    await db.orm.public.PermissionPackage.where({ id }).update({
      name: data.name.trim(),
      category: data.category?.trim() || pkg.category,
      badge: data.badge?.trim() || pkg.badge,
      description: data.description !== undefined ? data.description.trim() || null : pkg.description,
      permissions: JSON.stringify(data.permissions),
      updatedAt: new Date().toISOString(),
    });

    return {
      id,
      name: data.name.trim(),
      category: data.category?.trim() || pkg.category,
      badge: data.badge?.trim() || pkg.badge,
      description: data.description?.trim() || '',
      permissions: data.permissions,
      isSystem: pkg.isSystem,
    };
  },

  /**
   * Menghapus paket permission.
   */
  async deletePackage(id: string) {
    const pkg = await db.orm.public.PermissionPackage.where({ id }).first();
    if (!pkg) {
      throw new Error('Paket permission tidak ditemukan.');
    }
    if (pkg.isSystem) {
      throw new Error('Paket bawaan sistem tidak dapat dihapus.');
    }

    await db.orm.public.PermissionPackage.where({ id }).delete();
    return { id, name: pkg.name };
  },
};
