/**
 * 云电脑上网名单的两样共用件：默认名单、把一个网站写法收成服务商认的样子。
 * 主进程（存设置、给云电脑下规矩、判 AI 的申请）和设置页（当场告诉用户认不认得）用同一份，免得两边判法走样。
 */

/**
 * 云电脑默认能上的网站（2026-09-29 所有者定：只放常用开发网站，别的要申请）。
 * 云电脑上跑的是 AI 的命令，万一被网页或文件里藏的指令带偏，能把东西发到任何网站；
 * 名单把出口收窄到装 Python/Node 包、拉 GitHub 代码、Ubuntu 系统更新这几处。
 * 2026-09-29 真机验过：名单里的都通（pip 下载包、git 读仓库成功），名单外的一连就断。
 */
export const DEFAULT_CLOUD_ALLOWED_SITES = [
  'pypi.org',
  'files.pythonhosted.org',
  'registry.npmjs.org',
  'github.com',
  '*.github.com',
  '*.githubusercontent.com',
  '*.ubuntu.com'
]

/**
 * 把用户或 AI 写的网站收成服务商认的样子：域名（可带 *. 表示连子域名）或 IPv4。
 * 顺手去掉 https://、路径、端口；认不出来返回 null。「*.com」这种整个后缀不收——那等于不限制；
 * IP 段（10.0.0.0/8）也不收，免得当成一个 IP 记下、和用户以为的不一样。
 */
export function normalizeCloudSite(input: string): string | null {
  const bare = input.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  if (/^[\d.]+\/\d+$/.test(bare)) return null
  const site = bare
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
  if (/^(\*\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(site)) return site
  const octets = site.split('.').map(Number)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(site) && octets[0] > 0 && octets.every(part => part <= 255)) return site
  return null
}
