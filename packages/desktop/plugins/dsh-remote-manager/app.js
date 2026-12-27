'use strict';

const plugin = require('@opencode/plugin');

// Rune copies contract results synchronously across VMs. Return a call ID and publish
// its outcome once, sharing the same in-flight service change across desktop windows.
module.exports = plugin.defineApp((ctx) => {
  const Process = ctx.GetService('Process');
  const Contracts = ctx.GetService('Contracts');
  let state = { phase: 'idle', id: 0 };

  function publish(result) {
    Contracts.Provide('dsh-remote-manager.service', { request, result });
  }

  function request() {
    if (state.phase === 'idle') dispatch({ type: 'request' });
    return state.id;
  }

  function dispatch(event) {
    const effect = step(state, event);
    if (!effect) return;
    if (effect.type === 'publish') {
      publish({ id: state.id, error: effect.error });
      return;
    }
    task.spawn(async () => {
      const output = await Process.RunAsync({
        program: 'opencode', args: ['service', ...effect.args], timeout: effect.timeout,
      }).catch(() => null);
      dispatch({ type: 'finished', output });
    });
  }

  ctx.Disposing.Connect(() => dispatch({ type: 'dispose' }));
  publish(null);
});

function step(state, event) {
  if (event.type === 'dispose') {
    state.phase = 'disposed';
    return;
  }
  if (state.phase === 'disposed') return;
  if (event.type === 'request') {
    state.id += 1;
    state.phase = 'checking';
    return { type: 'run', args: ['get', 'remote'], timeout: 20 };
  }
  if (!event.output || !event.output.ok) {
    const error = {
      checking: '读取 MYOC 远程访问状态失败',
      enabling: '开启 MYOC 远程访问失败',
      starting: '启动 MYOC 后台服务失败',
    }[state.phase];
    state.phase = 'idle';
    return { type: 'publish', error };
  }
  if (state.phase === 'checking' && event.output.stdout.trim() !== 'true') {
    state.phase = 'enabling';
    return { type: 'run', args: ['set', 'remote', 'true'], timeout: 180 };
  }
  if (state.phase !== 'starting') {
    state.phase = 'starting';
    return { type: 'run', args: ['start'], timeout: 60 };
  }
  state.phase = 'idle';
  return { type: 'publish', error: null };
}
