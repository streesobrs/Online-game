/**
 * 刷怪肉鸽累计战绩（本地存储 + 云存档同步）
 * 记录在多局之间累计的数据，与单局最佳成绩（survivorsBest）互补。
 */
import { loadBest } from './helpers.js';

export const STATS_KEY = 'survivorsStats';

export function emptyStats() {
  return {
    totalRuns: 0,
    totalTimeSec: 0,
    totalKills: 0,
    totalBossKills: 0,
    bestTimeSec: 0,
    bestKills: 0,
    bestLevel: 0,
    lastPlayedAt: null,
  };
}

export function normalizeStats(raw) {
  const out = emptyStats();
  if (!raw || typeof raw !== 'object') return out;
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
  out.totalRuns = num(raw.totalRuns);
  out.totalTimeSec = num(raw.totalTimeSec);
  out.totalKills = num(raw.totalKills);
  out.totalBossKills = num(raw.totalBossKills);
  out.bestTimeSec = num(raw.bestTimeSec);
  out.bestKills = num(raw.bestKills);
  out.bestLevel = num(raw.bestLevel);
  out.lastPlayedAt = raw.lastPlayedAt ? Number(raw.lastPlayedAt) || null : null;
  return out;
}

/** 读取累计战绩；老数据没有 stats 时用 best 兜底最佳纪录 */
export function loadStats() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(STATS_KEY) || 'null');
  } catch (e) {
    raw = null;
  }
  const stats = normalizeStats(raw);
  const best = loadBest();
  stats.bestTimeSec = Math.max(stats.bestTimeSec, Math.round(Number(best.time) || 0));
  stats.bestKills = Math.max(stats.bestKills, Math.round(Number(best.kills) || 0));
  return stats;
}

export function setStats(raw) {
  const stats = normalizeStats(raw);
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(stats));
  } catch (e) {
    // 隐私模式 / 配额不足时忽略
  }
  return stats;
}

/** 一局结束时累计战绩（gameOver 调用） */
export function recordRun({ time = 0, kills = 0, bossKills = 0, level = 0 } = {}) {
  const stats = loadStats();
  const safeTime = Math.max(0, Math.round(Number(time) || 0));
  const safeKills = Math.max(0, Math.round(Number(kills) || 0));
  const safeBossKills = Math.max(0, Math.round(Number(bossKills) || 0));
  const safeLevel = Math.max(0, Math.round(Number(level) || 0));
  stats.totalRuns += 1;
  stats.totalTimeSec += safeTime;
  stats.totalKills += safeKills;
  stats.totalBossKills += safeBossKills;
  stats.bestTimeSec = Math.max(stats.bestTimeSec, safeTime);
  stats.bestKills = Math.max(stats.bestKills, safeKills);
  stats.bestLevel = Math.max(stats.bestLevel, safeLevel);
  stats.lastPlayedAt = Date.now();
  setStats(stats);
  return stats;
}
