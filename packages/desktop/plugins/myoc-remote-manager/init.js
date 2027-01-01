'use strict';

const plugin = require('@opencode/plugin');
const ui = require('@opencode/ui');
const { ApiClientError, createApiClient, normalizeServerOrigin, relayOrigin } = require('./lib/api');
const DIALOG_ID = 'myoc-remote-dialog';
const TOKEN_SECRET_KEY = 'session_token';
const DAY_MS = 86400000;
const THIRTY_DAYS_MS = 30 * DAY_MS;

function formatExpiry(expiresAt, nowMs) {
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return '未知';
  const remaining = expiresAt - nowMs;
  if (remaining <= 0) return '已过期，请重新登录';
  const days = Math.floor(remaining / DAY_MS);
  const hours = Math.floor((remaining % DAY_MS) / 3600000);
  if (days > 0) return `${days} 天 ${hours} 小时后过期`;
  const minutes = Math.max(1, Math.floor((remaining % 3600000) / 60000));
  return hours > 0 ? `${hours} 小时 ${minutes} 分钟后过期` : `${minutes} 分钟后过期`;
}

function normalizeStoredConfig(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    serverUrl: typeof value.serverUrl === 'string' ? value.serverUrl : '',
    account: typeof value.account === 'string' ? value.account : '',
    expiresAt: typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) && value.expiresAt > 0
      ? value.expiresAt
      : 0,
  };
}

function stepSession(state, event) {
  switch (event.type) {
    case 'restore': return { phase: 'restoring' };
    case 'login': return { phase: 'signing-in', token: state.token };
    case 'login-failed': return state.token ? { phase: 'signed-in', token: state.token } : { phase: 'signed-out' };
    case 'authenticated': return { phase: 'signed-in', token: event.token };
    case 'logout': return { phase: 'signing-out', token: state.token };
    case 'signed-out': return { phase: 'signed-out', authError: event.error };
  }
  return state;
}

function stepManagement(state, event) {
  switch (event.type) {
    case 'reset': return { phase: 'idle' };
    case 'load': return state.devices
      ? { phase: 'refreshing', devices: state.devices, status: state.status }
      : { phase: 'loading' };
    case 'loaded': return { phase: 'ready', devices: event.devices, status: event.status };
    case 'change': return { phase: 'changing', devices: state.devices, status: state.status };
    case 'failed': return state.devices
      ? { phase: 'ready', devices: state.devices, status: state.status, error: event.error }
      : { phase: 'failed', error: event.error };
  }
  return state;
}

