/**
 * 全局二级密码工具
 * - requireSecondaryPassword({ reason, userId })：敏感操作前统一调用。
 *   未设置时引导先设置；已设置时弹窗校验。校验通过返回输入的二级密码字符串，取消返回 null。
 *   调用方拿到密码后需随请求提交给服务端做二次校验（服务端不会只信前端）。
 * - openSecondaryPasswordModal()：设置页「设置 / 修改二级密码」入口。
 * - 忘记二级密码：支持「恢复码重置」或「账号主密码重置」，每次设置/修改都会生成新的恢复码。
 */
import { api } from '../core/api.js';
import { el } from './dom.js';
import { modal } from '../components/modal.js';
import { toast } from '../components/toast.js';

function currentUserId() {
  return localStorage.getItem('currentAccountId') || '';
}

function makePasswordInput(placeholder) {
  const input = el('input', {
    type: 'password',
    class: 'input',
    placeholder,
    autocomplete: 'off',
  });
  input.style.cssText = 'width:100%;margin-bottom:10px;box-sizing:border-box;';
  return input;
}

function makeTextInput(placeholder) {
  const input = el('input', {
    type: 'text',
    class: 'input',
    placeholder,
    autocomplete: 'off',
  });
  input.style.cssText = 'width:100%;margin-bottom:10px;box-sizing:border-box;';
  return input;
}

function makeTip(text) {
  return el('p', { style: 'margin:0 0 10px;font-size:13px;line-height:1.6;' }, text);
}

/** 展示一次性恢复码（仅显示一次，用户确认后继续） */
function showRecoveryCodeModal(code) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const content = el('div', {}, [
      makeTip('这是你的二级密码恢复码，忘记二级密码时可凭它重置。恢复码仅显示这一次，请立即保存到安全的地方。'),
      el('div', {
        style: 'margin:0 0 10px;padding:12px;border-radius:8px;background:var(--surface-alt,#f7fafc);border:1px dashed var(--border-color,#cbd5e0);text-align:center;font-family:monospace;font-size:18px;font-weight:700;letter-spacing:2px;user-select:all;',
      }, code),
      el('p', { style: 'margin:0;font-size:12px;color:var(--text-muted,#718096);line-height:1.5;' },
        '重新设置或修改二级密码后，旧恢复码会立即失效并生成新的恢复码。'),
    ]);
    modal.show({
      title: '🔑 二级密码恢复码',
      content,
      confirmText: '我已保存',
      showCancel: false,
      onConfirm: () => {
        modal.close();
        finish();
        return false;
      },
      onCancel: () => finish(),
    });
  });
}

/** 忘记二级密码：使用恢复码或账号主密码重置。成功返回新密码字符串，取消返回 null */
function promptRecoverSecondaryPassword(userId, { reason } = {}) {
  return new Promise(async (resolve) => {
    let status = null;
    try {
      status = await api.account.getSecondaryPasswordStatus(userId);
    } catch (err) {
      toast.error(err.message || '读取二级密码状态失败');
      resolve(null);
      return;
    }

    const canRecoveryCode = !!status?.hasRecoveryCode;
    const canPrimary = !!status?.hasPrimaryPassword;
    if (!canRecoveryCode && !canPrimary) {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; resolve(null); } };
      modal.show({
        title: '无法自助重置',
        content: '该账号未保存恢复码，且未设置主密码，无法自助重置二级密码。请联系管理员协助处理。',
        confirmText: '知道了',
        showCancel: false,
        onConfirm: () => { modal.close(); finish(); return false; },
        onCancel: finish,
      });
      return;
    }

    const codeEl = canRecoveryCode ? makeTextInput('恢复码（XXXX-XXXX-XXXX）') : null;
    const primaryEl = canPrimary ? makePasswordInput('账号主密码') : null;
    const newEl = makePasswordInput('新二级密码（至少6位）');
    const new2El = makePasswordInput('再次输入新二级密码');
    const content = el('div', {}, [
      reason ? makeTip(`操作「${reason}」需要二级密码验证。`) : null,
      makeTip('重置二级密码：填写保存的恢复码，或填写账号主密码，两种方式任选其一即可。'),
      codeEl,
      primaryEl,
      newEl,
      new2El,
    ].filter(Boolean));

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    modal.show({
      title: '🔓 重置二级密码',
      content,
      confirmText: '重置',
      onConfirm: async () => {
        const pwd = newEl.value.trim();
        if (pwd.length < 6) {
          toast.error('新二级密码长度至少6位');
          return false;
        }
        if (pwd !== new2El.value.trim()) {
          toast.error('两次输入的新二级密码不一致');
          return false;
        }
        const recoveryCode = codeEl ? codeEl.value.trim() : '';
        const primaryPassword = primaryEl ? primaryEl.value.trim() : '';
        if (!recoveryCode && !primaryPassword) {
          toast.error('请输入恢复码或账号主密码');
          return false;
        }
        try {
          let res;
          if (recoveryCode) {
            res = await api.account.recoverSecondaryPassword(userId, recoveryCode, pwd);
          } else {
            res = await api.account.resetSecondaryByPrimary(userId, primaryPassword, pwd);
          }
          toast.success(res?.message || '二级密码已重置');
          modal.close();
          if (res?.recoveryCode) await showRecoveryCodeModal(res.recoveryCode);
          finish(pwd);
        } catch (err) {
          toast.error(err.message || '重置失败');
        }
        return false; // 异步校验，成功后手动关闭
      },
      onCancel: () => finish(null),
    });
  });
}

