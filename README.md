# ai-agent-web-chat

> 在线使用（口令保护）：https://fcn3bgnq6lak.doubao.link/app/app_17m7mk8jnbn
>
> 源码私有，仅个人使用。

一个原生可运行的 Node.js 网页 AI 聊天项目：**对话流式输出 + 生图直出**，API Key 只走服务端转发。
 网页 AI 聊天项目：**对话流式输出 + 生图直出**，API Key 只走服务端转发。

## 特点

- 前端配置面板：中转 BaseURL、API Key、模型下拉（区分对话模型 / 生图模型）、System Prompt
- 后端 Express + axios 转发，浏览器不直接请求中转站，Key 不下发前端代码
- 自动路由：生图模型 → `/v1/images/generations`，对话模型 → `/v1/chat/completions`
- 对话 SSE 流式输出，图片（url 或 b64）直接渲染
- 对话历史与配置保存于浏览器 localStorage
- 预留 function calling 骨架（本地工具注册表 + 执行入口），默认关闭

## 目录

```
index.html    前端单页（配置面板 + 聊天区）
server.js     后端转发服务
package.json  依赖与启动脚本
.gitignore
```

## 运行

```bash
npm install
npm start
# 打开 http://localhost:3000
```

需要 Node.js >= 18。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 返回 index.html |
| POST | `/api/chat` | 转发 `/v1/chat/completions`，SSE 流式透传 |
| POST | `/api/image` | 转发 `/v1/images/generations` |
| POST | `/api/models` | 转发 `/v1/models`，供下拉框使用 |

BaseURL 可填 `https://api.xxx.com` 或 `https://api.xxx.com/v1`，服务端会自动补齐 `/v1`。

## 扩展：function calling

`server.js` 中 `ENABLE_LOCAL_TOOLS` 与 `LOCAL_TOOL_REGISTRY` 是预留位，注册工具后即可让模型调用本地能力。
