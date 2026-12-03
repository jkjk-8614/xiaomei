'use strict';

const http = require('node:http');

exports.name = 'xiaomei-image-video';
exports.inject = ['tools', 'attachments'];

function uploadedImages(events) {
  for (let offset = events.length - 1; offset >= 0; offset--) {
    const event = events[offset];
    if (event.type !== 'user/message' || event.data.source.kind !== 'user') continue;
    const images = event.data.content.filter(block => block.type === 'image');
    if (images.length) return images;
  }
  return [];
}

function generatedImage(events, imageTool, apiOrigin) {
  const imageCalls = new Set(events.filter(event => event.type === 'tool/call' && event.data.name === imageTool)
    .map(event => event.data.callId));
  for (let offset = events.length - 1; offset >= 0; offset--) {
    const event = events[offset];
    if (event.type !== 'tool/result') continue;
    const message = event.data.message;
    if (message.isError || !imageCalls.has(message.toolCallId)) continue;
    for (const block of message.content) {
      if (block.type !== 'text') continue;
      const storedUrl = /^小美画布图片地址：([^\s]+)$/m.exec(block.text)?.[1];
      if (storedUrl) return storedUrl;
      const legacyUrl = /!\[生成结果\]\(([^)]+)\)/.exec(block.text)?.[1];
      if (legacyUrl && URL.canParse(legacyUrl)) {
        const url = new URL(legacyUrl);
        if (url.protocol === 'http:' && url.hostname === new URL(apiOrigin).hostname) return url.pathname;
      }
    }
  }
  return '';
}

async function requestVideo(url, form, signal) {
  const multipart = new Response(form);
  const body = Buffer.from(await multipart.arrayBuffer());
  // The video API sends its first response headers after the upstream task finishes.
  return new Promise((resolve, reject) => {
    const request = http.request(url, {
      method: 'POST',
      headers: { 'Content-Type': multipart.headers.get('content-type'), 'Content-Length': body.length },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3_700_000)]),
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        if (response.statusCode !== 200 || typeof result?.message !== 'string') {
          reject(new Error(typeof result?.detail === 'string' ? result.detail : `图生视频接口返回 HTTP ${response.statusCode}。`));
        } else {
          resolve(result.message);
        }
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

exports.apply = function apply(ctx, config) {
  ctx.effect(() => ctx.tools.register({
    name: 'xiaomei_image_to_video',
    description: '用当前对话的参考图生成视频。用户要求把上传图或对话里生成的图片变成视频时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', required: true, description: '画面主体的动作、镜头或效果。' },
        source: { type: 'string', required: true, enum: ['attachment', 'generated'], description: 'attachment 取本对话最近上传图片的一条用户消息，generated 取本对话最近一次小美画布生图结果。' },
        image_index: { type: 'integer', minimum: 1, description: '一条消息有多张上传图时，按用户指定顺序填写，从 1 开始。' },
        duration: { type: 'integer', minimum: 1, maximum: 60, description: '用户指定的视频秒数。' },
        aspect_ratio: { type: 'string', description: '用户指定的宽高比，例如 9:16。' },
        resolution: { type: 'string', description: '用户指定的分辨率，例如 720p。' },
        provider: { type: 'string', description: '用户指定的 API 平台 ID。' },
        model: { type: 'string', description: '用户指定的视频模型 ID。' },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ source, image_index: index, ...options }, exec) {
      const session = exec.agent?.session;
      if (!session) throw new Error('请在小美画布的 DeepSeek 对话中选择参考图。');
      const events = session.snapshotEvents();
      const form = new FormData();
      for (const [key, value] of Object.entries(options)) form.set(key, String(value));

      if (source === 'attachment') {
        const images = uploadedImages(events);
        if (images.length > 1 && index === undefined) throw new Error('这条消息有多张参考图，请指定使用第几张。');
        const attachment = images[(index ?? 1) - 1]?.attachment;
        if (!attachment) throw new Error('找不到指定的参考图，请重新上传图片。');
        const image = await ctx.attachments.readImage(attachment, exec.signal);
        form.set('image', new Blob([image.data], { type: image.ref.mediaType }), 'reference');
      } else {
        const url = generatedImage(events, config.imageTool, config.apiOrigin);
        if (!url) throw new Error('这段对话没有可用的小美画布生图结果，请先生成或上传一张图片。');
        form.set('image_url', url);
      }

      return requestVideo(`${config.apiOrigin}/api/harness/video/from-image`, form, exec.signal);
    },
  }));
};