/** 弹窗设置 / 修改二级密码：成功返回新密码字符串，取消返回 null */
function promptSetSecondaryPassword(userId, { reason } = {}) {
  return new Promise(async (resolve) => {
    let status = null;
    try {
      status = await api.account.getSecondaryPasswordStatus(userId);
    } catch (err) {
      toast.error(err.message || '读取二级密码状态失败');
      resolve(null);
      return;
    }

    // 数据异常（标记已启用但哈希缺失）：直接进入重置流程
    if (status?.corrupted) {
      toast.info('二级密码数据异常，请先重置二级密码');
      resolve(await promptRecoverSecondaryPassword(userId, { reason }));
      return;
    }

    const enabled = !!status?.enabled;
    const oldEl = enabled ? makePasswordInput('原二级密码') : null;
    const newEl = makePasswordInput(enabled ? '新二级密码（至少6位）' : '二级密码（至少6位）');
    const new2El = makePasswordInput('再次输入二级密码');
    const content = el('div', {}, [
      reason ? makeTip(`操作「${reason}」需要二级密码验证。`) : null,
      makeTip(enabled
        ? '修改二级密码需要先验证原二级密码，保存后会生成新的恢复码。'
        : '二级密码全局通用，用于下线登录设备等敏感操作；保存后会生成一次性恢复码，请妥善保存。'),
      oldEl,
      newEl,
      new2El,
    ].filter(Boolean));

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    modal.show({
      title: enabled ? '🔐 修改二级密码' : '🔐 设置二级密码',
      content,
      confirmText: '保存',
      onConfirm: async () => {
        const pwd = newEl.value.trim();
        if (pwd.length < 6) {
          toast.error('二级密码长度至少6位');
          return false;
        }
        if (pwd !== new2El.value.trim()) {
          toast.error('两次输入的二级密码不一致');
          return false;
        }
        try {
          const res = await api.account.setSecondaryPassword(userId, pwd, oldEl ? oldEl.value : undefined);
          toast.success(res?.message || '二级密码已保存');
          modal.close();
          if (res?.recoveryCode) await showRecoveryCodeModal(res.recoveryCode);
          finish(pwd);
        } catch (err) {
          toast.error(err.message || '保存失败');
        }
        return false; // 异步校验，成功后手动关闭
      },
      onCancel: () => finish(null),
    });
  });
}

/** 弹窗校验二级密码：通过返回密码字符串，取消返回 null */
function promptVerifySecondaryPassword(userId, options = {}) {
  return new Promise((resolve) => {
    const pwdEl = makePasswordInput('请输入二级密码');
    const forgotBtn = el('button', {
      type: 'button',
      style: 'border:none;background:none;padding:0;margin:0;font-size:12px;color:var(--theme-primary,#6366f1);cursor:pointer;',
      onClick: async () => {
        modal.close();
        const pwd = await promptRecoverSecondaryPassword(userId, options);
        finish(pwd);
      },
    }, '忘记二级密码？');
    const content = el('div', {}, [
      options.reason ? makeTip(`操作「${options.reason}」需要二级密码验证。`) : null,
      makeTip('该操作受二级密码保护，请输入二级密码确认。'),
      pwdEl,
      el('div', { style: 'text-align:right;margin-top:-4px;' }, forgotBtn),
    ].filter(Boolean));

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    modal.show({
      title: '🔐 安全验证',
      content,
      confirmText: '确认',
      onConfirm: async () => {
        const pwd = pwdEl.value.trim();
        if (!pwd) {
          toast.error('请输入二级密码');
          return false;
        }
        try {
          const res = await api.account.verifySecondaryPassword(userId, pwd);
          if (!res?.valid) {
            if (res?.code === 'SECONDARY_PASSWORD_CORRUPTED') {
              toast.error(res.message || '二级密码数据异常，请重置二级密码');
              modal.close();
              const recovered = await promptRecoverSecondaryPassword(userId, options);
              finish(recovered);
              return false;
            }
            toast.error(res?.message || '二级密码错误');
            return false;
          }
          modal.close();
          finish(pwd);
        } catch (err) {
          toast.error(err.message || '校验失败');
        }
        return false; // 异步校验，成功后手动关闭
      },
      onCancel: () => finish(null),
    });
  });
}

/**
 * 敏感操作前的统一二级密码校验入口
 * @param {Object} [options]
 * @param {string} [options.reason] 弹窗中展示的操作原因，如「下线设备」
 * @param {string} [options.userId] 默认取当前登录账号
 * @returns {Promise<string|null>} 通过时返回二级密码字符串（需提交给服务端校验），取消返回 null
 */
export async function requireSecondaryPassword(options = {}) {
  const userId = options.userId || currentUserId();
  if (!userId) {
    toast.error('未登录，无法进行安全验证');
    return null;
  }

  let status = null;
  try {
    status = await api.account.getSecondaryPasswordStatus(userId);
  } catch (err) {
    toast.error(err.message || '读取二级密码状态失败');
    return null;
  }

  if (status?.corrupted) {
    toast.info('二级密码数据异常，请先重置二级密码');
    return promptRecoverSecondaryPassword(userId, options);
  }
  if (!status?.enabled) {
    toast.info('尚未设置二级密码，请先设置');
    return promptSetSecondaryPassword(userId, options);
  }
  return promptVerifySecondaryPassword(userId, options);
}

/**
 * 设置页入口：设置 / 修改二级密码
 * @returns {Promise<boolean>} 是否成功设置
 */
export async function openSecondaryPasswordModal() {
  const userId = currentUserId();
  if (!userId) {
    toast.error('未登录');
    return false;
  }
  const pwd = await promptSetSecondaryPassword(userId);
  return !!pwd;
}

/** 查询二级密码状态 */
export async function getSecondaryPasswordStatus(userId = currentUserId()) {
  return api.account.getSecondaryPasswordStatus(userId);
}
