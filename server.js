/**
 * ai-agent-web-chat — 后端转发服务
 *
 * 作用：
 *   1. 前端只请求本机 /api/*，由服务端带着 API Key 去请求中转站，浏览器里看不到对外请求的 key。
 *   2. 对话：POST /api/chat   -> 上游 /v1/chat/completions（SSE 流式，原样透传给前端）
 *   3. 生图：POST /api/image  -> 上游 /v1/images/generations（一次性 JSON）
 *   4. 模型：POST /api/models -> 上游 /v1/models（给前端下拉框用，可选）
 *   5. function calling 预留：见下方“本地工具注册表”，默认关闭。
 *
 * 启动：npm install && npm start   然后打开 http://localhost:3000
 */
'use strict';

const path = require('path');
const express = require('express');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 3000;

// 请求体上限放宽一点，方便生图时传 base64 / 长上下文
app.use(express.json({ limit: '20mb' }));

/* ============================== 通用工具 ============================== */

/**
 * 拼接上游地址。
 * 允许用户填以下任意一种：
 *   https://api.xxx.com
 *   https://api.xxx.com/
 *   https://api.xxx.com/v1
 *   api.xxx.com          （自动补 https://）
 * endpoint 形如 '/chat/completions'。
 */
function buildUrl(baseUrl, endpoint) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('BaseURL 不能为空');
  if (!/^https?:\/\//i.test(base)) base = 'https://' + base; // 没写协议就补 https
  if (!/\/v\d+$/i.test(base)) base += '/v1';                 // 没写版本号就补 /v1
  return base + endpoint;
}

