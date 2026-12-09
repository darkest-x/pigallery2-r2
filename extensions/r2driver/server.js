'use strict';
/**
 * r2driver — PiGallery2 的 R2/S3 存储驱动扩展（真正把远端当磁盘用）。
 *
 * 接管三个应用内部步骤：
 *   DiskManager.scanDirectory        → 列 R2 前缀，不再读本地磁盘
 *   MetadataLoader.loadPhotoMetadata → 读目录级 sidecar（pg2meta/…/meta.json），
 *                                      缺失时只取对象头部 256KB 抽尺寸/EXIF 并回写 sidecar
 *   ImageRenderer.render             → 渲染缩略图时按需把原图落到临时文件，渲染完立即删除
 *
 * 索引（目录清单 + 尺寸/日期）随图片一起存在 R2 的 pg2meta/ 前缀里：
 * 换任何平台重建索引 = 每目录 1 次 LIST + 1 次小 GET，不用重下原图。
 * 本地只剩 sqlite 与缩略图缓存。
 *
 * 无 package.json：避免应用执行 npm install，只依赖应用自带的 node_modules。
 */

const path = require('node:path');
const fs = require('node:fs');
const fsp = fs.promises;
const crypto = require('node:crypto');

const LOG = '[r2driver]';
const TMP_DIR = process.env.PG_TMP_DIR || '/tmp/r2cache';
const RANGE_BYTES = Number(process.env.PG_META_RANGE || 128 * 1024);
const META_PREFIX = 'pg2meta/';
const CONCURRENCY = Number(process.env.PG_META_CONCURRENCY || 4);
const HEAP_LIMIT = Number(process.env.PG_META_HEAP_MB || 300) * 1024 * 1024;

/** 堆压力保护：超过阈值先主动 GC，仍然高就跳过 EXIF，只保留 image-size 的宽高 */
function heapBusy() {
  try {
    const u = process.memoryUsage().heapUsed;
    if (u <= HEAP_LIMIT) return false;
    if (typeof global.gc === 'function') {
      try {
        global.gc();
      } catch (e) {
        /* ignore */
      }
      return process.memoryUsage().heapUsed > HEAP_LIMIT * 0.85;
    }
    return true;
  } catch (e) {
    return false;
  }
}

const PHOTO_EXT = new Set([
  '.jpg', '.jpeg', '.jpe', '.jfif', '.png', '.webp', '.gif', '.bmp',
  '.tif', '.tiff', '.avif', '.heic', '.heif', '.jxl', '.ico',
]);
const VIDEO_EXT = new Set([
  '.mp4', '.m4v', '.mov', '.avi', '.mkv', '.webm', '.wmv', '.flv', '.3gp', '.mpg', '.mpeg',
]);
const META_EXT = new Set(['.gpx', '.md']);
const SKIP_EXT = new Set(['.csv', '.pg2conf', '.db', '.json', '.tmp']);

/* ------------------------------------------------------------------ *
 * 环境
 * ------------------------------------------------------------------ */

function readEnv() {
  const env = process.env;
  let prefix = (env.R2_PREFIX || 'images/').replace(/^\/+/, '');
  if (prefix && !prefix.endsWith('/')) prefix += '/';
  return {
    endpoint: (env.R2_ENDPOINT || '').replace(/\/+$/, ''),
    bucket: env.R2_BUCKET || 'pigallery2',
    ak: env.R2_ACCESS_KEY_ID || '',
    sk: env.R2_SECRET_ACCESS_KEY || '',
    region: env.R2_REGION || 'auto',
    prefix: prefix,
    metaPrefix: env.R2_META_PREFIX || META_PREFIX,
    imageFolder: path.resolve(env.PG_IMAGE_FOLDER || '/app/data/images'),
    videoEnabled: String(env.PG_VIDEO || '0') === '1',
    writeMeta: String(env.PG_META_WRITE || '1') === '1',
    // 缩略图镜像：生成的缩略图回写 R2，本地只当缓存
    thumbPrefix: (() => {
      let p = (env.R2_THUMB_PREFIX || 'pg2thumb/').replace(/^\/+/, '');
      if (p && !p.endsWith('/')) p += '/';
      return p;
    })(),
    thumbMirror: String(env.PG_THUMB_MIRROR || '1') === '1',
    // 上传成功后删本地（500MB 卷省空间；默认保留当缓存）
    thumbPurge: String(env.PG_THUMB_PURGE || '0') === '1',
  };
}

