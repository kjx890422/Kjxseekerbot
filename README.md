# Telegram 中英翻译机器人（@Kjxseekerbot）

这是孔景萱（Jingxuan KONG）自己的 Telegram 机器人，用户名 [@Kjxseekerbot](https://t.me/Kjxseekerbot)。它跑在 Cloudflare Workers 上，用 webhook 接收消息，免费计划即可常驻，不必在本机一直开着轮询进程。

当前线上地址：<https://kjx-translator.kjxseekerbot.workers.dev>

## 它做什么

会自动做中英双向翻译，并把译文回复在原消息下面：

- 中文消息翻译成英文；
- 英文或其他语言翻译成简体中文。

用法：

- 私聊：直接发送要翻译的文字即可。
- 群聊：请把机器人设为管理员，或在 [@BotFather](https://t.me/BotFather) 发送 `/setprivacy` 选择 Disable，否则它只能看到命令和回复它的消息。
- 图片、视频的说明文字也会翻译。
- 命令、没有文字的内容不会翻译。

发送 `/start` 或 `/help` 可再次查看说明。

### 回复参谋（仅私聊）

把对方的话发给机器人，它会给出 2–3 条英文回复建议，每条下面附中文译文。如果对方用的是英文，还会先用一句话说明对方的意思。

- 发送 `/cy` 或 `/advise`，后面跟上对方的话；
- 或先转发 / 回复那条消息，再发送 `/cy`；
- 发送 `/cy_on` 后，私聊里每条文字都会给出建议（此时不再自动翻译）；
- 发送 `/cy_off` 可关闭持续参谋，恢复自动翻译。

群聊里只做翻译，没有参谋功能。

## 它怎么运行

核心代码在 `src/index.js`，由 Cloudflare Worker 处理 Telegram 的 webhook。

- `GET /health`：健康检查，返回 `ok`。
- `POST /webhook`：接收 Telegram 更新。请求必须带正确的 `X-Telegram-Bot-Api-Secret-Token` 头，否则返回 403。
- `TELEGRAM_BOT_TOKEN` 和 `WEBHOOK_SECRET` 只通过 `wrangler secret put` 写入 Worker，不写进仓库。

翻译会依次尝试这些后端，成功即停：Cloudflare Workers AI 的 `@cf/meta/m2m100-1.2b`（需要 Worker 里的 AI 绑定），然后是 Google Translate 的 clients5 接口、MyMemory，最后是 Google 的 gtx 接口。

私聊参谋使用 Workers AI 对话模型，主模型是 `@cf/qwen/qwen3.8-27b`，失败时再试 `@cf/zai-org/glm-4.7-flash` 和 `@cf/meta/llama-3.1-8b-instruct-fp8`。持续参谋的开关，以及 webhook 更新的去重，写在名为 `ADVISOR` 的 KV 命名空间里。

本仓库不包含早期的本机 Python 轮询程序。那个版本只会翻译，没有参谋功能；而且它会调用 `deleteWebhook`。如果对同一个机器人再开本机轮询，线上的 Worker 会被顶掉。

## 如何自己部署

需要：Node.js、一个 Cloudflare 账号、以及向 [@BotFather](https://t.me/BotFather) 申请到的机器人 token。下面都是占位符，不要把真实 token 或密钥写进文件后提交。

1. 安装依赖：

   ```bash
   npm install
   ```

2. 在 Cloudflare 创建一个 KV 命名空间，并把 `wrangler.toml` 里的占位符换成你自己的值：

   ```bash
   npx wrangler kv namespace create ADVISOR
   npx wrangler kv namespace create ADVISOR --preview
   ```

   需要填写的字段：

   - `account_id`：你的 Cloudflare 账号 ID
   - `kv_namespaces.id` 和 `preview_id`：上一步命令输出的命名空间 ID

3. 登录 Cloudflare，再部署。token 和 webhook 密钥只放在环境变量里，或用 `wrangler secret put` 写入，不要写入 `wrangler.toml`、`.env` 或 `.dev.vars` 后提交：

   ```bash
   npx wrangler login
   export TELEGRAM_BOT_TOKEN='YOUR_TELEGRAM_BOT_TOKEN'
   # 可选：指定 WEBHOOK_SECRET；不设的话脚本会生成一个（不会打印出来）
   ./deploy.sh
   ```

   `deploy.sh` 会把两个密钥写入 Worker，执行 `wrangler deploy`，并把 Telegram webhook 指向这个 Worker 的 `/webhook`。

4. 本地调试可把 `.dev.vars.example` 复制为 `.dev.vars`（该文件已被 `.gitignore` 忽略），然后运行 `npx wrangler dev`。`.dev.vars` 里同样只能填你自己的占位或本地测试值，不要提交。

可选的离线语法检查（会请求公开的翻译接口，不需要 Telegram token）：

```bash
node test-translate.mjs
```

## 仓库里有什么

- `src/index.js`：Worker 源码
- `wrangler.toml`：Worker 配置模板（账号和 KV ID 均为占位符）
- `deploy.sh`：部署并登记 webhook
- `.dev.vars.example`：本地开发环境变量模板
- `test-translate.mjs`：翻译辅助函数的检查脚本
- `.gitignore`：忽略 `node_modules`、`.wrangler`、`.dev.vars`、`.env` 等

## 许可证

未另行声明许可证。这是作者的个人项目，公开是为了展示源码。
