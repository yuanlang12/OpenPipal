import type { TFunction } from 'i18next'

/**
 * Stable UI keys for protocol tool names. The protocol names stay untouched;
 * only their renderer-facing label and progress phrase are localized.
 */
export const TOOL_PHRASES: Record<string, { labelKey: string; ongoingKey: string }> = {
  save_memory: { labelKey: 'chat.tools.saveMemory.label', ongoingKey: 'chat.tools.saveMemory.ongoing' },
  recall_memory: { labelKey: 'chat.tools.recallMemory.label', ongoingKey: 'chat.tools.recallMemory.ongoing' },
  web_search: { labelKey: 'chat.tools.webSearch.label', ongoingKey: 'chat.tools.webSearch.ongoing' },
  capture_screenshot: { labelKey: 'chat.tools.captureScreenshot.label', ongoingKey: 'chat.tools.captureScreenshot.ongoing' },
  read_screen: { labelKey: 'chat.tools.readScreen.label', ongoingKey: 'chat.tools.readScreen.ongoing' },
  read_page_content: { labelKey: 'chat.tools.readPageContent.label', ongoingKey: 'chat.tools.readPageContent.ongoing' },
  generate_document: { labelKey: 'chat.tools.generateDocument.label', ongoingKey: 'chat.tools.generateDocument.ongoing' },
  ask_user: { labelKey: 'chat.tools.askUser.label', ongoingKey: 'chat.tools.askUser.ongoing' },
  questions_v2: { labelKey: 'chat.tools.questionsV2.label', ongoingKey: 'chat.tools.questionsV2.ongoing' },
  load_skill: { labelKey: 'chat.tools.loadSkill.label', ongoingKey: 'chat.tools.loadSkill.ongoing' },
  mcp_execute: { labelKey: 'chat.tools.mcpExecute.label', ongoingKey: 'chat.tools.mcpExecute.ongoing' },
  create_artifact: { labelKey: 'chat.tools.createArtifact.label', ongoingKey: 'chat.tools.createArtifact.ongoing' },
  create_visualizer: { labelKey: 'chat.tools.createVisualizer.label', ongoingKey: 'chat.tools.createVisualizer.ongoing' },
  execute_code: { labelKey: 'chat.tools.executeCode.label', ongoingKey: 'chat.tools.executeCode.ongoing' },
  bash: { labelKey: 'chat.tools.bash.label', ongoingKey: 'chat.tools.bash.ongoing' },
  subagent: { labelKey: 'chat.tools.subagent.label', ongoingKey: 'chat.tools.subagent.ongoing' },
  read: { labelKey: 'chat.tools.read.label', ongoingKey: 'chat.tools.read.ongoing' },
  write: { labelKey: 'chat.tools.write.label', ongoingKey: 'chat.tools.write.ongoing' },
  edit: { labelKey: 'chat.tools.edit.label', ongoingKey: 'chat.tools.edit.ongoing' },
  ls: { labelKey: 'chat.tools.listFiles.label', ongoingKey: 'chat.tools.listFiles.ongoing' },
  find: { labelKey: 'chat.tools.findFiles.label', ongoingKey: 'chat.tools.findFiles.ongoing' },
  grep: { labelKey: 'chat.tools.searchFiles.label', ongoingKey: 'chat.tools.searchFiles.ongoing' },
  request_site_access: { labelKey: 'chat.tools.requestSiteAccess.label', ongoingKey: 'chat.tools.requestSiteAccess.ongoing' },
  execute_command: { labelKey: 'chat.tools.bash.label', ongoingKey: 'chat.tools.bash.ongoing' },
  powershell: { labelKey: 'chat.tools.bash.label', ongoingKey: 'chat.tools.bash.ongoing' },
  update_todos: { labelKey: 'chat.tools.updateTodos.label', ongoingKey: 'chat.tools.updateTodos.ongoing' },
  manage_team: { labelKey: 'chat.tools.manageTeam.label', ongoingKey: 'chat.tools.manageTeam.ongoing' },
  team_thread: { labelKey: 'chat.tools.teamThread.label', ongoingKey: 'chat.tools.teamThread.ongoing' },
  manage_task: { labelKey: 'chat.tools.manageTask.label', ongoingKey: 'chat.tools.manageTask.ongoing' },
  set_rule: { labelKey: 'chat.tools.setRule.label', ongoingKey: 'chat.tools.setRule.ongoing' },
  render_artifact: { labelKey: 'chat.tools.renderArtifact.label', ongoingKey: 'chat.tools.renderArtifact.ongoing' },
  read_artifact: { labelKey: 'chat.tools.readArtifact.label', ongoingKey: 'chat.tools.readArtifact.ongoing' },
  edit_artifact: { labelKey: 'chat.tools.editArtifact.label', ongoingKey: 'chat.tools.editArtifact.ongoing' },
  export_artifact: { labelKey: 'chat.tools.exportArtifact.label', ongoingKey: 'chat.tools.exportArtifact.ongoing' },
  present_to_user: { labelKey: 'chat.tools.presentToUser.label', ongoingKey: 'chat.tools.presentToUser.ongoing' },
  conversations: { labelKey: 'chat.tools.conversations.label', ongoingKey: 'chat.tools.conversations.ongoing' },
  get_environment: { labelKey: 'chat.tools.getEnvironment.label', ongoingKey: 'chat.tools.getEnvironment.ongoing' },
  browser_navigate: { labelKey: 'chat.tools.browserNavigate.label', ongoingKey: 'chat.tools.browserNavigate.ongoing' },
  browser_read_page: { labelKey: 'chat.tools.browserRead.label', ongoingKey: 'chat.tools.browserRead.ongoing' },
  browser_list_tabs: { labelKey: 'chat.tools.browserRead.label', ongoingKey: 'chat.tools.browserRead.ongoing' },
  browser_click: { labelKey: 'chat.tools.browserAct.label', ongoingKey: 'chat.tools.browserAct.ongoing' },
  browser_fill: { labelKey: 'chat.tools.browserAct.label', ongoingKey: 'chat.tools.browserAct.ongoing' },
  browser_scroll: { labelKey: 'chat.tools.browserAct.label', ongoingKey: 'chat.tools.browserAct.ongoing' },
  browser_select: { labelKey: 'chat.tools.browserAct.label', ongoingKey: 'chat.tools.browserAct.ongoing' },
  browser_screenshot: { labelKey: 'chat.tools.browserScreenshot.label', ongoingKey: 'chat.tools.browserScreenshot.ongoing' },
  write_file: { labelKey: 'chat.tools.write.label', ongoingKey: 'chat.tools.write.ongoing' },
}

