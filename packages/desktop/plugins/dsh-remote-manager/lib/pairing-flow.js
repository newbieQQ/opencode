'use strict';

function extractHttpsOrigin(urls) {
  for (const url of urls) {
    if (typeof url !== 'string') continue;
    const match = /^https:\/\/([^/?#]+)/i.exec(url);
    if (match && !match[1].includes('@')) return `https://${match[1]}`;
  }
  return null;
}

const progress = {
  starting: '正在检查防蹭状态…',
  opening: '正在开启防蹭窗口…',
  locating: '正在读取本机隧道地址…',
  'reading-remote': '正在检查 MYOC 远程访问状态…',
  'ensuring-remote': '正在开启 MYOC 远程访问…',
  'waiting-tunnel': '正在等待公网隧道地址…',
  'fetching-code': '正在生成配对码…',
  closing: '正在关闭防蹭窗口…',
};

// The registration window and the pairing code have different lifetimes. A tunnel may
// consume the one registration before the phone scans the still-valid MYOC code.
function ownsGate(state) {
  if (state.phase === 'ready' || state.phase === 'refreshing') return state.gate === 'open';
  return state.phase === 'close-failed' || (state.phase in progress && state.phase !== 'starting' && state.phase !== 'locating');
}

function close(state, destination) {
  if (!ownsGate(state)) return [destination];
  return [{ phase: 'closing', destination }, 'close'];
}

// Each transition returns the next state and the work to run on entry. Completions
// belong to that specific state, so a cancelled attempt can never publish a code.
function step(state, event) {
  switch (event.type) {
    case 'start':
      if (ownsGate(state) || state.phase in progress || state.phase === 'refreshing') return;
      return [{ phase: 'starting', restart: state.phase === 'tunnel-timeout' }, 'check'];
    case 'checked':
      if (!event.status || typeof event.status.enabled !== 'boolean') {
        return [{ phase: 'error', error: '无法读取服务器的 OpenTunnel 状态，请检查服务器版本。' }];
      }
      if (event.status.enabled === false) {
        return [{ phase: 'error', error: '此服务器未启用 OpenTunnel，请先在 DSH Remote 服务器上启用该功能。' }];
      }
      return [{ phase: 'locating', baseline: event.status.activeBridges || 0, restart: state.restart }, 'locate'];
    case 'located':
      if (state.phase === 'locating') {
        return [{ ...state, phase: 'opening', url: event.url }, 'open'];
      }
      if (event.url) {
        return [{ phase: 'fetching-code', baseline: state.baseline, url: event.url }, 'code'];
      }
      if (state.attempt >= 180) return close(state, { phase: 'tunnel-timeout' });
      return [{ ...state, attempt: state.attempt + 1 }, 'poll'];
    case 'opened':
      if (state.url) return [{ phase: 'fetching-code', baseline: state.baseline, url: state.url }, 'code'];
      if (state.restart) return [{ phase: 'ensuring-remote', baseline: state.baseline }, 'enable'];
      return [{ phase: 'reading-remote', baseline: state.baseline }, 'read-remote'];
    case 'remote-read':
      if (!event.enabled) return [{ phase: 'ensuring-remote', baseline: state.baseline }, 'enable'];
      return [{ phase: 'waiting-tunnel', baseline: state.baseline, attempt: 0 }, 'locate'];
    case 'enabled':
      return [{ phase: 'waiting-tunnel', baseline: state.baseline, attempt: 0 }, 'locate'];
    case 'code':
      return [{ phase: 'ready', baseline: state.baseline, gate: state.gate || 'open', ...event.code }, 'watch'];
    case 'refresh':
      if (state.phase !== 'ready') return;
      return [{ ...state, phase: 'refreshing', error: null }, 'code'];
    case 'status':
      if (event.status.registration && event.status.registration.open === false) {
        return [{ ...state, gate: 'closed' }, 'watch'];
      }
      if (event.status.activeBridges > state.baseline) {
        return close(state, { phase: 'connected' });
      }
      return;
    case 'expired':
      if (state.gate === 'open' && !state.error) return [{ ...state, phase: 'refreshing' }, 'code'];
      if (state.gate === 'closed') return [{ phase: 'expired' }];
      return;
    case 'stop':
      return close(state, { phase: 'idle' });
    case 'forget':
      return [{ phase: 'idle' }];
    case 'closed':
      return [state.destination];
    case 'failed':
      if (state.phase === 'closing') {
        const reason = state.destination.error || (state.destination.phase === 'connected' ? '手机已连接。' : '');
        return [{ phase: 'close-failed', error: `${reason}关闭防蹭窗口失败，请重试或在服务器上确认状态。` }];
      }
      if (state.phase === 'refreshing') return [{ ...state, phase: 'ready', error: event.error }, 'watch'];
      return close(state, { phase: 'error', error: event.error });
  }
}

function createPairingFlow(options) {
  const api = options.api;
  let state = { phase: 'idle' };
  let timer = null;
  let monitor = null;
  let registration = Promise.resolve();

  function remaining(current) {
    return Math.max(0, Math.ceil((current.expiresAt - options.now()) / 1000));
  }

  function getState() {
    return {
      ...state,
      busy: state.phase in progress,
      message: progress[state.phase],
      canClose: ownsGate(state) && state.phase !== 'closing',
      remainingSeconds: state.expiresAt ? remaining(state) : 0,
    };
  }

  async function dispatch(event) {
    const transition = step(state, event);
    if (!transition) return;
    if (timer != null) task.cancel(timer);
    if (monitor != null) task.cancel(monitor);
    timer = null;
    monitor = null;
    const [next, effect] = transition;
    state = next;
    options.onChange();
    if (!effect) return;
    if (effect === 'watch') {
      countdown(next);
      if (next.gate === 'open') pollStatus(next);
      return;
    }
    try {
      const result = await run(next, effect);
      if (state === next) return dispatch(result);
    } catch (error) {
      if (state === next) return dispatch({ type: 'failed', error: options.errorMessage(error) });
    }
  }

  async function run(current, effect) {
    switch (effect) {
      case 'check':
        return { type: 'checked', status: await api.getOpenTunnelStatus() };
      case 'open':
        registration = api.setRegistration({ open: true, durationMinutes: 2, maxRegistrations: 1 });
        await registration;
        return { type: 'opened' };
      case 'close':
        // A cancellation during the bounded open request must close *after* it settles.
        // No new run can open a window while this close is in flight.
        registration = registration.catch(() => {}).then(() => {
          if (state === current) return api.setRegistration({ open: false });
        });
        await registration;
        return { type: 'closed' };
      case 'read-remote':
        // A stop invalidates this read before it can trigger a service change.
        return { type: 'remote-read', enabled: await options.readRemote() };
      case 'enable':
        await options.enableRemote();
        return { type: 'enabled' };
      case 'locate':
      case 'poll': {
        if (effect === 'poll') await task.wait(1);
        if (state !== current) return;
        const info = await options.getLocalInfo();
        if (!info && current.phase === 'locating') throw new Error('无法读取本机 MYOC 服务信息，请确认本机服务正在运行');
        return { type: 'located', url: info && extractHttpsOrigin(info.urls) };
      }
      case 'code':
        return { type: 'code', code: await fetchCode(current) };
    }
  }

  async function fetchCode(current) {
    // A restart can replace the server or its public URL between /info and /pair.
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await task.wait(1);
      if (state !== current) return;
      const before = await options.getLocalInfo();
      if (state !== current) return;
      if (!before) throw new Error('无法读取本机 MYOC 服务信息，请确认本机服务正在运行');
      if (extractHttpsOrigin(before.urls) !== current.url) continue;
      const pairing = await options.getPairCode();
      if (state !== current) return;
      if (!pairing || typeof pairing.code !== 'string' || !pairing.code) throw new Error('无法获取配对码，请稍后重试');
      const after = await options.getLocalInfo();
      if (!after || before.pid !== after.pid || extractHttpsOrigin(after.urls) !== current.url) continue;
      const seconds = pairing.expires_in ?? pairing.expiresIn ?? pairing.expires;
      const expiresIn = Number.isFinite(seconds) && seconds > 0 ? seconds : 300;
      return {
        url: current.url,
        expiresIn,
        expiresAt: options.now() + expiresIn * 1000,
        connectUrl: `${current.url}/auth/connect/${pairing.code}`,
        qrPayload: JSON.stringify({ code: pairing.code, urls: [current.url] }),
      };
    }
    throw new Error('本机服务或隧道地址在取码期间发生变化，请重试');
  }

  function countdown(current) {
    if (remaining(current) <= 0) {
      void dispatch({ type: 'expired' });
      return;
    }
    timer = task.delay(1, () => {
      if (current !== state) return;
      timer = null;
      options.onChange();
      countdown(current);
    });
  }

  function pollStatus(current) {
    monitor = task.delay(2, async () => {
      if (current !== state) return;
      monitor = null;
      const status = await api.getOpenTunnelStatus().catch(() => null);
      if (current !== state) return;
      if (status) await dispatch({ type: 'status', status });
      if (current === state) pollStatus(current);
    });
  }

  async function stopPairing() {
    if (state.phase === 'closing') await registration.catch(() => {});
    else await dispatch({ type: 'stop' });
    return { closeError: state.phase === 'close-failed' ? state.error : null };
  }

  return {
    getState,
    startPairing: () => dispatch({ type: 'start' }),
    refreshCode: () => dispatch({ type: 'refresh' }),
    forget: () => dispatch({ type: 'forget' }),
    stopPairing,
  };
}

module.exports = { createPairingFlow };
