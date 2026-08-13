# inspect-image —— DSH 自动视觉读图插件

一个 DeepSeek Harness（DSH）插件，新增 `inspect_image` 工具：**把图片自动路由到一个视觉模型去读，返回文字结果**。这样会话默认模型（比如 `deepseek-v4-pro` 这类纯文本模型）不需要支持图像，也无需手动切换模型，就能「看图」。

## 是什么

- 工具名：`inspect_image`
- 参数：
  - `file_path`（必填）：图片路径，支持 PNG / JPEG / WebP / GIF
  - `prompt`（可选）：解读指令，例如「提取所有文字」或「描述这张图」
- 返回：视觉模型的文字回答，作为普通工具结果进入会话

`inspect_image` 会在**工具内部**发起一次到「配置好的视觉模型」的 LLM 请求，把 `[prompt?, 图片]` 送过去，收集文字并返回。调用方（当前会话模型）只看到文字结果。

## 工作原理

```
inspect_image(file_path, prompt)
  1. 读图片字节 → 存入 attachment 服务（受 5MB / 4000 万像素上限保护）
  2. 构造一条 user 消息：[prompt 文本块?, image 块]
  3. 通过 ctx.llm.stream() 发给视觉模型（provider/model 由插件 config 指定）
  4. 拼接 text-delta 得到文字，作为工具结果返回
```

视觉模型的端点、凭证、模型目录完全复用 DSH 的 **pi-ai 适配器**（Models 页面），本插件不自己管理 key、不暴露设置界面。

## 前置条件

1. 已有一个**支持图像输入**的模型，通过 pi-ai 配置好（官方 provider 或 OpenAI 兼容端点均可）。
2. 该模型的 `input` 声明里包含 `image`（官方视觉模型通常自带；自定义端点必须手写）。

## 接入步骤

### 第一步：配置视觉模型

两种方式任选：

**方式 A —— 直接写 `settings.yaml`**（`$DSH_HOME/settings.yaml`）：

```yaml
llm-pi-ai:
  providers:
    dashscope:                                   # route 名自定
      displayName: 阿里云 DashScope
      apiKeyEnv: DASHSCOPE_API_KEY               # 凭证引用，不写明文 key
      api: openai-completions
      baseURL: https://dashscope.aliyuncs.com/compatible-mode/v1
      models:
        - id: qwen3.8-max
          name: qwen3.8-max
          input: [text, image]                   # ★ 读图总开关，必须含 image
          contextWindow: 262144
          maxTokens: 32768
```

**方式 B —— 用 Web 的 Models 页面**：添加一个 pi-ai provider，填 baseURL、API key、协议，并确保模型声明了 `input: [text, image]`。

> 关键点：`input: [text, image]` 是唯一让读图放行的开关。自定义端点（本地 LM Studio / Ollama / 第三方网关）必须手写；官方 provider 的视觉模型通常自带，不用管。

### 第二步：部署插件文件

把 `inspect-image.mjs` 复制到 profile 目录：

```powershell
Copy-Item inspect-image.mjs "$env:DSH_HOME\profiles\web\inspect-image-v2.mjs"
```

> `$DSH_HOME` 通常是 `C:\Users\<你>\.dsh`，`web` 是 profile 名，按实际环境调整。

### 第三步：挂载到 cordis.patch.yml

编辑 profile 的 `cordis.patch.yml`（`$DSH_HOME/profiles/web/cordis.patch.yml`），追加：

```yaml
- insert:
    - id: inspect-image
      name: ./inspect-image-v2.mjs          # 相对 profile 目录的路径
      config:
        provider: dashscope                 # 视觉模型所在 provider（与第一步一致）
        model: qwen3.8-max                  # 支持 text+image 的模型 id
```

- `name` 以 `./` 开头，相对于 profile 目录解析。
- `config.provider` / `config.model` 指定 `inspect_image` 内部路由到哪个视觉模型。省略时默认 `dashscope` / `qwen3.8-max`。

### 第四步：让改动生效

- **首次接入**（新增 entry）：profile 的补丁层会热重载，通常保存后即生效，无需重启。
- **修改已加载的插件代码**：DSH 的 HMR 不会重新 import 已加载的插件文件（模块缓存），必须**换一个新文件名**（例如 `inspect-image-v3.mjs`）并同步更新 `cordis.patch.yml` 的 `name`，或直接**重启 host**。

## 使用方式

配置完成后，在任意会话里（无需切换当前模型）：

```
inspect_image(file_path="E:\Download\截图.jpg", prompt="提取图中所有文字")
```

不带 `prompt` 时等价于「描述这张图片」。

## 配置项

| 字段 | 说明 | 默认值 |
|---|---|---|
| `config.provider` | 视觉模型所在 provider route | `dashscope` |
| `config.model` | 支持 `text`+`image` 的模型 id | `qwen3.8-max` |

## 常见问题（踩坑记录）

1. **报 `model ... does not declare image input`**：视觉模型的 `input` 没声明 `image`。回到第一步，给模型加上 `input: [text, image]`。

2. **报 `MISSING_CREDENTIAL`**：`apiKeyEnv` 引用的 key 还没填。在 Models 页面填 key，或设置对应环境变量（环境变量需重启 host 才生效）。

3. **改了插件代码不生效**：见「第四步」——DSH HMR 对已有插件文件不重新 import，请换文件名或重启 host。

4. **报 `not a regular file` / `not found`**：图片路径不对或指向了目录，检查 `file_path`。

5. **单图上限**：默认单张图 5 MB / 4000 万像素，超出会被拒绝（`IMAGE_TOO_LARGE`）。

## 文件说明

| 文件 | 用途 |
|---|---|
| `inspect-image.mjs` | 插件源码，复制到 profile 目录即可加载，无需编译 |

## 已知限制

- 视觉模型调用是一次性、无状态的：不会把图片持久化到会话历史（图片只存在于 attachment 服务），每次调用重新发送图片。
- `prompt` 为空时，视觉模型按「描述图片」处理，结果取决于模型自身行为。
