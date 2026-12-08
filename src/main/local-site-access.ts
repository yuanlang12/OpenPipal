/**
 * 这台电脑上「这条对话多放行的网站」。
 *
 * 本机的命令在 OS 沙箱里跑，默认只连得上装包、取代码那几处（sandbox-manager 的名单）。
 * Pal 要下一张图、一段音频、读一个网页时，调 `request_site_access` 申请，用户在卡片上点了允许
 * 才记到这里；之后这条对话的命令连得上那个网站，别的对话照旧连不上。
 *
 * 信任边界（永久保留，由用户定）：命令被网页或文件里藏的指令带偏时，出口就是把东西发出去的那条路。
 * 所以只记在内存里、只管这一条对话——App 重启或换对话就没了，要用再申请。
 * 云电脑有它自己的一份名单（cloud-computer-manager），记在那台机器名下，与这里无关。
 */
import { normalizeCloudSite } from '../shared/cloud-site-contract'

const conversationSites = new Map<string, Set<string>>()

/**
 * 域名（可带 `*.` 连子域名）才收；IP 不收。
 * 云电脑上的 IP 只是外面的一台机器，本机上的 IP 可能是路由器、内网服务或本机自己的端口——
 * 那是另一类风险，不走「下素材」这条申请。
 */
export function normalizeLocalSite(input: string): string | null {
  const site = normalizeCloudSite(input)
  return site && !/^[\d.]+$/.test(site) ? site : null
}

/** 用户点了允许之后记下；返回这条对话现在多放行的全部网站。认不出的网站抛错，不会悄悄记成别的。 */
export function allowConversationSite(conversationId: string, input: string): string[] {
  const site = normalizeLocalSite(input)
  if (!conversationId || !site) throw new Error(`Not a valid site: ${input}`)
  const sites = conversationSites.get(conversationId) ?? new Set<string>()
  sites.add(site)
  conversationSites.set(conversationId, sites)
  return Array.from(sites)
}

export function allowedConversationSites(conversationId?: string): string[] {
  return conversationId ? Array.from(conversationSites.get(conversationId) ?? []) : []
}

/** 不传对话 = 全清（与 clearSessionApprovals 同一套语义） */
export function clearConversationSites(conversationId?: string): void {
  if (conversationId) conversationSites.delete(conversationId)
  else conversationSites.clear()
}
