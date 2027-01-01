'use strict';

const OPEN_TUNNEL_PATH = '/api/v1/host/manage/opentunnel';
const DEVICES_PATH = '/api/v1/host/manage/devices';

class ApiClientError extends Error {
  constructor(message, options = {}) {
    const text = typeof message === 'string' && message.trim() ? message.trim() : '请求失败';
    super(text);
    this.name = 'ApiClientError';
    const status = Number.isInteger(options.status) ? options.status : 0;
    this.status = status;
    this.code = typeof options.code === 'string' && options.code ? options.code : 'UNKNOWN_ERROR';
    this.unauthorized = options.unauthorized === true || status === 401;
  }
}

function sanitizeMessage(text, secrets) {
  let value = typeof text === 'string' ? text : '';
  if (!value) return '';
  value = value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 240);
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    if (value.includes(secret)) value = value.split(secret).join('[redacted]');
  }
  return value;
}

function normalizeServerOrigin(input) {
  if (typeof input !== 'string') {
    throw new ApiClientError('服务器地址无效：仅支持 http:// 或 https:// 的服务器根地址', {
      status: 0,
      code: 'INVALID_SERVER_URL',
    });
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new ApiClientError('请输入服务器地址', { status: 0, code: 'INVALID_SERVER_URL' });
  }
  if (/\s/.test(trimmed)) {
    throw new ApiClientError('服务器地址不能包含空白字符', { status: 0, code: 'INVALID_SERVER_URL' });
  }
  const match = /^(https?):\/\/([^/?#]+)(\/?)$/i.exec(trimmed);
  if (!match) {
    throw new ApiClientError('服务器地址仅支持 http:// 或 https:// 的根地址，不能包含路径、查询参数或片段', {
      status: 0,
      code: 'INVALID_SERVER_URL',
    });
  }
  const scheme = match[1].toLowerCase();
  const authority = match[2];
  if (authority.includes('@')) {
    throw new ApiClientError('服务器地址不能包含用户名或密码', { status: 0, code: 'INVALID_SERVER_URL' });
  }
  let host = '';
  let portText = null;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close <= 1) {
      throw new ApiClientError('服务器地址的 IPv6 主机格式无效', { status: 0, code: 'INVALID_SERVER_URL' });
    }
    host = authority.slice(0, close + 1);
    const rest = authority.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(':')) {
        throw new ApiClientError('服务器地址格式无效', { status: 0, code: 'INVALID_SERVER_URL' });
      }
      portText = rest.slice(1);
    }
    if (!/^\[[0-9A-Fa-f:.]+\]$/.test(host)) {
      throw new ApiClientError('服务器地址的 IPv6 主机格式无效', { status: 0, code: 'INVALID_SERVER_URL' });
    }
  } else {
    const parts = authority.split(':');
    if (parts.length > 2) {
      throw new ApiClientError('服务器地址格式无效', { status: 0, code: 'INVALID_SERVER_URL' });
    }
    host = parts[0];
    portText = parts.length === 2 ? parts[1] : null;
    if (!host || !/^[A-Za-z0-9.-]+$/.test(host) || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
      throw new ApiClientError('服务器地址的主机名无效', { status: 0, code: 'INVALID_SERVER_URL' });
    }
  }
  let port = null;
  if (portText !== null) {
    if (!/^\d{1,5}$/.test(portText)) {
      throw new ApiClientError('服务器地址的端口无效', { status: 0, code: 'INVALID_SERVER_URL' });
    }
    port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ApiClientError('服务器地址的端口无效', { status: 0, code: 'INVALID_SERVER_URL' });
    }
  }
  const normalizedHost = host.toLowerCase();
  return `${scheme}://${normalizedHost}${port === null ? '' : `:${port}`}`;
}

// the server's management endpoint and the public OpenTunnel API can be on different hosts.
function relayOrigin(status) {
  if (!status || status.enabled !== true) throw new Error('服务器未启用 OpenTunnel。');
  const api = normalizeServerOrigin(status.publicUrl).replace(/:443$/, '');
  if (!api.startsWith('https://') || api === 'https://opentunnel.xyz') {
    throw new Error('请在自建服务器上配置 OpenTunnel 的 HTTPS 公网地址。');
  }
  return api;
}

function validateId(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiClientError(`${label}无效`, { status: 0, code: 'INVALID_INPUT' });
  }
  return encodeURIComponent(value.trim());
}

function validateName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) {
    throw new ApiClientError('名称不能为空', { status: 0, code: 'INVALID_INPUT' });
  }
  return name;
}

