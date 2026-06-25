import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const IMAGE_CACHE_DIR = "runtime/image-cache";

export const FEISHU_IMAGE_PROCESSING_OPTIONS = Object.freeze({
  maxPlaceholderEdgePx: 64,
  maxInputEdgePx: 2048,
  maxDirectBytes: 1_000_000,
  jpegQuality: 85,
  version: "v1"
});

function buildProcessedRelativePath(cacheKey) {
  const hash = crypto
    .createHash("sha256")
    .update(String(cacheKey || ""))
    .digest("hex")
    .slice(0, 24);
  return `${IMAGE_CACHE_DIR}/processed/${hash}.jpg`;
}

async function readImageMetadata(localPath) {
  const stats = await fs.stat(localPath);
  const metadata = await sharp(localPath).metadata();
  return {
    bytes: stats.size,
    width: metadata.width || 0,
    height: metadata.height || 0,
    format: metadata.format || ""
  };
}

function dimensionsText(dimensions) {
  if (!dimensions?.width || !dimensions?.height) {
    return "unknown dimensions";
  }
  return `${dimensions.width}x${dimensions.height}`;
}

function shouldSkipSmallImage(dimensions) {
  return dimensions.width <= FEISHU_IMAGE_PROCESSING_OPTIONS.maxPlaceholderEdgePx
    && dimensions.height <= FEISHU_IMAGE_PROCESSING_OPTIONS.maxPlaceholderEdgePx;
}

function shouldUseOriginal(dimensions) {
  const maxEdge = Math.max(dimensions.width, dimensions.height);
  return maxEdge <= FEISHU_IMAGE_PROCESSING_OPTIONS.maxInputEdgePx
    && dimensions.bytes <= FEISHU_IMAGE_PROCESSING_OPTIONS.maxDirectBytes;
}

export async function prepareFeishuImageForInput({ localPath, cwd, cacheKey }) {
  const normalizedLocalPath = String(localPath || "").trim();
  if (!normalizedLocalPath) {
    return { ok: false, reason: "missing_local_path" };
  }

  let original;
  try {
    original = await readImageMetadata(normalizedLocalPath);
  } catch (error) {
    return {
      ok: false,
      reason: "metadata_failed",
      error: error instanceof Error ? error.message : String(error)
    };
  }

  if (!original.width || !original.height) {
    return { ok: false, reason: "invalid_dimensions", original };
  }
  if (shouldSkipSmallImage(original)) {
    return { ok: false, reason: "small_placeholder", original };
  }
  if (shouldUseOriginal(original)) {
    return {
      ok: true,
      inputPath: normalizedLocalPath,
      original,
      processed: original,
      transformed: false,
      processingNote: `dimensions ${dimensionsText(original)}`
    };
  }

  const relativePath = buildProcessedRelativePath(`${cacheKey}:${FEISHU_IMAGE_PROCESSING_OPTIONS.version}`);
  const root = cwd ? path.resolve(cwd) : process.cwd();
  const outputPath = path.resolve(root, relativePath);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  try {
    try {
      const processed = await readImageMetadata(outputPath);
      return {
        ok: true,
        inputPath: outputPath,
        relativePath,
        original,
        processed,
        transformed: true,
        processingNote: `resized from ${dimensionsText(original)} to ${dimensionsText(processed)}`
      };
    } catch {
      // Missing or unreadable processed cache; regenerate below.
    }

    await sharp(normalizedLocalPath)
      .rotate()
      .resize({
        width: FEISHU_IMAGE_PROCESSING_OPTIONS.maxInputEdgePx,
        height: FEISHU_IMAGE_PROCESSING_OPTIONS.maxInputEdgePx,
        fit: "inside",
        withoutEnlargement: true
      })
      .jpeg({
        quality: FEISHU_IMAGE_PROCESSING_OPTIONS.jpegQuality,
        chromaSubsampling: "4:4:4"
      })
      .toFile(outputPath);
    const processed = await readImageMetadata(outputPath);
    return {
      ok: true,
      inputPath: outputPath,
      relativePath,
      original,
      processed,
      transformed: true,
      processingNote: `resized from ${dimensionsText(original)} to ${dimensionsText(processed)}`
    };
  } catch (error) {
    return {
      ok: false,
      reason: "processing_failed",
      original,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

async function collectCacheFiles(dir, files = []) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return files;
    }
    throw error;
  }

  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectCacheFiles(target, files);
      continue;
    }
    if (entry.isFile()) {
      files.push(target);
    }
  }
  return files;
}

async function removeEmptyDirs(dir, root) {
  if (dir === root) {
    return;
  }
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }
  if (entries.length) {
    return;
  }
  await fs.rmdir(dir).catch((error) => {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTEMPTY") {
      throw error;
    }
  });
  await removeEmptyDirs(path.dirname(dir), root);
}

export async function pruneFeishuImageCache({ cwd, maxAgeMs, now = Date.now() } = {}) {
  const ttlMs = Number(maxAgeMs);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    return { scanned: 0, deleted: 0 };
  }
  const root = path.resolve(cwd || process.cwd(), IMAGE_CACHE_DIR);
  const files = await collectCacheFiles(root);
  let deleted = 0;
  for (const file of files) {
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (error) {
      if (error?.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    if (now - stat.mtimeMs <= ttlMs) {
      continue;
    }
    await fs.rm(file, { force: true });
    deleted += 1;
    await removeEmptyDirs(path.dirname(file), root);
  }
  return { scanned: files.length, deleted };
}
