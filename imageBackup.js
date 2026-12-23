import crypto from "node:crypto";
import sharp from "sharp";
import { storage } from "./firebaseAdmin.js";
import {
  getProductImageBackup,
  saveProductImageBackup,
  updateProduct
} from "./store.js";

const MAX_BACKUP_BYTES = 520 * 1024;

export function extractStoragePathFromUrl(imageUrl) {
  const raw = String(imageUrl || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (!parsed.hostname.includes("firebasestorage.googleapis.com")) return "";
    const marker = "/o/";
    const idx = parsed.pathname.indexOf(marker);
    if (idx < 0) return "";
    return decodeURIComponent(parsed.pathname.slice(idx + marker.length));
  } catch {
    return "";
  }
}

export function getEffectiveStoragePath(product) {
  return String(product?.imageStoragePath || "").trim() || extractStoragePathFromUrl(product?.imageUrl);
}

export async function createCompactBackupPayload(inputBuffer, mimeInput = "image/jpeg") {
  if (!Buffer.isBuffer(inputBuffer) || inputBuffer.length === 0) return null;
  const mime = String(mimeInput || "image/jpeg").toLowerCase();

  if (inputBuffer.length <= MAX_BACKUP_BYTES && mime !== "image/svg+xml") {
    return {
      base64: inputBuffer.toString("base64"),
      mime
    };
  }

  try {
    for (const [dim, quality] of [
      [1400, 82],
      [1100, 76],
      [850, 70]
    ]) {
      const out = await sharp(inputBuffer)
        .rotate()
        .resize(dim, dim, { fit: "inside", withoutEnlargement: true })
        .webp({ quality })
        .toBuffer();
      if (out.length <= MAX_BACKUP_BYTES) {
        return {
          base64: out.toString("base64"),
          mime: "image/webp"
        };
      }
    }
  } catch {
    // Fall through to size check below.
  }

  if (inputBuffer.length <= 680 * 1024) {
    return {
      base64: inputBuffer.toString("base64"),
      mime
    };
  }
  return null;
}

export async function backupProductImageBuffer(productId, buffer, mime = "image/jpeg") {
  if (!productId || !Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  const payload = await createCompactBackupPayload(buffer, mime);
  if (!payload) return false;
  return saveProductImageBackup(productId, payload);
}

export async function resolveProductImageBuffer(product, { lazyBackup = true } = {}) {
  if (!product) return null;

  const storagePath = getEffectiveStoragePath(product);
  if (storagePath) {
    try {
      const file = storage.bucket().file(storagePath);
      const [exists] = await file.exists();
      if (exists) {
        const [buffer] = await file.download();
        const [meta] = await file.getMetadata().catch(() => [{}]);
        const mime = String(meta?.contentType || product.imageMime || "image/jpeg");
        if (lazyBackup && buffer?.length) {
          getProductImageBackup(product.id)
            .then((existing) => {
              if (!existing) return backupProductImageBuffer(product.id, buffer, mime);
              return null;
            })
            .catch(() => {});
        }
        return { buffer, mime, source: "firebase-storage" };
      }
    } catch {
      // Fall back to Firestore backup.
    }
  }

  try {
    const backup = await getProductImageBackup(product.id);
    if (backup?.base64) {
      const buffer = Buffer.from(backup.base64, "base64");
      if (buffer.length > 0) {
        return {
          buffer,
          mime: String(backup.mime || product.imageMime || "image/webp"),
          source: "firestore-backup"
        };
      }
    }
  } catch {
    // Ignore backup read errors.
  }

  const rawBase64 = String(product.imageBase64 || "").trim();
  if (rawBase64) {
    const pure = rawBase64.includes(",") ? rawBase64.split(",")[1] : rawBase64;
    const buffer = Buffer.from(pure, "base64");
    if (buffer.length > 0) {
      return {
        buffer,
        mime: String(product.imageMime || "image/jpeg"),
        source: "inline-base64"
      };
    }
  }

  return null;
}

export async function repairProductImageInStorage(product) {
  const storagePath = getEffectiveStoragePath(product);
  if (!storagePath) {
    return { status: "no_storage_path", repaired: false };
  }

  const bucket = storage.bucket();
  const file = bucket.file(storagePath);
  const [exists] = await file.exists();
  if (!exists) {
    const backup = await getProductImageBackup(product.id);
    if (backup?.base64) {
      const buffer = Buffer.from(backup.base64, "base64");
      const token = crypto.randomUUID();
      await file.save(buffer, {
        resumable: false,
        contentType: backup.mime || "image/webp",
        metadata: {
          contentType: backup.mime || "image/webp",
          metadata: { firebaseStorageDownloadTokens: token }
        }
      });
      const encodedPath = encodeURIComponent(storagePath);
      const imageUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodedPath}?alt=media&token=${token}`;
      await updateProduct(product.id, {
        imageUrl,
        imageStoragePath: storagePath,
        imageMime: backup.mime || "image/webp"
      });
      return { status: "restored_from_firestore_backup", repaired: true, imageUrl };
    }
    return { status: "missing_in_storage", repaired: false };
  }

  const token = crypto.randomUUID();
  const [meta] = await file.getMetadata().catch(() => [{}]);
  const mime = String(meta?.contentType || product.imageMime || "image/jpeg");
  await file.setMetadata({
    contentType: mime,
    metadata: {
      ...(meta?.metadata || {}),
      firebaseStorageDownloadTokens: token
    }
  });
  const encodedPath = encodeURIComponent(storagePath);
  const imageUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodedPath}?alt=media&token=${token}`;

  const [buffer] = await file.download();
  if (buffer?.length) {
    await backupProductImageBuffer(product.id, buffer, mime).catch(() => {});
  }

  await updateProduct(product.id, {
    imageUrl,
    imageStoragePath: storagePath,
    imageMime: mime
  });

  return { status: "token_repaired", repaired: true, imageUrl };
}
