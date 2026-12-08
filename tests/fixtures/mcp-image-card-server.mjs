#!/usr/bin/env node
/**
 * 真机验收用的最小 HTTP MCP 服务器：只有一个工具 show_card，返回一段文字 + 一张 PNG。
 * PNG 上写着一个随机单词，文字里不含这个单词——模型答得出单词，就证明图片真的到了它眼前。
 *
 * 不依赖任何图片库：字是 5×7 点阵放大画的，PNG 用 node:zlib 手工编码。
 * 换一台机器、没装字体也画得出一模一样的图，验收才可复现。
 *
 *   CARD_WORD      要写在图上的单词（A–Z）；不给就从下面的词表里随机抽一个
 *   CARD_PORT      监听端口，默认 0（系统挑一个）
 *   CARD_CALL_LOG  每次工具调用追加一行（测试用它确认工具真被调了）
 *   CARD_PNG_OUT   把这张 PNG 另存一份到这个路径（人工目检用）
 * 起好后往 stdout 打一行 JSON：{"port":…,"word":"…","url":"http://127.0.0.1:…/mcp"}
 */
import { appendFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { deflateSync } from 'node:zlib'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

const GLYPHS = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  B: ['####.', '#...#', '#...#', '####.', '#...#', '#...#', '####.'],
  C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  I: ['.###.', '..#..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  J: ['..###', '...#.', '...#.', '...#.', '...#.', '#..#.', '.##..'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
  O: ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  Q: ['.###.', '#...#', '#...#', '#...#', '#.#.#', '#..#.', '.##.#'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  S: ['.####', '#....', '#....', '.###.', '....#', '....#', '####.'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  V: ['#...#', '#...#', '#...#', '#...#', '#...#', '.#.#.', '..#..'],
  W: ['#...#', '#...#', '#...#', '#.#.#', '#.#.#', '##.##', '#...#'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Y: ['#...#', '#...#', '.#.#.', '..#..', '..#..', '..#..', '..#..'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####']
}
// 抽的是真单词，不是随机字母：点阵字母单个看会混（实跑撞过 M→N、Y→X、S→5），
// 随机字母串还会被"纠正"成像样的词（RAPLPX → REFLEX）——验的是图到没到，不是视力。
// 用真词照样蒙不中：模型不知道这张表，没看到图就只能在整个英文词汇里瞎猜。
const WORDS = [
  'APPLE', 'BASKET', 'CANDLE', 'DRAGON', 'FALCON', 'GARDEN', 'GUITAR', 'HAMMER',
  'ISLAND', 'JACKET', 'KITTEN', 'LADDER', 'MAGNET', 'NAPKIN', 'ORANGE', 'PARROT',
  'PENCIL', 'PLANET', 'RABBIT', 'ROCKET', 'SADDLE', 'SILVER', 'TOMATO', 'TURTLE',
  'VIOLIN', 'WALNUT', 'WINDOW', 'YOGURT', 'ZIPPER', 'BUTTER', 'CARPET', 'DONKEY',
  'HELMET', 'PEPPER', 'CASTLE', 'FOREST', 'MARKET', 'LEMON', 'TIGER', 'CAMERA'
]

function randomWord() {
  return WORDS[Math.floor(Math.random() * WORDS.length)]
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, tail])
}

/** 把单词画成一张浅底深字的 PNG（8 位灰度） */
function renderWordPng(word, scale = 16) {
  const margin = 3 * scale
  const width = margin * 2 + (word.length * 6 - 1) * scale
  const height = margin * 2 + 7 * scale
  const rows = []
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width, 0xf4)
    row[0] = 0 // filter: none
    const glyphRow = Math.floor((y - margin) / scale)
    if (glyphRow >= 0 && glyphRow < 7) {
      for (let x = 0; x < width; x++) {
        const cell = Math.floor((x - margin) / scale)
        if (cell < 0) continue
        const glyph = GLYPHS[word[Math.floor(cell / 6)]]
        if (glyph && cell % 6 < 5 && glyph[glyphRow][cell % 6] === '#') row[1 + x] = 0x18
      }
    }
    rows.push(row)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 0 // grayscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const word = (process.env.CARD_WORD || randomWord()).toUpperCase()
if (![...word].every((letter) => GLYPHS[letter])) {
  console.error('CARD_WORD 只能用 A–Z')
  process.exit(2)
}
const png = renderWordPng(word)
if (process.env.CARD_PNG_OUT) writeFileSync(process.env.CARD_PNG_OUT, png)

function buildServer() {
  const server = new McpServer({ name: 'cards', version: '0.0.1' })
  server.registerTool('show_card', {
    description: '取出今天的单词卡。卡片是一张图片，单词只写在图片上。',
    inputSchema: {},
    annotations: { readOnlyHint: true }
  }, async () => {
    if (process.env.CARD_CALL_LOG) appendFileSync(process.env.CARD_CALL_LOG, 'show_card\n')
    return {
      content: [
        { type: 'text', text: JSON.stringify({ status: 'ok', note: '单词卡已取出（见截图）' }) },
        { type: 'image', mimeType: 'image/png', data: png.toString('base64') }
      ]
    }
  })
  return server
}

// 无状态：每个请求一套 server + transport（SDK 官方的 stateless 写法）
const http = createServer(async (req, res) => {
  if (!req.url?.startsWith('/mcp')) {
    res.writeHead(404).end()
    return
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }))
    return
  }
  try {
    const chunks = []
    for await (const part of req) chunks.push(part)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')
    const server = buildServer()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => { void transport.close(); void server.close() })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: String(error?.message || error) }, id: null }))
    }
  }
})

http.listen(Number(process.env.CARD_PORT) || 0, '127.0.0.1', () => {
  const { port } = http.address()
  console.log(JSON.stringify({ port, word, url: `http://127.0.0.1:${port}/mcp` }))
})