/* ------------------------------------------------------------------ *
 * SigV4
 * ------------------------------------------------------------------ */

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}
function sha256hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
function rfc(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function encodeKey(key) {
  return key.split('/').map(rfc).join('/');
}

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

async function s3(cfg, method, key, opts) {
  opts = opts || {};
  const host = new URL(cfg.endpoint).host;
  const now = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const datestamp = now.slice(0, 8);
  const payload = opts.body || null;
  const payloadHash = payload ? sha256hex(payload) : EMPTY_SHA;

  const pairs = (opts.query || []).slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const cq = pairs.map((p) => rfc(p[0]) + '=' + rfc(p[1])).join('&');

  // canonical headers 必须按 header 名字母序拼（content-type < host < range < x-amz-*）
  const hdr = [];
  if (opts.contentType) hdr.push(['content-type', opts.contentType]);
  if (opts.range) hdr.push(['range', opts.range]);
  hdr.push(['host', host]);
  hdr.push(['x-amz-content-sha256', payloadHash]);
  hdr.push(['x-amz-date', now]);
  hdr.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const ch = hdr.map((p) => p[0] + ':' + p[1] + '\n').join('');
  const signedHeaders = hdr.map((p) => p[0]).join(';');

  const pathEncoded = '/' + cfg.bucket + (key ? '/' + encodeKey(key) : '');
  const canonical = [method, pathEncoded, cq, ch, signedHeaders, payloadHash].join('\n');
  const scope = datestamp + '/' + cfg.region + '/s3/aws4_request';
  const sts = ['AWS4-HMAC-SHA256', now, scope, sha256hex(canonical)].join('\n');

  let k = hmac('AWS4' + cfg.sk, datestamp);
  k = hmac(k, cfg.region);
  k = hmac(k, 's3');
  k = hmac(k, 'aws4_request');
  const sig = crypto.createHmac('sha256', k).update(sts).digest('hex');

  const headers = {
    'x-amz-date': now,
    'x-amz-content-sha256': payloadHash,
    authorization:
      'AWS4-HMAC-SHA256 Credential=' + cfg.ak + '/' + scope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + sig,
  };
  if (opts.contentType) headers['content-type'] = opts.contentType;
  if (opts.range) headers.range = opts.range;

  return fetch(cfg.endpoint + pathEncoded + (cq ? '?' + cq : ''), {
    method,
    headers,
    body: payload || undefined,
  });
}

/* ------------------------------------------------------------------ *
 * 列表 / 对象
 * ------------------------------------------------------------------ */

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}
function tagAll(xml, name) {
  const out = [];
  const re = new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'g');
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}
function tag(xml, name) {
  const m = xml.match(new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>'));
  return m ? m[1] : null;
}

async function listAll(cfg, prefix, delimiter) {
  const dirs = [];
  const files = [];
  let token = '';
  // 不设页数上限：全量 LIST 时 40949 张要 41 页，原来的 25 页会静默截断
  for (let i = 0; i < 5000; i++) {
    const q = [['list-type', '2'], ['max-keys', '1000'], ['prefix', prefix]];
    if (delimiter) q.push(['delimiter', delimiter]);
    if (token) q.push(['continuation-token', token]);
    const r = await s3(cfg, 'GET', '', { query: q });
    if (!r.ok) throw new Error('LIST ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const xml = await r.text();
    for (const p of tagAll(xml, 'CommonPrefixes')) {
      const v = decodeXml(tag(p, 'Prefix') || '');
      if (v) dirs.push(v);
    }
    for (const c of tagAll(xml, 'Contents')) {
      const key = decodeXml(tag(c, 'Key') || '');
      if (!key || key.endsWith('/')) continue;
      files.push({
        key,
        size: Number(tag(c, 'Size') || 0),
        mtime: Date.parse(tag(c, 'LastModified') || '') || 0,
      });
    }
    if ((tag(xml, 'IsTruncated') || '').toLowerCase() !== 'true') break;
    token = decodeXml(tag(xml, 'NextContinuationToken') || '');
    if (!token) break;
  }
  return { dirs, files };
}

async function getObject(cfg, key) {
  const r = await s3(cfg, 'GET', key, {});
  if (!r.ok) return null;
  return Buffer.from(await r.arrayBuffer());
}
async function getRange(cfg, key, bytes) {
  const r = await s3(cfg, 'GET', key, { range: 'bytes=0-' + (bytes - 1) });
  if (!r.ok) return null;
  return Buffer.from(await r.arrayBuffer());
}
async function putObject(cfg, key, body, contentType) {
  const r = await s3(cfg, 'PUT', key, { body, contentType: contentType || 'application/octet-stream' });
  if (!r.ok) {
    // 不能静默：PUT 失败必须带状态码抛出，否则 sidecar 永远写不进去还看不出原因
    let detail = '';
    try {
      detail = (await r.text()).slice(0, 300);
    } catch (e) {
      detail = String(e && e.message);
    }
    const err = new Error('PUT ' + key + ' -> ' + r.status + ' ' + detail);
    err.status = r.status;
    throw err;
  }
  return true;
}

/** 启动自检：确认这个 bucket 真的可写 */
async function probeWritable(cfg) {
  try {
    await putObject(cfg, cfg.metaPrefix + '.probe.json', Buffer.from(JSON.stringify({ t: Date.now() })), 'application/json');
    return true;
  } catch (e) {
    return String(e && e.message);
  }
}

/* ------------------------------------------------------------------ *
 * 应用内部模块（只读不改）
 * ------------------------------------------------------------------ */

const APP = '/app/src/';
function getDiskManager() {
  return require(APP + 'backend/model/fileaccess/DiskManager.js').DiskManager;
}
function getMetadataLoader() {
  return require(APP + 'backend/model/fileaccess/MetadataLoader.js').MetadataLoader;
}
function getConfig() {
  return require(APP + 'common/config/private/Config.js').Config;
}
let NO_PROJECTION = null;
function getNoProjectionKey() {
  if (NO_PROJECTION !== null) return NO_PROJECTION;
  try {
    NO_PROJECTION = require(APP + 'backend/model/database/SessionManager.js').SessionManager.NO_PROJECTION_KEY;
  } catch (e) {
    NO_PROJECTION = 'NO_PROJECTION';
  }
  return NO_PROJECTION;
}
function imageSizeOf(buf) {
  const mod = require('image-size');
  const fn = typeof mod === 'function' ? mod : mod.imageSize || mod.default;
  return fn(buf);
}

/* ------------------------------------------------------------------ *
 * 路径
 * ------------------------------------------------------------------ */

function toRel(cfg, fullPath) {
  const p = path.resolve(fullPath);
  const base = cfg.imageFolder;
  if (p === base) return '';
  if (!p.startsWith(base + path.sep)) return null;
  return p.slice(base.length + 1).split(path.sep).join('/');
}

async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  let done = 0;
  const runners = [];
  for (let s = 0; s < Math.min(limit, items.length); s++) {
    runners.push((async () => {
      for (;;) {
        const idx = i++;
        if (idx >= items.length) return;
        try {
          out[idx] = await fn(items[idx], idx);
        } catch (e) {
          out[idx] = null;
        }
        // 定期让出事件循环，给 GC 机会回收 exifr 的中间对象（大目录会堆到 OOM）
        if (++done % 24 === 0) await new Promise((r) => setImmediate(r));
      }
    })());
  }
  await Promise.all(runners);
  return out;
}

/* ------------------------------------------------------------------ *
 * 扩展主体
 * ------------------------------------------------------------------ */

function build(cfg, ctx) {
  const sizeCache = ctx.sizeCache; // relPath -> {size, mtime}
  const sidecarCache = new Map(); // relPart -> meta object

  function sidecarKey(relPart) {
    return cfg.metaPrefix + (relPart ? relPart + '/' : '') + 'meta.json';
  }

  async function loadSidecar(relPart) {
    if (sidecarCache.has(relPart)) return sidecarCache.get(relPart);
    let data = null;
    try {
      const buf = await getObject(cfg, sidecarKey(relPart));
      if (buf) {
        const parsed = JSON.parse(buf.toString('utf8'));
        if (parsed && typeof parsed === 'object' && parsed.files) data = parsed;
      }
    } catch (e) {
      ctx.log.silly(LOG + ' sidecar read skip ' + relPart + ': ' + String(e && e.message));
    }
    sidecarCache.set(relPart, data);
    return data;
  }

  async function saveSidecar(relPart, obj) {
    if (!cfg.writeMeta) return;
    try {
      await putObject(cfg, sidecarKey(relPart), Buffer.from(JSON.stringify(obj)), 'application/json');
      sidecarCache.set(relPart, obj);
    } catch (e) {
      ctx.log.warn(LOG + ' sidecar write failed ' + relPart + ': ' + String(e && e.message));
    }
  }

  /** 头部 256KB + exifr，抽出 gallery 需要的尺寸/日期 */
  async function extractMeta(relPath, fallback) {
    const key = cfg.prefix + relPath;
    const record = {
      size: fallback.size || 0,
      mtime: fallback.mtime || 0,
      w: 0,
      h: 0,
      date: fallback.mtime || 0,
    };
    let buf = null;
    try {
      buf = await getRange(cfg, key, RANGE_BYTES);
    } catch (e) {
      return record;
    }
    if (!buf || !buf.length) return record;
    if (!record.size) record.size = buf.length;

    try {
      const dim = imageSizeOf(buf);
      if (dim && dim.width && dim.height) {
        record.w = dim.width;
        record.h = dim.height;
      }
    } catch (e) {
      /* 头部不含尺寸信息 */
    }

    try {
      const exifr = require('exifr');
      // 堆吃紧时跳过 EXIF（宽高已由 image-size 拿到，日期退回对象 mtime），
      // 避免大目录（300+ 张）连续解析把 V8 堆打爆
      if (!heapBusy()) {
        // 只解析必要字段：makerNote/xmp/iptc/gps 会在大目录上把堆打爆（350 张图触发 OOM）
        const exif = await exifr.parse(buf, {
          tiff: true, ifd0: true, exif: true, ihdr: true,
          gps: false, xmp: false, icc: false, iptc: false, jfif: false, makerNote: false,
          reviveValues: false, translateValues: false, mergeOutput: false,
        });
        if (exif) {
          const md = {
            size: { width: record.w || 0, height: record.h || 0 },
            creationDate: record.mtime || 0,
            fileSize: record.size || 0,
          };
          getMetadataLoader().mapMetadata(md, exif, true);
          if (md.size.width) record.w = md.size.width;
          if (md.size.height) record.h = md.size.height;
          if (md.creationDate) record.date = md.creationDate;
        }
      }
    } catch (e) {
      ctx.log.silly(LOG + ' exif skip ' + relPath + ': ' + String(e && e.message));
    }
    buf = null;
    return record;
  }

  function toPhotoMetadata(rec) {
    return {
      size: { width: rec.w || 1, height: rec.h || 1 },
      creationDate: rec.date || rec.mtime || 0,
      fileSize: rec.size || 0,
    };
  }

  async function scanDir(relDir, settings) {
    settings = settings || {};
    const DiskManager = getDiskManager();
    const Config = getConfig();
    const rel = DiskManager.normalizeDirPath(relDir || '');
    const dto = DiskManager.getDTOFromPath(rel);
    const relPart = rel.replace(/^\.\/?/, '').replace(/\\/g, '/').replace(/\/+$/, '');
    const keyPrefix = cfg.prefix + (relPart ? relPart + '/' : '');

    const listing = await listAll(cfg, keyPrefix, '/');

    // 同步进虚拟文件视图：应用后续 stat/exists 直接命中，不再单独探测
    ctx.pathIndex.set(relPart, { dir: true, size: 0, mtime: 0 });
    for (const d of listing.dirs) {
      const r = d.slice(cfg.prefix.length).replace(/\/+$/, '');
      if (r) ctx.pathIndex.set(r, { dir: true, size: 0, mtime: 0 });
    }
    for (const f of listing.files) {
      ctx.pathIndex.set(f.key.slice(cfg.prefix.length), { dir: false, size: f.size, mtime: f.mtime });
    }

    let lastModified = 0;
    for (const f of listing.files) if (f.mtime > lastModified) lastModified = f.mtime;

    const directory = {
      id: null,
      parent: null,
      name: dto.name,
      path: dto.path,
      lastModified: lastModified || Date.now(),
      directories: [],
      isPartial: settings.coverOnly === true,
      media: [],
      metaFile: [],
      cache: {
        projectionKey: getNoProjectionKey(),
        mediaCount: 0,
        cover: null,
        valid: false,
      },
    };
    if (!settings.coverOnly) directory.lastScanned = Date.now();

    // ---- 子目录 ----
    if (!settings.noDirectory && settings.coverOnly !== true) {
      for (const childPrefix of listing.dirs) {
        const childName = childPrefix.slice(keyPrefix.length).replace(/\/$/, '');
        if (!childName || childName.indexOf('/') !== -1) continue;
        try {
          if (await DiskManager.excludeDir({
            name: childName,
            parentDirRelativeName: rel,
            parentDirAbsoluteName: path.join(cfg.imageFolder, rel),
          })) continue;
          const childRel = relPart ? relPart + '/' + childName : childName;
          directory.directories.push(await scanDir(childRel, { coverOnly: true }));
        } catch (e) {
          ctx.log.warn(LOG + ' 子目录扫描失败 ' + childPrefix + ': ' + String(e && e.message));
        }
      }
    }

    // ---- 本目录文件 ----
    const photos = [];
    const videos = [];
    const metas = [];
    for (const f of listing.files) {
      const name = f.key.slice(keyPrefix.length);
      if (!name || name.indexOf('/') !== -1) continue;
      const ext = path.extname(name).toLowerCase();
      if (SKIP_EXT.has(ext)) continue;
      if (DiskManager.excludeFile(name)) continue;
      const relPath = relPart ? relPart + '/' + name : name;
      sizeCache.set(relPath, { size: f.size, mtime: f.mtime });
      if (PHOTO_EXT.has(ext)) photos.push({ name, relPath, ...f });
      else if (VIDEO_EXT.has(ext)) videos.push({ name, relPath, ...f });
      else if (META_EXT.has(ext)) metas.push({ name, ext });
    }

    // 目录级 sidecar：一次读取，拿到本目录所有照片的尺寸/日期
    let side = await loadSidecar(relPart);
    let dirty = false;
    if (!side) {
      side = { v: 1, files: {} };
      sidecarCache.set(relPart, side);
      dirty = true;
    }

    const needExtract = [];
    for (const p of photos) {
      const rec = side.files[p.name];
      if (!rec || (p.size && rec.size !== p.size)) needExtract.push(p);
    }

    if (needExtract.length && !settings.noMetadata && settings.coverOnly !== true) {
      const extracted = await pool(needExtract, CONCURRENCY, async (p) => {
        const rec = await extractMeta(p.relPath, { size: p.size, mtime: p.mtime });
        side.files[p.name] = rec;
        return rec;
      });
      if (extracted.length) dirty = true;
    } else if (settings.coverOnly !== true) {
      // coverOnly 也允许懒抽一张做封面
    }

    if (settings.coverOnly !== true && dirty) {
      // 清掉已经不存在的文件
      const alive = new Set(photos.map((p) => p.name));
      for (const k of Object.keys(side.files)) if (!alive.has(k)) delete side.files[k];
      await saveSidecar(relPart, side);
      ctx.log.info(LOG + ' sidecar saved /' + relPart + ' files=' + Object.keys(side.files).length);
    }

    // ---- 组装 DTO ----
    if (settings.noPhoto !== true) {
      for (const p of photos) {
        const rec = side.files[p.name] || { size: p.size, mtime: p.mtime, w: 0, h: 0, date: p.mtime };
        if (settings.coverOnly === true && photos.length && !directory.cache.cover) {
          // 封面就绪即可，不展开全部
        }
        const metadata =
          settings.noMetadata === true || settings.coverOnly === true
            ? { size: { width: rec.w || 1, height: rec.h || 1 }, creationDate: rec.date || p.mtime, fileSize: p.size }
            : toPhotoMetadata(rec);
        const photo = { name: p.name, directory: null, metadata };
        if (!directory.cache.cover) {
          directory.cache.cover = Object.assign({}, photo, {
            directory: { path: directory.path, name: directory.name },
          });
        }
        directory.media.push(photo);
        if (settings.coverOnly === true) break;
      }
    }

    if (!cfg.videoEnabled) {
      // 视频默认关闭（配置里 Media.Video.enabled=false）
    } else if (settings.noVideo !== true && settings.coverOnly !== true) {
      for (const v of videos) {
        directory.media.push({
          name: v.name,
          directory: null,
          metadata: { size: { width: 1, height: 1 }, bitRate: 0, duration: 0, creationDate: v.mtime, fileSize: v.size, fps: 0 },
        });
      }
    }

    if (settings.noMetaFile !== true && settings.coverOnly !== true) {
      for (const m of metas) {
        if (m.ext === '.gpx' && !Config.MetaFile.gpx) continue;
        if (m.ext === '.md' && !Config.MetaFile.markdown) continue;
        directory.metaFile.push({ name: m.name, directory: null });
      }
    }

    directory.cache.mediaCount = directory.media.length;
    return directory;
  }

  /** 单张读元数据（app 在扫描之外偶尔会调用） */
  async function readOne(fullPath) {
    const rel = toRel(cfg, fullPath);
    if (rel === null) return null;
    const relPart = rel.indexOf('/') === -1 ? '' : rel.slice(0, rel.lastIndexOf('/'));
    const name = rel.slice(relPart ? relPart.length + 1 : 0);
    const side = await loadSidecar(relPart);
    const known = sizeCache.get(rel) || {};
    if (side && side.files[name] && (!known.size || side.files[name].size === known.size)) {
      return toPhotoMetadata(side.files[name]);
    }
    const rec = await extractMeta(rel, { size: known.size || 0, mtime: known.mtime || 0 });
    if (side) {
      side.files[name] = rec;
      await saveSidecar(relPart, side);
    }
    return toPhotoMetadata(rec);
  }

  return { scanDir, readOne };
}

/* ------------------------------------------------------------------ *
 * 原图/媒体下载：res.sendFile 会真的去 stat 一个本地文件
 * 远端驱动下先把 R2 对象落到临时文件，再交给 express 的 sendFile 去流式发送，
 * 响应结束就删掉临时文件。临时目录放在容器 /tmp（不进 500MB 卷）。
 * ------------------------------------------------------------------ */
function installSendFileHook(cfg, ctx) {
  let express = null;
  for (const cand of ['/app/node_modules/express', 'express']) {
    try {
      express = require(cand);
      break;
    } catch (e) {
      express = null;
    }
  }
  if (!express) {
    ctx.log.warn(LOG + ' require(express) 失败，原图下载仍走本地磁盘');
    return false;
  }
  const proto = express.response;
  if (!proto || proto.__r2sendfile) return true;
  const origSendFile = proto.sendFile;
  const inflight = new Map();

  async function toTmp(fullPath) {
    const key = String(fullPath);
    if (inflight.has(key)) return inflight.get(key);
    const p = materialize(cfg, fullPath).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  proto.sendFile = function (filePath, options, callback) {
    const rel = typeof filePath === 'string' ? toRel(cfg, filePath) : null;
    if (rel === null) return origSendFile.apply(this, arguments);

    const res = this;
    const opts = typeof options === 'function' ? undefined : options;
    const cb = typeof options === 'function' ? options : callback;

    toTmp(filePath)
      .then((tmp) => {
        if (!tmp) {
          const err = new Error('ENOENT: r2 object not found: ' + rel);
          if (cb) return cb(err);
          return res.status(404).json({ error: { code: 50, message: String(err.message) } });
        }
        const cleanup = () => fsp.unlink(tmp).catch(() => {});
        res.once('finish', cleanup);
        res.once('close', cleanup);
        origSendFile.call(res, tmp, opts, cb);
      })
      .catch((e) => {
        ctx.log.warn(LOG + ' 原图落地失败 ' + rel + ': ' + String(e && e.message));
        if (cb) return cb(e);
        res.status(500).json({ error: { code: 50, message: String(e && e.message) } });
      });
    return res;
  };
  proto.__r2sendfile = true;
  ctx.log.info(LOG + ' 媒体发送已接管（res.sendFile → R2 对象 → 临时文件 → 流式发送）');
  return true;
}

/* ------------------------------------------------------------------ *
 * 缩略图：把 R2 对象落到临时文件，交给应用自己的 sharp 流程
 * ------------------------------------------------------------------ */

async function materialize(cfg, mediaPath) {
  const rel = toRel(cfg, mediaPath);
  if (rel === null) return null;
  const buf = await getObject(cfg, cfg.prefix + rel);
  if (!buf) return null;
  await fsp.mkdir(TMP_DIR, { recursive: true });
  const ext = path.extname(rel) || '.bin';
  const tmp = path.join(TMP_DIR, crypto.createHash('sha1').update(cfg.prefix + rel).digest('hex') + ext);
  await fsp.writeFile(tmp, buf);
  return tmp;
}

/* ------------------------------------------------------------------ *
 * 缩略图镜像：把 TempFolder/tc 下的缩略图当远端数据，本地只是缓存
 *
 * 读：fsp.access / fs.existsSync / fs.statSync 问 tc 里的文件时，
 *     本地没有但 R2 有 → 拉回本地（缩略图几 KB，一次 GET）
 * 写：ImageRenderer.render.after 拿到 outPath 后后台上传 pg2thumb/<rel>
 * 启动：LIST pg2thumb/ 建内存索引；再把本地已有缩略图回填上去
 * ------------------------------------------------------------------ */
function installThumbMirror(cfg, ctx) {
  if (!cfg.thumbMirror) {
    ctx.log.info(LOG + ' 缩略图镜像已关闭（PG_THUMB_MIRROR=0）');
    return false;
  }
  if (ctx.__thumbInstalled) return true;
  ctx.__thumbInstalled = true;

  let tcRoot = null;
  try {
    tcRoot = path.resolve(require(APP + 'backend/ProjectPath.js').ProjectPath.TranscodedFolder);
  } catch (e) {
    ctx.log.warn(LOG + ' 取 TranscodedFolder 失败，缩略图镜像跳过: ' + String(e && e.message));
    return false;
  }
  ctx.tcRoot = tcRoot;

  const set = ctx.thumbSet;
  const inflight = new Map();
  const fsMod = require('node:fs');
  const rawFsp = fsMod.promises;
  const rawAccess = rawFsp.access;
  const prevExistsSync = fsMod.existsSync;
  const prevStatSync = fsMod.statSync;
  const sep = path.sep;
  const tcPrefix = tcRoot.endsWith(sep) ? tcRoot : tcRoot + sep;

  function toThumbRel(p) {
    if (typeof p !== 'string') return null;
    const abs = path.resolve(p);
    if (abs === tcRoot) return '';
    if (!abs.startsWith(tcPrefix)) return null;
    return abs.slice(tcPrefix.length).split(sep).join('/');
  }

  function keyOf(rel) {
    return cfg.thumbPrefix + rel;
  }

  async function download(rel) {
    if (!rel) return false;
    if (inflight.has(rel)) return inflight.get(rel);
    const p = (async () => {
      const buf = await getObject(cfg, keyOf(rel));
      if (!buf) return false;
      const abs = path.join(tcRoot, rel);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, buf);
      ctx.thumbDownloaded++;
      return true;
    })().finally(() => inflight.delete(rel));
    inflight.set(rel, p);
    return p;
  }

  async function upload(absPath) {
    const rel = toThumbRel(absPath);
    if (!rel) return false;
    if (set.has(rel)) return true;
    if (inflight.has('u:' + rel)) return inflight.get('u:' + rel);
    const p = (async () => {
      try {
        const buf = await fsp.readFile(absPath);
        await putObject(cfg, keyOf(rel), buf, 'image/webp');
        set.add(rel);
        ctx.thumbUploaded++;
        if (cfg.thumbPurge) await fsp.unlink(absPath).catch(() => {});
        return true;
      } catch (e) {
        ctx.log.warn(LOG + ' 缩略图上传失败 ' + rel + ': ' + String(e && e.message));
        return false;
      } finally {
        inflight.delete('u:' + rel);
      }
    })();
    inflight.set('u:' + rel, p);
    return p;
  }
  ctx.uploadThumb = upload;

  // 读：本地缺失时从 R2 补齐
  rawFsp.access = async function (p, mode) {
    const rel = toThumbRel(p);
    if (rel === null) return rawAccess.apply(rawFsp, arguments);
    try {
      return await rawAccess.call(rawFsp, p, mode);
    } catch (e) {
      if (!set.has(rel)) throw e;
      if (await download(rel)) return;
      throw e;
    }
  };

  // 存在性：本地有 或 远端索引里有（不触发下载，列表请求才不会被打爆）
  fsMod.existsSync = function (p) {
    const rel = toThumbRel(p);
    if (rel === null) return prevExistsSync.call(fsMod, p);
    if (prevExistsSync.call(fsMod, p)) return true;
    return set.has(rel);
  };

  fsMod.statSync = function (p, opts) {
    const rel = toThumbRel(p);
    if (rel === null) return prevStatSync.call(fsMod, p, opts);
    try {
      return prevStatSync.call(fsMod, p, opts);
    } catch (e) {
      if (!set.has(rel)) throw e;
      const d = new Date();
      return {
        size: 0, mtime: d, ctime: d, atime: d, birthtime: d,
        mtimeMs: d.getTime(), ctimeMs: d.getTime(), atimeMs: d.getTime(), birthtimeMs: d.getTime(),
        mode: 0o100644,
        isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false,
        isBlockDevice: () => false, isCharacterDevice: () => false,
        isFIFO: () => false, isSocket: () => false,
      };
    }
  };

  /** 启动时把 R2 上的缩略图清单拉进内存 */
  async function primeIndex() {
    try {
      const listing = await listAll(cfg, cfg.thumbPrefix, '');
      for (const f of listing.files) set.add(f.key.slice(cfg.thumbPrefix.length));
      ctx.log.info(LOG + ' 缩略图远端索引: ' + set.size + ' 个（' + cfg.thumbPrefix + '）');
    } catch (e) {
      ctx.log.warn(LOG + ' 缩略图清单拉取失败: ' + String(e && e.message));
    }
  }

  /** 本地已有缩略图回填 R2（老数据不丢） */
  async function backfill() {
    const stack = [tcRoot];
    let done = 0;
    const workers = [];
    async function drain() {
      while (stack.length) {
        const dir = stack.pop();
        let ents;
        try {
          ents = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of ents) {
          const abs = path.join(dir, e.name);
          if (e.isDirectory()) {
            stack.push(abs);
            continue;
          }
          const rel = toThumbRel(abs);
          if (!rel || set.has(rel)) continue;
          if (await upload(abs)) done++;
        }
      }
    }
    for (let i = 0; i < 4; i++) workers.push(drain());
    await Promise.all(workers);
    ctx.log.info(LOG + ' 本地缩略图回填 R2: ' + done + ' 个');
  }

  // 后台跑，别拖慢启动
  ctx.thumbPrimePromise = (async () => {
    await primeIndex();
    try {
      await backfill();
    } catch (e) {
      ctx.log.warn(LOG + ' 缩略图回填中断: ' + String(e && e.message));
    }
  })();

  ctx.log.info(LOG + ' 缩略图镜像已启用: ' + tcRoot + ' <-> ' + cfg.thumbPrefix +
    '（purge=' + cfg.thumbPurge + '）');
  return true;
}

/* ------------------------------------------------------------------ *
 * 缩略图预热：把 images/ 里所有图都渲染一遍并回写 pg2thumb/
 * 目的：不是"提前算好省 CPU"，而是让第一次访问任何目录都不用等渲染。
 * 可断点续跑 —— 每次启动先靠 thumbSet（LIST pg2thumb/）判断哪些已有。
 * ------------------------------------------------------------------ */
async function runWarmup(cfg, ctx, size, conc) {
  const PhotoProcessing = require(APP + 'backend/model/fileaccess/fileprocessing/PhotoProcessing.js')
    .PhotoProcessing;
  const { createRequire } = require('node:module');
  const appRequire = createRequire('/app/src/backend/index.js');
  const sharp = appRequire('sharp');

  const IMG_RE = /\.(webp|jpe?g|png|gif|bmp|avif|heic|heif|tiff?)$/i;
  const quality = Number(process.env.PG_THUMB_QUALITY || 70);
  const tcRoot = ctx.tcRoot;

  ctx.log.info(LOG + ' 预热：开始列 images/ ...');
  if (ctx.thumbPrimePromise) {
    await ctx.thumbPrimePromise.catch(() => {});
  }
  const listing = await listAll(cfg, cfg.prefix, '');
  const photos = listing.files.filter((f) => IMG_RE.test(f.key));
  const other = listing.files.length - photos.length;
  ctx.log.info(LOG + ' 预热：候选 ' + photos.length + ' 张（跳过非图片 ' + other + ' 个对象）');

  let done = 0;
  let made = 0;
  let skipped = 0;
  let failed = 0;
  const t0 = Date.now();

  function relOfThumb(abs) {
    if (!tcRoot) return null;
    const root = tcRoot.endsWith(path.sep) ? tcRoot : tcRoot + path.sep;
    if (!abs.startsWith(root)) return null;
    return abs.slice(root.length).split(path.sep).join('/');
  }

  await pool(photos, conc, async (f) => {
    done++;
    const rel = f.key.slice(cfg.prefix.length);
    let outPath = null;
    try {
      outPath = PhotoProcessing.generateConvertedPath(path.join(cfg.imageFolder, rel), size);
    } catch (e) {
      failed++;
      return;
    }
    const thumbRel = relOfThumb(path.resolve(outPath));
    if (thumbRel && ctx.thumbSet.has(thumbRel)) {
      skipped++;
      return;
    }
    try {
      const buf = await getObject(cfg, f.key);
      if (!buf) {
        failed++;
        return;
      }
      const out = await sharp(buf, { limitInputPixels: 268402689 })
        .rotate()
        .resize(size, size, { fit: 'cover', position: 'centre' })
        .webp({ quality, smartSubsample: true })
        .toBuffer();
      await fsp.mkdir(path.dirname(outPath), { recursive: true });
      await fsp.writeFile(outPath, out);
      if (ctx.uploadThumb) await ctx.uploadThumb(outPath);
      made++;
      if (String(process.env.PG_WARM_KEEP_LOCAL || '0') !== '1') {
        await fsp.unlink(outPath).catch(() => {});
      }
    } catch (e) {
      failed++;
      if (failed <= 8) ctx.log.warn(LOG + ' 预热失败 ' + rel + ': ' + String(e && e.message));
    }
    if (done % 500 === 0) {
      const secs = (Date.now() - t0) / 1000;
      const rate = (done / secs).toFixed(1);
      const etaMin = ((photos.length - done) / (done / secs) / 60).toFixed(0);
      ctx.log.info(LOG + ' 预热进度 ' + done + '/' + photos.length +
        '：新生成 ' + made + '，已在 R2 ' + skipped + '，失败 ' + failed +
        '，' + rate + '/s，剩余约 ' + etaMin + ' 分钟');
    }
  });

  const secs = ((Date.now() - t0) / 1000 / 60).toFixed(1);
  ctx.log.info(LOG + ' 预热完成：' + photos.length + ' 张，新生成 ' + made +
    '，已在 R2 ' + skipped + '，失败 ' + failed + '，耗时 ' + secs + ' 分钟');
  ctx.warmDone = true;
}

function installWarmup(cfg, ctx) {
  if (String(process.env.PG_WARM || '0') !== '1') return false;
  if (ctx.__warmInstalled) return true;
  ctx.__warmInstalled = true;
  if (!ctx.tcRoot || typeof ctx.uploadThumb !== 'function') {
    ctx.log.error(LOG + ' 预热跳过：缩略图镜像未就绪');
    return false;
  }
  const size = Number(process.env.PG_THUMB_SIZE || 240);
  const conc = Math.max(1, Math.min(6, Number(process.env.PG_WARM_CONCURRENCY || 3)));
  const delay = Math.max(5, Number(process.env.PG_WARM_DELAY || 90)) * 1000;
  setTimeout(() => {
    runWarmup(cfg, ctx, size, conc).catch((e) =>
      ctx.log.error(LOG + ' 预热异常终止: ' + (e && e.stack ? e.stack : e))
    );
  }, delay);
  ctx.log.info(LOG + ' 预热已排程：' + (delay / 1000) + 's 后开始，尺寸 ' + size +
    '，并发 ' + conc + '，远端已有 ' + ctx.thumbSet.size + ' 个');
  return true;
}

/* ------------------------------------------------------------------ *
 * 虚拟文件视图
 * 应用里还有几处直接问本地磁盘"这个目录/文件在不在"：
 *   GalleryMWs.listDirectory → fsp.stat(dir).isDirectory()
 *   RenderingMWs / 缩略图     → fsp.stat(media).size/mtime
 * 远端驱动下这些必须由对象存储回答，否则一律 DIRECTORY_NOT_FOUND。
 * 只对 images 根目录以内的路径生效，根目录外原样走本地。
 * ------------------------------------------------------------------ */
function installVfs(cfg, ctx) {
  const index = ctx.pathIndex; // relPath -> {dir, size, mtime}
  const fsMod = require('node:fs');
  const rawFsp = fsMod.promises;
  const rawStatSync = fsMod.statSync;
  const rawExistsSync = fsMod.existsSync;

  function makeStats(dir, size, mtime) {
    const d = new Date(mtime || Date.now());
    return {
      size: dir ? 0 : size || 0,
      mtime: d,
      ctime: d,
      atime: d,
      birthtime: d,
      mtimeMs: d.getTime(),
      ctimeMs: d.getTime(),
      atimeMs: d.getTime(),
      birthtimeMs: d.getTime(),
      mode: dir ? 0o40755 : 0o100644,
      isDirectory: () => !!dir,
      isFile: () => !dir,
      isSymbolicLink: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    };
  }

  /** 远端探测：rel 是目录还是文件；顺带把父目录下一层写进索引 */
  async function probe(rel) {
    if (index.has(rel)) return index.get(rel);
    const clean = rel.replace(/\/+$/, '');
    if (clean === '') {
      index.set('', { dir: true, size: 0, mtime: 0 });
      return index.get('');
    }
    const parent = clean.indexOf('/') === -1 ? '' : clean.slice(0, clean.lastIndexOf('/'));
    const listing = await listAll(cfg, cfg.prefix + (parent ? parent + '/' : ''), '/');
    for (const d of listing.dirs) {
      const r = d.slice(cfg.prefix.length).replace(/\/+$/, '');
      index.set(r, { dir: true, size: 0, mtime: 0 });
    }
    for (const f of listing.files) {
      index.set(f.key.slice(cfg.prefix.length), { dir: false, size: f.size, mtime: f.mtime });
    }
    // 目录的 mtime 用子项最大 mtime 近似
    let maxM = 0;
    const childPrefix = cfg.prefix + (clean ? clean + '/' : '');
    for (const [k, v] of index) if (k.startsWith(childPrefix)) maxM = Math.max(maxM, v.mtime || 0);
    const hit = index.get(clean);
    if (hit && hit.dir) hit.mtime = maxM;
    return hit || null;
  }

  async function statShim(p, opts) {
    const rel = typeof p === 'string' ? toRel(cfg, p) : null;
    if (rel === null) return rawFsp.stat.call(rawFsp, p, opts);
    try {
      const e = await probe(rel);
      if (e) return makeStats(e.dir, e.size, e.mtime);
    } catch (err) {
      ctx.log.silly(LOG + ' vfs stat 探测失败 ' + rel + ': ' + String(err && err.message));
    }
    return rawFsp.stat.call(rawFsp, p, opts);
  }

  rawFsp.stat = statShim;
  rawFsp.lstat = statShim;
  fsMod.statSync = function (p, opts) {
    const rel = typeof p === 'string' ? toRel(cfg, p) : null;
    const e = rel === null ? null : index.get(rel);
    if (e) return makeStats(e.dir, e.size, e.mtime);
    return rawStatSync.call(fsMod, p, opts);
  };
  fsMod.existsSync = function (p) {
    const rel = typeof p === 'string' ? toRel(cfg, p) : null;
    if (rel === null) return rawExistsSync.call(fsMod, p);
    const e = index.get(rel);
    if (e) return true;
    return rawExistsSync.call(fsMod, p);
  };
  ctx.log.info(LOG + ' 虚拟文件视图已挂载（images 根目录内的 stat/exists 由 R2 回答）');
}

/* ------------------------------------------------------------------ *
 * 索引任务接管
 * 原版 IndexingJob.step() 先 fs.existsSync(本地目录) 再 statSync 判断变更，
 * 远端驱动下本地没有对应目录，整棵子树都会被 "Directory does not exist" 跳过。
 * 这里把 step() 换成 R2 版本：目录是否存在以对象存储为准，扫描仍走 scanDirectory 钩子。
 * ------------------------------------------------------------------ */
function patchIndexingJob(ctx) {
  let IndexingJob = null;
  let ObjectManagers = null;
  let JobProgressStates = null;
  try {
    IndexingJob = require(APP + 'backend/model/jobs/jobs/IndexingJob.js').IndexingJob;
    ObjectManagers = require(APP + 'backend/model/ObjectManagers.js').ObjectManagers;
    JobProgressStates = require(APP + 'common/entities/job/JobProgressDTO.js').JobProgressStates;
  } catch (e) {
    return 'require-failed: ' + String(e && e.message);
  }
  if (!IndexingJob || !IndexingJob.prototype) return 'no-class';
  const proto = IndexingJob.prototype;
  if (proto.__r2step) return 'already';

  proto.step = async function () {
    const directory = this.directoriesToIndex.shift();
    if (directory === undefined) {
      const om = ObjectManagers.getInstance();
      if (om.IndexingManager.IsSavingInProgress) await om.IndexingManager.SavingReady;
      this.Progress.Left = 0;
      return false;
    }
    this.Progress.Left = this.directoriesToIndex.length;

    let scanned = null;
    try {
      // 不再做本地 fs 判断：目录存不存在由 scanDirectory（R2 列表）回答
      this.Progress.log('Indexing: ' + directory);
      this.Progress.Processed++;
      scanned = await ObjectManagers.getInstance().IndexingManager.indexDirectory(directory);
    } catch (e) {
      this.Progress.log('Skipping. Indexing failed for: ' + directory);
      this.Progress.Skipped++;
      ctx.log.error(LOG + ' 索引失败 ' + directory + ': ' + String(e && e.message));
    }
    if (this.Progress.State !== JobProgressStates.running) return false;
    if (scanned && scanned.directories) {
      for (const item of scanned.directories) {
        this.directoriesToIndex.push(path.join(item.path, item.name));
      }
    }
    return true;
  };
  proto.__r2step = true;
  return 'patched';
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

module.exports.init = async (extension) => {
  const cfg = readEnv();
  const log = extension.Logger;

  if (!cfg.endpoint || !cfg.ak || !cfg.sk) {
    log.warn(LOG + ' R2_ENDPOINT / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY 缺失，注入远端存储驱动被跳过');
    return;
  }

  const ctx = {
    log,
    sizeCache: new Map(),
    pathIndex: new Map(),
    thumbSet: new Set(),
    thumbUploaded: 0,
    thumbDownloaded: 0,
    tcRoot: null,
    uploadThumb: null,
  };
  const impl = build(cfg, ctx);

  log.info(LOG + ' 远端存储驱动已启用: ' + cfg.bucket + '/' + cfg.prefix + ' -> ' + cfg.imageFolder +
    '（索引 sidecar: ' + cfg.metaPrefix + '，写回=' + cfg.writeMeta + '）');

  // 启动自检：桶可写才谈得上把索引持久化到远端
  if (cfg.writeMeta) {
    const probe = await probeWritable(cfg);
    if (probe === true) log.info(LOG + ' 写入自检通过: ' + cfg.metaPrefix + '.probe.json');
    else log.error(LOG + ' 写入自检失败（sidecar 将无法保存）: ' + probe);
  }

  // 索引任务：让"目录存在"以对象存储为准
  const patchState = patchIndexingJob(ctx);
  if (patchState === 'patched' || patchState === 'already') log.info(LOG + ' 索引任务接管: ' + patchState);
  else log.error(LOG + ' 索引任务接管失败: ' + patchState);

  // 目录/文件存在性：让应用看到的 images 目录跟 R2 一致
  installVfs(cfg, ctx);

  // 缩略图镜像：tc 目录当远端数据，本地只当缓存（必须在 installVfs 之后，链式包装）
  installThumbMirror(cfg, ctx);

  // 原图下载：res.sendFile 的落地点换成 R2 对象
  installSendFileHook(cfg, ctx);

  // 缩略图预热（PG_WARM=1 时生效，可断点续跑）
  installWarmup(cfg, ctx);

  extension.events.gallery.DiskManager.scanDirectory.before(async (input, event) => {
    try {
      const dto = await impl.scanDir(input[0], input[1] || {});
      event.stopPropagation = true;
      return dto;
    } catch (e) {
      log.error(LOG + ' scanDirectory 失败，退回本地磁盘: ' + String(e && e.stack));
      return input;
    }
  });

  extension.events.gallery.MetadataLoader.loadPhotoMetadata.before(async (input, event) => {
    try {
      if (toRel(cfg, input[0]) === null) return input;
      const meta = await impl.readOne(input[0]);
      if (!meta) return input;
      event.stopPropagation = true;
      return meta;
    } catch (e) {
      log.warn(LOG + ' 元数据失败 ' + input[0] + ': ' + String(e && e.message));
      return input;
    }
  });

  extension.events.gallery.MetadataLoader.loadVideoMetadata.before(async (input, event) => {
    const rel = toRel(cfg, input[0]);
    if (rel === null) return input;
    const known = ctx.sizeCache.get(rel) || {};
    event.stopPropagation = true;
    return {
      size: { width: 1, height: 1 },
      bitRate: 0,
      duration: 0,
      creationDate: known.mtime || Date.now(),
      fileSize: known.size || 0,
      fps: 0,
    };
  });

  extension.events.gallery.ImageRenderer.render.before(async (input) => {
    const original = input[0];
    if (!original || !original.mediaPath) return input; // SVG 图标等
    try {
      const tmp = await materialize(cfg, original.mediaPath);
      if (!tmp) return input;
      return [Object.assign({}, original, { mediaPath: tmp, __r2tmp: tmp }), input[1]];
    } catch (e) {
      log.warn(LOG + ' 取原图失败 ' + original.mediaPath + ': ' + String(e && e.message));
      return input;
    }
  });

  extension.events.gallery.ImageRenderer.render.after(async (data) => {
    const arg = data && data.input && data.input[0];
    if (arg) {
      if (arg.__r2tmp) fsp.unlink(arg.__r2tmp).catch(() => {});
      // 缩略图/转码产物生成完 → 后台上传 R2，不阻塞响应
      if (arg.outPath && ctx.uploadThumb) {
        Promise.resolve()
          .then(() => ctx.uploadThumb(arg.outPath))
          .catch(() => {});
      }
    }
    return data ? data.output : undefined;
  });
};

module.exports.cleanUp = async () => {
  try {
    await fsp.rm(TMP_DIR, { recursive: true, force: true });
  } catch (e) {
    /* ignore */
  }
};

// 供离线自测（不影响应用加载）
module.exports.__internal = { readEnv, s3, listAll, getObject, getRange, putObject, probeWritable };

