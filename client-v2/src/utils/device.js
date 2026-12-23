/**
 * 设备标识：为当前浏览器生成稳定的 deviceId（存 localStorage），
 * 并解析一份可读的设备名称，用于登录时上报给服务端做「登录设备管理」。
 */
const DEVICE_ID_KEY = 'yg.deviceId';

function randomId() {
  try {
    const buf = new Uint8Array(12);
    window.crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    return `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 14)}`;
  }
}

/** 读取或生成当前浏览器的稳定设备 ID */
export function getDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      id = `dev_${randomId()}`;
      localStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id;
  } catch (e) {
    return 'dev_unknown';
  }
}

/** 根据 UA 粗略生成设备名称，如「Windows · Chrome」 */
export function getDeviceName() {
  const ua = navigator.userAgent || '';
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
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';
  return `${os} · ${browser}`;
}

/** 登录/连接时需要携带的设备信息 */
export function getDevicePayload() {
  return {
    deviceId: getDeviceId(),
    deviceName: getDeviceName(),
  };
}
