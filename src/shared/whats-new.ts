/**
 * 「这次更新了什么」——装上新版后第一次打开时摆一次（components/WhatsNewDialog.tsx）。
 *
 * 发版时要改的只有两处：这里的 WHATS_NEW_ID，和 i18n 里 `whatsNew` 那一段文案（中英各一份）。
 * ID 认的是「这一批说明」，不是安装包版本号：小修版本没有新东西要讲，就不动它，用户不会被再打扰一次。
 */
export const WHATS_NEW_ID = '1.3.0'

/**
 * 要不要摆出来。只对「用过上一版的人」摆：
 *   - 首启引导还没走完的是新用户，讲「比上一版多了什么」没有意义（走完引导时顺手记成已看，见 onboarding:complete）；
 *   - 隔离数据目录起的是测试 / 诊断实例（OPENPIPAL_ISOLATED_HOME），没有「上一版」可言，弹出来只会挡住脚本要点的东西。
 */
export function whatsNewDue(state: { onboardingCompleted: boolean; seen?: string; isolated: boolean }): boolean {
  return state.onboardingCompleted && !state.isolated && state.seen !== WHATS_NEW_ID
}
