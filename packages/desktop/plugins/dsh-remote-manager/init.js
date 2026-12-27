'use strict';

const plugin = require('@opencode/plugin');
const ui = require('@opencode/ui');
const { ApiClientError, createApiClient, normalizeServerOrigin } = require('./lib/api');
const { createPairingFlow } = require('./lib/pairing-flow');

const SETTINGS_PAGE_ID = 'dsh-remote-manager';
const DIALOG_ID = 'dsh-remote-dialog';
const TITLEBAR_ID = 'dsh-remote-titlebar';
const SERVICE_CONTRACT_ID = 'dsh-remote-manager.service';
const TOKEN_SECRET_KEY = 'session_token';
const DAY_MS = 86400000;
const THIRTY_DAYS_MS = 30 * DAY_MS;

function formatCountdown(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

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
    case 'reload': return { phase: 'restoring', token: state.token };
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
  const Server = ctx.GetService('Server');
  const Process = ctx.GetService('Process');
  const Qr = ctx.GetService('Qr');
  const Dialog = ctx.GetService('Dialog');
  const Toast = ctx.GetService('Toast');
  const System = ctx.GetService('System');
  const Layout = ctx.GetService('Layout');
  const Store = ctx.GetService('Store');
  const Contracts = ctx.GetService('Contracts');

  const api = createApiClient((request) => Http.FetchAsync(request));
  const signal = ctx.CreateSignal();
  const contributions = [];
  const appServiceLive = Contracts.Use(SERVICE_CONTRACT_ID);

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
  let settingsFeedback = null;
  let activeTab = 'pair';
  let reloginOpen = false;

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

  function saveConfig(next) {
    config = normalizeStoredConfig({ ...config, ...next });
    configStore.Set(config);
    configVersion = configStore.Version();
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
    activeTab = 'pair';
    management = stepManagement(management, { type: 'reset' });
  }

  function signOut(error) {
    session = stepSession(session, { type: 'signed-out', error });
    saveConfig({ expiresAt: 0 });
    Secrets.DeleteAsync(TOKEN_SECRET_KEY).catch(() => {});
    settingsError = null;
    settingsFeedback = null;
    passwordEditor.SetText('');
    resetManagementState();
    reloginOpen = false;
    flow.forget();
  }

  async function withAuth(operation) {
    if (!session.token) {
      const error = new ApiClientError('请先登录 DSH Remote 服务端', {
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
        Toast.Info('登录状态已失效', '请重新登录 DSH Remote 服务端');
        notify();
      }
      throw error;
    }
  }

  async function localInfoAdapter() {
    const answer = await Server.RequestAsync('GET', 'local:/api/info', null, { timeout: 5 }).catch(() => null);
    if (answer && !answer.ok && answer.error === 'This app has no local server') {
      throw new Error('本机服务未启用，请先启用 MYOC 本机服务再配对。');
    }
    // A restarting service can be temporarily unreachable. Only a valid response
    // with no HTTPS URL means that we should check the remote access setting.
    if (!answer || !answer.ok || !answer.json) return null;
    const data = answer.json.data || answer.json;
    if (!Array.isArray(data.urls)) return null;
    return { pid: data.pid, urls: data.urls };
  }

  async function pairCodeAdapter() {
    // The tunnel comes from this machine even when the active tab targets another server.
    const answer = await Server.RequestAsync('POST', 'local:/api/pair', null, { timeout: 15 });
    if (!answer.ok || !answer.json) return null;
    return answer.json.data || answer.json;
  }

  async function readRemote() {
    const result = await Process.RunAsync({ program: 'opencode', args: ['service', 'get', 'remote'], timeout: 20 }).catch(() => null);
    const setting = result && result.ok && result.stdout.trim();
    if (setting !== 'true' && setting !== 'false') throw new Error('读取 MYOC 远程访问状态失败');
    return setting === 'true';
  }

  async function enableRemote() {
    const service = appServiceLive.Get();
    if (!service) throw new Error('MYOC 后台服务接口尚未就绪');
    const id = service.request();
    await new Promise((resolve, reject) => {
      function collect() {
        const current = appServiceLive.Get();
        if (current && (!current.result || current.result.id < id)) return;
        connection.Disconnect();
        if (!current || current.result.id !== id) return reject(new Error('MYOC 后台服务请求已中断'));
        if (current.result.error) return reject(new Error(current.result.error));
        resolve();
      }
      const connection = appServiceLive.Changed.Connect(collect);
      collect();
    });
  }

  const flow = createPairingFlow({
    api: {
      getOpenTunnelStatus: () => withAuth((origin, token) => api.getOpenTunnelStatus(origin, token)),
      setRegistration: (payload) => withAuth((origin, token) => api.setRegistration(origin, token, payload)),
    },
    getLocalInfo: localInfoAdapter,
    getPairCode: pairCodeAdapter,
    readRemote,
    enableRemote,
    onChange: notify,
    errorMessage: safeErrorMessage,
    now: () => System.Now(),
  });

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
      body: '请输入新的 DSH 设备名称。',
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
      title: '删除 DSH 设备',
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
    settingsFeedback = null;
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
      const stopped = await flow.stopPairing();
      if (!currentSession(request)) return;
      if (stopped.closeError) throw new Error(stopped.closeError);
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
      reloginOpen = false;
      settingsFeedback = '登录成功，已保存 30 天登录状态';
      Toast.Success('登录成功', '已连接 DSH Remote 服务端');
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
    settingsFeedback = null;
    notify();
    const stopped = await flow.stopPairing();
    if (!currentSession(request)) return;
    if (stopped.closeError) Toast.Error('关闭防蹭失败', stopped.closeError);
    // A server outage must not prevent signing out locally.
    await api.logout(config.serverUrl, request.token).catch(() => {});
    if (!currentSession(request)) return;
    signOut();
    settingsFeedback = '已退出登录';
    notify();
  }

  function copyPairLink(url) {
    if (typeof url !== 'string' || !url) return;
    try {
      System.CopyText(url);
      Toast.Success('已复制配对链接');
    } catch {
      Toast.Error('复制失败', '请手动选择配对链接复制');
    }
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

  function renderLoginForm(v, options = {}) {
    const loginBusy = session.phase === 'signing-in';
    const compact = options.compact === true;
    const framed = options.framed === true;
    const includeFeedback = options.includeFeedback !== false;
    const fieldSize = compact ? 'large' : 'normal';
    const parts = [];

    if (compact) {
      parts.push(
        ui.row({ key: 'dsh-login-card-header', w: 'full', gap: 10, align: 'center' }, [
          ui.box({ w: 34, h: 34, radius: 10, fill: 'surface-2', center: true }, [
            ui.icon('lock', { size: 18, color: 'accent' }),
          ]),
          ui.col({ grow: 1, minW: 0, gap: 2 }, [
            ui.text('连接自建 DSH Remote 服务端', {
              key: 'dsh-login-card-title',
              size: 15,
              weight: 'semibold',
              color: 'text-strong',
              truncate: true,
            }),
            ui.text('输入服务器地址和账号密码，登录状态可保持 30 天。', {
              key: 'dsh-login-card-description',
              size: 12,
              color: 'text-weak',
              wrap: true,
            }),
          ]),
        ]),
      );
    }

    parts.push(
      ui.field({
        key: 'dsh-server-url',
        editor: serverUrlEditor,
        w: 'full',
        dir: 'ltr',
        size: fieldSize,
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
        key: 'dsh-account',
        editor: accountEditor,
        w: 'full',
        size: fieldSize,
        label: '账号',
        placeholder: '账号 / 邮箱',
        onSubmit: v.Handler(async () => {
          await doLogin();
        }),
      }),
    );
    parts.push(
      ui.field({
        key: 'dsh-password',
        editor: passwordEditor,
        secure: true,
        w: 'full',
        size: fieldSize,
        label: '密码',
        placeholder: '输入登录密码',
        onSubmit: v.Handler(async () => {
          await doLogin();
        }),
      }),
    );

    const actionButtons = [
      ui.button({
        key: 'dsh-login',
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
    if (compact) {
      actionButtons.push(
        ui.button({
          key: 'dsh-go-settings',
          text: '在设置页打开',
          variant: 'ghost',
          onPress: v.Handler(openSettings),
        }),
      );
    }
    parts.push(ui.row({ key: 'dsh-login-row', w: 'full', gap: 8, align: 'center', wrap: true }, actionButtons));

    if (!secretAvailable) {
      parts.push(
        ui.text('系统凭据存储不可用，无法保存或读取登录状态。', {
          key: 'dsh-secrets-unavailable',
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
          key: 'dsh-settings-error',
          size: 12,
          color: 'status-danger',
          role: 'alert',
          wrap: true,
        }),
      );
    }
    if (includeFeedback && settingsFeedback) {
      parts.push(
        ui.text(settingsFeedback, {
          key: 'dsh-settings-feedback',
          size: 12,
          color: 'status-success',
          wrap: true,
        }),
      );
    }
    if (compact) {
      parts.push(
        ui.row({ key: 'dsh-login-card-note', w: 'full', gap: 6, align: 'center' }, [
          ui.icon('shield', { size: 14, color: 'icon-weak' }),
          ui.text('MYOC 不保存密码。登录凭据仅保存在系统凭据管理器中。', {
            size: 12,
            color: 'text-weaker',
            wrap: true,
            grow: 1,
            minW: 0,
          }),
        ]),
      );
    }

    const content = ui.col(
      { key: compact ? 'dsh-dialog-login-form' : 'dsh-login-form', w: 'full', gap: 10 },
      parts,
    );
    if (framed) {
      return ui.frame(
        { key: 'dsh-login-card', w: 'full', fill: 'surface-1', border: 'border-weak', radius: 12, pad: 16, gap: 12 },
        [content],
      );
    }
    return content;
  }

  function renderSettings(v, managerOpen) {
    const nowMs = System.Now();
    const connected = !!session.token;
    const logoutBusy = session.phase === 'signing-out';
    const statusControl = [];
    if (session.phase === 'restoring') {
      statusControl.push(
        ui.row({ key: 'dsh-session-loading', gap: 8, align: 'center' }, [
          ui.loader({ size: 16 }),
          ui.text('正在读取登录状态…', { size: 13, color: 'text-weak' }),
        ]),
      );
    } else if (connected) {
      statusControl.push(
        ui.pill({ key: 'dsh-session-connected', text: '已连接', tone: 'success', icon: 'check' }),
      );
      if (settingsFeedback) {
        statusControl.push(
          ui.text(settingsFeedback, {
            key: 'dsh-settings-feedback',
            size: 12,
            color: 'status-success',
            wrap: true,
            textAlign: 'end',
          }),
        );
      }
    } else {
      statusControl.push(
        ui.badge({ key: 'dsh-session-logged-out', text: '当前未登录', variant: 'neutral' }),
      );
      if (session.authError) {
        statusControl.push(
          ui.text(session.authError, {
            key: 'dsh-session-auth-error',
            size: 12,
            color: 'status-danger',
            role: 'alert',
            wrap: true,
            textAlign: 'end',
          }),
        );
      }
    }
    statusControl.push(
      ui.button({
        key: 'dsh-open-manager-settings',
        text: '打开管理面板',
        icon: 'outline-arrow-to-corner-top-right',
        variant: 'neutral',
        size: 'small',
        onPress: v.Handler(() => {
          openMainDialog();
        }),
      }),
    );

    const rows = [
      ui.settingsRow(
        {
          key: 'dsh-remote-settings',
          id: 'dsh-remote-settings',
          title: '连接状态',
          description: connected
            ? `已连接 ${config.serverUrl}`
            : session.phase === 'restoring'
              ? '正在读取登录状态…'
              : '配置自建服务端地址，使用账号密码登录并保持 30 天会话',
        },
        ui.col({ gap: 8, align: 'end' }, statusControl),
      ),
    ];
    if (connected) {
      rows.push(
        ui.settingsRow(
          {
            key: 'dsh-remote-account-row',
            id: 'dsh-remote-account',
            title: `已登录 ${config.account || '当前账号'}`,
            description: `${config.serverUrl} · ${formatExpiry(config.expiresAt, nowMs)}`,
          },
          ui.button({
            key: 'dsh-logout',
            text: logoutBusy ? '退出中…' : '退出登录',
            variant: 'neutral',
            icon: 'arrow-left',
            loading: logoutBusy,
            disabled: logoutBusy || session.phase === 'signing-in',
            onPress: v.Handler(async () => {
              await doLogout();
            }),
          }),
        ),
      );
    }

    const children = [
      ui.settingsList({ key: 'dsh-settings-status-list', title: '账号与连接' }, rows),
    ];
    // Rune keeps settings mounted behind a modal. A shared editor can only have
    // one field on screen or the background field takes the dialog's input.
    if (session.phase !== 'restoring' && !managerOpen) {
      if (connected) {
        children.push(
          ui.collapsible(
            {
              key: 'dsh-relogin-collapsible',
              w: 'full',
              title: '切换账号 / 重新登录',
              icon: 'lock',
              open: reloginOpen,
              onToggle: v.Handler((event) => {
                reloginOpen = event && typeof event.open === 'boolean' ? event.open : !reloginOpen;
                notify();
              }),
            },
            reloginOpen
              ? [
                ui.frame(
                  { key: 'dsh-relogin-card', w: 'full', fill: 'surface-1', border: 'border-weak', radius: 12, pad: 16, gap: 12 },
                  [renderLoginForm(v, { compact: false, includeFeedback: false })],
                ),
              ]
              : [],
          ),
        );
      } else {
        children.push(renderLoginForm(v, { compact: false, framed: true }));
      }
    }
    children.push(
      ui.row({ key: 'dsh-security-note', w: 'full', gap: 6, align: 'center', px: 2 }, [
        ui.icon('shield', { size: 14, color: 'icon-weak' }),
        ui.text('MYOC 不保存密码。登录凭据仅保存在系统凭据管理器中。', {
          size: 12,
          color: 'text-weaker',
          wrap: true,
          grow: 1,
          minW: 0,
        }),
      ]),
    );

    return ui.col({ key: 'dsh-remote-settings-page', w: 'full', gap: 14, pad: 6 }, children);
  }

  function pairStatusMeta(ps) {
    if (ps.phase === 'tunnel-timeout') {
      return {
        icon: 'warning',
        iconColor: 'status-warning',
        title: '等待公网隧道地址超时',
        pill: ui.pill({ key: 'dsh-pair-state-pill', text: '防蹭已关闭', tone: 'warning', icon: 'shield' }),
        description: '请检查远程访问配置。如果隧道仍未连接，重试会重新启用远程访问并重启 MYOC 本机服务。',
      };
    }
    if (ps.phase === 'close-failed') {
      return {
        icon: 'warning',
        iconColor: 'status-warning',
        title: '防蹭窗口待关闭',
        pill: ui.pill({ key: 'dsh-pair-state-pill', text: '等待关闭防蹭', tone: 'warning', icon: 'shield' }),
        description: ps.error,
      };
    }
    if (ps.error) {
      return {
        icon: 'warning',
        iconColor: 'status-danger',
        title: ps.phase === 'error' ? '防蹭扫码启动失败' : '刷新二维码失败',
        pill: ui.pill({ key: 'dsh-pair-state-pill', text: '防蹭异常', tone: 'danger', icon: 'warning' }),
        description: ps.error,
      };
    }
    if (ps.phase === 'connected') {
      return {
        icon: 'circle-check',
        iconColor: 'status-success',
        title: '手机已连接',
        pill: ui.pill({ key: 'dsh-pair-state-pill', text: '手机已连接', tone: 'success', icon: 'check' }),
        description: ps.message || '手机已连接，防蹭窗口已自动关闭。',
      };
    }
    if (ps.gate === 'closed') {
      return {
        icon: 'circle-check',
        iconColor: 'status-success',
        title: '防蹭已自动关闭',
        pill: ui.pill({ key: 'dsh-pair-state-pill', text: '防蹭已自动关闭', tone: 'success', icon: 'check' }),
        description: ps.message || '防蹭窗口已由服务端自动关闭。',
      };
    }
    if (ps.gate === 'open') {
      return {
        icon: 'shield',
        iconColor: 'status-warning',
        title: '防蹭窗口已开启',
        pill: ui.pill({ key: 'dsh-pair-state-pill', text: '防蹭已开启', tone: 'warning', icon: 'shield' }),
        description: ps.message || '请使用 MYOC 手机端扫描二维码，连接成功后防蹭窗口会自动关闭。',
      };
    }
    if (ps.busy) {
      const closing = ps.phase === 'closing';
      return {
        icon: 'shield',
        iconColor: 'accent',
        title: closing ? '正在关闭防蹭扫码' : '正在开启防蹭扫码',
        pill: ui.pill({ key: 'dsh-pair-state-pill', text: closing ? '正在关闭…' : '正在开启…', tone: 'accent', icon: 'refresh' }),
      };
    }
    if (ps.phase === 'expired') {
      return {
        icon: 'shield',
        iconColor: 'icon-base',
        title: '配对码已过期',
        pill: ui.badge({ key: 'dsh-pair-state-pill', text: '防蹭已锁定', variant: 'neutral' }),
        description: '防蹭窗口已关闭。如需重新配对，请再次开启防蹭扫码。',
      };
    }
    return {
      icon: 'shield',
      iconColor: 'accent',
      title: '一键防蹭扫码',
      pill: ui.badge({ key: 'dsh-pair-state-pill', text: '防蹭已锁定', variant: 'neutral' }),
      description: '2 分钟内允许注册一次隧道。关闭注册后，已生成的二维码在倒计时结束前仍有效。若本机尚无公网隧道，MYOC 可能会开启远程访问。',
    };
  }

  function renderPairTab(v, ps) {
    const meta = pairStatusMeta(ps);
    const refreshing = ps.phase === 'refreshing';

    const closeGateButton = (text, variant) => ui.button({
      key: 'dsh-pair-emergency-close',
      text,
      variant,
      disabled: !ps.canClose,
      onPress: v.Handler(async () => {
        try {
          const result = await flow.stopPairing();
          if (result.closeError) Toast.Error('关闭防蹭失败', result.closeError);
          else Toast.Success('防蹭窗口已关闭');
        } catch (error) {
          Toast.Error('关闭防蹭失败', safeErrorMessage(error));
        }
      }),
    });

    if (ps.busy) {
      const loadingChildren = [
        ui.row({ key: 'dsh-pair-status-row', w: 'full', gap: 10, align: 'center' }, [
          ui.icon(meta.icon, { key: 'dsh-pair-status-icon', size: 18, color: meta.iconColor }),
          ui.text(meta.title, {
            key: 'dsh-pair-status-title',
            size: 14,
            weight: 'semibold',
            color: 'text-strong',
            grow: 1,
            minW: 0,
            truncate: true,
          }),
          meta.pill,
        ]),
        ui.row({ key: 'dsh-pair-loading', w: 'full', gap: 8, align: 'center' }, [
          ui.loader({ size: 16 }),
          ui.text(ps.message || '正在准备防蹭窗口与配对二维码…', {
            key: 'dsh-pair-loading-text',
            size: 12,
            color: 'text-weak',
            wrap: true,
            grow: 1,
            minW: 0,
          }),
        ]),
      ];
      if (ps.canClose) {
        loadingChildren.push(
          ui.row({ key: 'dsh-pair-loading-actions', w: 'full', gap: 8, align: 'center' }, [
            closeGateButton('取消并关闭防蹭', 'outline'),
          ]),
        );
      }
      return ui.col({ key: 'dsh-pair-tab', w: 'full', gap: 12 }, [
        ui.frame(
          {
            key: 'dsh-pair-loading-card',
            w: 'full',
            fill: 'surface-1',
            border: 'border-weak',
            radius: 12,
            pad: 14,
            gap: 10,
          },
          loadingChildren,
        ),
      ]);
    }

    if (ps.phase === 'ready' || refreshing) {
      let qr = null;
      try {
        qr = Qr.Encode(ps.qrPayload);
      } catch {
        qr = null;
      }
      const totalSeconds = Number.isFinite(ps.expiresIn) && ps.expiresIn > 0 ? ps.expiresIn : 300;
      const remaining = Number.isFinite(ps.remainingSeconds)
        ? Math.max(0, Math.min(ps.remainingSeconds, totalSeconds))
        : 0;
      const lowTime = ps.remainingSeconds <= 30;
      const qrChildren = [];

      qrChildren.push(
        ui.row({ key: 'dsh-pair-status-row', w: 'full', gap: 10, align: 'center' }, [
          ui.icon(meta.icon, { key: 'dsh-pair-status-icon', size: 18, color: meta.iconColor }),
          ui.text(meta.title, {
            key: 'dsh-pair-status-title',
            size: 14,
            weight: 'semibold',
            color: 'text-strong',
            grow: 1,
            minW: 0,
            truncate: true,
          }),
          meta.pill,
        ]),
      );
      if (ps.error) {
        const hintProps = {
          key: 'dsh-pair-status-description',
          size: 12,
          color: 'status-danger',
          role: 'alert',
          wrap: true,
        };
        qrChildren.push(ui.text(ps.error, hintProps));
      }

      if (qr && remaining > 0) {
        qrChildren.push(
          ui.box(
            {
              key: 'dsh-qr-white',
              w: 240,
              h: 240,
              radius: 10,
              fill: ui.hex('#ffffff'),
              center: true,
              role: 'img',
              label: 'MYOC 配对二维码',
            },
            [ui.icon(qr.icon, { key: 'dsh-qr-icon', size: 240, color: ui.hex('#000000') })],
          ),
        );
      } else {
        qrChildren.push(
          ui.text(remaining > 0 ? '二维码生成失败，请刷新重试。' : '原配对码已过期，请刷新。', {
            key: 'dsh-qr-error',
            size: 13,
            color: 'status-danger',
            wrap: true,
            textAlign: 'center',
          }),
        );
      }

      qrChildren.push(
        ui.col({ key: 'dsh-pair-countdown-block', w: 'full', gap: 4 }, [
          ui.progressBar({
            key: 'dsh-pair-progress',
            w: 'full',
            value: remaining,
            max: totalSeconds,
            tone: lowTime ? 'danger' : 'accent',
            height: 4,
            label: '二维码有效期进度',
          }),
          ui.row({ key: 'dsh-pair-countdown-row', w: 'full', align: 'center', justify: 'between', gap: 8 }, [
            ui.text(`二维码有效期：${formatCountdown(ps.remainingSeconds)}`, {
              key: 'dsh-pair-countdown',
              size: 12,
              weight: 'medium',
              tabular: true,
              color: lowTime ? 'status-danger' : 'text-base',
            }),
            ui.text(lowTime ? (remaining > 0 ? '即将过期' : '已过期') : ps.gate === 'open' ? '扫码后自动关闭防蹭' : '防蹭已关闭', {
              key: 'dsh-pair-countdown-hint',
              size: 12,
              color: lowTime ? 'status-danger' : 'text-weaker',
              truncate: true,
            }),
          ]),
        ]),
      );

      if (ps.connectUrl && remaining > 0) {
        qrChildren.push(
          ui.frame(
            {
              key: 'dsh-pair-connect-url-box',
              w: 'full',
              fill: 'surface-2',
              border: 'border-weak',
              radius: 8,
              px: 10,
              py: 6,
              help: ps.connectUrl,
            },
            [
              ui.row({ w: 'full', align: 'center', gap: 8, minW: 0 }, [
                ui.icon('link', { size: 14, color: 'icon-weak' }),
                ui.text(ps.connectUrl, {
                  key: 'dsh-pair-connect-url',
                  size: 12,
                  mono: true,
                  truncate: true,
                  color: 'text-weak',
                  grow: 1,
                  minW: 0,
                }),
              ]),
            ],
          ),
        );
      }

      const readyButtons = [
        ui.button({
          key: 'dsh-pair-copy-link',
          text: '复制配对链接',
          icon: 'copy',
          variant: 'neutral',
          disabled: !ps.connectUrl || remaining === 0 || refreshing,
          onPress: v.Handler(() => {
            copyPairLink(ps.connectUrl);
          }),
        }),
        ui.button({
          key: 'dsh-pair-refresh',
          text: refreshing ? '刷新中…' : '刷新',
          icon: 'refresh',
          variant: 'ghost',
          loading: refreshing,
          disabled: refreshing,
          onPress: v.Handler(() => flow.refreshCode()),
        }),
      ];
      if (ps.canClose) {
        readyButtons.push(closeGateButton('立即关闭防蹭', ps.error ? 'danger' : 'outline'));
      } else {
        readyButtons.push(
          ui.button({
            key: 'dsh-pair-start',
            text: '重新开启防蹭',
            icon: 'outline-pair',
            variant: 'primary',
            disabled: refreshing,
            onPress: v.Handler(() => flow.startPairing()),
          }),
          ui.button({
            key: 'dsh-pair-done',
            text: '返回',
            variant: 'ghost',
            onPress: v.Handler(async () => {
              await flow.stopPairing();
            }),
          }),
        );
      }
      qrChildren.push(
        ui.row({ key: 'dsh-pair-ready-actions', w: 'full', gap: 8, align: 'center', justify: 'center', wrap: true }, readyButtons),
      );

      return ui.col({ key: 'dsh-pair-tab', w: 'full', gap: 12 }, [
        ui.frame(
          {
            key: 'dsh-qr-card',
            w: 'full',
            fill: 'surface-1',
            border: 'border-weak',
            radius: 12,
            pad: 14,
            gap: 10,
            align: 'center',
          },
          qrChildren,
        ),
      ]);
    }

    const statusChildren = [
      ui.row({ key: 'dsh-pair-status-row', w: 'full', gap: 10, align: 'center' }, [
        ui.icon(meta.icon, { key: 'dsh-pair-status-icon', size: 18, color: meta.iconColor }),
        ui.text(meta.title, {
          key: 'dsh-pair-status-title',
          size: 14,
          weight: 'semibold',
          color: 'text-strong',
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        meta.pill,
      ]),
      ui.text(meta.description, {
        key: ps.error ? 'dsh-pair-error' : 'dsh-pair-status-description',
        size: 12,
        color: ps.error ? 'status-danger' : 'text-weak',
        role: ps.error ? 'alert' : undefined,
        wrap: true,
      }),
    ];

    const actionButtons = ps.canClose ? [closeGateButton('立即关闭防蹭', 'danger')] : [
      ui.button({
        key: 'dsh-pair-start',
        text: ps.phase === 'tunnel-timeout' ? '重启本机服务并重试' : '开启防蹭扫码',
        icon: 'outline-pair',
        variant: 'primary',
        onPress: v.Handler(() => flow.startPairing()),
      }),
    ];
    statusChildren.push(
      ui.row({ key: 'dsh-pair-actions', w: 'full', gap: 8, align: 'center', wrap: true }, actionButtons),
    );

    return ui.col({ key: 'dsh-pair-tab', w: 'full', gap: 16 }, [
      ui.frame(
        {
          key: 'dsh-pair-status-card',
          w: 'full',
          fill: 'surface-1',
          border: 'border-weak',
          radius: 12,
          pad: 14,
          gap: 10,
        },
        statusChildren,
      ),
    ]);
  }

  function renderTunnelSection(v) {
    const status = management.status;
    if (!status) {
      return ui.frame(
        {
          key: 'dsh-open-tunnel-empty',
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
          key: 'dsh-open-tunnel-disabled',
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
      ui.row({ key: 'dsh-open-tunnel-summary', w: 'full', gap: 8, align: 'center' }, [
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
            key: 'dsh-open-tunnel-empty-list',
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
            ui.text('暂无 OpenTunnel 隧道。', { size: 13, color: 'text-weak' }),
          ],
        ),
      );
      return ui.col({ key: 'dsh-open-tunnel-section', w: 'full', gap: 8 }, items);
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
            key: `dsh-tunnel-${id}`,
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
                  key: `dsh-tunnel-toggle-${id}`,
                  checked: !disabled,
                  disabled: busy,
                  label: `启用隧道 ${displayName || id || ''}`.trim(),
                  onChange: v.Handler(async (event) => {
                    const nextEnabled = event && typeof event.checked === 'boolean' ? event.checked : !disabled;
                    await toggleTunnel(tunnel, nextEnabled);
                  }),
                }),
                ui.iconButton({
                  key: `dsh-tunnel-rename-${id}`,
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
                  key: `dsh-tunnel-delete-${id}`,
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
    return ui.col({ key: 'dsh-open-tunnel-section', w: 'full', gap: 8 }, items);
  }

  function renderDeviceSection(v) {
    const devices = Array.isArray(management.devices) ? management.devices : [];
    const items = [
      ui.row({ key: 'dsh-devices-summary', w: 'full', gap: 8, align: 'center' }, [
        ui.icon('monitor', { size: 15, color: 'icon-weak' }),
        ui.text('DSH 设备', { size: 13, weight: 'semibold', color: 'text-strong' }),
        ui.badge({ text: String(devices.length), variant: 'neutral' }),
      ]),
    ];
    if (devices.length === 0) {
      items.push(
        ui.frame(
          {
            key: 'dsh-devices-empty',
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
            ui.text('暂无 DSH 设备。', { size: 13, color: 'text-weak' }),
          ],
        ),
      );
      return ui.col({ key: 'dsh-devices-section', w: 'full', gap: 8 }, items);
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
            key: `dsh-device-${id}`,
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
                  key: `dsh-device-rename-${id}`,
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
                  key: `dsh-device-delete-${id}`,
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
    return ui.col({ key: 'dsh-devices-section', w: 'full', gap: 8 }, items);
  }

  function renderManagementTab(v) {
    const items = [];
    const loading = management.phase === 'loading' || management.phase === 'refreshing';
    items.push(
      ui.row({ key: 'dsh-management-toolbar', w: 'full', align: 'center', justify: 'between', gap: 8 }, [
        ui.text('设备与隧道', {
          key: 'dsh-management-summary',
          size: 13,
          weight: 'medium',
          color: 'text-weak',
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        ui.button({
          key: 'dsh-management-refresh',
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
          key: 'dsh-management-error',
          size: 12,
          color: 'status-danger',
          role: 'alert',
          wrap: true,
        }),
      );
    }
    if (management.phase === 'loading') {
      items.push(
        ui.row({ key: 'dsh-management-loading', w: 'full', gap: 8, align: 'center' }, [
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
            key: 'dsh-management-hint',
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
    return ui.col({ key: 'dsh-management-tab', w: 'full', gap: 16 }, items);
  }

  function renderDialog(v) {
    const ps = flow.getState();
    const loggedIn = !!session.token;
    const header = ui.dialogHeader({
      key: 'dsh-dialog-header',
      title: 'DSH Remote 管理',
      description: loggedIn ? `已连接：${config.serverUrl}` : '连接自建 DSH Remote 服务端，管理设备与防蹭扫码',
      badge: loggedIn ? (config.account || '已登录') : '未登录',
      wrapTitle: false,
    });
    const rootChildren = [header];

    if (session.phase === 'restoring') {
      rootChildren.push(
        ui.col(
          { key: 'dsh-dialog-scroll', w: 'full', grow: 1, minH: 0, scrollY: true, px: 16, py: 16, gap: 16 },
          [
            ui.row({ key: 'dsh-dialog-loading', gap: 8, align: 'center' }, [
              ui.loader({ size: 18 }),
              ui.text('正在读取登录状态…', { size: 13, color: 'text-weak' }),
            ]),
          ],
        ),
      );
      return ui.col({ key: 'dsh-remote-dialog-body', w: 'full', h: 'full', gap: 0 }, rootChildren);
    }

    if (!loggedIn) {
      const body = [];
      if (session.authError) {
        body.push(
          ui.frame(
            { key: 'dsh-dialog-auth-error', w: 'full', fill: 'status-danger-bg', radius: 10, px: 12, py: 10 },
            [
              ui.text(session.authError, {
                size: 12,
                color: 'status-danger',
                role: 'alert',
                wrap: true,
              }),
            ],
          ),
        );
      }
      body.push(
        ui.frame(
          {
            key: 'dsh-dialog-login-card',
            w: 'full',
            fill: 'surface-1',
            border: 'border-weak',
            radius: 12,
            pad: 16,
            gap: 12,
          },
          [renderLoginForm(v, { compact: true })],
        ),
      );
      rootChildren.push(
        ui.col(
          { key: 'dsh-dialog-scroll', w: 'full', grow: 1, minH: 0, scrollY: true, px: 16, py: 16, gap: 16 },
          body,
        ),
      );
      return ui.col({ key: 'dsh-remote-dialog-body', w: 'full', h: 'full', gap: 0 }, rootChildren);
    }

    const devices = Array.isArray(management.devices) ? management.devices : [];
    const tunnels = management.status && Array.isArray(management.status.tunnels)
      ? management.status.tunnels
      : [];
    const totalManageable = devices.length + tunnels.length;
    const tabs = ui.tabs({
      key: 'dsh-dialog-tabs',
      items: [
        { id: 'pair', label: '一键防蹭扫码', icon: 'outline-pair' },
        {
          id: 'management',
          label: '设备与隧道',
          icon: 'monitor',
          badge: management.devices ? String(totalManageable) : undefined,
        },
      ],
      value: activeTab,
      variant: 'pill',
      onChange: v.Handler(async (event) => {
        const next = event && typeof event.value === 'string' ? event.value : '';
        if (next !== 'pair' && next !== 'management') return;
        activeTab = next;
        notify();
        if (next === 'management' && (management.phase === 'idle' || management.phase === 'failed')) {
          await loadManagement();
        }
      }),
    });
    const settingsButton = ui.iconButton({
      key: 'dsh-open-settings',
      icon: 'settings-gear',
      label: '账号设置',
      help: '账号与服务端设置',
      variant: 'ghost',
      size: 'small',
      onPress: v.Handler(openSettings),
    });
    rootChildren.push(
      ui.row(
        { key: 'dsh-dialog-toolbar', w: 'full', px: 16, pb: 12, align: 'center', justify: 'between', gap: 8 },
        [tabs, settingsButton],
      ),
    );
    rootChildren.push(ui.divider({ key: 'dsh-dialog-divider' }));

    const body = [];
    if (session.authError) {
      body.push(
        ui.text(session.authError, {
          key: 'dsh-dialog-auth-error',
          size: 12,
          color: 'status-danger',
          role: 'alert',
          wrap: true,
        }),
      );
    }
    body.push(activeTab === 'management' ? renderManagementTab(v) : renderPairTab(v, ps));
    rootChildren.push(
      ui.col(
        { key: 'dsh-dialog-scroll', w: 'full', grow: 1, minH: 0, scrollY: true, px: 16, py: 16, gap: 16 },
        body,
      ),
    );

    return ui.col({ key: 'dsh-remote-dialog-body', w: 'full', h: 'full', gap: 0 }, rootChildren);
  }

  function openMainDialog() {
    Dialog.Open(DIALOG_ID);
  }

  async function dismissManager() {
    passwordEditor.SetText('');
    const stopped = await flow.stopPairing();
    if (stopped.closeError) Toast.Error('关闭防蹭失败', stopped.closeError);
  }

  function openSettings() {
    // Dialog.Close() bypasses onDismiss. Invalidate pending work before navigating.
    void dismissManager();
    Dialog.Close();
    Layout.OpenSettings(SETTINGS_PAGE_ID);
  }

  const titlebarContribution = ctx.AddTitlebarItem({
    id: TITLEBAR_ID,
    alwaysInTitlebar: true,
    show: () => {
      const ps = flow.getState();
      return {
        label: 'DSH',
        title: 'DSH Remote 管理',
        icon: 'dsh-remote-manager',
        busy: ps.busy,
      };
    },
    run: openMainDialog,
  });
  if (titlebarContribution) contributions.push(titlebarContribution);

  const commandContribution = ctx.AddCommand({
    id: 'open',
    title: '打开 DSH Remote 管理',
    description: '打开 DSH Remote 防蹭扫码与设备/隧道管理弹窗',
    group: 'DSH Remote',
    slash: { name: 'dsh-remote' },
    run: openMainDialog,
  });
  if (commandContribution) contributions.push(commandContribution);

  const settingsContribution = ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID,
    title: 'DSH Remote 管理',
    description: '配置自建 DSH Remote 服务端地址与 30 天账号登录',
    icon: 'dsh-remote-manager',
    entries: [
      {
        id: 'dsh-remote-settings',
        title: 'DSH Remote 账号',
        description: '配置服务器地址与 30 天账号登录',
        keywords: 'dsh remote opentunnel tunnel pair 防蹭',
      },
    ],
    render: (v) => {
      const managerOpen = Dialog.IsOpen(DIALOG_ID);
      return v.Memo('dsh-remote-settings-page', `${version()}|${managerOpen}`, () => renderSettings(v, managerOpen));
    },
  });
  if (settingsContribution) contributions.push(settingsContribution);

  const dialogContribution = ctx.AddDialog({
    id: DIALOG_ID,
    title: 'DSH Remote 管理',
    size: 'large',
    render: (v) => v.Memo('dsh-remote-dialog', version(), () => renderDialog(v)),
    onDismiss: dismissManager,
  });
  if (dialogContribution) contributions.push(dialogContribution);

  ctx.Disposing.Connect(() => {
    resetManagementState();
    void flow.stopPairing();
  });

  configStore.Changed.Connect(async () => {
    const version = configStore.Version();
    if (version === configVersion) return;
    // Finish closing under the old account before changing the server or key.
    session = stepSession(session, { type: 'reload' });
    resetManagementState();
    await dismissManager();
    if (version !== configStore.Version()) return;
    flow.forget();
    session = stepSession(session, { type: 'restore' });
    config = normalizeStoredConfig(configStore.Get());
    configVersion = version;
    serverUrlEditor.SetText(config.serverUrl);
    accountEditor.SetText(config.account);
    settingsError = null;
    settingsFeedback = null;
    reloginOpen = false;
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
        }
      } catch {
        if (!currentSession(request)) return;
        session = stepSession(session, { type: 'signed-out', error: '读取登录状态失败，请重新登录' });
      }
      notify();
    });
  }
  restoreSession();
});
