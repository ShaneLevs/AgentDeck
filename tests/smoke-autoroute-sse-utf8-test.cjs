// SSE 分片边界 UTF-8 冒烟测试：node tests/smoke-autoroute-sse-utf8-test.cjs（仓库根目录运行）
// 背景：上游 HTTP 分片会切在多字节字符中间。autoroute-convert/target.js 的 sseEvents 以前对每个
// 分片直接 chunk.toString("utf8")，被切开的汉字会变成 U+FFFD，并顺着流写进客户端的会话记录与
// 落盘文件（实测出现过「自行闭���处理」）。本测试把同一段 SSE 按各种字节步长切开，断言解码结果
// 逐字节还原，并覆盖：半行、多 data 行、\r\n、末尾无空行、emoji / 组合字符、responses 出站。
const { sseEvents, getTarget } = require('../public/preload/services/autoroute-convert/target.js')

const ok = (cond, msg) => {
  if (!cond) {
    console.error(`✗ ${msg}`)
    process.exitCode = 1
  }
}

// 把 Buffer 按固定步长切片，模拟任意 HTTP 分片
async function* sliced(bytes, step) {
  for (let i = 0; i < bytes.length; i += step) yield bytes.subarray(i, Math.min(bytes.length, i + step))
}

async function collect(text, step) {
  const events = []
  for await (const ev of sseEvents(sliced(Buffer.from(text, 'utf8'), step))) events.push(ev)
  return events
}

;(async () => {
  const samples = [
    '闭环处理复杂',
    '模糊、复杂',
    '😀👍🏽 中文与组合字符 é',
    '{"delta":"驻场期间线上问题基本自行闭环处理。"}',
  ]

  // 1. 每个多字节字符都可能被切开：1..9 字节步长都要还原
  for (const sample of samples) {
    const text = `data: ${JSON.stringify({ delta: sample })}\n\n`
    const whole = await collect(text, text.length * 8)
    const expected = JSON.parse(whole[0].data).delta
    ok(expected === sample, `整片解码应还原「${sample}」，实际「${expected}」`)
    for (let step = 1; step <= 9; step++) {
      const events = await collect(text, step)
      const got = events.length === 1 ? JSON.parse(events[0].data).delta : null
      ok(got === sample, `步长 ${step} 应还原「${sample}」，实际「${got}」`)
    }
  }

  // 2. 一条事件被拆成多行 data：按行拼接后再解码
  {
    // 切点在 JSON 语法层（引号外），SSE 用 \n 拼接多行 data，拼接后仍是合法 JSON
    const lines = ['data: {"delta":', 'data: "闭环处理"}', ''].join('\n')
    const events = await collect(lines, 3)
    ok(events.length === 1, '多 data 行应只产生一个事件')
    ok(JSON.parse(events[0].data).delta === '闭环处理', '多 data 行应拼成完整正文')
  }

  // 3. \r\n 换行跨分片
  {
    const text = 'data: {"delta":"复杂"}\r\n\r\n'
    const events = await collect(text, 2)
    ok(events.length === 1 && JSON.parse(events[0].data).delta === '复杂', '\\r\\n 跨分片应正确分行')
  }

  // 4. 流末尾没有空行（只有换行、缺终止空行）：尾行也要产出
  {
    const text = 'data: {"delta":"闭环"}\n'
    const events = await collect(text, 4)
    ok(events.length === 1 && JSON.parse(events[0].data).delta === '闭环', '末尾缺空行时残行应产出事件')
  }

  // 5. 跨协议：responses 出站同样经过 sseEvents
  {
    const target = getTarget('openai-responses')
    const text = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '自行闭环处理' })}\n\n`
    const events = []
    for await (const ev of target.readStream(sliced(Buffer.from(text, 'utf8'), 5))) events.push(ev)
    const delta = events.find((ev) => ev.type === 'text_delta')
    ok(delta && delta.delta === '自行闭环处理', 'responses 出站应按 UTF-8 还原正文')
  }

  if (!process.exitCode) console.log('✓ SSE 分片边界 UTF-8 解码正常')
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