module.exports = plugin.defineWindow((ctx) => {
  const Http = ctx.GetService('Http');
  const Secrets = ctx.GetService('Secrets');
  const Dialog = ctx.GetService('Dialog');
  const Toast = ctx.GetService('Toast');
  const System = ctx.GetService('System');
  const Store = ctx.GetService('Store');
  const Commands = ctx.GetService('Commands');
  const Contracts = ctx.GetService('Contracts');
  const api = createApiClient((request) => Http.FetchAsync(request));
  const signal = ctx.CreateSignal();
  const contributions = [];
  const configStore = Store.Value('config', { serverUrl: '', account: '', expiresAt: 0 });
  let config = normalizeStoredConfig(configStore.Get());
  let configVersion = configStore.Version();
  const serverUrlEditor = ctx.CreateEditor(config.serverUrl);
  const accountEditor = ctx.CreateEditor(config.account);
  const passwordEditor = ctx.CreateEditor('');

  const secretAvailable = Secrets.Available();
  let session = { phase: 'restoring' };
  let management = { phase: 'idle' };
  let settingsError = null;
  let selected = null;

  function notify() {
    try {
      signal.Fire();
    } catch {
      // host may be tearing down
    }
    for (const contribution of contributions) {
      try {
        if (contribution && typeof contribution.Refresh === 'function') {
          contribution.Refresh();
        }
      } catch {
        // ignore refresh errors
      }
    }
  }

  // Rune delivers Store changes to windows. A live subscriber keeps this
  // window awake only while pairing needs the account, without sharing secrets.
  function publishAccount() {
    Contracts.Provide('myoc-remote-manager.account', { version: configVersion });
  }

  function saveConfig(next) {
    config = normalizeStoredConfig({ ...config, ...next });
    configStore.Set(config);
    configVersion = configStore.Version();
    publishAccount();
  }

  // Store updates are visible immediately, before Changed reaches the other windows.
  function currentSession(request) {
    return session === request && configVersion === configStore.Version();
  }

  function safeErrorMessage(error) {
    if (error && error.unauthorized === true) return '登录已过期或未登录，请重新登录';
    if (error && typeof error.message === 'string' && error.message.trim()) {
      return error.message.trim().slice(0, 200);
    }
    return '操作失败，请稍后重试';
  }

  function resetManagementState() {
    management = stepManagement(management, { type: 'reset' });
  }

  function signOut(error) {
    session = stepSession(session, { type: 'signed-out', error });
    saveConfig({ expiresAt: 0 });
    Secrets.DeleteAsync(TOKEN_SECRET_KEY).catch(() => {});
    settingsError = null;
    passwordEditor.SetText('');
    resetManagementState();
  }

  async function withAuth(operation) {
    if (!session.token) {
      const error = new ApiClientError('请先登录 MYOC Remote 服务端', {
        status: 401,
        code: 'UNAUTHORIZED',
        unauthorized: true,
      });
      throw error;
    }
    const origin = normalizeServerOrigin(config.serverUrl);
    const request = session;
    try {
      return await operation(origin, request.token);
    } catch (error) {
      if (error && error.unauthorized && currentSession(request) && request.phase === 'signed-in') {
        signOut('登录已过期，请重新登录');
        Toast.Info('登录状态已失效', '请重新登录 MYOC Remote 服务端');
        notify();
      }
      throw error;
    }
  }

  async function loadManagement() {
    if (!session.token || !config.serverUrl) return;
    if (management.phase === 'loading' || management.phase === 'refreshing') return;
    const request = stepManagement(management, { type: 'load' });
    management = request;
    notify();
    try {
      const [devicesResult, statusResult] = await Promise.all([
        withAuth((origin, token) => api.getDevices(origin, token)),
        withAuth((origin, token) => api.getOpenTunnelStatus(origin, token)),
      ]);
      if (management !== request) return;
      management = stepManagement(management, {
        type: 'loaded',
        devices: devicesResult && Array.isArray(devicesResult.items) ? devicesResult.items : [],
        status: statusResult && typeof statusResult === 'object' ? statusResult : null,
      });
    } catch (error) {
      if (management !== request) return;
      management = stepManagement(management, { type: 'failed', error: safeErrorMessage(error) });
    }
    notify();
  }

  async function runManagementAction(action) {
    if (management.phase !== 'ready') return;
    const request = stepManagement(management, { type: 'change' });
    management = request;
    notify();
    try {
      await action();
      if (management === request) await loadManagement();
    } catch (error) {
      if (management !== request) return;
      management = stepManagement(management, { type: 'failed', error: safeErrorMessage(error) });
      Toast.Error('操作失败', management.error);
      notify();
    }
  }

  async function renameDevice(device) {
    const deviceId = device && typeof device.deviceId === 'string' ? device.deviceId : '';
    if (!deviceId) return;
    const currentName = typeof device.name === 'string' ? device.name : '';
    const nextName = await Dialog.PromptAsync({
      title: '修改设备名称',
      body: '请输入新的设备名称。',
      initial: currentName,
      placeholder: '新的设备名称',
      confirmLabel: '保存',
      cancelLabel: '取消',
    });
    if (nextName == null) return;
    const trimmed = String(nextName).trim();
    if (!trimmed) {
      Toast.Error('设备名称不能为空');
      return;
    }
    await runManagementAction(async () => {
      await withAuth((origin, token) => api.renameDevice(origin, token, deviceId, trimmed));
      Toast.Success('设备已改名');
    });
  }

  async function deleteDevice(device) {
    const deviceId = device && typeof device.deviceId === 'string' ? device.deviceId : '';
    if (!deviceId) return;
    const displayName = typeof device.name === 'string' && device.name ? device.name : deviceId;
    const confirmed = await Dialog.ConfirmAsync({
      title: '删除设备',
      body: `确定要删除设备“${displayName}”吗？删除后该设备的登录凭据会立即失效。`,
      confirmLabel: '删除',
      cancelLabel: '取消',
      destructive: true,
    });
    if (!confirmed) return;
    await runManagementAction(async () => {
      await withAuth((origin, token) => api.deleteDevice(origin, token, deviceId));
      Toast.Success('设备已删除');
    });
  }

  async function toggleTunnel(tunnel, enabled) {
    const tunnelId = tunnel && typeof tunnel.id === 'string' ? tunnel.id : '';
    if (!tunnelId) return;
    const nextDisabled = typeof enabled === 'boolean' ? !enabled : !(tunnel.disabled === true);
    await runManagementAction(async () => {
      await withAuth((origin, token) => api.setTunnelDisabled(origin, token, tunnelId, nextDisabled));
      Toast.Success(nextDisabled ? '隧道已禁用' : '隧道已启用');
    });
  }

  async function renameTunnel(tunnel) {
    const tunnelId = tunnel && typeof tunnel.id === 'string' ? tunnel.id : '';
    if (!tunnelId) return;
    const currentName = typeof tunnel.name === 'string' ? tunnel.name : '';
    const nextName = await Dialog.PromptAsync({
      title: '修改隧道名称',
      body: '请输入新的 OpenTunnel 隧道名称。',
      initial: currentName,
      placeholder: '新的隧道名称',
      confirmLabel: '保存',
      cancelLabel: '取消',
    });
    if (nextName == null) return;
    const trimmed = String(nextName).trim();
    if (!trimmed) {
      Toast.Error('隧道名称不能为空');
      return;
    }
    await runManagementAction(async () => {
      await withAuth((origin, token) => api.renameTunnel(origin, token, tunnelId, trimmed));
      Toast.Success('隧道已改名');
    });
  }

  async function deleteTunnel(tunnel) {
    const tunnelId = tunnel && typeof tunnel.id === 'string' ? tunnel.id : '';
    if (!tunnelId) return;
    const displayName = typeof tunnel.name === 'string' && tunnel.name
      ? tunnel.name
      : typeof tunnel.hostname === 'string' && tunnel.hostname
        ? tunnel.hostname
        : tunnelId;
    const confirmed = await Dialog.ConfirmAsync({
      title: '删除 OpenTunnel 隧道',
      body: `确定要永久删除隧道“${displayName}”吗？删除后该隧道会被永久吊销，需要重新开放防蹭窗口才能再次连接。`,
      confirmLabel: '删除',
      cancelLabel: '取消',
      destructive: true,
    });
    if (!confirmed) return;
    await runManagementAction(async () => {
      await withAuth((origin, token) => api.deleteTunnel(origin, token, tunnelId));
      Toast.Success('隧道已删除');
    });
  }

  async function doLogin() {
    if (session.phase !== 'signed-out' && session.phase !== 'signed-in') return;
    settingsError = null;
    const rawServer = serverUrlEditor.Text().trim();
    const account = accountEditor.Text().trim();
    const password = passwordEditor.Text();
    if (!rawServer) {
      settingsError = '请输入服务器地址';
      notify();
      return;
    }
    let origin;
    try {
      origin = normalizeServerOrigin(rawServer);
    } catch (error) {
      settingsError = safeErrorMessage(error);
      notify();
      return;
    }
    if (!account) {
      settingsError = '请输入账号';
      notify();
      return;
    }
    if (!password) {
      settingsError = '请输入密码';
      notify();
      return;
    }
    if (!secretAvailable) {
      settingsError = '系统凭据存储不可用，无法保存登录状态';
      notify();
      return;
    }
    const request = stepSession(session, { type: 'login' });
    session = request;
    notify();
    try {
      const result = await api.login(origin, { account, password, rememberDevice: true });
      if (!currentSession(request)) return;
      passwordEditor.SetText('');
      const token = result.token;
      const saved = await Secrets.SetAsync(TOKEN_SECRET_KEY, token);
      if (!currentSession(request)) return;
      if (!saved) throw new Error('无法将登录凭据保存到系统凭据管理器');
      const expiresAt = typeof result.expiresAt === 'number' && result.expiresAt > 0
        ? result.expiresAt
        : System.Now() + THIRTY_DAYS_MS;
      saveConfig({ serverUrl: origin, account, expiresAt });
      serverUrlEditor.SetText(origin);
      accountEditor.SetText(account);
      session = stepSession(session, { type: 'authenticated', token });
      resetManagementState();
      if (Dialog.IsOpen(DIALOG_ID)) await loadManagement();
    } catch (error) {
      if (!currentSession(request)) return;
      session = stepSession(session, { type: 'login-failed' });
      if (error instanceof ApiClientError && (error.status === 401 || error.code === 'AUTH_INVALID')) {
        settingsError = '账号或密码错误，请重新输入';
      } else {
        settingsError = safeErrorMessage(error);
      }
    } finally {
      notify();
    }
  }

  async function doLogout() {
    if (session.phase !== 'signed-in') return;
    const request = stepSession(session, { type: 'logout' });
    session = request;
    settingsError = null;
    notify();
    // A server outage must not prevent signing out locally.
    await api.logout(config.serverUrl, request.token).catch(() => {});
    if (!currentSession(request)) return;
    signOut();
    notify();
  }

  function version() {
    return [
      signal.Version(),
      configStore.Version(),
      serverUrlEditor.Version(),
      accountEditor.Version(),
      passwordEditor.Version(),
    ].join('|');
  }

  function renderLoginForm(v) {
    const loginBusy = session.phase === 'signing-in';
    const parts = [];

    parts.push(
      ui.field({
        key: 'myoc-server-url',
        editor: serverUrlEditor,
        w: 'full',
        dir: 'ltr',
        size: 'large',
        mono: true,
        icon: 'globe',
        label: '服务器地址',
        placeholder: 'https://your-server.example',
        onSubmit: v.Handler(async () => {
          await doLogin();
        }),
      }),
    );
    parts.push(
      ui.field({
        key: 'myoc-account',
        editor: accountEditor,
        w: 'full',
        size: 'large',
        label: '账号',
        placeholder: '账号 / 邮箱',
        onSubmit: v.Handler(async () => {
          await doLogin();
        }),
      }),
    );
    parts.push(
      ui.field({
        key: 'myoc-password',
        editor: passwordEditor,
        secure: true,
        w: 'full',
        size: 'large',
        label: '密码',
        placeholder: '输入登录密码',
        onSubmit: v.Handler(async () => {
          await doLogin();
        }),
      }),
    );

    const actionButtons = [
      ui.button({
        key: 'myoc-login',
        text: loginBusy ? '登录中…' : '登录（保持 30 天）',
        icon: 'lock',
        variant: 'primary',
        loading: loginBusy,
        disabled: loginBusy || session.phase === 'signing-out' || !secretAvailable,
        onPress: v.Handler(async () => {
          await doLogin();
        }),
      }),
    ];
    parts.push(ui.row({ key: 'myoc-login-row', w: 'full', gap: 8, align: 'center', wrap: true }, actionButtons));

    if (!secretAvailable) {
      parts.push(
        ui.text('系统凭据存储不可用，无法保存或读取登录状态。', {
          key: 'myoc-secrets-unavailable',
          size: 12,
          color: 'status-danger',
          role: 'alert',
          wrap: true,
        }),
      );
    }
    if (settingsError) {
      parts.push(
        ui.text(settingsError, {
          key: 'myoc-settings-error',
          size: 12,
          color: 'status-danger',
          role: 'alert',
          wrap: true,
        }),
      );
    }
    parts.push(ui.row({ key: 'myoc-login-card-note', w: 'full', gap: 6, align: 'center' }, [
      ui.icon('shield', { size: 14, color: 'icon-weak' }),
      ui.text('MYOC 不保存密码。登录凭据仅保存在系统凭据管理器中。', {
        size: 12, color: 'text-weaker', wrap: true, grow: 1, minW: 0,
      }),
    ]));
    return ui.col({ key: 'myoc-dialog-login-form', w: 'full', gap: 12 }, parts);
  }

  function renderTunnelSection(v) {
    const status = management.status;
    if (!status) {
      return ui.frame(
        {
          key: 'myoc-open-tunnel-empty',
          w: 'full',
          fill: 'surface-1',
          border: 'border-weak',
          radius: 10,
          pad: 16,
          center: true,
          gap: 6,
        },
        [
          ui.icon('globe', { size: 18, color: 'icon-weak' }),
          ui.text('OpenTunnel 状态不可用', { size: 13, color: 'text-weak' }),
        ],
      );
    }
    if (status.enabled === false) {
      return ui.frame(
        {
          key: 'myoc-open-tunnel-disabled',
          w: 'full',
          fill: 'surface-1',
          border: 'border-weak',
          radius: 10,
          pad: 16,
          center: true,
          gap: 6,
        },
        [
          ui.icon('globe', { size: 18, color: 'icon-weak' }),
          ui.text('服务器未启用 OpenTunnel。', {
            size: 13,
            color: 'text-weak',
            wrap: true,
            textAlign: 'center',
          }),
        ],
      );
    }
    const tunnels = Array.isArray(status.tunnels) ? status.tunnels : [];
    const registrationOpen = status.registration && status.registration.open === true;
    const activeBridges = typeof status.activeBridges === 'number' ? status.activeBridges : 0;
    const items = [
      ui.row({ key: 'myoc-open-tunnel-summary', w: 'full', gap: 8, align: 'center', wrap: true }, [
        ui.icon('globe', { size: 15, color: 'icon-weak' }),
        ui.text('OpenTunnel 隧道', { size: 13, weight: 'semibold', color: 'text-strong' }),
        ui.badge({ text: String(tunnels.length), variant: 'neutral' }),
        registrationOpen
          ? ui.pill({ text: '注册窗口开启中', tone: 'warning', icon: 'shield' })
          : ui.badge({ text: '注册窗口已关闭', variant: 'subtle' }),
        ui.spacer(),
        ui.text(`活跃桥接 ${activeBridges}`, { size: 12, color: 'text-weaker', tabular: true }),
      ]),
    ];
    if (tunnels.length === 0) {
      items.push(
        ui.frame(
          {
            key: 'myoc-open-tunnel-empty-list',
            w: 'full',
            fill: 'surface-1',
            border: 'border-weak',
            radius: 10,
            pad: 16,
            center: true,
            gap: 6,
          },
          [
            ui.icon('globe', { size: 18, color: 'icon-weak' }),
            ui.text(status.adminConfigured === false ? '服务器未配置管理接口，无法列出全部隧道。' : '暂无 OpenTunnel 隧道。', {
              size: 13, color: 'text-weak', wrap: true,
            }),
          ],
        ),
      );
      return ui.col({ key: 'myoc-open-tunnel-section', w: 'full', gap: 8 }, items);
    }
    for (const tunnel of tunnels) {
      const id = typeof tunnel.id === 'string' ? tunnel.id : '';
      const online = tunnel.online === true || tunnel.status === 'online';
      const disabled = tunnel.disabled === true;
      const busy = management.phase !== 'ready';
      const displayName = typeof tunnel.name === 'string' && tunnel.name
        ? tunnel.name
        : (typeof tunnel.hostname === 'string' && tunnel.hostname ? tunnel.hostname : id);
      const statusBadge = disabled
        ? ui.badge({ text: '已禁用', variant: 'warning' })
        : online
          ? ui.badge({ text: '在线', variant: 'success' })
          : ui.badge({ text: '离线', variant: 'neutral' });
      items.push(
        ui.frame(
          {
            key: `myoc-tunnel-${id}`,
            w: 'full',
            fill: 'surface-1',
            border: 'border-weak',
            radius: 10,
            px: 14,
            py: 10,
          },
          [
            ui.row({ w: 'full', align: 'center', justify: 'between', gap: 12 }, [
              ui.row({ grow: 1, minW: 0, gap: 10, align: 'center' }, [
                ui.box({ w: 32, h: 32, radius: 8, fill: 'surface-2', center: true }, [
                  ui.icon('globe', { size: 16, color: disabled ? 'icon-weaker' : 'icon-base' }),
                ]),
                ui.col({ grow: 1, minW: 0, gap: 2 }, [
                  ui.row({ w: 'full', gap: 6, align: 'center', minW: 0 }, [
                    ui.text(displayName || '未命名隧道', {
                      size: 13,
                      weight: 'medium',
                      color: disabled ? 'text-weak' : 'text-strong',
                      truncate: true,
                      grow: 1,
                      minW: 0,
                    }),
                    statusBadge,
                  ]),
                  ui.text(typeof tunnel.hostname === 'string' && tunnel.hostname ? tunnel.hostname : '-', {
                    size: 12,
                    mono: true,
                    color: 'text-weak',
                    truncate: true,
                  }),
                ]),
              ]),
              ui.row({ gap: 4, align: 'center' }, [
                ui.switch({
                  key: `myoc-tunnel-toggle-${id}`,
                  checked: !disabled,
                  disabled: busy,
                  label: `启用隧道 ${displayName || id || ''}`.trim(),
                  onChange: v.Handler(async (event) => {
                    const nextEnabled = event && typeof event.checked === 'boolean' ? event.checked : !disabled;
                    await toggleTunnel(tunnel, nextEnabled);
                  }),
                }),
                ui.iconButton({
                  key: `myoc-tunnel-rename-${id}`,
                  icon: 'pencil-line',
                  label: '改名',
                  help: '改名',
                  variant: 'ghost',
                  size: 'small',
                  disabled: busy,
                  onPress: v.Handler(async () => {
                    await renameTunnel(tunnel);
                  }),
                }),
                ui.iconButton({
                  key: `myoc-tunnel-delete-${id}`,
                  icon: 'trash',
                  label: '删除',
                  help: '删除',
                  variant: 'ghost',
                  size: 'small',
                  color: 'status-danger',
                  disabled: busy,
                  onPress: v.Handler(async () => {
                    await deleteTunnel(tunnel);
                  }),
                }),
              ]),
            ]),
          ],
        ),
      );
    }
    return ui.col({ key: 'myoc-open-tunnel-section', w: 'full', gap: 8 }, items);
  }

  function renderDeviceSection(v) {
    const devices = Array.isArray(management.devices) ? management.devices : [];
    const items = [
      ui.row({ key: 'myoc-devices-summary', w: 'full', gap: 8, align: 'center' }, [
        ui.icon('monitor', { size: 15, color: 'icon-weak' }),
        ui.text('设备', { size: 13, weight: 'semibold', color: 'text-strong' }),
        ui.badge({ text: String(devices.length), variant: 'neutral' }),
      ]),
    ];
    if (devices.length === 0) {
      items.push(
        ui.frame(
          {
            key: 'myoc-devices-empty',
            w: 'full',
            fill: 'surface-1',
            border: 'border-weak',
            radius: 10,
            pad: 16,
            center: true,
            gap: 6,
          },
          [
            ui.icon('monitor', { size: 18, color: 'icon-weak' }),
            ui.text('暂无 设备。', { size: 13, color: 'text-weak' }),
          ],
        ),
      );
      return ui.col({ key: 'myoc-devices-section', w: 'full', gap: 8 }, items);
    }
    for (const device of devices) {
      const id = typeof device.deviceId === 'string' ? device.deviceId : '';
      const online = device.online === true;
      const busy = management.phase !== 'ready';
      const name = typeof device.name === 'string' && device.name ? device.name : id;
      const isHost = device.role === 'host';
      const isClient = device.role === 'client';
      const role = isHost ? 'Host' : isClient ? 'Client' : String(device.role || '未知角色');
      const platform = typeof device.platform === 'string' ? device.platform : '未知平台';
      items.push(
        ui.frame(
          {
            key: `myoc-device-${id}`,
            w: 'full',
            fill: 'surface-1',
            border: 'border-weak',
            radius: 10,
            px: 14,
            py: 10,
          },
          [
            ui.row({ w: 'full', align: 'center', justify: 'between', gap: 12 }, [
              ui.row({ grow: 1, minW: 0, gap: 10, align: 'center' }, [
                ui.box({ w: 32, h: 32, radius: 8, fill: 'surface-2', center: true }, [
                  ui.icon(isHost ? 'monitor' : 'outline-pair', {
                    size: 16,
                    color: online ? 'icon-base' : 'icon-weaker',
                  }),
                ]),
                ui.col({ grow: 1, minW: 0, gap: 2 }, [
                  ui.row({ w: 'full', gap: 6, align: 'center', minW: 0 }, [
                    ui.text(name || '未命名设备', {
                      size: 13,
                      weight: 'medium',
                      color: 'text-strong',
                      truncate: true,
                      grow: 1,
                      minW: 0,
                    }),
                    online
                      ? ui.badge({ text: '在线', variant: 'success' })
                      : ui.badge({ text: '离线', variant: 'neutral' }),
                  ]),
                  ui.row({ w: 'full', gap: 6, align: 'center', minW: 0 }, [
                    ui.badge({ text: role, variant: isHost ? 'accent' : 'subtle' }),
                    ui.badge({ text: platform, variant: 'subtle', mono: true }),
                  ]),
                ]),
              ]),
              ui.row({ gap: 4, align: 'center' }, [
                ui.iconButton({
                  key: `myoc-device-rename-${id}`,
                  icon: 'pencil-line',
                  label: '改名',
                  help: '改名',
                  variant: 'ghost',
                  size: 'small',
                  disabled: busy,
                  onPress: v.Handler(async () => {
                    await renameDevice(device);
                  }),
                }),
                ui.iconButton({
                  key: `myoc-device-delete-${id}`,
                  icon: 'trash',
                  label: '删除',
                  help: '删除',
                  variant: 'ghost',
                  size: 'small',
                  color: 'status-danger',
                  disabled: busy,
                  onPress: v.Handler(async () => {
                    await deleteDevice(device);
                  }),
                }),
              ]),
            ]),
          ],
        ),
      );
    }
    return ui.col({ key: 'myoc-devices-section', w: 'full', gap: 8 }, items);
  }

  function renderManagementTab(v) {
    const items = [];
    const loading = management.phase === 'loading' || management.phase === 'refreshing';
    items.push(
      ui.row({ key: 'myoc-management-toolbar', w: 'full', align: 'center', justify: 'between', gap: 8 }, [
        ui.text('设备与隧道', {
          key: 'myoc-management-summary',
          size: 13,
          weight: 'medium',
          color: 'text-weak',
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        ui.button({
          key: 'myoc-management-refresh',
          text: loading ? '刷新中…' : '刷新',
          icon: 'refresh',
          variant: 'ghost',
          size: 'small',
          loading,
          disabled: loading || management.phase === 'changing',
          onPress: v.Handler(async () => {
            await loadManagement();
          }),
        }),
      ]),
    );
    if (management.error) {
      items.push(
        ui.text(management.error, {
          key: 'myoc-management-error',
          size: 12,
          color: 'status-danger',
          role: 'alert',
          wrap: true,
        }),
      );
    }
    if (management.phase === 'loading') {
      items.push(
        ui.row({ key: 'myoc-management-loading', w: 'full', gap: 8, align: 'center' }, [
          ui.loader({ size: 18 }),
          ui.text('正在加载设备与隧道列表…', { size: 13, color: 'text-weak' }),
        ]),
      );
    } else if (management.devices) {
      items.push(renderTunnelSection(v));
      items.push(renderDeviceSection(v));
    } else {
      items.push(
        ui.frame(
          {
            key: 'myoc-management-hint',
            w: 'full',
            fill: 'surface-1',
            border: 'border-weak',
            radius: 10,
            pad: 16,
            center: true,
            gap: 6,
          },
          [
            ui.icon('server', { size: 18, color: 'icon-weak' }),
            ui.text('点击“刷新”加载服务端的设备与隧道信息。', {
              size: 13,
              color: 'text-weak',
              wrap: true,
              textAlign: 'center',
            }),
          ],
        ),
      );
    }
    return ui.col({ key: 'myoc-management-tab', w: 'full', gap: 16 }, items);
  }

  function renderDialog(v) {
    const items = [];
    const connected = !!session.token;
    if (session.phase === 'restoring') {
      items.push(ui.text('正在读取登录状态…', { size: 13, color: 'text-weak', role: 'status' }));
    } else if (!connected) {
      if (session.authError) items.push(ui.text(session.authError, { size: 13, color: 'status-danger', role: 'alert', wrap: true }));
      items.push(renderLoginForm(v));
    } else {
      items.push(ui.row({ w: 'full', gap: 12, align: 'center', wrap: true }, [
        ui.col({ grow: 1, minW: 0, gap: 4 }, [
          ui.text(config.account, { size: 14, weight: 'medium', color: 'text-strong', truncate: true }),
          ui.text(formatExpiry(config.expiresAt, System.Now()), { size: 12, color: 'text-weak' }),
        ]),
        ui.button({
          key: 'myoc-logout', text: '退出登录', variant: 'ghost', size: 'small',
          loading: session.phase === 'signing-out', onPress: v.Handler(doLogout),
        }),
      ]));
      if (management.status?.enabled) {
        const url = management.status.publicUrl;
        const current = typeof url === 'string' && url.replace(/\/$/, '').replace(/:443$/, '') === selected;
        items.push(ui.frame({ key: 'myoc-relay', w: 'full', fill: 'surface-1', radius: 10, gap: 8, pad: 14 }, [
          ui.text(url || '未配置 OpenTunnel 公网地址', { size: 13, weight: 'medium', color: 'text-strong', wrap: true }),
          ui.text('首次创建隧道时，MYOC 将开放一次注册，最多两分钟。退出登录不会断开已开启的远程访问。', {
            size: 12, color: 'text-weak', wrap: true,
          }),
          ui.row({ w: 'full', gap: 8, wrap: true }, [ui.button({
            key: 'myoc-use-server', text: current ? '已选用此服务器' : '使用此服务器', variant: current ? 'ghost' : 'primary',
            disabled: current || management.phase !== 'ready' || !!management.error || session.phase !== 'signed-in',
            onPress: v.Handler(() => {
              try {
                const api = relayOrigin(management.status);
                if (!Commands.Run('pairing.select', api)) throw new Error('远程连接不可用。');
                Dialog.Close();
                dismissManager();
              } catch (error) {
                Toast.Error('无法选择服务器', safeErrorMessage(error));
              }
            }),
          })]),
        ]));
      }
      items.push(renderManagementTab(v));
    }
    return ui.col({ key: 'myoc-remote-dialog-body', w: 'full', h: 'full' }, [
      ui.dialogHeader({
        key: 'myoc-dialog-header', title: '自建服务器',
        description: connected ? config.serverUrl : '登录 MYOC Remote 后，选择本机使用的 OpenTunnel 服务器。',
      }),
      ui.col({ key: 'myoc-dialog-scroll', w: 'full', grow: 1, minH: 0, scrollY: true, px: 16, py: 16, gap: 16 }, items),
    ]);
  }

  function dismissManager() {
    passwordEditor.SetText('');
    settingsError = null;
    resetManagementState();
  }

  ctx.AddCommand({
    id: 'open', title: '远程连接', hidden: true, slash: { name: 'myoc-remote' },
    run: () => Commands.Run('pairing.open'),
  });
  ctx.AddCommand({ id: 'wake', title: '检查自建服务器', hidden: true, run: () => {} });
  ctx.AddCommand({
    id: 'manage', title: '自建服务器', hidden: true,
    run: (api) => {
      selected = api || null;
      Dialog.Open(DIALOG_ID);
      if (session.phase === 'signed-in') task.spawn(loadManagement);
      notify();
    },
  });

  const dialogContribution = ctx.AddDialog({
    id: DIALOG_ID,
    title: '自建服务器',
    size: 'large',
    render: (v) => v.Memo('myoc-remote-dialog', version(), () => renderDialog(v)),
    onDismiss: dismissManager,
  });
  if (dialogContribution) contributions.push(dialogContribution);

  ctx.Disposing.Connect(() => {
    resetManagementState();
  });

  configStore.Changed.Connect(() => {
    const version = configStore.Version();
    if (version === configVersion) return;
    dismissManager();
    session = stepSession(session, { type: 'restore' });
    config = normalizeStoredConfig(configStore.Get());
    configVersion = version;
    publishAccount();
    serverUrlEditor.SetText(config.serverUrl);
    accountEditor.SetText(config.account);
    settingsError = null;
    restoreSession();
    notify();
  });

  function restoreSession() {
    // Only consult the keyring for a configured server.
    if (!secretAvailable || !config.serverUrl || !config.expiresAt) {
      session = stepSession(session, { type: 'signed-out' });
      return;
    }
    const request = session;
    task.spawn(async () => {
      try {
        const token = await Secrets.GetAsync(TOKEN_SECRET_KEY);
        if (!currentSession(request)) return;
        if (!token) {
          session = stepSession(session, { type: 'signed-out' });
        } else if (System.Now() >= config.expiresAt) {
          signOut('登录已过期，请重新登录');
        } else {
          session = stepSession(session, { type: 'authenticated', token });
          if (Dialog.IsOpen(DIALOG_ID)) await loadManagement();
        }
      } catch {
        if (!currentSession(request)) return;
        session = stepSession(session, { type: 'signed-out', error: '读取登录状态失败，请重新登录' });
      }
      notify();
    });
  }
  publishAccount();
  restoreSession();
});
