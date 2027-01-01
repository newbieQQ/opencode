'use strict';

const plugin = require('@opencode/plugin');
const { createApiClient, relayOrigin } = require('./lib/api');

// One registration window per server, shared across desktop windows. The account and
// its token stay here, including while closing a gate after a change of account.
function step(state, event) {
  if (event.type === 'begin' && state.phase === 'idle') {
    return [{ phase: 'checking', id: state.id + 1, version: event.version }, 'check'];
  }
  if (event.id !== state.id || state.phase === 'idle') return;
  const idle = { phase: 'idle', id: state.id };
  if (event.type === 'release') {
    if (state.phase === 'checking') return [idle, 'cancel'];
    // Wait for the opening POST before sending the closing POST.
    if (state.phase === 'opening') return [{ ...state, phase: 'cancelling' }];
    if (state.phase === 'open') return [{ ...state, phase: 'closing' }, 'close'];
    return;
  }
  if (state.phase === 'checking') {
    if (event.type === 'register') return [{ ...state, phase: 'opening', account: event.account }, 'open'];
    return [idle, 'answer'];
  }
  if (state.phase === 'opening' && event.type === 'opened') return [{ ...state, phase: 'open' }, 'answer'];
  if (state.phase === 'cancelling' || state.phase === 'opening') {
    return [{ ...state, phase: 'closing', error: event.error || 'cancelled' }, 'close'];
  }
  if (state.phase === 'closing') return [idle, 'closed'];
}

module.exports = plugin.defineApp((ctx) => {
  const Contracts = ctx.GetService('Contracts');
  const Secrets = ctx.GetService('Secrets');
  const System = ctx.GetService('System');
  const Toast = ctx.GetService('Toast');
  const Http = ctx.GetService('Http');
  const api = createApiClient((request) => Http.FetchAsync(request));
  const config = ctx.GetService('Store').Value('config', { serverUrl: '', account: '', expiresAt: 0 });
  let state = { phase: 'idle', id: 0 };
  let timer = null;
  let result = null;

  function publish() {
    Contracts.Provide('myoc-remote-manager.service', { request, release, result });
  }

  function request(input) {
    // The next check can arrive while we're closing the registration it just used.
    if (state.phase === 'closing' || state.phase === 'cancelling') return 'closing';
    if (state.phase !== 'idle') return null;
    dispatch({ type: 'begin', version: config.Version(), input });
    return state.id;
  }

  function release(id) {
    dispatch({ type: 'release', id });
  }

  async function check(current, input) {
    const saved = config.Get();
    if (!saved.serverUrl || !saved.expiresAt || saved.expiresAt <= System.Now()) throw new Error('请先登录自建服务器。');
    const token = await Secrets.GetAsync('session_token');
    if (current !== state || current.version !== config.Version()) return release(current.id);
    if (!token) throw new Error('请先登录自建服务器。');
    const status = await api.getOpenTunnelStatus(saved.serverUrl, token);
    if (current !== state || current.version !== config.Version()) return release(current.id);
    if (relayOrigin(status) !== input.api) throw new Error('当前登录的服务器与所选连接不一致。');
    if (input.hostname) {
      // Without an admin token the server only lists disabled IDs. The selected SDK
      // profile must then use <id>.<host>, also checked against the live URL by pairing.
      const [id, ...domain] = input.hostname.split('.');
      const tunnels = Array.isArray(status.tunnels) ? status.tunnels : [];
      const match = tunnels.find((t) => t.hostname === input.hostname || (!t.hostname && t.id === id));
      const known = match ? match.hostname === input.hostname && !match.disabled && !match.deleted
        : status.adminConfigured === false && id && domain.join('.') === status.host;
      if (!known) throw new Error('此服务器上没有匹配的可用隧道，请检查隧道设置。');
      return dispatch({ type: 'verified', id: current.id });
    }
    if (!input.register) throw new Error('尚未找到本机隧道，请重新开启远程访问。');
    if (status.registration?.open) throw new Error('服务器正在接受注册。请在当前注册窗口关闭后重试。');
    dispatch({ type: 'register', id: current.id, account: { origin: saved.serverUrl, token } });
  }

  function dispatch(event) {
    const previous = state;
    const next = step(state, event);
    if (!next) return;
    state = next[0];
    const current = state;
    const id = current.id;
    const action = next[1];
    if (!action) return;
    if (action === 'answer' || action === 'cancel' || action === 'closed') {
      const error = action === 'cancel' ? 'cancelled' : event.error || previous.error || null;
      result = { id, error, registration: current.phase === 'open' };
      if (current.phase === 'open') timer = task.delay(120, () => { timer = null; release(id); });
      publish();
      // A dismissed dialog has already released its subscriptions.
      if (action === 'closed' && event.error) Toast.Error('MYOC Remote', event.error);
      return;
    }
    if (action === 'close' && timer != null) {
      task.cancel(timer);
      timer = null;
    }
    task.spawn(async () => {
      try {
        if (action === 'check') return await check(current, event.input);
        const account = current.account;
        await api.setRegistration(account.origin, account.token, action === 'open'
          ? { open: true, durationMinutes: 2, maxRegistrations: 1 }
          : { open: false });
        if (action === 'open' && current.version !== config.Version()) release(id);
        dispatch({ id, type: action === 'open' ? 'opened' : 'closed' });
      } catch (error) {
        dispatch({ id, type: 'failed', error: action === 'close' ? '关闭限时注册失败，请检查服务器。' : error.message });
      }
    });
  }

  ctx.Disposing.Connect(() => release(state.id));
  publish();
});
