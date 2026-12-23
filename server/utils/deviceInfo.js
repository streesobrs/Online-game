// 登录设备信息解析：把客户端上报的 deviceId / deviceName 与 UA、IP 规范成设备记录
const crypto = require('crypto');

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** 规范化设备 ID：优先使用客户端稳定生成的 ID，缺失时按 UA 生成稳定回退值 */
function normalizeDeviceId(raw, userAgent = '') {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (DEVICE_ID_RE.test(value)) return value;
  const ua = String(userAgent || '');
  if (ua) return `ua-${crypto.createHash('sha1').update(ua).digest('hex').slice(0, 16)}`;
  return 'ua-unknown';
}

/** 从 UA 粗略解析设备名称，如「Windows · Chrome」 */
function parseDeviceName(userAgent = '') {
  const ua = String(userAgent || '');
  if (!ua) return '未知设备';
  let os = '其他设备';
  if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = '浏览器';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/MicroMessenger/i.test(ua)) browser = '微信';
  else if (/Chrome\//i.test(ua) && !/Edg\/|OPR\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  return `${os} · ${browser}`;
}

/**
 * 汇总设备信息
 * @param {object} input { deviceId, deviceName }
 * @param {string} userAgent
 * @param {string} ip
 */
function resolveDeviceInfo(input = {}, userAgent = '', ip = '') {
  const ua = String(input?.userAgent || userAgent || '').slice(0, 300);
  const deviceId = normalizeDeviceId(input?.deviceId, ua);
  const rawName = typeof input?.deviceName === 'string' ? input.deviceName.trim().slice(0, 40) : '';
  return {
    deviceId,
    name: rawName || parseDeviceName(ua),
    ip: ip || '',
  };
}

module.exports = { normalizeDeviceId, parseDeviceName, resolveDeviceInfo };