function createApiClient(fetchAsync) {
  if (typeof fetchAsync !== 'function') {
    throw new TypeError('fetchAsync must be a function');
  }

  async function request(options) {
    const origin = normalizeServerOrigin(options.serverUrl);
    const method = options.method || 'GET';
    const req = {
      url: `${origin}${options.path}`,
      method,
      headers: {},
      timeout: options.timeout || 25,
    };
    if (typeof options.token === 'string' && options.token.length > 0) {
      req.headers.Authorization = `Bearer ${options.token}`;
    }
    if (options.body !== undefined) {
      req.json = options.body;
    }
    const secrets = [options.token, ...(Array.isArray(options.secrets) ? options.secrets : [])];

    let response;
    try {
      response = await fetchAsync(req);
    } catch {
      throw new ApiClientError('无法连接服务器，请检查服务器地址与网络', {
        status: 0,
        code: 'NETWORK_ERROR',
      });
    }

    let payload;
    if (response && Object.prototype.hasOwnProperty.call(response, 'json') && response.json !== undefined) {
      payload = response.json;
    } else if (response && typeof response.text === 'string' && response.text.length > 0) {
      try {
        payload = JSON.parse(response.text);
      } catch {
        payload = undefined;
      }
    }

    const status = response && Number.isInteger(response.status) ? response.status : 0;
    const ok = !!(response && response.ok === true && status >= 200 && status < 300);
    if (!ok) {
      const errorObject = payload && payload.error && typeof payload.error === 'object' ? payload.error : {};
      const code = typeof errorObject.code === 'string' && errorObject.code
        ? errorObject.code
        : status === 401
          ? 'UNAUTHORIZED'
          : response && typeof response.error === 'string' && response.error
            ? 'REQUEST_FAILED'
            : `HTTP_${status}`;
      let message = typeof errorObject.message === 'string' && errorObject.message
        ? errorObject.message
        : response && typeof response.error === 'string' && response.error
          ? response.error
          : status === 401
            ? '未登录或登录已过期，请重新登录'
            : '请求失败';
      message = sanitizeMessage(message, secrets) || '请求失败';
      throw new ApiClientError(message, {
        status,
        code,
        unauthorized: status === 401,
      });
    }
    return payload;
  }

  function requireToken(token) {
    if (typeof token !== 'string' || !token) {
      throw new ApiClientError('请先登录 MYOC Remote 服务端', {
        status: 401,
        code: 'UNAUTHORIZED',
        unauthorized: true,
      });
    }
    return token;
  }

  const client = {
    async login(serverUrl, credentials = {}) {
      const account = typeof credentials.account === 'string' ? credentials.account.trim() : '';
      const password = typeof credentials.password === 'string' ? credentials.password : '';
      if (!account) {
        throw new ApiClientError('请输入账号', { status: 0, code: 'INVALID_INPUT' });
      }
      if (!password) {
        throw new ApiClientError('请输入密码', { status: 0, code: 'INVALID_INPUT' });
      }
      const rememberDevice = credentials.rememberDevice !== false;
      const payload = await request({
        serverUrl,
        method: 'POST',
        path: '/api/v1/auth/login',
        body: { email: account, password, rememberDevice },
        secrets: [password],
      });
      if (!payload || typeof payload !== 'object' || typeof payload.token !== 'string' || !payload.token) {
        throw new ApiClientError('登录响应无效，请稍后重试', {
          status: 0,
          code: 'INVALID_RESPONSE',
        });
      }
      return payload;
    },

    async logout(serverUrl, token) {
      const authToken = requireToken(token);
      return request({
        serverUrl,
        method: 'POST',
        path: '/api/v1/auth/logout',
        token: authToken,
      });
    },

    async getDevices(serverUrl, token) {
      const authToken = requireToken(token);
      return request({
        serverUrl,
        method: 'GET',
        path: DEVICES_PATH,
        token: authToken,
      });
    },

    async renameDevice(serverUrl, token, deviceId, name) {
      const authToken = requireToken(token);
      const id = validateId(deviceId, '设备 ID');
      const nextName = validateName(name);
      return request({
        serverUrl,
        method: 'PATCH',
        path: `${DEVICES_PATH}/${id}`,
        token: authToken,
        body: { name: nextName },
      });
    },

    async deleteDevice(serverUrl, token, deviceId) {
      const authToken = requireToken(token);
      const id = validateId(deviceId, '设备 ID');
      return request({
        serverUrl,
        method: 'DELETE',
        path: `${DEVICES_PATH}/${id}`,
        token: authToken,
      });
    },

    async getOpenTunnelStatus(serverUrl, token) {
      const authToken = requireToken(token);
      return request({
        serverUrl,
        method: 'GET',
        path: OPEN_TUNNEL_PATH,
        token: authToken,
      });
    },

    async setRegistration(serverUrl, token, options = {}) {
      const authToken = requireToken(token);
      if (!options || typeof options.open !== 'boolean') {
        throw new ApiClientError('registration open 必须是 boolean', {
          status: 0,
          code: 'INVALID_INPUT',
        });
      }
      const body = { open: options.open };
      if (options.open) {
        if (options.durationMinutes !== undefined) body.durationMinutes = options.durationMinutes;
        if (options.maxRegistrations !== undefined) body.maxRegistrations = options.maxRegistrations;
      }
      return request({
        serverUrl,
        method: 'POST',
        path: `${OPEN_TUNNEL_PATH}/registration`,
        token: authToken,
        body,
      });
    },

    async setTunnelDisabled(serverUrl, token, tunnelId, disabled) {
      const authToken = requireToken(token);
      const id = validateId(tunnelId, '隧道 ID');
      const action = disabled === true ? 'disable' : 'enable';
      return request({
        serverUrl,
        method: 'POST',
        path: `${OPEN_TUNNEL_PATH}/tunnels/${id}/${action}`,
        token: authToken,
      });
    },

    async renameTunnel(serverUrl, token, tunnelId, name) {
      const authToken = requireToken(token);
      const id = validateId(tunnelId, '隧道 ID');
      const nextName = validateName(name);
      return request({
        serverUrl,
        method: 'POST',
        path: `${OPEN_TUNNEL_PATH}/tunnels/${id}/name`,
        token: authToken,
        body: { name: nextName },
      });
    },

    async deleteTunnel(serverUrl, token, tunnelId) {
      const authToken = requireToken(token);
      const id = validateId(tunnelId, '隧道 ID');
      return request({
        serverUrl,
        method: 'DELETE',
        path: `${OPEN_TUNNEL_PATH}/tunnels/${id}`,
        token: authToken,
      });
    },
  };

  return client;
}

module.exports = {
  ApiClientError,
  relayOrigin,
  normalizeServerOrigin,
  createApiClient,
};
