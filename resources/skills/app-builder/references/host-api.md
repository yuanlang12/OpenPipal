# 界面能和宿主做的事

界面里的 `app` 是官方库（`@modelcontextprotocol/ext-apps`）的 `App`，说的是标准的 MCP Apps 协议。下面是这个宿主支持的、常用的几件。
都要在 `app.connect()` 完成之后调（点击处理函数里调就满足）。

## 调后端的工具

```js
const result = await app.callServerTool({ name: 'add_item', arguments: { text } })
// result.structuredContent 是数据，result.isError 为真时 result.content[0].text 是原因
```

用户在确认框里点了取消、或者后端抛错，`callServerTool` 会抛异常（`error.message` 可以直接摆给用户）。所以外面包 `try / catch`。

**长时间的操作**：后端边做边报进度，界面边收边显示，用户能随时停。

```js
const stop = new AbortController()
await app.callServerTool({ name: 'ask_pal', arguments: {...} }, {
  signal: stop.signal,                      // stop.abort() = 停下，后端那头也会被掐掉
  timeout: 10 * 60 * 1000,                  // 默认 60 秒就超时，长活要放宽
  resetTimeoutOnProgress: true,
  onprogress: progress => { 输出.textContent += progress.message || '' }
})
```

后端那头（工具的第二个参数 `ctx`）：

```js
const token = ctx.mcpReq._meta?.progressToken        // 界面要了进度才有
await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: n, total, message: '第 3 步…' } })
ctx.mcpReq.signal                                    // 用户停了它会 aborted，长循环里要看
```

没有参数的工具，回调只有一个参数（就是 `ctx`）；有参数时才是 `(args, ctx)`。

## 打开时的数据

宿主握完手会把入口工具的结果送过来一次：`app.ontoolresult = result => …`。这个处理函数（还有 `onhostcontextchanged`、`onteardown`）
必须在 `app.connect()` **之前**挂好，否则会错过。

应用也会出现在对话里（AI 调了它的工具时）：那时 `app.ontoolinput` 收到的是 AI 给的参数，`ontoolresult` 是那次调用的结果。
同一张界面两处都要能用，所以别假设「一定是从左栏打开的」。

## 让 AI 知道应用现在的样子

```js
await app.updateModelContext({ content: [{ type: 'text', text: '清单里没做完的：写周报、订会议室' }] })
```

用户转头去对话里问「我还有什么没做」时 AI 答得上。每次数据变了就发一次（新的替掉旧的），一两句话，别把全部数据倒进去。

## 把一句话发进对话

```js
await app.sendMessage({ role: 'user', content: [{ type: 'text', text: '帮我把这周的支出分分类' }] })
```

相当于用户在对话框里说了这句（会切到对话页）。适合「这件事交给 AI 接着聊」的按钮。只是想让 AI 干一件活、结果留在应用里，用应用自己的 Pal。

## 打开链接、导出文件

```js
await app.openLink({ url: 'https://example.com/help' })     // 用系统浏览器打开，只能是 http(s)
await app.downloadFile({ contents: [{ type: 'resource', resource: { uri: 'file:///支出.csv', mimeType: 'text/csv', text: csv } }] })
```

导出走 `downloadFile`（宿主让用户选存到哪）。后端自己写不到用户的文件夹里。

## 要网上的信息

你做的应用不联网：后端上不了外网，界面里的 `fetch`、外面的图片和字体一律连不上（在资源上声明 `csp` 域名也不算数）。
这是有意的——应用里的数据只留在这台电脑上。

确实要网上的信息（今天的天气、一个词的解释、一条汇率）：让应用自己的 Pal 去查（要先给应用带上 Pal，见 SKILL.md）。
Pal 能联网搜索（用户配了搜索的话），后端把问题交给它（样板的 `ask_pal`），把它的回答存下来、显示出来。要的是「每秒刷新的实时数据」这类，做不了，直接跟用户说。

## 跟着宿主的样子走

- 颜色、字号、圆角：CSS 里用 `var(--color-text-primary, 兜底值)` 这样的变量，样板 `<style>` 开头列了常用的。
- 深浅色：`paint()` 里的 `applyDocumentTheme` 会给 `<html>` 设 `data-theme="light|dark"`，要分别写样式时用它。
- 尺寸：整页打开时界面占满主区；在对话里是一张卡，高度跟着内容走（库会自动报）。布局按窄的来（最窄约 340px），别写死宽度。
- 关掉之前要存东西：`app.onteardown = async () => { await 存(); return {} }`。
