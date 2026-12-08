/**
 * 入口桩（main.tsx）在应用脚本加载之前就发出去的首屏请求。
 *
 * 界面要等角色表和会话列表到齐才画得出来。以前这两个请求要等那几兆脚本加载、求值、React 挂载之后才发，
 * 现在入口桩一执行就发，脚本加载的那段时间里它们已经在路上——应用起来时多半已经有答案了。
 * 各取一次，取过即弃：之后的刷新照常走 IPC，不会拿到启动时那份旧数据。
 */
interface BootData {
  roles?: Promise<unknown>
  conversations?: Promise<unknown>
}

export function takeBootData<T>(key: keyof BootData): Promise<T> | undefined {
  const bag = (window as unknown as { __openpipalBoot?: BootData }).__openpipalBoot
  const value = bag?.[key]
  if (bag) delete bag[key]
  return value as Promise<T> | undefined
}
