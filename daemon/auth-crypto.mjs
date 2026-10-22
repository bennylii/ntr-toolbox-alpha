// daemon/auth-crypto.mjs —— 凭据静态加密与 JWT/Set-Cookie 纯函数（无网络、可单测）
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_BYTES = 32;
const IV_BYTES = 12;

export function loadOrCreateKey(keyPath) {
  const file = path.resolve(String(keyPath || ''));
  try {
    const existing = fs.readFileSync(file);
    if (existing.length >= KEY_BYTES) return existing.subarray(0, KEY_BYTES);
  } catch { /* 不存在则创建 */ }
  const key = crypto.randomBytes(KEY_BYTES);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, key, { mode: 0o600 });
  return key;
}

export function encryptSecret(plain, key) {
  if (plain == null || plain === '') return '';
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${data.toString('base64')}`;
}

export function decryptSecret(blob, key) {
  const text = String(blob || '');
  if (!text) return '';
  const parts = text.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('凭据格式无法识别（需要重新输入密码）');
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const data = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('凭据解密失败（密钥文件可能已更换，请重新输入密码）');
  }
}

export function decodeJwtPayload(token) {
  const raw = String(token || '').trim();
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const payload = JSON.parse(json);
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

export function tokenExpiry(token) {
  const payload = decodeJwtPayload(token);
  const exp = Number(payload && payload.exp);
  return Number.isFinite(exp) ? exp * 1000 : 0;
}

// access token 是否该刷新：剩余不足 minRemainingMs，或已过期
export function tokenNeedsRefresh(token, now = Date.now(), minRemainingMs = 20 * 60 * 1000) {
  const exp = tokenExpiry(token);
  if (!exp) return true;
  return exp - now <= minRemainingMs;
}

export function parseRefreshCookie(setCookieHeaders) {
  const headers = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : (setCookieHeaders ? [String(setCookieHeaders)] : []);
  for (const header of headers) {
    const match = String(header || '').match(/(?:^|[,;]\s*)refresh-token=([^;,\s]+)/);
    if (match) return decodeURIComponent(match[1]);
  }
  return '';
}

export function getSetCookieList(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') {
    try { return headers.getSetCookie() || []; } catch { /* 回退单值 */ }
  }
  const single = headers.get ? headers.get('set-cookie') : '';
  return single ? [single] : [];
}

export function tokenSummary(token) {
  const payload = decodeJwtPayload(token);
  if (!payload) return { exp: 0, sub: '', role: '' };
  return {
    exp: Number(payload.exp) > 0 ? Number(payload.exp) * 1000 : 0,
    sub: String(payload.sub || ''),
    role: String(payload.role || ''),
  };
}