const PROPER_NOUNS: Record<string, string> = { classin: 'ClassIn' }

export function formatUnknownToolName(name: string): string {
  return name
    .split(/[_-]/)
    .filter(Boolean)
    .map((part) => PROPER_NOUNS[part.toLowerCase()] ?? part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export function toolLabelKey(name: string): string | undefined {
  return TOOL_PHRASES[name]?.labelKey
}

export function toolOngoingKey(name: string): string | undefined {
  return TOOL_PHRASES[name]?.ongoingKey
}

/**
 * 帮手（subagent 的档位）给人看的名字：有译名的用译名（verifier → 验收帮手），没有的照档位名。
 * 档位名原样兜底、不进 t() 的默认值：自己加的档位叫什么都不会被当成插值或别的键
 */
export function subagentName(profile: string, t: TFunction): string {
  return t(`chat.subagent.profiles.${profile}`, { defaultValue: '' }) || profile
}

export function toolLabel(name: string, t: TFunction): string {
  const key = toolLabelKey(name)
  return key ? t(key) : formatUnknownToolName(name)
}

export function toolOngoing(name: string, t: TFunction): string {
  const key = toolOngoingKey(name)
  return key
    ? t(key)
    : t('chat.tools.unknownOngoing', { label: formatUnknownToolName(name) })
}