/** 统一的上游鉴权头 */
function authHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${String(apiKey || '').trim()}`,
  };
}

/** 把上游的流读成完整文本，用于把错误信息回传前端 */
function readStream(stream) {
  return new Promise((resolve) => {
    let buf = '';
    stream.on('data', (chunk) => { buf += chunk.toString('utf8'); });
    stream.on('end', () => resolve(buf));
    stream.on('error', () => resolve(buf));
  });
}

/* ====================== function calling 预留（本地电脑操作） ======================
 * 思路：把“能操作本机”的能力注册成工具，把定义随对话一起发给模型；
 *       模型返回 tool_calls 时由服务端执行，再把结果作为 role=tool 的消息回灌。
 * 现在只搭骨架，默认关闭，不影响正常聊天。
 *
 * 后续扩展步骤：
 *   1. 把 ENABLE_LOCAL_TOOLS 改成 true；
 *   2. 往 LOCAL_TOOL_REGISTRY 里加工具（name / description / parameters / handler）；
 *   3. 在 /api/chat 里接上 tool_calls 循环（executeLocalTool 已经写好）。
 */
const ENABLE_LOCAL_TOOLS = false;

const LOCAL_TOOL_REGISTRY = [
  // 示例：读写本地文件（取消注释即可启用）
  // {
  //   name: 'read_file',
  //   description: '读取本机指定路径的文本文件内容',
  //   parameters: {
  //     type: 'object',
  //     properties: { path: { type: 'string', description: '文件的绝对路径' } },
  //     required: ['path'],
  //   },
  //   handler: async ({ path: p }) => require('fs').promises.readFile(p, 'utf8'),
  // },
  // {
  //   name: 'list_dir',
  //   description: '列出本机某个目录下的文件',
  //   parameters: {
  //     type: 'object',
  //     properties: { path: { type: 'string' } },
  //     required: ['path'],
  //   },
  //   handler: async ({ path: p }) => require('fs').promises.readdir(p),
  // },
];

/** 把注册表转成 OpenAI 的 tools 定义；前端没开启或全局开关关闭时返回空数组 */
function resolveToolDefinitions(requested) {
  if (!ENABLE_LOCAL_TOOLS || !requested) return [];
  return LOCAL_TOOL_REGISTRY.map(({ name, description, parameters }) => ({
    type: 'function',
    function: { name, description, parameters },
  }));
}

/** 执行一个模型点名的本地工具，返回值必须是字符串（回灌给模型） */
async function executeLocalTool(name, args) {
  const tool = LOCAL_TOOL_REGISTRY.find((t) => t.name === name);
  if (!tool) return JSON.stringify({ error: `未注册的工具：${name}` });
  try {
    const result = await tool.handler(args || {});
    return JSON.stringify({ result });
  } catch (err) {
    return JSON.stringify({ error: err.message });
  }
}

/* ============================== 路由 ============================== */

/** 首页：直接返回同目录的 index.html */
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

/**
 * 对话（流式）
 * 请求体：{ baseUrl, apiKey, model, messages, temperature?, top_p?, tools? }
 * 响应：text/event-stream，内容为上游 SSE 原样透传
 */
app.post('/api/chat', async (req, res) => {
  const { baseUrl, apiKey, model, messages, temperature, top_p, tools } = req.body || {};

  if (!baseUrl || !apiKey || !model) {
    return res.status(400).json({ error: 'baseUrl / apiKey / model 不能为空' });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages 不能为空' });
  }

  // 组装上游请求体
  const payload = { model, messages, stream: true };
  if (typeof temperature === 'number') payload.temperature = temperature;
  if (typeof top_p === 'number') payload.top_p = top_p;

  const toolDefs = resolveToolDefinitions(tools);
  if (toolDefs.length) payload.tools = toolDefs; // function calling 预留

  let upstream;
  try {
    upstream = await axios.post(buildUrl(baseUrl, '/chat/completions'), payload, {
      headers: authHeaders(apiKey),
      responseType: 'stream',
      timeout: 0,                 // 流式请求不设总超时，避免长回答被掐断
      validateStatus: () => true, // 自己处理非 2xx
    });
  } catch (err) {
    return res.status(502).json({ error: '无法连接中转服务：' + err.message });
  }

  // 上游报错：读完错误体，按原状态码返回 JSON，前端好展示
  if (upstream.status >= 400) {
    const text = await readStream(upstream.data);
    return res.status(upstream.status).json({
      error: `上游返回 ${upstream.status}：${text.slice(0, 2000) || '（无内容）'}`,
    });
  }

  // 正常的 SSE 透传
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // 关掉 nginx 缓冲
  });

  upstream.data.on('data', (chunk) => res.write(chunk));
  upstream.data.on('end', () => res.end());
  upstream.data.on('error', (err) => {
    res.write(`data: ${JSON.stringify({ error: '上游流中断：' + err.message })}\n\n`);
    res.end();
  });

  // 前端点“停止”或直接关页面时，同步断掉上游连接，省钱省 token
  req.on('close', () => upstream.data.destroy());
});

/**
 * 生图
 * 请求体：{ baseUrl, apiKey, model, prompt, size?, n? }
 * 响应：{ images: [{ url }, ...] }   b64 结果会被转成 data:image/png;base64,...
 */
app.post('/api/image', async (req, res) => {
  const { baseUrl, apiKey, model, prompt, size, n } = req.body || {};

  if (!baseUrl || !apiKey || !model) {
    return res.status(400).json({ error: 'baseUrl / apiKey / model 不能为空' });
  }
  if (!prompt || !String(prompt).trim()) {
    return res.status(400).json({ error: 'prompt 不能为空' });
  }

  const payload = { model, prompt: String(prompt), n: Number(n) > 0 ? Number(n) : 1 };
  if (size) payload.size = size;

  let upstream;
  try {
    upstream = await axios.post(buildUrl(baseUrl, '/images/generations'), payload, {
      headers: authHeaders(apiKey),
      timeout: 180000, // 生图慢，给 3 分钟
      validateStatus: () => true,
    });
  } catch (err) {
    return res.status(502).json({ error: '无法连接中转服务：' + err.message });
  }

  if (upstream.status >= 400) {
    const body = typeof upstream.data === 'string' ? upstream.data : JSON.stringify(upstream.data);
    return res.status(upstream.status).json({
      error: `上游返回 ${upstream.status}：${body.slice(0, 2000)}`,
    });
  }

  const list = Array.isArray(upstream.data && upstream.data.data) ? upstream.data.data : [];
  const images = list
    .map((item) => {
      if (item.url) return { url: item.url };
      if (item.b64_json) return { url: `data:image/png;base64,${item.b64_json}` };
      return null;
    })
    .filter(Boolean);

  if (images.length === 0) {
    return res.status(502).json({
      error: '上游没有返回图片：' + JSON.stringify(upstream.data).slice(0, 1000),
    });
  }

  res.json({ images });
});

/**
 * 拉取上游模型列表（可选，用于前端下拉框）
 * 请求体：{ baseUrl, apiKey } -> { models: ['gpt-4o-mini', ...] }
 */
app.post('/api/models', async (req, res) => {
  const { baseUrl, apiKey } = req.body || {};
  if (!baseUrl || !apiKey) {
    return res.status(400).json({ error: 'baseUrl / apiKey 不能为空' });
  }

  try {
    const { data, status } = await axios.get(buildUrl(baseUrl, '/models'), {
      headers: authHeaders(apiKey),
      timeout: 20000,
      validateStatus: () => true,
    });

    if (status >= 400) {
      const body = typeof data === 'string' ? data : JSON.stringify(data);
      return res.status(status).json({ error: `上游返回 ${status}：${body.slice(0, 1000)}` });
    }

    const ids = ((data && data.data) || [])
      .map((m) => m.id)
      .filter(Boolean)
      .sort();

    res.json({ models: ids });
  } catch (err) {
    res.status(502).json({ error: '无法连接中转服务：' + err.message });
  }
});

/* ============================== 启动 ============================== */

app.listen(PORT, () => {
  console.log(`ai-agent-web-chat 已启动: http://localhost:${PORT}`);
});
