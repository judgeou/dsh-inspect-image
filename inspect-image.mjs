// inspect-image.mjs — DSH 插件：inspect_image 工具
//
// 自动视觉读图：工具内部把图片 + 可选 prompt 路由到一个「配置好的视觉模型」，
// 收集其文字输出并返回。因此它不要求当前会话模型支持 image —— 当前模型
// （如 deepseek-v4-pro）只需处理返回的文字。
//
// 视觉模型通过插件 config 指定（provider/model），在 cordis.patch.yml 里配置：
//   - insert:
//       - id: inspect-image
//         name: ./inspect-image.mjs
//         config:
//           provider: dashscope      # 视觉模型所在 provider（Models 页面已配）
//           model: qwen3.8-max        # 支持 text+image 的模型 id
//
// 读图字节 → attachment 复用与 read_image 相同的门控与上限；随后构造一条
// user 消息 [prompt?, image]，通过 ctx.llm.stream() 发给视觉模型，拼接
// text-delta 得到文字结果。

import { basename, extname, resolve as pathResolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AttachmentError, AttachmentId } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { FsError } from '@deepseek-ai/dsh-fs'

/** 接受的扩展名 → 声明的媒体类型；魔数校验仍由 attachment 服务兜底。 */
const IMAGE_EXTENSIONS = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** 路径中的 `..` 段（与 dsh-tool-fs/session-cwd 同义）。 */
const PARENT_PATH_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/

function imageMediaTypeForPath(filePath) {
  return IMAGE_EXTENSIONS[extname(filePath).toLowerCase()]
}

/** 把 attachment 结果品牌化为 ImageBlock 携带的引用。 */
function imageRefFromValue(image) {
  return {
    attachmentId: AttachmentId(image.attachmentId),
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...(image.name === undefined ? {} : { name: image.name }),
  }
}

function sessionCwd(exec, requestedPath) {
  const cwd = exec.agent?.session.header.cwd
  if (cwd === undefined || (!PARENT_PATH_SEGMENT.test(cwd) && !PARENT_PATH_SEGMENT.test(requestedPath))) return cwd
  return pathResolve(cwd)
}

function sessionResolveOptions(exec, requestedPath) {
  const cwd = sessionCwd(exec, requestedPath)
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    signal: exec.signal,
  }
}

async function resolveRegularReadTarget(ctx, exec, requestedPath) {
  const target = await ctx.fs.resolve(requestedPath, sessionResolveOptions(exec, requestedPath))
  const info = await ctx.fs.stat(target, exec.signal)
  if (info === undefined) {
    ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
    throw new FsError(`cannot inspect "${target.displayPath}": not found`, 'FS_NOT_FOUND')
  }
  if (info.type !== 'file') {
    throw new FsError(`cannot inspect "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
  }
  return { target, info }
}

function applyInspectImageTool(ctx, provider, model) {
  ctx.tools.register(defineTool({
    name: 'inspect_image',
    description: 'Read a PNG/JPEG/WebP/GIF image by sending it (with an optional prompt) to a configured vision model and returning that model\'s text answer. Does not require the current conversation model to accept image input.',
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to the image file, resolved by the filesystem backend.' },
      prompt: { type: 'string', description: 'Optional instruction framing what to extract or answer from the image.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    // 内部发起 LLM 调用（网络、非幂等），不声明并发安全。
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (args.file_path.trim().length === 0) throw new Error('file_path must be a non-empty string')

      // 所有门控都在任何 I/O 之前执行。
      const mediaType = imageMediaTypeForPath(args.file_path)
      if (mediaType === undefined) {
        throw new Error(`cannot inspect "${args.file_path}": inspect_image only accepts PNG/JPEG/WebP/GIF paths`)
      }
      const attachments = ctx.get('attachments')
      if (attachments === undefined) {
        throw new Error(`cannot inspect "${args.file_path}" as an image: no attachment service is mounted`)
      }
      if (!attachments.imageLimits.mediaTypes.includes(mediaType)) {
        throw new Error(`cannot inspect "${args.file_path}": ${mediaType} images are not accepted by this deployment`)
      }

      const { target, info } = await resolveRegularReadTarget(ctx, exec, args.file_path)

      const byteCap = Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)
      const data = await ctx.fs.readBytes(target, exec.signal, byteCap)

      let ref
      try {
        ref = await attachments.saveImage({ data, mediaType, name: basename(target.displayPath) })
      } catch (error) {
        if (!(error instanceof AttachmentError) || error.code !== 'IMAGE_TYPE_MISMATCH') throw error
        const extension = extname(target.displayPath).toLowerCase()
        throw new Error(
          `cannot inspect "${target.displayPath}": the ${extension} extension declares ${mediaType}, but the bytes use a different image format; rename the file to match its actual format if it is PNG/JPEG/WebP/GIF, or convert it to one of those formats`,
          { cause: error },
        )
      }
      ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)

      const imageBlock = {
        type: 'image',
        attachment: imageRefFromValue({
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          ...(ref.name === undefined ? {} : { name: ref.name }),
        }),
      }

      const content = []
      if (args.prompt) content.push({ type: 'text', text: args.prompt })
      content.push(imageBlock)

      const messages = [createUserMessage({
        content,
        source: { kind: 'plugin', plugin: 'inspect-image' },
      })]

      let text = ''
      for await (const chunk of ctx.llm.stream({
        provider,
        model,
        messages,
        signal: exec.signal,
      })) {
        if (chunk.type === 'text-delta') {
          text += chunk.text
        } else if (chunk.type === 'finish') {
          if (chunk.reason.kind === 'error') {
            const f = chunk.reason.failure
            const detail = f && typeof f === 'object' && 'message' in f ? f.message : 'unknown error'
            throw new Error(`inspect_image vision call failed: ${detail}`)
          }
          if (chunk.reason.kind === 'aborted') {
            throw new Error('inspect_image vision call aborted')
          }
        }
      }

      if (text.trim().length === 0) {
        throw new Error('inspect_image: vision model returned no text')
      }
      return text
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: `Inspect image ${args.file_path}`,
        kind: 'read',
        locations: [{ path: args.file_path }],
      }
    },
  }))
}

const name = 'inspect-image'
const inject = ['tools', 'fs']

function apply(ctx, config = {}) {
  const provider = config.provider ?? 'dashscope'
  const model = config.model ?? 'qwen3.8-max'
  ctx.inject(['attachments', 'llm'], (imageCtx) => {
    applyInspectImageTool(imageCtx, provider, model)
  })
}

export { apply, inject, name }
export default { name, inject, apply }
